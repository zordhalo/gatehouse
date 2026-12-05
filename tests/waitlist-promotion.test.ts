// Step 06 rows T06-17, 19..27, 29..32, 43: promotion rules over HTTP. Fresh tenant per test. All releases here are synchronous
// (cancel, refund, PATCH) so no waiting is needed; hold-expiry chains live in tests/slow/waitlist-chain.test.ts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  api, buyTicket, cancelEvent, expectError, expectStatus, HOLD_SECONDS, listAll, orgInvariants, payOrder, psql, publishedEvent, register,
  setupTenant,
} from './helpers.ts';
import {
  cancelOrderHttp, counters, joinMany, ledgerRows, line, me, myOrders, outbox, patchTt, pendingOf, posOf, positions, refundTickets, remaining,
  soldOutTt, startEventInPast, subscribe, unitsOf, users, waitlistRows,
} from './waitlist-helpers.ts';

const clean = (orgId: string) => assert.deepEqual(orgInvariants(orgId), [], 'check-invariants.sql reports violations for this org');
const promotedOrder = async (u: { token: string }) => {
  const p = await pendingOf(u.token);
  assert.equal(p.length, 1, `expected exactly one pending order, got ${p.length}`);
  return p[0];
};

test('T06-17 buyer cancels a pending order: head of line gets a pending 1-ticket order, others shift, remaining stays 0', async () => {
  const f = await soldOutTt(2);
  const [a, b, c] = await joinMany(f.event.id, f.tt.id, 3);
  expectStatus(await cancelOrderHttp(f.buyers[0]!.token, f.orders[0].id), 200);
  const o = await promotedOrder(a!);
  assert.equal(o.status, 'pending');
  assert.equal(unitsOf(o), 1);
  assert.equal(o.items[0].ticket_type_id, f.tt.id);
  const exp = Date.parse(o.expires_at);
  assert.ok(Math.abs(exp - (Date.now() + HOLD_SECONDS * 1000)) < 8_000, `expires_at ${o.expires_at} not ~ now + ${HOLD_SECONDS}s`);
  assert.equal(await posOf(a!, f.event.id, f.tt.id), null);
  assert.deepEqual(await positions([b!, c!], f.event.id, f.tt.id), [1, 2]);
  assert.equal(await remaining(f.event.id, f.tt.id), 0);
  assert.equal(counters(f.tt.id), '0,2');
  clean(f.t.org.id);
});

test('T06-19 owner refunds a ticket: first in line is promoted', async () => {
  const f = await soldOutTt(2, { mode: 'paid' });
  const [a, b] = await joinMany(f.event.id, f.tt.id, 2);
  expectStatus(await refundTickets(f.t.owner.token, f.t.org.id, f.orders[0].id, [f.tickets[0]![0].id]), 201);
  assert.equal((await promotedOrder(a!)).status, 'pending');
  assert.equal(await posOf(a!, f.event.id, f.tt.id), null);
  assert.equal(await posOf(b!, f.event.id, f.tt.id), 1);
  assert.equal(await remaining(f.event.id, f.tt.id), 0);
  clean(f.t.org.id);
});

test('T06-20 quantity PATCH +3 with 5 waiting: exactly 3 promoted in order, 2 left at positions 1,2', async () => {
  const f = await soldOutTt(5);
  const ws = await joinMany(f.event.id, f.tt.id, 5);
  expectStatus(await patchTt(f.t.owner.token, f.t.org.id, f.event.id, f.tt.id, { quantity: 8 }), 200);
  for (const u of ws.slice(0, 3)) assert.equal((await promotedOrder(u)).status, 'pending');
  assert.deepEqual(await positions(ws, f.event.id, f.tt.id), [null, null, null, 1, 2]);
  for (const u of ws.slice(3)) assert.equal((await pendingOf(u.token)).length, 0);
  assert.equal(await remaining(f.event.id, f.tt.id), 0);
  assert.equal(counters(f.tt.id), '0,8');
  clean(f.t.org.id);
});

