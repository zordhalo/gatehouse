// Step 03 black-box rows: ticket types (T03-29 .. T03-42).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  api, createEvent, createTicketType, expectError, expectStatus, psql, publishedEvent, setupTenant,
} from './helpers.ts';

const TT_KEYS = ['created_at', 'event_id', 'fee_cents', 'id', 'max_per_order', 'name', 'price_cents', 'quantity', 'remaining', 'sales_end', 'sales_start', 'seated']; // + Addendum B fields
type Tenant = Awaited<ReturnType<typeof setupTenant>>;

const ttPath = (t: Tenant, ev: string, tt = '') => `/orgs/${t.org.id}/events/${ev}/ticket-types${tt ? `/${tt}` : ''}`;
const addTT = (token: string | undefined, t: Tenant, ev: string, body: Record<string, unknown>) =>
  api('POST', ttPath(t, ev), { token, body: { name: 'General', price_cents: 1000, quantity: 10, ...body } });
const patchTT = (token: string | undefined, t: Tenant, ev: string, tt: string, body: unknown) =>
  api('PATCH', ttPath(t, ev, tt), { token, body });
const detail = async (t: Tenant, ev: string) => (await api('GET', `/orgs/${t.org.id}/events/${ev}`, { token: t.owner.token })).body;
const row = (id: string) => psql(`select quantity, price_cents, max_per_order, coalesce(sales_start::text,''), coalesce(sales_end::text,''), name, sold, held from ticket_types where id='${id}'`);

async function fresh() {
  const t = await setupTenant();
  const ev = await createEvent(t.owner.token, t.org.id);
  return { t, ev };
}

test('T03-29 create ticket type with minimal body: exact keys, defaults, draft event', async () => {
  const { t, ev } = await fresh();
  const r = await api('POST', ttPath(t, ev.id), { token: t.owner.token, body: { name: 'VIP', price_cents: 2500, quantity: 40 } });
  expectStatus(r, 201);
  assert.deepEqual(Object.keys(r.body), ['ticket_type']);
  const x = r.body.ticket_type;
  assert.deepEqual(Object.keys(x).sort(), TT_KEYS);
  assert.match(x.id, /^tt_[0-9a-f]{32}$/);
  assert.equal(x.event_id, ev.id);
  assert.equal(x.name, 'VIP');
  assert.equal(x.price_cents, 2500);
  assert.equal(x.quantity, 40);
  assert.equal(x.max_per_order, 10);
  assert.equal(x.sales_start, null);
  assert.equal(x.sales_end, null);
  assert.equal(x.remaining, 40);
  assert.match(x.created_at, /Z$/);
});

test('T03-30 price_cents bounds and types', async () => {
  const { t, ev } = await fresh();
  for (const v of [0, 100000000]) expectStatus(await addTT(t.owner.token, t, ev.id, { price_cents: v }), 201);
  for (const v of [-1, 100000001, 1.5, '5', null, true, 1e21, undefined]) {
    expectError(await addTT(t.owner.token, t, ev.id, { price_cents: v }), 400, 'validation_error');
  }
});

test('T03-31 quantity bounds and types', async () => {
  const { t, ev } = await fresh();
  for (const v of [1, 1000000]) expectStatus(await addTT(t.owner.token, t, ev.id, { quantity: v }), 201);
  for (const v of [0, 1000001, -1, 1.5, '10', null, undefined]) {
    expectError(await addTT(t.owner.token, t, ev.id, { quantity: v }), 400, 'validation_error');
  }
});

test('T03-32 max_per_order default, bounds and types', async () => {
  const { t, ev } = await fresh();
  assert.equal((await addTT(t.owner.token, t, ev.id, {})).body.ticket_type.max_per_order, 10);
  for (const v of [1, 1000]) {
    const r = await addTT(t.owner.token, t, ev.id, { max_per_order: v });
    expectStatus(r, 201);
    assert.equal(r.body.ticket_type.max_per_order, v);
  }
  for (const v of [0, 1001, 1.5, '5', null]) expectError(await addTT(t.owner.token, t, ev.id, { max_per_order: v }), 400, 'validation_error');
});

