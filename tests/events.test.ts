// Step 03 black-box rows: events, time zones, permissions, precedence (T03-05 .. T03-28).
// Rows T03-01..04 (time.ts unit tests) belong to src/lib/time.test.ts and are not repeated here.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  api, createEvent, createTicketType, expectError, expectStatus, listAll, psql, publishedEvent, setupTenant,
} from './helpers.ts';

const EVENT_KEYS = ['cover_url', 'created_at', 'description', 'ends_at', 'ends_at_local', 'id', 'org_id', 'starts_at', 'starts_at_local', 'status', 'tax_rate_bps', 'team_id', 'timezone', 'title', 'updated_at']; // + Addendum B fields // team_id: Addendum A
const NO_EVT = `evt_${'0'.repeat(32)}`;
const BASE_BODY = { title: 'Gala', description: 'desc', timezone: 'America/Toronto', starts_at_local: '2027-06-01T10:00', ends_at_local: '2027-06-01T12:00' };

type Tenant = Awaited<ReturnType<typeof setupTenant>>;
const post = (token: string | undefined, org: string, body: Record<string, unknown>) =>
  api('POST', `/orgs/${org}/events`, { token, body: { ...BASE_BODY, ...body } });
const getEv = (token: string, org: string, id: string) => api('GET', `/orgs/${org}/events/${id}`, { token });
const patch = (token: string | undefined, org: string, id: string, body: unknown) =>
  api('PATCH', `/orgs/${org}/events/${id}`, { token, body });
const act = (verb: 'publish' | 'cancel', token: string | undefined, org: string, id: string) =>
  api('POST', `/orgs/${org}/events/${id}/${verb}`, { token });

async function assertUnchanged(t: Tenant, id: string, before: any, why: string) {
  const r = await getEv(t.owner.token, t.org.id, id);
  expectStatus(r, 200);
  const strip = (e: any) => ({ ...e, updated_at: undefined });
  assert.deepEqual(strip(r.body.event), strip(before), `event changed: ${why}`);
}

test('T03-05 create event: 201 draft, exact keys and formats', async () => {
  const t = await setupTenant();
  const r = await post(t.owner.token, t.org.id, {});
  expectStatus(r, 201);
  const e = r.body.event;
  assert.deepEqual(Object.keys(r.body), ['event']);
  assert.deepEqual(Object.keys(e).sort(), EVENT_KEYS);
  assert.match(e.id, /^evt_[0-9a-f]{32}$/);
  assert.equal(e.org_id, t.org.id);
  assert.equal(e.status, 'draft');
  assert.equal(e.cover_url, null);
  assert.equal(e.title, 'Gala');
  assert.equal(e.description, 'desc');
  assert.equal(e.timezone, 'America/Toronto');
  assert.equal(e.starts_at_local, '2027-06-01T10:00');
  assert.equal(e.ends_at_local, '2027-06-01T12:00');
  assert.equal(e.starts_at, '2027-06-01T14:00:00.000Z');
  assert.equal(e.ends_at, '2027-06-01T16:00:00.000Z');
  for (const k of ['created_at', 'updated_at']) assert.match(e[k], /Z$/);
});

test('T03-06 body validation: missing, wrong types, bounds, unicode', async () => {
  const t = await setupTenant();
  const bad = async (body: Record<string, unknown>, why: string) => expectError(await post(t.owner.token, t.org.id, body), 400, 'validation_error') ?? why;
  for (const k of ['title', 'timezone', 'starts_at_local', 'ends_at_local']) await bad({ [k]: undefined }, `missing ${k}`);
  for (const k of ['title', 'description', 'timezone', 'starts_at_local', 'ends_at_local']) {
    for (const v of [5, ['x'], { a: 1 }, null]) await bad({ [k]: v }, `${k}=${JSON.stringify(v)}`);
  }
  const noDesc = await post(t.owner.token, t.org.id, { description: undefined });
  expectStatus(noDesc, 201);
  assert.equal(noDesc.body.event.description, '');
  await bad({ title: '' }, 'empty title');
  await bad({ title: '   ' }, 'blank title');
  await bad({ title: 'x'.repeat(201) }, '201 title');
  await bad({ description: 'x'.repeat(5001) }, '5001 description');
  expectStatus(await post(t.owner.token, t.org.id, { title: 'x'.repeat(200) }), 201);
  expectStatus(await post(t.owner.token, t.org.id, { description: 'd'.repeat(5000) }), 201);
  const uni = { title: 'Ünïcode 日本語 🎉', description: 'Zażółć gęślą jaźń ✓ 🎉' };
  const r = await post(t.owner.token, t.org.id, uni);
  expectStatus(r, 201);
  assert.equal(r.body.event.title, uni.title);
  assert.equal(r.body.event.description, uni.description);
});