test('T06-21 cancelling an order of qty 3 with 5 waiting: 3 distinct users promoted FIFO, one 1-ticket order each', async () => {
  const t = await setupTenant();
  const { event, tt } = await publishedEvent(t.owner.token, t.org.id, { quantity: 3, price_cents: 500 });
  const buyer = await register();
  const big = await buyTicket(buyer.token, event.id, line(tt.id, 3));
  expectStatus(big, 201);
  const ws = await joinMany(event.id, tt.id, 5);
  expectStatus(await cancelOrderHttp(buyer.token, big.body.order.id), 200);
  const ids = new Set<string>();
  for (const u of ws.slice(0, 3)) {
    const o = await promotedOrder(u);
    assert.equal(unitsOf(o), 1);
    ids.add(o.id);
  }
  assert.equal(ids.size, 3);
  assert.deepEqual(await positions(ws, event.id, tt.id), [null, null, null, 1, 2]);
  assert.equal(await remaining(event.id, tt.id), 0);
  clean(t.org.id);
});

test('T06-22 releasing 3 units with 1 waiting: 1 promoted, remaining 2, a public buyer can buy 2', async () => {
  const t = await setupTenant();
  const { event, tt } = await publishedEvent(t.owner.token, t.org.id, { quantity: 3, price_cents: 500 });
  const buyer = await register();
  const big = await buyTicket(buyer.token, event.id, line(tt.id, 3));
  expectStatus(big, 201);
  const [a] = await joinMany(event.id, tt.id, 1);
  expectStatus(await cancelOrderHttp(buyer.token, big.body.order.id), 200);
  assert.equal((await promotedOrder(a!)).status, 'pending');
  assert.equal(await remaining(event.id, tt.id), 2);
  const pub = await register();
  expectStatus(await buyTicket(pub.token, event.id, line(tt.id, 2)), 201);
  assert.equal(await remaining(event.id, tt.id), 0);
  clean(t.org.id);
});

test('T06-23 free type: promoted order is paid with a ticket, no ledger row, no pending order', async () => {
  const f = await soldOutTt(2, { price_cents: 0 });
  const [a, b] = await joinMany(f.event.id, f.tt.id, 2);
  expectStatus(await patchTt(f.t.owner.token, f.t.org.id, f.event.id, f.tt.id, { quantity: 3 }), 200);
  const orders = await myOrders(a!.token);
  assert.equal(orders.length, 1);
  assert.equal(orders[0].status, 'paid');
  assert.equal(unitsOf(orders[0]), 1);
  assert.equal((await pendingOf(a!.token)).length, 0);
  const tickets = await listAll('/me/tickets', a!.token);
  assert.equal(tickets.length, 1);
  assert.equal(tickets[0].status, 'valid');
  assert.equal(ledgerRows(f.t.org.id), 0, 'free promotion writes no ledger row');
  assert.equal(await posOf(a!, f.event.id, f.tt.id), null);
  assert.equal(await posOf(b!, f.event.id, f.tt.id), 1);
  assert.equal(await remaining(f.event.id, f.tt.id), 0);
  clean(f.t.org.id);
});

test('T06-24 paying a promoted order with the good card works and writes one payment ledger row', async () => {
  const f = await soldOutTt(1);
  const [a] = await joinMany(f.event.id, f.tt.id, 1);
  expectStatus(await cancelOrderHttp(f.buyers[0]!.token, f.orders[0].id), 200);
  const o = await promotedOrder(a!);
  assert.equal(ledgerRows(f.t.org.id), 0);
  const p = await payOrder(a!.token, o.id);
  expectStatus(p, 200);
  assert.equal(p.body.order.status, 'paid');
  assert.equal(p.body.tickets.length, 1);
  assert.equal(psql(`select count(*) from ledger where order_id='${o.id}' and type='payment'`), '1');
  assert.equal(counters(f.tt.id), '1,0');
  clean(f.t.org.id);
});

