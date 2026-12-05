// Step 05 black-box rows T05-01..21: owner refunds. Every test uses a fresh tenant.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  api, buyTicket, createEvent, createTicketType, expectError, expectStatus, listAll, paidOrder, psql, publishedEvent, publishEvent,
  refund, register, setupTenant, uniq,
} from './helpers.ts';

const line = (ttId: string, quantity = 1) => [{ ticket_type_id: ttId, quantity }];
const REFUND_KEYS = ['amount_cents', 'created_at', 'id', 'order_id', 'ticket_ids'];
const ORDER_KEYS = ['card_last4', 'created_at', 'discount_cents', 'event_id', 'expires_at', 'fees_cents', 'id', 'items', 'paid_at', 'status', 'subtotal_cents', 'tax_cents', 'total_cents', 'user_id']; // + Addendum B fields
const remaining = async (eventId: string, ttId: string): Promise<number> =>
  (await api('GET', `/events/${eventId}`)).body.ticket_types.find((t: any) => t.id === ttId).remaining;
const ledgerRows = (orderId: string) => psql(`select coalesce(string_agg(type||':'||amount_cents, ',' order by seq), '') from ledger where order_id='${orderId}'`);
const refundRows = (orderId: string) => Number(psql(`select count(*) from refunds where order_id='${orderId}'`));
const ticketStatus = (id: string) => psql(`select status from tickets where id='${id}'`);
const orderStatus = (id: string) => psql(`select status from orders where id='${id}'`);
const fakeId = (p: string) => `${p}_${'0'.repeat(32)}`;

async function fixture(tt: Record<string, unknown> = {}, qty = 3) {
  const t = await setupTenant();
  const { event, tt: ticketType } = await publishedEvent(t.owner.token, t.org.id, { price_cents: 1000, quantity: 50, ...tt });
  const buyer = await register({ name: 'Buyer' });
  const paid = await paidOrder(buyer.token, event.id, line(ticketType.id, qty));
  return { t, event, tt: ticketType, buyer, order: paid.order, tickets: paid.tickets as any[], ids: paid.tickets.map((k: any) => k.id as string) };
}
const buyMore = async (f: Awaited<ReturnType<typeof fixture>>, qty = 2) => paidOrder(f.buyer.token, f.event.id, line(f.tt.id, qty));

test('T05-01 owner refunds 1 of 3 tickets: shapes, void, remaining, one ledger row', async () => {
  const f = await fixture();
  const before = await remaining(f.event.id, f.tt.id);
  const r = await refund(f.t.owner.token, f.t.org.id, f.order.id, [f.ids[0]]);
  expectStatus(r, 201);
  assert.deepEqual(Object.keys(r.body).sort(), ['order', 'refund']);
  assert.deepEqual(Object.keys(r.body.refund).sort(), REFUND_KEYS);
  assert.match(r.body.refund.id, /^rf_/);
  assert.equal(r.body.refund.order_id, f.order.id);
  assert.equal(r.body.refund.amount_cents, 1000);
  assert.deepEqual(r.body.refund.ticket_ids, [f.ids[0]]);
  assert.match(r.body.refund.created_at, /Z$/);
  assert.deepEqual(Object.keys(r.body.order).sort(), ORDER_KEYS);
  assert.equal(r.body.order.status, 'partially_refunded');
  assert.equal(ticketStatus(f.ids[0]!), 'void');
  assert.equal(ticketStatus(f.ids[1]!), 'valid');
  assert.equal(await remaining(f.event.id, f.tt.id), before + 1);
  assert.equal(ledgerRows(f.order.id), 'payment:3000,refund:1000');
  const g = await api('GET', `/orders/${f.order.id}`, { token: f.buyer.token });
  assert.deepEqual(g.body.order, r.body.order, 'order in the refund response equals GET /orders/:id');
  assert.equal(g.body.tickets.find((k: any) => k.id === f.ids[0]).status, 'void');
});

test('T05-02 refund the rest in a second call: order refunded, ledger refunded equals total', async () => {
  const f = await fixture();
  expectStatus(await refund(f.t.owner.token, f.t.org.id, f.order.id, [f.ids[0]]), 201);
  const r = await refund(f.t.owner.token, f.t.org.id, f.order.id, [f.ids[1], f.ids[2]]);
  expectStatus(r, 201);
  assert.equal(r.body.refund.amount_cents, 2000);
  assert.equal(r.body.order.status, 'refunded');
  assert.equal(psql(`select sum(amount_cents) from ledger where order_id='${f.order.id}' and type='refund'`), String(f.order.total_cents));
});