test('T03-07 timezone validation', async () => {
  const t = await setupTenant();
  for (const tz of ['Mars/Phobos', 'Toronto', '+05:00', '', 5, 'x'.repeat(100)]) {
    expectError(await post(t.owner.token, t.org.id, { timezone: tz }), 400, 'validation_error');
  }
  for (const tz of ['UTC', 'Europe/Kyiv', 'america/toronto']) {
    const r = await post(t.owner.token, t.org.id, { timezone: tz });
    expectStatus(r, 201);
    assert.equal(r.body.event.timezone, tz, 'echoed as sent');
  }
});

test('T03-08 local time shapes', async () => {
  const t = await setupTenant();
  for (const s of ['2027-06-01T10:00Z', '2027-06-01T10:00+01:00', '2027-06-01 10:00', '2027-02-30T10:00', '2027-13-01T10:00', '2027-06-01T24:00', '2027-06-01']) {
    expectError(await post(t.owner.token, t.org.id, { starts_at_local: s }), 400, 'validation_error');
  }
  const r = await post(t.owner.token, t.org.id, { starts_at_local: '2027-06-01T10:00:30' });
  expectStatus(r, 201);
  assert.equal(r.body.event.starts_at_local, '2027-06-01T10:00:30', 'echoed with seconds');
  assert.equal(r.body.event.starts_at, '2027-06-01T14:00:30.000Z');
});

test('T03-09 DST gap is invalid_local_time', async () => {
  const t = await setupTenant();
  const gap = (b: Record<string, unknown>) => post(t.owner.token, t.org.id, b);
  expectError(await gap({ starts_at_local: '2027-03-14T02:30', ends_at_local: '2027-03-14T04:00' }), 400, 'invalid_local_time');
  expectError(await gap({ starts_at_local: '2027-03-14T01:00', ends_at_local: '2027-03-14T02:30' }), 400, 'invalid_local_time');
  expectError(await gap({ starts_at_local: '2027-03-14T02:00', ends_at_local: '2027-03-14T04:00' }), 400, 'invalid_local_time');
  expectError(await gap({ timezone: 'Australia/Lord_Howe', starts_at_local: '2027-10-03T02:15', ends_at_local: '2027-10-03T04:00' }), 400, 'invalid_local_time');
  const ok = await gap({ starts_at_local: '2027-03-14T03:00', ends_at_local: '2027-03-14T04:00' });
  expectStatus(ok, 201);
  assert.equal(ok.body.event.starts_at, '2027-03-14T07:00:00.000Z');
});

test('T03-10 DST overlap resolves to the earlier instant; local echoed as sent', async () => {
  const t = await setupTenant();
  const mk = async (s: string, e: string) => {
    const r = await post(t.owner.token, t.org.id, { starts_at_local: s, ends_at_local: e });
    expectStatus(r, 201);
    assert.equal(r.body.event.starts_at_local, s);
    assert.equal(r.body.event.ends_at_local, e);
    return r.body.event;
  };
  assert.equal((await mk('2027-11-07T01:30', '2027-11-07T03:00')).starts_at, '2027-11-07T05:30:00.000Z');
  assert.equal((await mk('2027-11-07T01:30', '2027-11-07T03:00')).ends_at, '2027-11-07T08:00:00.000Z');
  const around = await mk('2027-03-14T01:59', '2027-03-14T03:00');
  assert.equal(around.starts_at, '2027-03-14T06:59:00.000Z');
  assert.equal(around.ends_at, '2027-03-14T07:00:00.000Z');
  assert.equal((await mk('2027-11-07T02:00', '2027-11-07T04:00')).starts_at, '2027-11-07T07:00:00.000Z');
});

