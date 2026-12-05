// Step 03 grader tests: written from docs/SPEC.md ("API: events and ticket types", "Runtime contract")
// only, black-box against the live stack. Run: node --test docs/reviews/step-03-grader.test.ts
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  api, createEvent, createTicketType, publishEvent, publishedEvent, expectError, expectStatus,
  listAll, setupTenant, fanOut, histogram, psql, createOrg, register,
} from '../../tests/helpers.ts';

const EV = (org: string) => `/orgs/${org}/events`;
const body = (o: Record<string, unknown> = {}) => ({
  title: 'T', description: 'd', timezone: 'America/Toronto',
  starts_at_local: '2027-06-01T10:00', ends_at_local: '2027-06-01T12:00', ...o,
});
const mk = (token: string, org: string, o: Record<string, unknown> = {}) => api('POST', EV(org), { token, body: body(o) });

test('create event -> 201 draft with local and UTC fields (Z), cover_url null', async () => {
  const t = await setupTenant();
  const r = await mk(t.owner.token, t.org.id);
  expectStatus(r, 201);
  const e = r.body.event;
  assert.equal(e.status, 'draft');
  assert.equal(e.starts_at_local, '2027-06-01T10:00');
  assert.equal(e.ends_at_local, '2027-06-01T12:00');
  assert.equal(e.starts_at, '2027-06-01T14:00:00.000Z');
  assert.equal(e.ends_at, '2027-06-01T16:00:00.000Z');
  assert.equal(e.cover_url, null);
  assert.equal(e.timezone, 'America/Toronto');
  assert.match(e.created_at, /Z$/);
});

test('DST gap Toronto 2027-03-14T02:30 as start and as end -> 400 invalid_local_time', async () => {
  const t = await setupTenant();
  expectError(await mk(t.owner.token, t.org.id, { starts_at_local: '2027-03-14T02:30', ends_at_local: '2027-03-14T05:00' }), 400, 'invalid_local_time');
  expectError(await mk(t.owner.token, t.org.id, { starts_at_local: '2027-03-14T01:00', ends_at_local: '2027-03-14T02:30' }), 400, 'invalid_local_time');
});

test('DST overlap Toronto 2027-11-07T01:30 -> earlier (EDT) 05:30Z; 03:00 is EST', async () => {
  const t = await setupTenant();
  const r = await mk(t.owner.token, t.org.id, { starts_at_local: '2027-11-07T01:30', ends_at_local: '2027-11-07T03:00' });
  expectStatus(r, 201);
  assert.equal(r.body.event.starts_at, '2027-11-07T05:30:00.000Z');
  assert.equal(r.body.event.ends_at, '2027-11-07T08:00:00.000Z');
  assert.equal(r.body.event.starts_at_local, '2027-11-07T01:30');
});

test('southern hemisphere: Sydney overlap earlier, Sydney gap rejected, Lord_Howe 30 min gap', async () => {
  const t = await setupTenant();
  const o = await mk(t.owner.token, t.org.id, { timezone: 'Australia/Sydney', starts_at_local: '2027-04-04T02:30', ends_at_local: '2027-04-04T08:00' });
  expectStatus(o, 201);
  assert.equal(o.body.event.starts_at, '2027-04-03T15:30:00.000Z');
  expectError(await mk(t.owner.token, t.org.id, { timezone: 'Australia/Sydney', starts_at_local: '2027-10-03T02:30', ends_at_local: '2027-10-03T08:00' }), 400, 'invalid_local_time');
  expectError(await mk(t.owner.token, t.org.id, { timezone: 'Australia/Lord_Howe', starts_at_local: '2027-10-03T02:15', ends_at_local: '2027-10-03T08:00' }), 400, 'invalid_local_time');
});

test('unknown / malformed time zones -> 400 validation_error; UTC and Europe/Kyiv ok', async () => {
  const t = await setupTenant();
  for (const timezone of ['Mars/Phobos', 'Toronto', '+05:00', '', 5, null, 'UTC+1'])
    expectError(await mk(t.owner.token, t.org.id, { timezone }), 400, 'validation_error');
  for (const timezone of ['UTC', 'Europe/Kyiv', 'Asia/Kolkata']) expectStatus(await mk(t.owner.token, t.org.id, { timezone }), 201);
});