test('T05-03 refund all tickets in one call: refunded directly, ticket_ids sorted', async () => {
  const f = await fixture();
  const r = await refund(f.t.owner.token, f.t.org.id, f.order.id, [...f.ids].reverse());
  expectStatus(r, 201);
  assert.equal(r.body.order.status, 'refunded');
  assert.equal(r.body.refund.amount_cents, 3000);
  assert.deepEqual(r.body.refund.ticket_ids, [...f.ids].sort());
  assert.equal(ledgerRows(f.order.id), 'payment:3000,refund:3000');
});

test('T05-04 amount sums snapshot prices across two types, unaffected by a later price PATCH', async () => {
  const t = await setupTenant();
  const event = await createEvent(t.owner.token, t.org.id);
  const A = await createTicketType(t.owner.token, t.org.id, event.id, { name: 'A', price_cents: 500, quantity: 10 });
  const B = await createTicketType(t.owner.token, t.org.id, event.id, { name: 'B', price_cents: 2000, quantity: 10 });
  await publishEvent(t.owner.token, t.org.id, event.id);
  const buyer = await register();
  const paid = await paidOrder(buyer.token, event.id, [{ ticket_type_id: A.id, quantity: 2 }, { ticket_type_id: B.id, quantity: 2 }]);
  expectStatus(await api('PATCH', `/orgs/${t.org.id}/events/${event.id}/ticket-types/${A.id}`, { token: t.owner.token, body: { price_cents: 9999 } }), 200);
  expectStatus(await api('PATCH', `/orgs/${t.org.id}/events/${event.id}/ticket-types/${B.id}`, { token: t.owner.token, body: { price_cents: 1 } }), 200);
  const a = paid.tickets.find((k: any) => k.ticket_type_id === A.id);
  const b = paid.tickets.find((k: any) => k.ticket_type_id === B.id);
  const r = await refund(t.owner.token, t.org.id, paid.order.id, [a.id, b.id]);
  expectStatus(r, 201);
  assert.equal(r.body.refund.amount_cents, 2500);
  assert.equal(r.body.order.status, 'partially_refunded');
});

test('T05-05 refunding only the free-line tickets of a mixed paid order writes a 0-amount ledger row', async () => {
  const t = await setupTenant();
  const event = await createEvent(t.owner.token, t.org.id);
  const paidTT = await createTicketType(t.owner.token, t.org.id, event.id, { name: 'Paid', price_cents: 1000, quantity: 10 });
  const freeTT = await createTicketType(t.owner.token, t.org.id, event.id, { name: 'Free', price_cents: 0, quantity: 10 });
  await publishEvent(t.owner.token, t.org.id, event.id);
  const buyer = await register();
  const paid = await paidOrder(buyer.token, event.id, [{ ticket_type_id: paidTT.id, quantity: 1 }, { ticket_type_id: freeTT.id, quantity: 2 }]);
  const free = paid.tickets.filter((k: any) => k.ticket_type_id === freeTT.id).map((k: any) => k.id);
  const priced = paid.tickets.find((k: any) => k.ticket_type_id === paidTT.id).id;
  const r = await refund(t.owner.token, t.org.id, paid.order.id, free);
  expectStatus(r, 201);
  assert.equal(r.body.refund.amount_cents, 0);
  assert.equal(r.body.order.status, 'partially_refunded');
  assert.equal(ledgerRows(paid.order.id), 'payment:1000,refund:0');
  const r2 = await refund(t.owner.token, t.org.id, paid.order.id, [priced]);
  expectStatus(r2, 201);
  assert.equal(r2.body.order.status, 'refunded');
  assert.equal(ledgerRows(paid.order.id), 'payment:1000,refund:0,refund:1000');
});