test('T03-11 other zones convert correctly', async () => {
  const t = await setupTenant();
  const rows: [string, string, string, string, string][] = [
    ['Australia/Sydney', '2027-04-04T02:30', '2027-04-04T05:00', '2027-04-03T15:30:00.000Z', '2027-04-03T19:00:00.000Z'],
    ['Australia/Lord_Howe', '2027-10-03T02:30', '2027-10-03T04:00', '2027-10-02T15:30:00.000Z', '2027-10-02T17:00:00.000Z'],
    ['Asia/Kolkata', '2027-06-01T12:00', '2027-06-01T14:00', '2027-06-01T06:30:00.000Z', '2027-06-01T08:30:00.000Z'],
    ['UTC', '2027-06-01T10:00', '2027-06-01T12:00', '2027-06-01T10:00:00.000Z', '2027-06-01T12:00:00.000Z'],
    ['Asia/Tokyo', '2027-06-01T10:00', '2027-06-01T12:00', '2027-06-01T01:00:00.000Z', '2027-06-01T03:00:00.000Z'],
    ['Pacific/Kiritimati', '2027-06-01T10:00', '2027-06-01T12:00', '2027-05-31T20:00:00.000Z', '2027-05-31T22:00:00.000Z'],
    ['Europe/Lisbon', '2027-07-01T12:00', '2027-07-01T14:00', '2027-07-01T11:00:00.000Z', '2027-07-01T13:00:00.000Z'],
  ];
  for (const [tz, s, e, su, eu] of rows) {
    const r = await post(t.owner.token, t.org.id, { timezone: tz, starts_at_local: s, ends_at_local: e });
    expectStatus(r, 201);
    assert.equal(r.body.event.starts_at, su, `${tz} start`);
    assert.equal(r.body.event.ends_at, eu, `${tz} end`);
  }
});

test('T03-12 ends vs starts', async () => {
  const t = await setupTenant();
  const p = (s: string, e: string) => post(t.owner.token, t.org.id, { starts_at_local: s, ends_at_local: e });
  expectError(await p('2027-06-01T10:00', '2027-06-01T10:00'), 400, 'validation_error');
  expectError(await p('2027-06-01T10:00', '2027-06-01T09:59'), 400, 'validation_error');
  expectStatus(await p('2027-06-01T10:00', '2027-06-01T10:01'), 201);
  expectError(await p('2027-11-07T01:30', '2027-11-07T01:15'), 400, 'validation_error');
});

test('T03-13 mass assignment on create is ignored', async () => {
  const t = await setupTenant();
  const other = await setupTenant();
  const r = await post(t.owner.token, t.org.id, {
    status: 'published', id: 'evt_hacked', org_id: other.org.id, cover_url: 'http://evil', starts_at: '2000-01-01T00:00:00.000Z', created_at: '2000-01-01T00:00:00.000Z',
  });
  expectStatus(r, 201);
  const e = r.body.event;
  assert.equal(e.status, 'draft');
  assert.equal(e.org_id, t.org.id);
  assert.notEqual(e.id, 'evt_hacked');
  assert.equal(e.cover_url, null);
  assert.equal(e.starts_at, '2027-06-01T14:00:00.000Z');
  assert.ok(e.created_at.startsWith('2026') || e.created_at > '2025', 'created_at is server time');
  assert.notEqual(e.created_at, '2000-01-01T00:00:00.000Z');
});

test('T03-14 create permissions and precedence', async () => {
  const t = await setupTenant();
  expectStatus(await post(t.owner.token, t.org.id, {}), 201);
  expectStatus(await post(t.staff.token, t.org.id, {}), 201);
  expectError(await post(t.outsider.token, t.org.id, {}), 404, 'not_found');
  expectError(await post(undefined, t.org.id, {}), 401, 'unauthenticated');
  expectError(await post(t.outsider.token, t.org.id, { title: 5 }), 404, 'not_found');
  expectError(await post(t.staff.token, t.org.id, { title: 5 }), 400, 'validation_error');
  expectError(await post(t.owner.token, 'org_nope', {}), 404, 'not_found');
});