test('ends_at equal to or before starts_at -> 400; local time with offset or Z -> 400', async () => {
  const t = await setupTenant();
  expectError(await mk(t.owner.token, t.org.id, { ends_at_local: '2027-06-01T10:00' }), 400, 'validation_error');
  expectError(await mk(t.owner.token, t.org.id, { ends_at_local: '2027-06-01T09:00' }), 400, 'validation_error');
  for (const s of ['2027-06-01T10:00Z', '2027-06-01T10:00+01:00', '2027-02-30T10:00', '2027-06-01'])
    expectError(await mk(t.owner.token, t.org.id, { starts_at_local: s }), 400, 'validation_error');
});

test('missing required fields and wrong types -> 400 validation_error', async () => {
  const t = await setupTenant();
  for (const k of ['title', 'timezone', 'starts_at_local', 'ends_at_local']) {
    const b: any = body(); delete b[k];
    expectError(await api('POST', EV(t.org.id), { token: t.owner.token, body: b }), 400, 'validation_error');
  }
  expectError(await mk(t.owner.token, t.org.id, { title: 5 }), 400, 'validation_error');
  expectError(await api('POST', EV(t.org.id), { token: t.owner.token, body: [] }), 400, 'validation_error');
  expectError(await api('POST', EV(t.org.id), { token: t.owner.token, raw: '{', contentType: 'application/json' }), 400, 'validation_error');
});

test('PATCH changes only the fields sent', async () => {
  const t = await setupTenant();
  const e = await createEvent(t.owner.token, t.org.id);
  const r = await api('PATCH', `${EV(t.org.id)}/${e.id}`, { token: t.staff.token, body: { title: 'New' } });
  expectStatus(r, 200);
  const { title: _a, updated_at: _b, ...after } = r.body.event;
  const { title: _c, updated_at: _d, ...before } = e;
  assert.deepEqual(after, before);
  assert.equal(r.body.event.title, 'New');
  const g = await api('GET', `${EV(t.org.id)}/${e.id}`, { token: t.owner.token });
  assert.equal(g.body.event.description, e.description);
});

test('PATCH validates merged start/end and leaves the event unchanged on 400', async () => {
  const t = await setupTenant();
  const e = await createEvent(t.owner.token, t.org.id);
  const p = `${EV(t.org.id)}/${e.id}`;
  expectError(await api('PATCH', p, { token: t.owner.token, body: { starts_at_local: '2027-06-02T10:00' } }), 400, 'validation_error');
  expectError(await api('PATCH', p, { token: t.owner.token, body: { ends_at_local: '2027-06-01T09:00' } }), 400, 'validation_error');
  expectError(await api('PATCH', p, { token: t.owner.token, body: { starts_at_local: '2027-03-14T02:30', ends_at_local: '2027-03-14T05:00' } }), 400, 'invalid_local_time');
  const g = await api('GET', p, { token: t.owner.token });
  assert.equal(g.body.event.starts_at_local, '2027-06-01T10:00');
  assert.equal(g.body.event.ends_at, e.ends_at);
});

test('PATCH timezone alone recomputes the UTC instants from the stored local times', async () => {
  const t = await setupTenant();
  const e = await createEvent(t.owner.token, t.org.id);
  const r = await api('PATCH', `${EV(t.org.id)}/${e.id}`, { token: t.owner.token, body: { timezone: 'UTC' } });
  expectStatus(r, 200);
  assert.equal(r.body.event.starts_at, '2027-06-01T10:00:00.000Z');
  assert.equal(r.body.event.starts_at_local, '2027-06-01T10:00');
  expectError(await api('PATCH', `${EV(t.org.id)}/${e.id}`, { token: t.owner.token, body: { timezone: 'Mars/X' } }), 400, 'validation_error');
});

test('PATCH ignores status/org_id/id; {} is a 200 no-op', async () => {
  const t = await setupTenant();
  const e = await createEvent(t.owner.token, t.org.id);
  const p = `${EV(t.org.id)}/${e.id}`;
  const r = await api('PATCH', p, { token: t.owner.token, body: { status: 'published', org_id: 'org_x', id: 'evt_x' } });
  expectStatus(r, 200);
  assert.equal(r.body.event.status, 'draft');
  assert.equal(r.body.event.id, e.id);
  assert.equal(r.body.event.org_id, t.org.id);
  expectStatus(await api('PATCH', p, { token: t.owner.token, body: {} }), 200);
});