test('T06-25 promoted user cancels: next in line is promoted (chain)', async () => {
  const f = await soldOutTt(1);
  const [a, b, c] = await joinMany(f.event.id, f.tt.id, 3);
  expectStatus(await cancelOrderHttp(f.buyers[0]!.token, f.orders[0].id), 200);
  expectStatus(await cancelOrderHttp(a!.token, (await promotedOrder(a!)).id), 200);
  assert.equal((await promotedOrder(b!)).status, 'pending');
  assert.equal(await posOf(c!, f.event.id, f.tt.id), 1);
  expectStatus(await cancelOrderHttp(b!.token, (await promotedOrder(b!)).id), 200);
  assert.equal((await promotedOrder(c!)).status, 'pending');
  assert.equal(waitlistRows(f.tt.id), 0);
  assert.equal(counters(f.tt.id), '0,1');
  clean(f.t.org.id);
});

test('T06-26 promoted order is in /me/orders (pending, 1 item), has no idempotency key and no idempotency_keys row', async () => {
  const f = await soldOutTt(1);
  const [a] = await joinMany(f.event.id, f.tt.id, 1);
  expectStatus(await cancelOrderHttp(f.buyers[0]!.token, f.orders[0].id), 200);
  const list = await myOrders(a!.token);
  assert.equal(list.length, 1);
  assert.equal(list[0].status, 'pending');
  assert.equal(list[0].items.length, 1);
  assert.equal(list[0].user_id, a!.user.id);
  const one = await api('GET', `/orders/${list[0].id}`, { token: a!.token });
  expectStatus(one, 200);
  assert.equal(one.body.order.status, 'pending');
  assert.equal(psql(`select coalesce(idempotency_key, 'NULL') from orders where id='${list[0].id}'`), 'NULL');
  assert.equal(psql(`select count(*) from idempotency_keys where user_id='${a!.user.id}'`), '0');
  assert.ok(!('source' in list[0]), 'source is not exposed');
});

test('T06-27 public buyer after a release while waiters exist: 409 sold_out, waiter got the unit', async () => {
  const f = await soldOutTt(1);
  const [a] = await joinMany(f.event.id, f.tt.id, 1);
  expectStatus(await cancelOrderHttp(f.buyers[0]!.token, f.orders[0].id), 200);
  const pub = await register();
  expectError(await buyTicket(pub.token, f.event.id, line(f.tt.id)), 409, 'sold_out');
  assert.equal(await remaining(f.event.id, f.tt.id), 0);
  assert.equal((await promotedOrder(a!)).status, 'pending');
  assert.equal((await pendingOf(pub.token)).length, 0);
});

test('T06-29 last waiter promoted then cancels: the unit returns to public sale', async () => {
  const f = await soldOutTt(1);
  const [a] = await joinMany(f.event.id, f.tt.id, 1);
  expectStatus(await cancelOrderHttp(f.buyers[0]!.token, f.orders[0].id), 200);
  expectStatus(await cancelOrderHttp(a!.token, (await promotedOrder(a!)).id), 200);
  assert.equal(await remaining(f.event.id, f.tt.id), 1);
  const pub = await register();
  expectStatus(await buyTicket(pub.token, f.event.id, line(f.tt.id)), 201);
  clean(f.t.org.id);
});

test('T06-30 event cancel with waiters: lists cleared, nobody promoted', async () => {
  const f = await soldOutTt(2);
  const ws = await joinMany(f.event.id, f.tt.id, 3);
  expectStatus(await cancelEvent(f.t.owner.token, f.t.org.id, f.event.id), 200);
  for (const u of ws) {
    expectError(await me(u.token, f.event.id, f.tt.id), 404, 'not_found');
    assert.equal((await myOrders(u.token)).length, 0, 'no promoted order');
  }
  assert.equal(waitlistRows(f.tt.id), 0);
  assert.equal(psql(`select count(*) from orders where org_id='${f.t.org.id}' and source='waitlist'`), '0');
  clean(f.t.org.id);
});

