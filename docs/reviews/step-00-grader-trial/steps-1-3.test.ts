// Trial: black-box tests for steps 1-3 written from SPEC.md using only tests/helpers.ts.
// NOT RUN (no stack). Purpose: find missing/awkward helpers. Comments marked HELPER-GAP note friction.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  api, register, login, createOrg, addMember, createEvent, createTicketType, publishEvent, setupTenant,
  expectError, expectStatus, listAll, uniq, newEmail, fanOut, PASSWORD,
} from '../../../tests/helpers.ts';

const ISO_Z = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;
// HELPER-GAP: no eventBody(); negative tests must repeat the whole default body.
const evBody = (o: Record<string, unknown> = {}) => ({
  title: 't', description: 'd', timezone: 'America/Toronto',
  starts_at_local: '2027-06-01T10:00', ends_at_local: '2027-06-01T12:00', ...o,
});

// ---- steps 1: runtime + auth
test('unknown route -> 404 not_found envelope', async () => expectError(await api('GET', `/nope-${uniq()}`), 404, 'not_found'));
test('wrong method on known route -> 404/405 JSON envelope, never HTML', async () => {
  const r = await api('DELETE', '/health');
  assert.ok([404, 405].includes(r.status)); assert.equal(typeof r.body?.error?.code, 'string');
});
test('malformed JSON body -> 400 validation_error', async () =>
  expectError(await api('POST', '/auth/register', { raw: '{bad', contentType: 'application/json' }), 400, 'validation_error'));
test('register with text/plain body -> 400 validation_error', async () =>
  expectError(await api('POST', '/auth/register', { raw: '{}', contentType: 'text/plain' }), 400, 'validation_error'));
test('password 9 chars -> 400, 10 chars -> 201, 1025 -> 400', async () => {
  const mk = (p: string) => api('POST', '/auth/register', { body: { email: newEmail(), password: p, name: 'n' } });
  expectError(await mk('a'.repeat(9)), 400, 'validation_error');
  expectStatus(await mk('a'.repeat(10)), 201);
  expectError(await mk('a'.repeat(1025)), 400, 'validation_error');
});
test('register duplicate email differing in case -> 409 email_taken', async () => {
  const a = await register({ email: `Case-${uniq()}@Test.Example` });
  expectError(await api('POST', '/auth/register', { body: { email: a.email.toLowerCase(), password: PASSWORD, name: 'x' } }), 409, 'email_taken');
});
test('register response has no password/hash/token inside user', async () => {
  const a = await register();
  assert.ok(!/pass|hash/i.test(JSON.stringify(a.user)));
  assert.equal(a.user.token, undefined);
});
test('login unknown email vs wrong password -> identical 401 body', async () => {
  const a = await register();
  const bad = await login(a.email, 'wrong-password-123');
  const unk = await login(newEmail(), 'wrong-password-123');
  expectError(bad, 401, 'unauthenticated'); expectError(unk, 401, 'unauthenticated');
  assert.deepEqual(bad.body, unk.body);
});
test('login email is case-insensitive', async () => {
  const a = await register();
  expectStatus(await login(a.email.toUpperCase(), a.password), 200);
});
test('11 failed logins -> 429 rate_limited even with right password', async () => {
  const a = await register();
  // HELPER-GAP: no way to read Retry-After / reset window; fine here.
  const rs = (await fanOut(11, () => login(a.email, 'wrong-password-123'))).map((s) => (s as PromiseFulfilledResult<any>).value);
  assert.ok(rs.every((r) => r.status === 401 || r.status === 429));
  expectError(await login(a.email, a.password), 429, 'rate_limited');
});
test('logout then token -> 401 on /me; empty Bearer -> 401', async () => {
  const a = await register();
  expectStatus(await api('POST', '/auth/logout', { token: a.token }), 204);
  expectError(await api('GET', '/me', { token: a.token }), 401, 'unauthenticated');
  // HELPER-GAP/TRAP: token:'' would omit the header; must go through headers.
  expectError(await api('GET', '/me', { headers: { authorization: 'Bearer ' } }), 401, 'unauthenticated');
  expectError(await api('GET', '/me', { headers: { authorization: 'Basic abc' } }), 401, 'unauthenticated');
});