test('publish without ticket types -> 409 no_ticket_types; with one -> 200; again -> 200 unchanged', async () => {
  const t = await setupTenant();
  const e = await createEvent(t.owner.token, t.org.id);
  const p = `${EV(t.org.id)}/${e.id}/publish`;
  expectError(await api('POST', p, { token: t.owner.token }), 409, 'no_ticket_types');
  await createTicketType(t.staff.token, t.org.id, e.id);
  const a = await api('POST', p, { token: t.staff.token });
  expectStatus(a, 200);
  assert.equal(a.body.event.status, 'published');
  const b = await api('POST', p, { token: t.owner.token });
  expectStatus(b, 200);
  assert.deepEqual(b.body, a.body);
});

test('cancelled event: PATCH, publish, cancel, add and edit ticket type all -> 409 event_cancelled', async () => {
  const t = await setupTenant();
  const { event, tt } = await publishedEvent(t.owner.token, t.org.id);
  expectStatus(await api('POST', `${EV(t.org.id)}/${event.id}/cancel`, { token: t.owner.token }), 200);
  const p = `${EV(t.org.id)}/${event.id}`;
  expectError(await api('PATCH', p, { token: t.owner.token, body: { title: 'x' } }), 409, 'event_cancelled');
  expectError(await api('POST', `${p}/publish`, { token: t.owner.token }), 409, 'event_cancelled');
  expectError(await api('POST', `${p}/cancel`, { token: t.owner.token }), 409, 'event_cancelled');
  expectError(await api('POST', `${p}/ticket-types`, { token: t.owner.token, body: { name: 'x', price_cents: 1, quantity: 1 } }), 409, 'event_cancelled');
  expectError(await api('PATCH', `${p}/ticket-types/${tt.id}`, { token: t.owner.token, body: { name: 'y' } }), 409, 'event_cancelled');
  const g = await api('GET', p, { token: t.owner.token });
  assert.equal(g.body.event.status, 'cancelled');
});

test('cancel: staff -> 403, outsider -> 404, anonymous -> 401, owner on draft and started events -> 200', async () => {
  const t = await setupTenant();
  const e = await createEvent(t.owner.token, t.org.id);
  const p = `${EV(t.org.id)}/${e.id}/cancel`;
  expectError(await api('POST', p, { token: t.staff.token }), 403, 'forbidden');
  expectError(await api('POST', p, { token: t.outsider.token }), 404, 'not_found');
  expectError(await api('POST', p), 401, 'unauthenticated');
  const past = await createEvent(t.owner.token, t.org.id, { starts_at_local: '2020-01-01T10:00', ends_at_local: '2020-01-01T12:00' });
  expectStatus(await api('POST', `${EV(t.org.id)}/${past.id}/cancel`, { token: t.owner.token }), 200);
  expectStatus(await api('POST', p, { token: t.owner.token }), 200);
  // 403 beats 409, 404 beats 403
  expectError(await api('POST', p, { token: t.staff.token }), 403, 'forbidden');
  expectError(await api('POST', `${EV(t.org.id)}/evt_${'0'.repeat(32)}/cancel`, { token: t.staff.token }), 404, 'not_found');
});

test('precedence on a cancelled event: 400 beats 409; 404 beats 400; 401 beats 404', async () => {
  const t = await setupTenant();
  const { event, tt } = await publishedEvent(t.owner.token, t.org.id);
  await api('POST', `${EV(t.org.id)}/${event.id}/cancel`, { token: t.owner.token });
  const p = `${EV(t.org.id)}/${event.id}`;
  expectError(await api('PATCH', p, { token: t.owner.token, body: { title: 5 } }), 400, 'validation_error');
  expectError(await api('PATCH', p, { token: t.owner.token, body: { timezone: 'Mars/X' } }), 400, 'validation_error');
  expectError(await api('POST', `${p}/ticket-types`, { token: t.owner.token, body: { name: 'x', price_cents: -1, quantity: 1 } }), 400, 'validation_error');
  expectError(await api('PATCH', `${p}/ticket-types/${tt.id}`, { token: t.owner.token, body: { quantity: 0 } }), 400, 'validation_error');
  expectError(await api('PATCH', p, { token: t.outsider.token, body: { title: 5 } }), 404, 'not_found');
  expectError(await api('PATCH', p, { body: { title: 5 } }), 401, 'unauthenticated');
});