test('T06-31 event already started: a cancelled pending order promotes nobody, entries stay', async () => {
  const f = await soldOutTt(1);
  const ws = await joinMany(f.event.id, f.tt.id, 2);
  startEventInPast(f.event.id);
  const c = await cancelOrderHttp(f.buyers[0]!.token, f.orders[0].id);
  assert.ok(c.status === 200 || c.status === 409, `cancel after start: ${c.status}`);
  assert.equal(psql(`select count(*) from orders where org_id='${f.t.org.id}' and source='waitlist'`), '0');
  assert.equal(waitlistRows(f.tt.id), 2);
  for (const u of ws) assert.equal((await myOrders(u.token)).length, 0);
  // me still answers after the event started
  assert.equal(await posOf(ws[0]!, f.event.id, f.tt.id), 1);
});

test('T06-32 sales window closed at release time: no promotion; reopening via ticket-type PATCH promotes', async () => {
  const f = await soldOutTt(1);
  const [a, b] = await joinMany(f.event.id, f.tt.id, 2);
  psql(`update ticket_types set sales_end = now() - interval '1 minute' where id='${f.tt.id}'`);
  expectStatus(await cancelOrderHttp(f.buyers[0]!.token, f.orders[0].id), 200);
  assert.equal(psql(`select count(*) from orders where org_id='${f.t.org.id}' and source='waitlist'`), '0');
  assert.deepEqual(await positions([a!, b!], f.event.id, f.tt.id), [1, 2]);
  const reopen = await patchTt(f.t.owner.token, f.t.org.id, f.event.id, f.tt.id, { sales_end: new Date(Date.now() + 3_600_000).toISOString() });
  expectStatus(reopen, 200);
  assert.equal((await promotedOrder(a!)).status, 'pending');
  assert.equal(await posOf(b!, f.event.id, f.tt.id), 1);
  assert.equal(await remaining(f.event.id, f.tt.id), 0);
  clean(f.t.org.id);
});

test('T06-43 waitlist.promoted outbox: one per promotion, {order, ticket_type_id}, no codes; free promotion also emits order.paid', async () => {
  const f = await soldOutTt(2);
  subscribe(f.t.org.id, ['waitlist.promoted', 'order.paid']);
  const ws = await joinMany(f.event.id, f.tt.id, 3);
  expectStatus(await cancelOrderHttp(f.buyers[0]!.token, f.orders[0].id), 200);
  assert.equal(outbox(f.t.org.id, 'waitlist.promoted'), 1);
  expectStatus(await cancelOrderHttp(f.buyers[1]!.token, f.orders[1].id), 200);
  assert.equal(outbox(f.t.org.id, 'waitlist.promoted'), 2);
  assert.equal(outbox(f.t.org.id, 'order.paid'), 0, 'priced promotions are pending, not paid');
  const rows = psql(`select data::text from webhook_events where org_id='${f.t.org.id}' and type='waitlist.promoted' order by created_at`).split('\n');
  const first = await promotedOrder(ws[0]!);
  assert.ok(rows[0]!.includes(first.id), 'payload carries the promoted order');
  assert.ok(rows.every((r) => r.includes(f.tt.id)), 'payload carries ticket_type_id');
  assert.ok(rows.every((r) => !/"code"/.test(r)), 'no ticket codes in the payload');
  assert.equal(psql(`select count(*) from webhook_deliveries d join webhook_events e on e.id=d.event_id where e.org_id='${f.t.org.id}' and e.type='waitlist.promoted'`), '2');

  const g = await soldOutTt(1, { price_cents: 0 });
  subscribe(g.t.org.id, ['waitlist.promoted', 'order.paid']);
  await joinMany(g.event.id, g.tt.id, 1);
  expectStatus(await patchTt(g.t.owner.token, g.t.org.id, g.event.id, g.tt.id, { quantity: 2 }), 200);
  assert.equal(outbox(g.t.org.id, 'waitlist.promoted'), 1);
  assert.equal(outbox(g.t.org.id, 'order.paid'), 1, 'free promotion emits order.paid too');

  const quiet = await soldOutTt(1);
  await joinMany(quiet.event.id, quiet.tt.id, 1);
  expectStatus(await cancelOrderHttp(quiet.buyers[0]!.token, quiet.orders[0].id), 200);
  assert.equal(outbox(quiet.t.org.id, 'waitlist.promoted'), 0, 'no subscriber, no event');
});