test('T03-15 list events: all statuses, pagination, cursor scoping', async () => {
  const t = await setupTenant();
  const ids: string[] = [];
  for (let i = 0; i < 7; i++) ids.push((await createEvent(t.owner.token, t.org.id, { title: `E${i}` })).id);
  await publishedEvent(t.owner.token, t.org.id); // 8th, published
  const c = await createEvent(t.owner.token, t.org.id);
  expectStatus(await act('cancel', t.owner.token, t.org.id, c.id), 200);
  for (const tok of [t.owner.token, t.staff.token]) {
    const all = await listAll(`/orgs/${t.org.id}/events`, tok, 3);
    assert.equal(all.length, 9);
    assert.equal(new Set(all.map((e) => e.id)).size, 9, 'no duplicates');
    assert.deepEqual(all.slice(0, 7).map((e) => e.id), ids, 'oldest first');
    assert.deepEqual(new Set(all.map((e) => e.status)), new Set(['draft', 'published', 'cancelled']));
    for (const e of all) assert.deepEqual(Object.keys(e).sort(), EVENT_KEYS);
  }
  expectError(await api('GET', `/orgs/${t.org.id}/events`, { token: t.outsider.token }), 404, 'not_found');
  expectError(await api('GET', `/orgs/${t.org.id}/events`), 401, 'unauthenticated');
  const page = await api('GET', `/orgs/${t.org.id}/events?limit=3`, { token: t.owner.token });
  assert.equal(page.body.items.length, 3);
  assert.ok(page.body.next_cursor);
  const big = await api('GET', `/orgs/${t.org.id}/events?limit=101`, { token: t.owner.token });
  expectStatus(big, 200);
  assert.equal(big.body.items.length, 9);
  assert.equal(big.body.next_cursor, null);
  for (const l of ['0', '-1', 'abc']) expectError(await api('GET', `/orgs/${t.org.id}/events?limit=${l}`, { token: t.owner.token }), 400, 'validation_error');
  const o2 = await setupTenant();
  await createEvent(o2.owner.token, o2.org.id);
  await createEvent(o2.owner.token, o2.org.id);
  const foreign = await api('GET', `/orgs/${o2.org.id}/events?limit=1`, { token: o2.owner.token });
  assert.ok(foreign.body.next_cursor);
  expectError(await api('GET', `/orgs/${t.org.id}/events?cursor=${encodeURIComponent(foreign.body.next_cursor)}`, { token: t.owner.token }), 400, 'validation_error');
});

test('T03-16 cross-org and malformed ids are 404 and change nothing', async () => {
  const a = await setupTenant();
  const b = await setupTenant();
  const evB = await createEvent(b.owner.token, b.org.id);
  const ttB = await createTicketType(b.owner.token, b.org.id, evB.id);
  const before = await getEv(b.owner.token, b.org.id, evB.id);
  const o = a.org.id;
  const calls = (id: string, tt: string) => [
    api('GET', `/orgs/${o}/events/${id}`, { token: a.owner.token }),
    api('PATCH', `/orgs/${o}/events/${id}`, { token: a.owner.token, body: { title: 'pwn' } }),
    act('publish', a.owner.token, o, id),
    act('cancel', a.owner.token, o, id),
    api('POST', `/orgs/${o}/events/${id}/ticket-types`, { token: a.owner.token, body: { name: 'x', price_cents: 1, quantity: 1 } }),
    api('PATCH', `/orgs/${o}/events/${id}/ticket-types/${tt}`, { token: a.owner.token, body: { name: 'pwn' } }),
  ];
  const bodies = new Set<string>();
  for (const [id, tt] of [[evB.id, ttB.id], ['../', ttB.id], ['%00', ttB.id], ['x'.repeat(300), 'tt_abc'], ['evt_abc', 'tt_abc'], [evB.id.toUpperCase(), ttB.id.toUpperCase()]] as const) {
    for (const r of await Promise.all(calls(encodeURIComponent(id), encodeURIComponent(tt)))) {
      expectError(r, 404, 'not_found');
      bodies.add(r.text);
    }
  }
  assert.equal(bodies.size, 1, 'identical 404 bodies');
  const after = await getEv(b.owner.token, b.org.id, evB.id);
  assert.deepEqual(after.body, before.body, 'no state change');
});