test('create ticket type: defaults, keys, remaining = quantity, works on draft', async () => {
  const t = await setupTenant();
  const e = await createEvent(t.owner.token, t.org.id);
  const r = await api('POST', `${EV(t.org.id)}/${e.id}/ticket-types`, { token: t.staff.token, body: { name: 'GA', price_cents: 0, quantity: 7 } });
  expectStatus(r, 201);
  const tt = r.body.ticket_type;
  assert.equal(tt.max_per_order, 10);
  assert.equal(tt.remaining, 7);
  assert.equal(tt.sales_start, null);
  assert.equal(tt.sales_end, null);
  assert.equal(tt.event_id, e.id);
  for (const k of ['sold', 'held']) assert.ok(!(k in tt), k);
});

test('ticket type bounds: price 0..100,000,000, quantity 1..1,000,000, max_per_order 1..1000, no coercion', async () => {
  const t = await setupTenant();
  const e = await createEvent(t.owner.token, t.org.id);
  const p = `${EV(t.org.id)}/${e.id}/ticket-types`;
  const mkTT = (o: Record<string, unknown>) => api('POST', p, { token: t.owner.token, body: { name: 'n', price_cents: 100, quantity: 10, ...o } });
  for (const o of [{ price_cents: 0 }, { price_cents: 100000000 }, { quantity: 1 }, { quantity: 1000000 }, { max_per_order: 1 }, { max_per_order: 1000 }])
    expectStatus(await mkTT(o), 201);
  for (const o of [{ price_cents: -1 }, { price_cents: 100000001 }, { price_cents: 1.5 }, { price_cents: '5' }, { quantity: 0 }, { quantity: 1000001 },
    { quantity: '3' }, { max_per_order: 0 }, { max_per_order: 1001 }, { name: '' }, { name: 5 }])
    expectError(await mkTT(o), 400, 'validation_error');
});

test('sales window: optional, UTC Z out, end <= start -> 400, not clamped to event start', async () => {
  const t = await setupTenant();
  const e = await createEvent(t.owner.token, t.org.id);
  const p = `${EV(t.org.id)}/${e.id}/ticket-types`;
  const mkTT = (o: Record<string, unknown>) => api('POST', p, { token: t.owner.token, body: { name: 'n', price_cents: 1, quantity: 1, ...o } });
  const ok = await mkTT({ sales_start: '2027-01-01T10:00:00Z', sales_end: '2027-12-31T10:00:00Z' });
  expectStatus(ok, 201);
  assert.equal(ok.body.ticket_type.sales_start, '2027-01-01T10:00:00.000Z');
  assert.equal(ok.body.ticket_type.sales_end, '2027-12-31T10:00:00.000Z');
  expectStatus(await mkTT({ sales_end: '2027-01-01T10:00:00Z' }), 201);
  expectError(await mkTT({ sales_start: '2027-01-01T10:00:00Z', sales_end: '2027-01-01T10:00:00Z' }), 400, 'validation_error');
  expectError(await mkTT({ sales_start: '2027-02-01T10:00:00Z', sales_end: '2027-01-01T10:00:00Z' }), 400, 'validation_error');
  expectError(await mkTT({ sales_start: 'garbage' }), 400, 'validation_error');
});

test('lowering quantity below sold + held -> 409 quantity_below_sold; equal is fine; remaining = quantity - sold - held', async () => {
  const t = await setupTenant();
  const { event, tt } = await publishedEvent(t.owner.token, t.org.id, { quantity: 10 });
  psql(`update ticket_types set sold = 3, held = 2 where id = '${tt.id}'`);
  const p = `${EV(t.org.id)}/${event.id}/ticket-types/${tt.id}`;
  expectError(await api('PATCH', p, { token: t.owner.token, body: { quantity: 4 } }), 409, 'quantity_below_sold');
  const eq = await api('PATCH', p, { token: t.owner.token, body: { quantity: 5 } });
  expectStatus(eq, 200);
  assert.equal(eq.body.ticket_type.remaining, 0);
  const up = await api('PATCH', p, { token: t.owner.token, body: { quantity: 10 } });
  assert.equal(up.body.ticket_type.remaining, 5);
  const pub = await api('GET', `/events/${event.id}`);
  assert.equal(pub.body.ticket_types[0].remaining, 5);
});