test('T05-06 refunding a free order: amount 0, void, remaining up, order refunded, no ledger row', async () => {
  const f = await fixture({ price_cents: 0 }, 2);
  assert.equal(f.order.total_cents, 0);
  const before = await remaining(f.event.id, f.tt.id);
  const r = await refund(f.t.owner.token, f.t.org.id, f.order.id, f.ids);
  expectStatus(r, 201);
  assert.equal(r.body.refund.amount_cents, 0);
  assert.equal(r.body.order.status, 'refunded');
  assert.ok(f.ids.every((id) => ticketStatus(id) === 'void'));
  assert.equal(await remaining(f.event.id, f.tt.id), before + 2);
  assert.equal(ledgerRows(f.order.id), '', 'free order never touches the ledger');
  assert.equal(refundRows(f.order.id), 1);
});

test('T05-07 orders that are not paid or partially_refunded give 409 invalid_order_state', async () => {
  const f = await fixture();
  const force = async (status: string) => {
    const o = await buyMore(f);
    // A forced 'pending' gets a far-future hold so the sweeper never tries to release units it never held.
    psql(`update orders set status='${status}', expires_at = now() + interval '1 day' where id='${o.order.id}'`);
    return o;
  };
  for (const status of ['pending', 'cancelled', 'expired']) {
    const o = await force(status);
    expectError(await refund(f.t.owner.token, f.t.org.id, o.order.id, [o.tickets[0].id]), 409, 'invalid_order_state');
    assert.equal(ticketStatus(o.tickets[0].id), 'valid');
  }
  const done = await buyMore(f);
  expectStatus(await refund(f.t.owner.token, f.t.org.id, done.order.id, done.tickets.map((k: any) => k.id)), 201);
  expectError(await refund(f.t.owner.token, f.t.org.id, done.order.id, [done.tickets[0].id]), 409, 'invalid_order_state');
});

test('T05-08 tickets of another order, another org, unknown or malformed ids: 400, nothing refunded', async () => {
  const f = await fixture();
  const other = await buyMore(f);
  const foreign = await fixture();
  const bad: unknown[][] = [
    [other.tickets[0].id],
    [foreign.ids[0]],
    [fakeId('tkt')],
    ['not-a-ticket-id'],
    [f.ids[0], fakeId('tkt')],
    [f.ids[0], other.tickets[0].id],
  ];
  const messages = new Set<string>();
  for (const ids of bad) {
    const r = await refund(f.t.owner.token, f.t.org.id, f.order.id, ids);
    expectError(r, 400, 'validation_error');
    messages.add(r.body.error.message);
  }
  assert.equal(messages.size, 1, `400 message must not reveal which id was bad: ${[...messages].join(' | ')}`);
  assert.ok(f.ids.every((id) => ticketStatus(id) === 'valid'));
  assert.equal(ledgerRows(f.order.id), 'payment:3000');
  assert.equal(ledgerRows(other.order.id), 'payment:2000');
  assert.equal(ledgerRows(foreign.order.id), 'payment:3000');
});

// A pending order has no tickets of its own, so "Others return 409 invalid_order_state" is only reachable if the
// order state is judged before ticket membership (steps 5-7 gate S1, D64 amended).
test('T05-09 a pending order is 409 invalid_order_state, even with another order\'s ticket', async () => {
  const f = await fixture();
  const pending = await buyTicket(f.buyer.token, f.event.id, line(f.tt.id, 1));
  expectStatus(pending, 201);
  assert.equal(pending.body.order.status, 'pending');
  expectError(await refund(f.t.owner.token, f.t.org.id, pending.body.order.id, [f.ids[0]]), 409, 'invalid_order_state');
});

test('T05-10 ticket_ids matrix: 8 invalid shapes give 400, duplicates are de-duplicated', async () => {
  const f = await fixture();
  const path = `/orgs/${f.t.org.id}/orders/${f.order.id}/refunds`;
  const bodies: unknown[] = [
    {}, { ticket_ids: null }, { ticket_ids: [] }, { ticket_ids: f.ids[0] }, { ticket_ids: [1] }, { ticket_ids: [null] }, { ticket_ids: [''] },
    { ticket_ids: Array.from({ length: 1001 }, (_, i) => `tkt_${String(i).padStart(32, '0')}`) },
  ];
  for (const body of bodies) {
    expectError(await api('POST', path, { token: f.t.owner.token, idem: `k-${uniq()}`, body }), 400, 'validation_error');
  }
  assert.ok(f.ids.every((id) => ticketStatus(id) === 'valid'));
  const dup = await refund(f.t.owner.token, f.t.org.id, f.order.id, [f.ids[0], f.ids[0]]);
  expectStatus(dup, 201);
  assert.equal(dup.body.refund.amount_cents, 1000, 'refunded once');
  assert.deepEqual(dup.body.refund.ticket_ids, [f.ids[0]]);
  assert.equal(ledgerRows(f.order.id), 'payment:3000,refund:1000');
});