test('T03-17 GET event returns {event, ticket_types} in every status', async () => {
  const t = await setupTenant();
  const draft = await createEvent(t.owner.token, t.org.id);
  const t1 = await createTicketType(t.owner.token, t.org.id, draft.id, { name: 'A', quantity: 7 });
  const t2 = await createTicketType(t.owner.token, t.org.id, draft.id, { name: 'B', quantity: 9 });
  const pub = await publishedEvent(t.owner.token, t.org.id);
  const can = await createEvent(t.owner.token, t.org.id);
  expectStatus(await act('cancel', t.owner.token, t.org.id, can.id), 200);
  for (const tok of [t.owner.token, t.staff.token]) {
    for (const [id, status] of [[draft.id, 'draft'], [pub.event.id, 'published'], [can.id, 'cancelled']]) {
      const r = await getEv(tok, t.org.id, id!);
      expectStatus(r, 200);
      assert.deepEqual(Object.keys(r.body).sort(), ['event', 'ticket_types']);
      assert.equal(r.body.event.status, status);
    }
    const d = (await getEv(tok, t.org.id, draft.id)).body;
    assert.deepEqual(d.ticket_types.map((x: any) => x.id), [t1.id, t2.id]);
    assert.deepEqual(d.ticket_types.map((x: any) => x.remaining), [7, 9]);
  }
  expectError(await getEv(t.outsider.token, t.org.id, draft.id), 404, 'not_found');
  expectError(await api('GET', `/orgs/${t.org.id}/events/${draft.id}`), 401, 'unauthenticated');
});

test('T03-18 PATCH changes only the field sent', async () => {
  const t = await setupTenant();
  const e0 = await createEvent(t.owner.token, t.org.id);
  const strip = (e: any) => { const { updated_at, ...rest } = e; return rest; };
  let prev = e0;
  const steps: [Record<string, string>, Record<string, string>][] = [
    [{ title: 'New title' }, {}],
    [{ description: 'New desc' }, {}],
    [{ timezone: 'Etc/GMT+4' }, {}], // fixed UTC-4 == Toronto in June: instants unchanged
    [{ starts_at_local: '2027-06-01T09:00' }, { starts_at: '2027-06-01T13:00:00.000Z' }],
    [{ ends_at_local: '2027-06-01T13:30' }, { ends_at: '2027-06-01T17:30:00.000Z' }],
  ];
  for (const [body, derived] of steps) {
    const r = await patch(t.owner.token, t.org.id, e0.id, body);
    expectStatus(r, 200);
    assert.deepEqual(Object.keys(r.body), ['event']);
    assert.deepEqual(strip(r.body.event), { ...strip(prev), ...body, ...derived }, JSON.stringify(body));
    prev = r.body.event;
  }
});

test('T03-19 PATCH timezone recomputes UTC; gap in new zone is rejected', async () => {
  const t = await setupTenant();
  const e = await createEvent(t.owner.token, t.org.id);
  let r = await patch(t.owner.token, t.org.id, e.id, { timezone: 'UTC' });
  expectStatus(r, 200);
  assert.equal(r.body.event.starts_at, '2027-06-01T10:00:00.000Z');
  assert.equal(r.body.event.ends_at, '2027-06-01T12:00:00.000Z');
  r = await patch(t.owner.token, t.org.id, e.id, { timezone: 'America/Toronto' });
  assert.equal(r.body.event.starts_at, '2027-06-01T14:00:00.000Z');
  const g = await createEvent(t.owner.token, t.org.id, { timezone: 'UTC', starts_at_local: '2027-03-14T02:30', ends_at_local: '2027-03-14T04:00' });
  const before = await getEv(t.owner.token, t.org.id, g.id);
  expectError(await patch(t.owner.token, t.org.id, g.id, { timezone: 'America/Toronto' }), 400, 'invalid_local_time');
  assert.deepEqual((await getEv(t.owner.token, t.org.id, g.id)).body, before.body);
});

test('T03-20 PATCH merged start/end validation', async () => {
  const t = await setupTenant();
  const e = await createEvent(t.owner.token, t.org.id);
  const before = await getEv(t.owner.token, t.org.id, e.id);
  for (const b of [{ starts_at_local: '2027-06-01T13:00' }, { ends_at_local: '2027-06-01T09:00' }, { starts_at_local: '2027-06-01T15:00', ends_at_local: '2027-06-01T15:00' }]) {
    expectError(await patch(t.owner.token, t.org.id, e.id, b), 400, 'validation_error');
    assert.deepEqual((await getEv(t.owner.token, t.org.id, e.id)).body, before.body, JSON.stringify(b));
  }
  const ok = await patch(t.owner.token, t.org.id, e.id, { starts_at_local: '2027-06-01T14:00', ends_at_local: '2027-06-01T16:00' });
  expectStatus(ok, 200);
  assert.equal(ok.body.event.starts_at, '2027-06-01T18:00:00.000Z');
  assert.equal(ok.body.event.ends_at, '2027-06-01T20:00:00.000Z');
});