test('PATCH ticket type changes only the fields sent; null clears sales window; sold/held cannot be set', async () => {
  const t = await setupTenant();
  const { event, tt } = await publishedEvent(t.owner.token, t.org.id, { sales_start: '2027-01-01T10:00:00Z' });
  const p = `${EV(t.org.id)}/${event.id}/ticket-types/${tt.id}`;
  const r = await api('PATCH', p, { token: t.staff.token, body: { price_cents: 5, sold: 9, held: 9 } });
  expectStatus(r, 200);
  assert.equal(r.body.ticket_type.price_cents, 5);
  assert.equal(r.body.ticket_type.name, tt.name);
  assert.equal(r.body.ticket_type.quantity, tt.quantity);
  assert.equal(r.body.ticket_type.sales_start, '2027-01-01T10:00:00.000Z');
  assert.equal(psql(`select sold || ',' || held from ticket_types where id = '${tt.id}'`), '0,0');
  const c = await api('PATCH', p, { token: t.owner.token, body: { sales_start: null } });
  assert.equal(c.body.ticket_type.sales_start, null);
});

test('cross-org and cross-event ids -> 404 not_found, identical bodies, no change', async () => {
  const a = await setupTenant();
  const b = await setupTenant();
  const { event: ea, tt: ta } = await publishedEvent(a.owner.token, a.org.id);
  const { event: eb } = await publishedEvent(b.owner.token, b.org.id);
  const other = await createEvent(a.owner.token, a.org.id);
  const bodies: string[] = [];
  const hit = async (m: string, path: string, bd?: unknown) => { const r = await api(m, path, { token: a.owner.token, body: bd }); expectError(r, 404, 'not_found'); bodies.push(r.text); };
  await hit('GET', `${EV(a.org.id)}/${eb.id}`);
  await hit('PATCH', `${EV(a.org.id)}/${eb.id}`, { title: 'x' });
  await hit('POST', `${EV(a.org.id)}/${eb.id}/publish`);
  await hit('POST', `${EV(a.org.id)}/${eb.id}/cancel`);
  await hit('POST', `${EV(a.org.id)}/${eb.id}/ticket-types`, { name: 'x', price_cents: 1, quantity: 1 });
  await hit('GET', `${EV(b.org.id)}/${eb.id}`);
  await hit('PATCH', `${EV(a.org.id)}/${other.id}/ticket-types/${ta.id}`, { name: 'x' });
  await hit('GET', `${EV(a.org.id)}/../x`);
  assert.equal(new Set(bodies.slice(0, 7)).size, 1);
  assert.equal((await api('GET', `${EV(b.org.id)}/${eb.id}`, { token: b.owner.token })).body.event.status, 'published');
  assert.equal((await api('GET', `${EV(a.org.id)}/${ea.id}`, { token: a.owner.token })).body.event.status, 'published');
});

test('permissions: staff can create/patch/publish/add types; non-member 404; anonymous 401', async () => {
  const t = await setupTenant();
  const e = (await mk(t.staff.token, t.org.id)).body.event;
  assert.ok(e?.id);
  expectStatus(await api('PATCH', `${EV(t.org.id)}/${e.id}`, { token: t.staff.token, body: { title: 'S' } }), 200);
  expectStatus(await api('POST', `${EV(t.org.id)}/${e.id}/ticket-types`, { token: t.staff.token, body: { name: 'x', price_cents: 1, quantity: 1 } }), 201);
  expectStatus(await api('POST', `${EV(t.org.id)}/${e.id}/publish`, { token: t.staff.token }), 200);
  expectError(await mk(t.outsider.token, t.org.id), 404, 'not_found');
  expectError(await api('POST', EV(t.org.id), { body: body() }), 401, 'unauthenticated');
  expectError(await api('GET', EV(t.org.id), { token: t.outsider.token }), 404, 'not_found');
  expectError(await mk(t.outsider.token, t.org.id, { title: 5 }), 404, 'not_found'); // 404 before 400
});