// ---- step 2: orgs and members
test('slug rules -> 400 for upper-case/short/long/underscore, 409 slug_taken on dupe', async () => {
  const u = await register();
  for (const slug of ['ab', 'A'.repeat(5), 'a'.repeat(41), 'ab_cd', 'ab cd'])
    expectError(await api('POST', '/orgs', { token: u.token, body: { name: 'n', slug } }), 400, 'validation_error');
  const { slug } = await createOrg(u.token);
  expectError(await api('POST', '/orgs', { token: u.token, body: { name: 'n', slug } }), 409, 'slug_taken');
});
test('GET /orgs lists only caller orgs with role; cross-tenant org -> 404 not 403', async () => {
  const t = await setupTenant();
  const mine = await listAll('/orgs', t.staff.token);
  assert.deepEqual(mine.map((o: any) => o.role), ['staff']); // shape of item (flat org+role vs nested) is a spec gap
  expectError(await api('GET', `/orgs/${t.org.id}`, { token: t.outsider.token }), 404, 'not_found');
});
test('staff cannot add members -> 403; non-member -> 404; unauthenticated -> 401 (precedence)', async () => {
  const t = await setupTenant(); const x = await register();
  expectError(await addMember(t.staff.token, t.org.id, x.email, 'staff'), 403, 'forbidden');
  expectError(await addMember(t.outsider.token, t.org.id, x.email, 'staff'), 404, 'not_found');
  expectError(await api('POST', `/orgs/${t.org.id}/members`, { body: { email: x.email, role: 'staff' } }), 401, 'unauthenticated');
  // 404 beats 400: outsider + invalid body
  expectError(await api('POST', `/orgs/${t.org.id}/members`, { token: t.outsider.token, body: {} }), 404, 'not_found');
});
test('add member: unknown email 404, duplicate 409 already_member even with other role', async () => {
  const t = await setupTenant();
  expectError(await addMember(t.owner.token, t.org.id, newEmail(), 'staff'), 404, 'not_found');
  expectError(await addMember(t.owner.token, t.org.id, t.staff.email, 'owner'), 409, 'already_member');
});
test('last owner cannot be demoted or removed -> 409 last_owner', async () => {
  const t = await setupTenant();
  expectError(await api('PATCH', `/orgs/${t.org.id}/members/${t.owner.user.id}`, { token: t.owner.token, body: { role: 'staff' } }), 409, 'last_owner');
  expectError(await api('DELETE', `/orgs/${t.org.id}/members/${t.owner.user.id}`, { token: t.owner.token }), 409, 'last_owner');
});
test('two owners demoting each other at once -> exactly one 200, one 409 last_owner', async () => {
  // HELPER-GAP: setupTenant has no {owners: 2}; had to hand-roll promotion.
  const t = await setupTenant();
  expectStatus(await api('PATCH', `/orgs/${t.org.id}/members/${t.staff.user.id}`, { token: t.owner.token, body: { role: 'owner' } }), 200);
  const rs = (await Promise.all([
    api('PATCH', `/orgs/${t.org.id}/members/${t.owner.user.id}`, { token: t.staff.token, body: { role: 'staff' } }),
    api('PATCH', `/orgs/${t.org.id}/members/${t.staff.user.id}`, { token: t.owner.token, body: { role: 'staff' } }),
  ]));
  assert.deepEqual(rs.map((r) => r.status).sort(), [200, 409]);
  const members = await listAll(`/orgs/${t.org.id}/members`, t.owner.token);
  assert.ok(members.some((m: any) => m.role === 'owner'));
});
test('PATCH/DELETE non-member user -> 404', async () => {
  const t = await setupTenant();
  expectError(await api('DELETE', `/orgs/${t.org.id}/members/${t.outsider.user.id}`, { token: t.owner.token }), 404, 'not_found');
});