test('T03-33 name bounds; duplicate names allowed', async () => {
  const { t, ev } = await fresh();
  for (const v of [undefined, '', '  ']) expectError(await addTT(t.owner.token, t, ev.id, { name: v }), 400, 'validation_error');
  expectError(await addTT(t.owner.token, t, ev.id, { name: 'x'.repeat(201) }), 400, 'validation_error');
  for (const v of ['x', 'y'.repeat(200), 'Billet étudiant 学生 🎟']) {
    const r = await addTT(t.owner.token, t, ev.id, { name: v });
    expectStatus(r, 201);
    assert.equal(r.body.ticket_type.name, v);
  }
  expectStatus(await addTT(t.owner.token, t, ev.id, { name: 'Same' }), 201);
  expectStatus(await addTT(t.owner.token, t, ev.id, { name: 'Same' }), 201);
});

test('T03-34 sales window shapes', async () => {
  const { t, ev } = await fresh();
  const norm = (s: string) => new Date(s).toISOString();
  const ok = async (b: Record<string, unknown>, start: string | null, end: string | null) => {
    const r = await addTT(t.owner.token, t, ev.id, b);
    expectStatus(r, 201);
    assert.equal(r.body.ticket_type.sales_start, start, JSON.stringify(b));
    assert.equal(r.body.ticket_type.sales_end, end, JSON.stringify(b));
  };
  await ok({}, null, null);
  await ok({ sales_start: '2027-01-01T10:00:00Z' }, norm('2027-01-01T10:00:00Z'), null);
  await ok({ sales_end: '2027-02-01T10:00:00Z' }, null, norm('2027-02-01T10:00:00Z'));
  await ok({ sales_start: '2027-01-01T10:00:00Z', sales_end: '2027-02-01T10:00:00Z' }, '2027-01-01T10:00:00.000Z', '2027-02-01T10:00:00.000Z');
  await ok({ sales_start: '2027-01-01T10:00:00+02:00' }, '2027-01-01T08:00:00.000Z', null);
  await ok({ sales_start: '2027-01-01T10:00:00.123Z' }, '2027-01-01T10:00:00.123Z', null);
  await ok({ sales_start: null, sales_end: null }, null, null);
  const bad: Record<string, unknown>[] = [
    { sales_start: '2027-01-01' }, { sales_start: '2027-01-01T10:00:00' }, { sales_start: 'garbage' }, { sales_start: 12345 },
    { sales_end: '2027-01-01' }, { sales_end: 'garbage' }, { sales_end: 12345 },
    { sales_start: '2027-01-01T10:00:00Z', sales_end: '2027-01-01T10:00:00Z' },
    { sales_start: '2027-02-01T10:00:00Z', sales_end: '2027-01-01T10:00:00Z' },
  ];
  for (const b of bad) expectError(await addTT(t.owner.token, t, ev.id, b), 400, 'validation_error');
});

test('T03-35 sales window is not clamped to the event', async () => {
  const { t, ev } = await fresh();
  const r = await addTT(t.owner.token, t, ev.id, { sales_start: '2000-01-01T00:00:00Z', sales_end: '2027-12-31T00:00:00Z' });
  expectStatus(r, 201);
  const d = await detail(t, ev.id);
  assert.equal(d.ticket_types[0].sales_start, '2000-01-01T00:00:00.000Z');
  assert.equal(d.ticket_types[0].sales_end, '2027-12-31T00:00:00.000Z');
});

test('T03-36 create permissions and precedence', async () => {
  const { t, ev } = await fresh();
  const other = await setupTenant();
  const evOther = await createEvent(other.owner.token, other.org.id);
  expectStatus(await addTT(t.staff.token, t, ev.id, {}), 201);
  expectError(await addTT(t.outsider.token, t, ev.id, {}), 404, 'not_found');
  expectError(await addTT(undefined, t, ev.id, {}), 401, 'unauthenticated');
  expectError(await addTT(t.outsider.token, t, ev.id, { price_cents: -1 }), 404, 'not_found');
  expectError(await addTT(t.owner.token, t, evOther.id, {}), 404, 'not_found');
  const c = await createEvent(t.owner.token, t.org.id);
  expectStatus(await api('POST', `/orgs/${t.org.id}/events/${c.id}/cancel`, { token: t.owner.token }), 200);
  expectError(await addTT(t.owner.token, t, c.id, { price_cents: -1 }), 400, 'validation_error');
  expectError(await addTT(t.owner.token, t, c.id, {}), 409, 'event_cancelled');
});