test('T05-11 void, void+checked-in and checked-in tickets: already_refunded / already_refunded / ticket_checked_in', async () => {
  const f = await fixture({}, 4);
  expectStatus(await refund(f.t.owner.token, f.t.org.id, f.order.id, [f.ids[0]]), 201);
  psql(`update tickets set status='checked_in', checked_in_at=now() where id in ('${f.ids[1]}','${f.ids[2]}')`);
  expectError(await refund(f.t.owner.token, f.t.org.id, f.order.id, [f.ids[0]]), 409, 'already_refunded');
  expectError(await refund(f.t.owner.token, f.t.org.id, f.order.id, [f.ids[0], f.ids[1]]), 409, 'already_refunded');
  expectError(await refund(f.t.owner.token, f.t.org.id, f.order.id, [f.ids[1]]), 409, 'ticket_checked_in');
  expectError(await refund(f.t.owner.token, f.t.org.id, f.order.id, [f.ids[3], f.ids[2]]), 409, 'ticket_checked_in');
  assert.equal(ticketStatus(f.ids[3]!), 'valid');
  assert.equal(ledgerRows(f.order.id), 'payment:4000,refund:1000');
});

test('T05-12 all-or-nothing: [valid, void] changes nothing', async () => {
  const f = await fixture();
  expectStatus(await refund(f.t.owner.token, f.t.org.id, f.order.id, [f.ids[0]]), 201);
  const snap = () => [orderStatus(f.order.id), ledgerRows(f.order.id), refundRows(f.order.id), psql(`select sold from ticket_types where id='${f.tt.id}'`)].join('/');
  const before = snap();
  const rem = await remaining(f.event.id, f.tt.id);
  expectError(await refund(f.t.owner.token, f.t.org.id, f.order.id, [f.ids[1], f.ids[0]]), 409, 'already_refunded');
  assert.equal(ticketStatus(f.ids[1]!), 'valid');
  assert.equal(snap(), before);
  assert.equal(await remaining(f.event.id, f.tt.id), rem);
});

test('T05-13 access matrix and precedence', async () => {
  const f = await fixture();
  const other = await fixture();
  const own = [f.ids[0]];
  const url = (orgId: string, orderId: string) => `/orgs/${orgId}/orders/${orderId}/refunds`;
  const post = (token: string | undefined, orgId: string, orderId: string, body: unknown) =>
    api('POST', url(orgId, orderId), { token, idem: `k-${uniq()}`, body });
  expectError(await post(f.t.staff.token, f.t.org.id, f.order.id, { ticket_ids: own }), 403, 'forbidden');
  expectError(await post(f.t.outsider.token, f.t.org.id, f.order.id, { ticket_ids: own }), 404, 'not_found');
  expectError(await post(other.t.owner.token, f.t.org.id, f.order.id, { ticket_ids: own }), 404, 'not_found');
  expectError(await post(f.t.owner.token, f.t.org.id, `ord_${'0'.repeat(32)}`, { ticket_ids: own }), 404, 'not_found');
  expectError(await post(f.t.owner.token, f.t.org.id, other.order.id, { ticket_ids: other.ids.slice(0, 1) }), 404, 'not_found');
  expectError(await post(undefined, f.t.org.id, f.order.id, { ticket_ids: own }), 401, 'unauthenticated');
  expectError(await post(f.t.staff.token, f.t.org.id, f.order.id, { ticket_ids: [] }), 403, 'forbidden');
  expectError(await post(f.t.outsider.token, f.t.org.id, f.order.id, { ticket_ids: [] }), 404, 'not_found');
  expectError(await post(f.t.owner.token, f.t.org.id, f.order.id, { ticket_ids: [] }), 400, 'validation_error');
  assert.ok(f.ids.every((id) => ticketStatus(id) === 'valid'));
  assert.equal(ledgerRows(f.order.id), 'payment:3000');
});