test('org event list: all statuses, oldest first, pagination contract, forged cursor and bad limits -> 400', async () => {
  const t = await setupTenant();
  const ids: string[] = [];
  for (let i = 0; i < 7; i++) ids.push((await createEvent(t.owner.token, t.org.id, { title: `e${i}` })).id);
  await api('POST', `${EV(t.org.id)}/${ids[0]}/cancel`, { token: t.owner.token });
  const all = await listAll(EV(t.org.id), t.staff.token, 3);
  assert.deepEqual(all.map((e) => e.id), ids);
  assert.equal(all[0].status, 'cancelled');
  const lim = await api('GET', `${EV(t.org.id)}?limit=101`, { token: t.owner.token });
  expectStatus(lim, 200);
  for (const q of ['limit=0', 'limit=-1', 'limit=abc', 'cursor=forged']) expectError(await api('GET', `${EV(t.org.id)}?${q}`, { token: t.owner.token }), 400, 'validation_error');
  const one = await api('GET', `${EV(t.org.id)}?limit=7`, { token: t.owner.token });
  assert.equal(one.body.next_cursor, null);
  const def = await api('GET', EV(t.org.id), { token: t.owner.token });
  assert.equal(def.body.items.length, 7);
});

test('GET event returns {event, ticket_types} for draft, published and cancelled', async () => {
  const t = await setupTenant();
  const e = await createEvent(t.owner.token, t.org.id);
  await createTicketType(t.owner.token, t.org.id, e.id, { name: 'A' });
  await createTicketType(t.owner.token, t.org.id, e.id, { name: 'B' });
  for (const step of ['draft', 'published', 'cancelled']) {
    if (step === 'published') await publishEvent(t.owner.token, t.org.id, e.id);
    if (step === 'cancelled') await api('POST', `${EV(t.org.id)}/${e.id}/cancel`, { token: t.owner.token });
    const g = await api('GET', `${EV(t.org.id)}/${e.id}`, { token: t.staff.token });
    expectStatus(g, 200);
    assert.equal(g.body.event.status, step);
    assert.deepEqual(g.body.ticket_types.map((x: any) => x.name), ['A', 'B']);
  }
});

test('public list: no auth, published only, drafts and cancelled hidden, bad Authorization ignored', async () => {
  const t = await setupTenant();
  const draft = await createEvent(t.owner.token, t.org.id, { title: 'draft' });
  const pub = (await publishedEvent(t.owner.token, t.org.id, {}, { title: 'pub' })).event;
  const can = (await publishedEvent(t.owner.token, t.org.id, {}, { title: 'can' })).event;
  await api('POST', `${EV(t.org.id)}/${can.id}/cancel`, { token: t.owner.token });
  for (const headers of [undefined, { authorization: 'Bearer nonsense' }, { authorization: 'garbage' }]) {
    const r = await api('GET', `/events?org=${t.org.slug}`, { headers });
    expectStatus(r, 200);
    assert.deepEqual(r.body.items.map((e: any) => e.id), [pub.id]);
    assert.ok(!r.body.items.some((e: any) => e.id === draft.id || e.id === can.id));
  }
  const withToken = await api('GET', `/events?org=${t.org.slug}`, { token: t.owner.token });
  assert.deepEqual(withToken.body.items.map((e: any) => e.id), [pub.id]);
});

test('public ?org=: unknown slug -> empty 200; malformed slug -> empty 200; filter isolates orgs', async () => {
  const a = await setupTenant();
  const b = await setupTenant();
  const ea = (await publishedEvent(a.owner.token, a.org.id)).event;
  await publishedEvent(b.owner.token, b.org.id);
  const r = await api('GET', `/events?org=${a.org.slug}`);
  assert.deepEqual(r.body.items.map((e: any) => e.id), [ea.id]);
  for (const slug of ['no-such-org-' + a.org.slug, '', 'A B', "x'--"]) {
    const x = await api('GET', `/events?org=${encodeURIComponent(slug)}`);
    expectStatus(x, 200);
    assert.deepEqual(x.body, { items: [], next_cursor: null });
  }
});