test('T03-37 PATCH ticket type: one field at a time, {}, unknown fields, null clears', async () => {
  const { t, ev } = await fresh();
  const tt = await createTicketType(t.owner.token, t.org.id, ev.id, { sales_start: '2027-01-01T00:00:00Z' });
  let prev = tt;
  const steps: Record<string, unknown>[] = [
    { name: 'Renamed' }, { price_cents: 0 }, { quantity: 20 }, { max_per_order: 3 },
    { sales_end: '2027-03-01T00:00:00Z' },
  ];
  for (const b of steps) {
    const r = await patchTT(t.staff.token, t, ev.id, tt.id, b);
    expectStatus(r, 200);
    assert.deepEqual(Object.keys(r.body), ['ticket_type']);
    const exp: any = { ...prev, ...b };
    if ('quantity' in b) exp.remaining = b.quantity;
    if ('sales_end' in b) exp.sales_end = new Date(b.sales_end as string).toISOString();
    assert.deepEqual(r.body.ticket_type, exp, JSON.stringify(b));
    prev = r.body.ticket_type;
  }
  const noop = await patchTT(t.owner.token, t, ev.id, tt.id, {});
  expectStatus(noop, 200);
  assert.deepEqual(noop.body.ticket_type, prev);
  const ign = await patchTT(t.owner.token, t, ev.id, tt.id, { sold: 7, held: 7, remaining: 99, event_id: 'evt_x', id: 'tt_x', name: 'kept' });
  expectStatus(ign, 200);
  assert.equal(ign.body.ticket_type.id, tt.id);
  assert.equal(ign.body.ticket_type.event_id, ev.id);
  assert.equal(ign.body.ticket_type.remaining, 20);
  assert.equal(ign.body.ticket_type.name, 'kept');
  assert.match(row(tt.id), /\|0\|0$/, 'sold and held untouched');
  const clr = await patchTT(t.owner.token, t, ev.id, tt.id, { sales_start: null });
  expectStatus(clr, 200);
  assert.equal(clr.body.ticket_type.sales_start, null);
  const before = row(tt.id);
  for (const b of [{ name: '' }, { price_cents: -1 }, { quantity: 0 }, { max_per_order: 1001 }, { sales_end: 'garbage' }, { name: 5 }]) {
    expectError(await patchTT(t.owner.token, t, ev.id, tt.id, b), 400, 'validation_error');
  }
  assert.equal(row(tt.id), before);
});

test('T03-38 PATCH merged sales window validation', async () => {
  const { t, ev } = await fresh();
  const tt = await createTicketType(t.owner.token, t.org.id, ev.id, { sales_start: '2027-02-01T00:00:00Z', sales_end: '2027-03-01T00:00:00Z' });
  const before = row(tt.id);
  for (const b of [{ sales_end: '2027-02-01T00:00:00Z' }, { sales_end: '2027-01-01T00:00:00Z' }, { sales_start: '2027-03-01T00:00:00Z' }, { sales_start: '2027-04-01T00:00:00Z' }]) {
    expectError(await patchTT(t.owner.token, t, ev.id, tt.id, b), 400, 'validation_error');
    assert.equal(row(tt.id), before, JSON.stringify(b));
  }
  const ok = await patchTT(t.owner.token, t, ev.id, tt.id, { sales_start: '2027-05-01T00:00:00Z', sales_end: '2027-06-01T00:00:00Z' });
  expectStatus(ok, 200);
  assert.equal(ok.body.ticket_type.sales_start, '2027-05-01T00:00:00.000Z');
  assert.equal(ok.body.ticket_type.sales_end, '2027-06-01T00:00:00.000Z');
});

test('T03-39 quantity cannot drop below sold + held', async () => {
  const { t, ev } = await fresh();
  const tt = await createTicketType(t.owner.token, t.org.id, ev.id, { quantity: 10 });
  psql(`update ticket_types set sold=3, held=2 where id='${tt.id}'`);
  const q = () => Number(psql(`select quantity from ticket_types where id='${tt.id}'`));
  for (const [v, want] of [[6, 200], [5, 200]] as const) {
    const r = await patchTT(t.owner.token, t, ev.id, tt.id, { quantity: v });
    expectStatus(r, want);
    assert.equal(r.body.ticket_type.quantity, v);
    assert.equal(r.body.ticket_type.remaining, v - 5);
  }
  for (const v of [4, 1]) {
    expectError(await patchTT(t.owner.token, t, ev.id, tt.id, { quantity: v }), 409, 'quantity_below_sold');
    assert.equal(q(), 5, `unchanged after ${v}`);
  }
  expectStatus(await patchTT(t.owner.token, t, ev.id, tt.id, { quantity: 10 }), 200);
  expectError(await patchTT(t.owner.token, t, ev.id, tt.id, { quantity: 1000001 }), 400, 'validation_error');
  assert.equal(q(), 10);
});