test('T03-21 PATCH body edge cases', async () => {
  const t = await setupTenant();
  const e = await createEvent(t.owner.token, t.org.id);
  const before = await getEv(t.owner.token, t.org.id, e.id);
  const noop = await patch(t.owner.token, t.org.id, e.id, {});
  expectStatus(noop, 200);
  assert.deepEqual({ ...noop.body.event, updated_at: 0 }, { ...before.body.event, updated_at: 0 });
  for (const b of [{ title: 5 }, { title: null }, { timezone: 'Mars/Phobos' }]) expectError(await patch(t.owner.token, t.org.id, e.id, b), 400, 'validation_error');
  const ign = await patch(t.owner.token, t.org.id, e.id, { status: 'published', org_id: 'org_other', title: 'kept' });
  expectStatus(ign, 200);
  assert.equal(ign.body.event.status, 'draft');
  assert.equal(ign.body.event.org_id, t.org.id);
  assert.equal(ign.body.event.title, 'kept');
  expectError(await patch(t.owner.token, t.org.id, e.id, { title: 'a'.repeat(1.1 * 1024 * 1024) }), 413, 'payload_too_large');
});

test('T03-22 PATCH permissions and precedence', async () => {
  const t = await setupTenant();
  const other = await setupTenant();
  const e = await createEvent(t.owner.token, t.org.id);
  const evOther = await createEvent(other.owner.token, other.org.id);
  expectStatus(await patch(t.staff.token, t.org.id, e.id, { title: 'by staff' }), 200);
  expectError(await patch(t.outsider.token, t.org.id, e.id, { title: 'x' }), 404, 'not_found');
  expectError(await patch(undefined, t.org.id, e.id, { title: 'x' }), 401, 'unauthenticated');
  expectError(await patch(t.outsider.token, t.org.id, e.id, { title: 5 }), 404, 'not_found');
  expectError(await patch(t.owner.token, t.org.id, evOther.id, { title: 5 }), 404, 'not_found');
});

test('T03-23 publish: needs a ticket type, idempotent', async () => {
  const t = await setupTenant();
  const e = await createEvent(t.owner.token, t.org.id);
  expectError(await act('publish', t.owner.token, t.org.id, e.id), 409, 'no_ticket_types');
  assert.equal((await getEv(t.owner.token, t.org.id, e.id)).body.event.status, 'draft');
  await createTicketType(t.owner.token, t.org.id, e.id);
  const p1 = await act('publish', t.staff.token, t.org.id, e.id);
  expectStatus(p1, 200);
  assert.equal(p1.body.event.status, 'published');
  const at1 = psql(`select published_at from events where id='${e.id}'`);
  assert.ok(at1);
  await new Promise((r) => setTimeout(r, 30));
  const p2 = await act('publish', t.owner.token, t.org.id, e.id);
  expectStatus(p2, 200);
  assert.deepEqual(p2.body, p1.body, 'second publish changes nothing');
  assert.equal(psql(`select published_at from events where id='${e.id}'`), at1);
});

test('T03-24 cancelled event: five operations give 409 event_cancelled', async () => {
  const t = await setupTenant();
  const { event, tt } = await publishedEvent(t.owner.token, t.org.id);
  expectStatus(await act('cancel', t.owner.token, t.org.id, event.id), 200);
  const o = t.org.id, k = t.owner.token;
  const rs = await Promise.all([
    patch(k, o, event.id, { title: 'late' }),
    act('publish', k, o, event.id),
    act('cancel', k, o, event.id),
    api('POST', `/orgs/${o}/events/${event.id}/ticket-types`, { token: k, body: { name: 'n', price_cents: 1, quantity: 1 } }),
    api('PATCH', `/orgs/${o}/events/${event.id}/ticket-types/${tt.id}`, { token: k, body: { name: 'late' } }),
  ]);
  for (const r of rs) expectError(r, 409, 'event_cancelled');
  const d = (await getEv(k, o, event.id)).body;
  assert.equal(d.event.title, event.title);
  assert.equal(d.ticket_types.length, 1);
  assert.equal(d.ticket_types[0].name, tt.name);
});