// ---- step 3: events + ticket types
test('event create: DST gap -> 400 invalid_local_time; fall-back resolves to earlier', async () => {
  const t = await setupTenant();
  const post = (o: any) => api('POST', `/orgs/${t.org.id}/events`, { token: t.owner.token, body: evBody(o) });
  expectError(await post({ starts_at_local: '2027-03-14T02:30', ends_at_local: '2027-03-14T04:00' }), 400, 'invalid_local_time');
  const r = await post({ starts_at_local: '2027-11-07T01:30', ends_at_local: '2027-11-07T03:00' });
  expectStatus(r, 201);
  assert.equal(Date.parse(r.body.event.starts_at), Date.parse('2027-11-07T05:30:00Z')); // EDT (UTC-4) = earlier occurrence
  assert.match(r.body.event.ends_at, ISO_Z);
});
test('event create validation: bad tz, offset suffix, end<=start -> 400', async () => {
  const t = await setupTenant();
  const post = (o: any) => api('POST', `/orgs/${t.org.id}/events`, { token: t.owner.token, body: evBody(o) });
  expectError(await post({ timezone: 'Mars/Base' }), 400, 'validation_error');
  expectError(await post({ starts_at_local: '2027-06-01T10:00Z' }), 400, 'validation_error');
  expectError(await post({ ends_at_local: '2027-06-01T10:00' }), 400, 'validation_error');
  expectError(await post({ title: undefined }), 400, 'validation_error');
  expectError(await post({ title: 42 }), 400, 'validation_error');
});
test('publish without ticket types -> 409 no_ticket_types; publish twice -> 200 idempotent', async () => {
  const t = await setupTenant();
  const ev = await createEvent(t.owner.token, t.org.id);
  expectError(await api('POST', `/orgs/${t.org.id}/events/${ev.id}/publish`, { token: t.owner.token }), 409, 'no_ticket_types');
  await createTicketType(t.owner.token, t.org.id, ev.id);
  await publishEvent(t.owner.token, t.org.id, ev.id);
  expectStatus(await api('POST', `/orgs/${t.org.id}/events/${ev.id}/publish`, { token: t.owner.token }), 200);
});
test('draft event is 404 on public routes, absent from public list; published is visible with no auth', async () => {
  const t = await setupTenant();
  const ev = await createEvent(t.owner.token, t.org.id);
  expectError(await api('GET', `/events/${ev.id}`), 404, 'not_found');
  await createTicketType(t.owner.token, t.org.id, ev.id); await publishEvent(t.owner.token, t.org.id, ev.id);
  expectStatus(await api('GET', `/events/${ev.id}`), 200);
  const slug = (await api('GET', `/orgs/${t.org.id}`, { token: t.owner.token })).body.org.slug;
  assert.deepEqual((await listAll(`/events?org=${slug}`)).map((e: any) => e.id), [ev.id]);
  assert.deepEqual(await listAll(`/events?org=nope-${uniq()}`), []);
});
test('cancel is owner-only (staff 403); cancelled event: edit/publish/ticket -> 409 event_cancelled; public 404', async () => {
  const t = await setupTenant();
  const ev = await createEvent(t.owner.token, t.org.id);
  expectError(await api('POST', `/orgs/${t.org.id}/events/${ev.id}/cancel`, { token: t.staff.token }), 403, 'forbidden');
  expectStatus(await api('POST', `/orgs/${t.org.id}/events/${ev.id}/cancel`, { token: t.owner.token }), 200);
  expectError(await api('PATCH', `/orgs/${t.org.id}/events/${ev.id}`, { token: t.owner.token, body: { title: 'x' } }), 409, 'event_cancelled');
  expectError(await api('POST', `/orgs/${t.org.id}/events/${ev.id}/ticket-types`, { token: t.owner.token, body: { name: 'a', price_cents: 1, quantity: 1 } }), 409, 'event_cancelled');
  expectError(await api('GET', `/events/${ev.id}`), 404, 'not_found');
});
test('ticket type bounds: price 0 ok / 100000001 bad, qty 0/1000001 bad, max_per_order default 10, remaining', async () => {
  const t = await setupTenant(); const ev = await createEvent(t.owner.token, t.org.id);
  const post = (o: any) => api('POST', `/orgs/${t.org.id}/events/${ev.id}/ticket-types`, { token: t.owner.token, body: { name: 'a', price_cents: 0, quantity: 5, ...o } });
  const ok = await post({}); expectStatus(ok, 201);
  assert.equal(ok.body.ticket_type.max_per_order, 10); assert.equal(ok.body.ticket_type.remaining, 5);
  for (const bad of [{ price_cents: 100_000_001 }, { price_cents: -1 }, { price_cents: 1.5 }, { quantity: 0 }, { quantity: 1_000_001 }, { max_per_order: 0 }, { max_per_order: 1001 }])
    expectError(await post(bad), 400, 'validation_error');
});
test('ticket type PATCH only sends changed fields; unknown ticket type -> 404; list pagination clamps', async () => {
  const t = await setupTenant(); const ev = await createEvent(t.owner.token, t.org.id);
  const tt = await createTicketType(t.owner.token, t.org.id, ev.id, { quantity: 7 });
  const p = await api('PATCH', `/orgs/${t.org.id}/events/${ev.id}/ticket-types/${tt.id}`, { token: t.owner.token, body: { name: 'VIP' } });
  expectStatus(p, 200); assert.equal(p.body.ticket_type.quantity, 7);
  expectError(await api('PATCH', `/orgs/${t.org.id}/events/${ev.id}/ticket-types/nope`, { token: t.owner.token, body: {} }), 404, 'not_found');
  for (const lim of ['0', '-1', 'abc']) expectError(await api('GET', `/orgs/${t.org.id}/events?limit=${lim}`, { token: t.owner.token }), 400, 'validation_error');
  expectError(await api('GET', `/orgs/${t.org.id}/events?cursor=forged`, { token: t.owner.token }), 400, 'validation_error');
  expectStatus(await api('GET', `/orgs/${t.org.id}/events?limit=1000`, { token: t.owner.token }), 200);
});