test('T03-40 ticket type addressed through the wrong event/org is 404', async () => {
  const { t, ev } = await fresh();
  const ev2 = await createEvent(t.owner.token, t.org.id);
  const tt = await createTicketType(t.owner.token, t.org.id, ev.id);
  const other = await setupTenant();
  const evO = await createEvent(other.owner.token, other.org.id);
  const ttO = await createTicketType(other.owner.token, other.org.id, evO.id);
  const before = [row(tt.id), row(ttO.id)];
  const bodies = new Set<string>();
  const cases: [string, string][] = [
    [ttPath(t, ev2.id, tt.id), t.owner.token],
    [`/orgs/${t.org.id}/events/${ev.id}/ticket-types/${ttO.id}`, t.owner.token],
    [`/orgs/${t.org.id}/events/${evO.id}/ticket-types/${ttO.id}`, t.owner.token],
    [ttPath(t, ev.id, 'tt_abc'), t.owner.token],
    [ttPath(t, ev.id, '..%2F'), t.owner.token],
    [ttPath(t, ev.id, 'x'.repeat(300)), t.owner.token],
    [ttPath(t, ev.id, tt.id), t.outsider.token],
  ];
  for (const [path, tok] of cases) {
    const r = await api('PATCH', path, { token: tok, body: { name: 'pwn' } });
    expectError(r, 404, 'not_found');
    bodies.add(r.text);
  }
  assert.equal(bodies.size, 1, 'identical 404 bodies');
  assert.deepEqual([row(tt.id), row(ttO.id)], before);
});

test('T03-41 remaining reflects sold + held everywhere; price change keeps it', async () => {
  const t = await setupTenant();
  const { event, tt } = await publishedEvent(t.owner.token, t.org.id, { quantity: 10 });
  assert.equal(tt.remaining, 10);
  psql(`update ticket_types set sold=3, held=2 where id='${tt.id}'`);
  const patched = await patchTT(t.owner.token, t, event.id, tt.id, { name: 'Renamed' });
  expectStatus(patched, 200);
  assert.equal(patched.body.ticket_type.remaining, 5);
  assert.equal((await detail(t, event.id)).ticket_types[0].remaining, 5);
  const pub = await api('GET', `/events/${event.id}`);
  expectStatus(pub, 200);
  assert.equal(pub.body.ticket_types[0].remaining, 5);
  const price = await patchTT(t.owner.token, t, event.id, tt.id, { price_cents: 4321 });
  expectStatus(price, 200);
  assert.equal(price.body.ticket_type.price_cents, 4321);
  assert.equal(price.body.ticket_type.remaining, 5);
});

test('T03-42 DB CHECK backstops reject direct violations', async () => {
  const { t, ev } = await fresh();
  const tt = await createTicketType(t.owner.token, t.org.id, ev.id, { quantity: 10, sales_start: '2027-01-01T00:00:00Z', sales_end: '2027-02-01T00:00:00Z' });
  const fails = (sql: string, re?: RegExp) => {
    assert.throws(() => psql(sql), (e: any) => (re ? re.test(String(e.stderr ?? e.message)) : true), sql);
  };
  fails(`update ticket_types set quantity=0 where id='${tt.id}'`);
  fails(`update ticket_types set price_cents=-1 where id='${tt.id}'`);
  fails(`update ticket_types set sold=8, held=3 where id='${tt.id}'`, /tt_no_oversell/);
  fails(`update ticket_types set max_per_order=0 where id='${tt.id}'`);
  fails(`update ticket_types set sales_end=sales_start where id='${tt.id}'`, /tt_sales_window/);
  fails(`update events set ends_at=starts_at where id='${ev.id}'`, /events_ends_after_starts/);
  fails(`update events set status='bogus' where id='${ev.id}'`);
  assert.equal(psql(`select quantity from ticket_types where id='${tt.id}'`), '10');
  assert.equal(psql(`select status from events where id='${ev.id}'`), 'draft');
});