test('T05-14 Idempotency-Key: missing, empty, 256 chars are 400 (after 404/403); 255 chars works', async () => {
  const f = await fixture();
  const path = `/orgs/${f.t.org.id}/orders/${f.order.id}/refunds`;
  const body = { ticket_ids: [f.ids[0]] };
  const withKey = (token: string, key: string | undefined) => api('POST', path, { token, body, idem: key });
  expectError(await withKey(f.t.owner.token, undefined), 400, 'validation_error');
  expectError(await withKey(f.t.owner.token, ''), 400, 'validation_error');
  expectError(await withKey(f.t.owner.token, 'k'.repeat(256)), 400, 'validation_error');
  expectError(await withKey(f.t.staff.token, undefined), 403, 'forbidden');
  expectError(await withKey(f.t.outsider.token, ''), 404, 'not_found');
  assert.equal(ticketStatus(f.ids[0]!), 'valid');
  expectStatus(await withKey(f.t.owner.token, 'k'.repeat(255)), 201);
});

test('T05-15 replay: same key and same set (reordered, duplicated) returns the identical body', async () => {
  const f = await fixture();
  const key = `rk-${uniq()}`;
  const r1 = await refund(f.t.owner.token, f.t.org.id, f.order.id, [f.ids[0], f.ids[1]], key);
  expectStatus(r1, 201);
  const r2 = await refund(f.t.owner.token, f.t.org.id, f.order.id, [f.ids[1], f.ids[0], f.ids[1]], key);
  expectStatus(r2, 201);
  assert.equal(r2.text, r1.text, 'byte-identical replay');
  assert.equal(r2.body.refund.id, r1.body.refund.id);
  const r3 = await refund(f.t.owner.token, f.t.org.id, f.order.id, [f.ids[0], f.ids[1]], key);
  assert.equal(r3.text, r1.text);
  assert.equal(ledgerRows(f.order.id), 'payment:3000,refund:2000');
  assert.equal(refundRows(f.order.id), 1);
});

test('T05-16 same key with a different ticket set or a different order: 409 idempotency_conflict', async () => {
  const f = await fixture();
  const o2 = await buyMore(f);
  const key = `rk-${uniq()}`;
  expectStatus(await refund(f.t.owner.token, f.t.org.id, f.order.id, [f.ids[0]], key), 201);
  expectError(await refund(f.t.owner.token, f.t.org.id, f.order.id, [f.ids[1]], key), 409, 'idempotency_conflict');
  expectError(await refund(f.t.owner.token, f.t.org.id, f.order.id, [f.ids[0], f.ids[1]], key), 409, 'idempotency_conflict');
  expectError(await refund(f.t.owner.token, f.t.org.id, o2.order.id, [o2.tickets[0].id], key), 409, 'idempotency_conflict');
  assert.equal(ticketStatus(f.ids[1]!), 'valid');
  assert.equal(ticketStatus(o2.tickets[0].id), 'valid');
});

test('T05-17 a failed refund does not use up its key', async () => {
  const f = await fixture();
  expectStatus(await refund(f.t.owner.token, f.t.org.id, f.order.id, [f.ids[0]]), 201);
  const key = `rk-${uniq()}`;
  expectError(await refund(f.t.owner.token, f.t.org.id, f.order.id, [f.ids[0]], key), 409, 'already_refunded');
  const ok = await refund(f.t.owner.token, f.t.org.id, f.order.id, [f.ids[1]], key);
  expectStatus(ok, 201);
  assert.equal(ok.body.refund.amount_cents, 1000);
});

test('T05-18 refund releases inventory: sold matches non-void tickets', async () => {
  const f = await fixture({ quantity: 10 }, 5);
  const counters = () => psql(`select sold||','||held from ticket_types where id='${f.tt.id}'`);
  const live = () => psql(`select count(*) from tickets where ticket_type_id='${f.tt.id}' and status <> 'void'`);
  assert.equal(counters(), '5,0');
  expectStatus(await refund(f.t.owner.token, f.t.org.id, f.order.id, [f.ids[0], f.ids[1]]), 201);
  assert.equal(counters(), '3,0');
  assert.equal(live(), '3');
  assert.equal(await remaining(f.event.id, f.tt.id), 7);
  expectStatus(await refund(f.t.owner.token, f.t.org.id, f.order.id, f.ids.slice(2)), 201);
  assert.equal(counters(), '0,0');
  assert.equal(await remaining(f.event.id, f.tt.id), 10);
});