test('public detail: published -> 200 {event, ticket_types}; draft, cancelled, unknown, malformed -> identical 404', async () => {
  const t = await setupTenant();
  const draft = await createEvent(t.owner.token, t.org.id);
  const { event: pub } = await publishedEvent(t.owner.token, t.org.id);
  const { event: can } = await publishedEvent(t.owner.token, t.org.id);
  await api('POST', `${EV(t.org.id)}/${can.id}/cancel`, { token: t.owner.token });
  const ok = await api('GET', `/events/${pub.id}`);
  expectStatus(ok, 200);
  assert.equal(ok.body.ticket_types.length, 1);
  const bodies = new Set<string>();
  for (const id of [draft.id, can.id, `evt_${'0'.repeat(32)}`, '../x', 'x'.repeat(300)]) {
    const r = await api('GET', `/events/${encodeURIComponent(id)}`);
    expectError(r, 404, 'not_found');
    bodies.add(r.text);
  }
  assert.equal(bodies.size, 1);
});

test('public payload leaks no internal fields', async () => {
  const t = await setupTenant();
  const { event } = await publishedEvent(t.owner.token, t.org.id);
  const r = await api('GET', `/events/${event.id}`);
  assert.ok(!/email|password|member|published_at|cancelled_at|has_cover|"seq"|"sold"|"held"|token/i.test(r.text), r.text);
  const l = await api('GET', `/events?org=${t.org.slug}`);
  assert.ok(!/email|password|member|published_at|cancelled_at|has_cover|"seq"|"sold"|"held"|token/i.test(l.text), l.text);
});

test('public list pagination: limit 0/-1/abc -> 400, 101 clamps, walk sees everything once oldest first', async () => {
  const t = await setupTenant();
  const ids: string[] = [];
  for (let i = 0; i < 7; i++) ids.push((await publishedEvent(t.owner.token, t.org.id)).event.id);
  for (const q of ['limit=0', 'limit=-1', 'limit=abc']) expectError(await api('GET', `/events?${q}`), 400, 'validation_error');
  expectStatus(await api('GET', '/events?limit=101'), 200);
  const walk = await listAll(`/events?org=${t.org.slug}`, undefined, 3);
  assert.deepEqual(walk.map((e) => e.id), ids);
});

test('no delete route: DELETE/PUT on event routes -> 404 envelope, never 5xx', async () => {
  const t = await setupTenant();
  const e = await createEvent(t.owner.token, t.org.id);
  for (const m of ['DELETE', 'PUT']) expectError(await api(m, `${EV(t.org.id)}/${e.id}`, { token: t.owner.token }), 404, 'not_found');
  expectStatus(await api('GET', `${EV(t.org.id)}/${e.id}`, { token: t.owner.token }), 200);
});

test('mass assignment on create: status, id, org_id, cover_url, starts_at ignored', async () => {
  const t = await setupTenant();
  const other = await createOrg((await register()).token);
  const r = await mk(t.owner.token, t.org.id, { status: 'published', id: 'evt_x', org_id: other.org.id, cover_url: 'http://x', starts_at: '2000-01-01T00:00:00Z' });
  expectStatus(r, 201);
  assert.equal(r.body.event.status, 'draft');
  assert.equal(r.body.event.org_id, t.org.id);
  assert.equal(r.body.event.cover_url, null);
  assert.equal(r.body.event.starts_at, '2027-06-01T14:00:00.000Z');
});

test('20 parallel publishes of one draft: all 200, identical body, one published state', async () => {
  const t = await setupTenant();
  const e = await createEvent(t.owner.token, t.org.id);
  await createTicketType(t.owner.token, t.org.id, e.id);
  const rs = await fanOut(20, () => api('POST', `${EV(t.org.id)}/${e.id}/publish`, { token: t.owner.token }));
  assert.deepEqual(histogram(rs), { '200': 20 });
  const texts = new Set(rs.map((r: any) => r.value.text));
  assert.equal(texts.size, 1);
});

test('concurrent cancel vs ticket type create: created count equals rows, never created after cancel', async () => {
  const t = await setupTenant();
  for (let i = 0; i < 5; i++) {
    const e = await createEvent(t.owner.token, t.org.id);
    const [c, r] = await Promise.all([
      api('POST', `${EV(t.org.id)}/${e.id}/cancel`, { token: t.owner.token }),
      api('POST', `${EV(t.org.id)}/${e.id}/ticket-types`, { token: t.owner.token, body: { name: 'x', price_cents: 1, quantity: 1 } }),
    ]);
    expectStatus(c, 200);
    assert.ok(r.status === 201 || r.status === 409, String(r.status));
    assert.equal(Number(psql(`select count(*) from ticket_types where event_id = '${e.id}'`)), r.status === 201 ? 1 : 0);
  }
});