test('T03-25 cancel: owner only, status flips, precedence', async () => {
  const t = await setupTenant();
  const draft = await createEvent(t.owner.token, t.org.id);
  const pub = await publishedEvent(t.owner.token, t.org.id);
  const past = await createEvent(t.owner.token, t.org.id, { starts_at_local: '2020-01-01T10:00', ends_at_local: '2020-01-01T12:00' });
  for (const id of [draft.id, pub.event.id, past.id]) {
    const r = await act('cancel', t.owner.token, t.org.id, id);
    expectStatus(r, 200);
    assert.deepEqual(Object.keys(r.body), ['event']);
    assert.equal(r.body.event.status, 'cancelled');
    assert.equal((await getEv(t.owner.token, t.org.id, id)).body.event.status, 'cancelled');
  }
  const fresh = await createEvent(t.owner.token, t.org.id);
  expectError(await act('cancel', t.staff.token, t.org.id, fresh.id), 403, 'forbidden');
  expectError(await act('cancel', t.outsider.token, t.org.id, fresh.id), 404, 'not_found');
  expectError(await act('cancel', undefined, t.org.id, fresh.id), 401, 'unauthenticated');
  expectError(await act('cancel', t.staff.token, t.org.id, NO_EVT), 404, 'not_found');
  assert.equal((await getEv(t.owner.token, t.org.id, fresh.id)).body.event.status, 'draft');
  expectError(await act('cancel', t.staff.token, t.org.id, draft.id), 403, 'forbidden');
  expectError(await act('cancel', t.owner.token, t.org.id, draft.id), 409, 'event_cancelled');
});

test('T03-26 precedence on a cancelled event: 400 before 409, 403 before 409', async () => {
  const t = await setupTenant();
  const { event, tt } = await publishedEvent(t.owner.token, t.org.id);
  expectStatus(await act('cancel', t.owner.token, t.org.id, event.id), 200);
  const o = t.org.id, k = t.owner.token;
  expectError(await patch(k, o, event.id, { title: 5 }), 400, 'validation_error');
  expectError(await patch(k, o, event.id, { timezone: 'Mars/Phobos' }), 400, 'validation_error');
  expectError(await api('POST', `/orgs/${o}/events/${event.id}/ticket-types`, { token: k, body: { name: 'n', price_cents: -1, quantity: 1 } }), 400, 'validation_error');
  expectError(await api('PATCH', `/orgs/${o}/events/${event.id}/ticket-types/${tt.id}`, { token: k, body: { price_cents: -1 } }), 400, 'validation_error');
  expectError(await patch(t.outsider.token, o, event.id, { title: 'x' }), 404, 'not_found');
  expectError(await act('cancel', t.staff.token, o, event.id), 403, 'forbidden');
  expectError(await patch(k, o, event.id, { title: 'valid' }), 409, 'event_cancelled');
});

test('T03-27 no delete route: unsupported methods are 404 envelopes', async () => {
  const t = await setupTenant();
  const e = await createEvent(t.owner.token, t.org.id);
  const p = `/orgs/${t.org.id}/events/${e.id}`;
  for (const [m, path] of [['DELETE', p], ['PUT', p], ['OPTIONS', p], ['POST', `${p}/delete`], ['DELETE', `/orgs/${t.org.id}/events`]] as const) {
    expectError(await api(m, path, { token: t.owner.token }), 404, 'not_found');
  }
  expectStatus(await getEv(t.owner.token, t.org.id, e.id), 200);
});

test('T03-28 past events are accepted everywhere', async () => {
  const t = await setupTenant();
  const e = await createEvent(t.owner.token, t.org.id, { starts_at_local: '2020-01-01T10:00', ends_at_local: '2020-01-01T12:00' });
  await createTicketType(t.owner.token, t.org.id, e.id);
  expectStatus(await act('publish', t.owner.token, t.org.id, e.id), 200);
  const pub = await listAll(`/events?org=${encodeURIComponent(t.org.slug)}`);
  assert.ok(pub.some((x) => x.id === e.id), 'in public list');
  expectStatus(await api('GET', `/events/${e.id}`), 200);
  expectStatus(await act('cancel', t.owner.token, t.org.id, e.id), 200);
});