test('T05-19 order.refunded outbox: one event per refund, {order, refund}, no ticket code, none when unsubscribed', async () => {
  const f = await fixture();
  const org = f.t.org.id;
  const events = (type = 'order.refunded') => Number(psql(`select count(*) from webhook_events where org_id='${org}' and type='${type}'`));
  expectStatus(await refund(f.t.owner.token, org, f.order.id, [f.ids[0]]), 201);
  assert.equal(events(), 0, 'no webhook subscribed, no event');
  psql(`insert into webhooks(org_id, url, events, secret) values ('${org}', 'http://example.invalid/off', array['order.paid'], 'whsec_a')`);
  expectStatus(await refund(f.t.owner.token, org, f.order.id, [f.ids[1]]), 201);
  assert.equal(events(), 0, 'webhook not subscribed to order.refunded');
  psql(`insert into webhooks(org_id, url, events, secret) values ('${org}', 'http://example.invalid/on', array['order.refunded'], 'whsec_b')`);
  const key = `rk-${uniq()}`;
  const r = await refund(f.t.owner.token, org, f.order.id, [f.ids[2]], key);
  expectStatus(r, 201);
  await refund(f.t.owner.token, org, f.order.id, [f.ids[2]], key); // replay: no second event
  assert.equal(events(), 1);
  const data = JSON.parse(psql(`select data::text from webhook_events where org_id='${org}' and type='order.refunded'`));
  assert.deepEqual(Object.keys(data).sort(), ['order', 'refund']);
  assert.equal(data.refund.id, r.body.refund.id);
  assert.equal(data.order.id, f.order.id);
  assert.equal(data.order.status, 'refunded');
  const raw = JSON.stringify(data);
  assert.ok(!/"code"/.test(raw), 'no ticket code in webhook data');
  for (const k of f.tickets) assert.ok(!raw.includes(k.code), 'ticket code leaked into webhook data');
  assert.equal(psql(`select count(*) from webhook_deliveries d join webhook_events e on e.id=d.event_id where e.org_id='${org}' and e.type='order.refunded'`), '1');
});

test('T05-20 mass assignment: amount_cents, order_id, org_id in the body are ignored', async () => {
  const f = await fixture();
  const other = await fixture();
  const r = await api('POST', `/orgs/${f.t.org.id}/orders/${f.order.id}/refunds`, {
    token: f.t.owner.token, idem: `k-${uniq()}`,
    body: { ticket_ids: [f.ids[0]], amount_cents: 1, order_id: other.order.id, org_id: other.t.org.id, id: 'rf_x', status: 'refunded' },
  });
  expectStatus(r, 201);
  assert.equal(r.body.refund.amount_cents, 1000);
  assert.equal(r.body.refund.order_id, f.order.id);
  assert.equal(r.body.order.status, 'partially_refunded');
  assert.equal(ledgerRows(f.order.id), 'payment:3000,refund:1000');
  assert.equal(ledgerRows(other.order.id), 'payment:3000');
  assert.equal(psql(`select org_id from refunds where id='${r.body.refund.id}'`), f.t.org.id);
});

test('T05-21 staff and the ticket holder cannot refund; the holder sees the refunded ticket as void', async () => {
  const f = await fixture();
  expectError(await refund(f.t.staff.token, f.t.org.id, f.order.id, [f.ids[0]]), 403, 'forbidden');
  expectError(await refund(f.buyer.token, f.t.org.id, f.order.id, [f.ids[0]]), 404, 'not_found');
  assert.equal(ticketStatus(f.ids[0]!), 'valid');
  expectStatus(await refund(f.t.owner.token, f.t.org.id, f.order.id, [f.ids[0]]), 201);
  const mine = await listAll('/me/tickets', f.buyer.token);
  assert.equal(mine.find((k) => k.id === f.ids[0])?.status, 'void');
  assert.equal(mine.find((k) => k.id === f.ids[1])?.status, 'valid');
});
