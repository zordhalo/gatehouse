// Step 05 black-box rows T05-30..40: event cancel cascade. Every test uses a fresh tenant and ends with the invariant check (T05-40).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  api, buyTicket, cancelEvent, createEvent, createTicketType, expectError, expectStatus, ledger, listAll, orgInvariants, payOrder, paidOrder,
  psql, publishedEvent, publishEvent, refund, register, setupTenant,
} from './helpers.ts';

const line = (ttId: string, quantity = 1) => [{ ticket_type_id: ttId, quantity }];
const ids = (ts: any[]) => ts.map((k) => k.id as string);
const orderStatus = (id: string) => psql(`select status from orders where id='${id}'`);
const ticketCounts = (eventId: string) => psql(`select status||'='||count(*) from tickets where event_id='${eventId}' group by status order by status`).split('\n').filter(Boolean).join(',');
const ledgerRows = (orderId: string) => psql(`select coalesce(string_agg(type||':'||amount_cents, ',' order by seq), '') from ledger where order_id='${orderId}'`);
const refundRows = (orderId: string) => psql(`select coalesce(string_agg(amount_cents::text, ',' order by created_at), '') from refunds where order_id='${orderId}'`);
const counters = (ttId: string) => psql(`select sold||','||held from ticket_types where id='${ttId}'`);
const subscribe = (orgId: string, events = "'order.refunded','event.cancelled'") =>
  psql(`insert into webhooks(org_id, url, events, secret) values ('${orgId}', 'http://example.invalid/hook', array[${events}], 'whsec_t')`);
const outbox = (orgId: string, type: string) => Number(psql(`select count(*) from webhook_events where org_id='${orgId}' and type='${type}'`));
const noInvariantViolations = (orgId: string) => assert.deepEqual(orgInvariants(orgId), [], 'check-invariants.sql reports violations for this org');

async function fixture(tt: Record<string, unknown> = {}, ev: Record<string, unknown> = {}) {
  const t = await setupTenant();
  const { event, tt: ticketType } = await publishedEvent(t.owner.token, t.org.id, { price_cents: 1000, quantity: 50, ...tt }, ev);
  const buyer = await register({ name: 'Buyer' });
  return { t, event, tt: ticketType, buyer };
}
type F = Awaited<ReturnType<typeof fixture>>;
const buy = (f: F, qty: number, tt = f.tt) => paidOrder(f.buyer.token, f.event.id, line(tt.id, qty));
const insertImportTicket = (f: F) => {
  const id = psql(`insert into tickets(event_id, ticket_type_id, holder_email, source) values ('${f.event.id}', '${f.tt.id}', 'import@test.example', 'import') returning id`).split('\n')[0]!;
  psql(`update ticket_types set sold = sold + 1 where id='${f.tt.id}'`);
  return id;
};

test('T05-30 cancel with paid orders: fully refunded, partially refunded and untouched', async () => {
  const f = await fixture();
  const A = await buy(f, 3);
  const B = await buy(f, 3);
  const C = await buy(f, 3);
  expectStatus(await refund(f.t.owner.token, f.t.org.id, A.order.id, ids(A.tickets)), 201);
  expectStatus(await refund(f.t.owner.token, f.t.org.id, B.order.id, [B.tickets[0].id]), 201);
  const r = await cancelEvent(f.t.owner.token, f.t.org.id, f.event.id);
  expectStatus(r, 200);
  assert.equal(r.body.event.status, 'cancelled');
  assert.equal(ticketCounts(f.event.id), 'void=9');
  for (const o of [A, B, C]) assert.equal(orderStatus(o.order.id), 'refunded');
  assert.equal(refundRows(A.order.id), '3000', 'already fully refunded: no second refund row');
  assert.equal(ledgerRows(A.order.id), 'payment:3000,refund:3000');
  assert.equal(refundRows(B.order.id), '1000,2000');
  assert.equal(ledgerRows(B.order.id), 'payment:3000,refund:1000,refund:2000');
  assert.equal(refundRows(C.order.id), '3000');
  assert.equal(ledgerRows(C.order.id), 'payment:3000,refund:3000');
  assert.equal(psql(`select string_agg(distinct void_reason, ',') from tickets where order_id='${C.order.id}'`), 'event_cancelled');
  const l = await ledger(f.t.owner.token, f.t.org.id);
  assert.deepEqual(l.body.summary, { gross_cents: 9000, refunded_cents: 9000, net_cents: 0, fees_cents: 0, tax_cents: 0 });
  const g = await api('GET', `/orders/${C.order.id}`, { token: f.buyer.token });
  assert.equal(g.body.order.status, 'refunded');
  assert.ok(g.body.tickets.every((k: any) => k.status === 'void'));
  assert.equal(counters(f.tt.id), '0,0');
  noInvariantViolations(f.t.org.id);
});

test('T05-31 cancel voids a checked-in ticket and refunds its price', async () => {
  const f = await fixture();
  const o = await buy(f, 2);
  psql(`update tickets set status='checked_in', checked_in_at=now() where id='${o.tickets[0].id}'`);
  expectStatus(await cancelEvent(f.t.owner.token, f.t.org.id, f.event.id), 200);
  assert.equal(ticketCounts(f.event.id), 'void=2');
  assert.equal(psql(`select checked_in_at is not null from tickets where id='${o.tickets[0].id}'`), 't', 'check-in time is kept');
  assert.equal(refundRows(o.order.id), '2000');
  assert.equal(ledgerRows(o.order.id), 'payment:2000,refund:2000');
  assert.equal(orderStatus(o.order.id), 'refunded');
  noInvariantViolations(f.t.org.id);
});

test('T05-32 pending orders become cancelled and release their holds', async () => {
  const f = await fixture();
  const b2 = await register();
  const p1 = await buyTicket(f.buyer.token, f.event.id, line(f.tt.id, 2));
  const p2 = await buyTicket(b2.token, f.event.id, line(f.tt.id, 3));
  expectStatus(p1, 201); expectStatus(p2, 201);
  assert.equal(counters(f.tt.id), '0,5');
  expectStatus(await cancelEvent(f.t.owner.token, f.t.org.id, f.event.id), 200);
  for (const p of [p1, p2]) assert.equal(orderStatus(p.body.order.id), 'cancelled');
  assert.equal(counters(f.tt.id), '0,0');
  assert.equal(psql(`select count(*) from orders where event_id='${f.event.id}' and status='pending'`), '0');
  assert.equal(psql(`select count(*) from ledger where order_id in ('${p1.body.order.id}','${p2.body.order.id}')`), '0');
  noInvariantViolations(f.t.org.id);
});

test('T05-33 waitlist is cleared and nobody is promoted', async () => {
  const f = await fixture({ quantity: 2 });
  await buy(f, 2);
  const w1 = await register(); const w2 = await register();
  for (const w of [w1, w2]) psql(`insert into waitlist_entries(ticket_type_id, user_id) values ('${f.tt.id}', '${w.user.id}')`);
  const ordersBefore = psql(`select count(*) from orders where event_id='${f.event.id}'`);
  expectStatus(await cancelEvent(f.t.owner.token, f.t.org.id, f.event.id), 200);
  assert.equal(psql(`select count(*) from waitlist_entries where ticket_type_id='${f.tt.id}'`), '0');
  assert.equal(psql(`select count(*) from orders where event_id='${f.event.id}'`), ordersBefore, 'no promotion orders');
  for (const w of [w1, w2]) assert.equal((await api('GET', '/me/orders', { token: w.token })).body.items.length, 0);
  noInvariantViolations(f.t.org.id);
});

test('T05-34 outbox: one event.cancelled and one order.refunded per refunded priced order only', async () => {
  const f = await fixture();
  const free = await createTicketType(f.t.owner.token, f.t.org.id, f.event.id, { name: 'Free', price_cents: 0, quantity: 10 });
  subscribe(f.t.org.id);
  const p1 = await buy(f, 2);
  const p2 = await buy(f, 1);
  await buy(f, 2, free); // free paid order
  const pending = await buyTicket(f.buyer.token, f.event.id, line(f.tt.id, 1));
  expectStatus(pending, 201);
  insertImportTicket(f); // no order at all
  expectStatus(await cancelEvent(f.t.owner.token, f.t.org.id, f.event.id), 200);
  assert.equal(outbox(f.t.org.id, 'order.refunded'), 2);
  assert.equal(outbox(f.t.org.id, 'event.cancelled'), 1);
  const refunded = psql(`select string_agg(data->'order'->>'id', ',' order by data->'order'->>'id') from webhook_events where org_id='${f.t.org.id}' and type='order.refunded'`);
  assert.equal(refunded, [p1.order.id, p2.order.id].sort().join(','));
  const raw = psql(`select string_agg(data::text, ' ') from webhook_events where org_id='${f.t.org.id}'`);
  assert.ok(!/"code"/.test(raw));
  for (const k of [...p1.tickets, ...p2.tickets]) assert.ok(!raw.includes(k.code), 'ticket code leaked into webhook data');
  noInvariantViolations(f.t.org.id);
});

test('T05-35 cancelling a draft event and an event that already started both work', async () => {
  const t = await setupTenant();
  const draft = await createEvent(t.owner.token, t.org.id);
  const r1 = await cancelEvent(t.owner.token, t.org.id, draft.id);
  expectStatus(r1, 200);
  assert.equal(r1.body.event.status, 'cancelled');
  const f = await fixture();
  const o = await buy(f, 1);
  psql(`update events set starts_at = now() - interval '2 hours', ends_at = now() - interval '1 hour' where id='${f.event.id}'`);
  const r2 = await cancelEvent(f.t.owner.token, f.t.org.id, f.event.id);
  expectStatus(r2, 200);
  assert.equal(orderStatus(o.order.id), 'refunded');
  noInvariantViolations(f.t.org.id);
});

test('T05-36 cancel twice, staff, non-member: 409 event_cancelled, 403, 404, and 403 outranks 409', async () => {
  const f = await fixture();
  expectError(await cancelEvent(f.t.staff.token, f.t.org.id, f.event.id), 403, 'forbidden');
  expectError(await cancelEvent(f.t.outsider.token, f.t.org.id, f.event.id), 404, 'not_found');
  expectError(await cancelEvent(undefined, f.t.org.id, f.event.id), 401, 'unauthenticated');
  expectStatus(await cancelEvent(f.t.owner.token, f.t.org.id, f.event.id), 200);
  expectError(await cancelEvent(f.t.owner.token, f.t.org.id, f.event.id), 409, 'event_cancelled');
  expectError(await cancelEvent(f.t.staff.token, f.t.org.id, f.event.id), 403, 'forbidden');
  expectError(await cancelEvent(f.t.outsider.token, f.t.org.id, f.event.id), 404, 'not_found');
  noInvariantViolations(f.t.org.id);
});

test('T05-37 after cancel: hidden publicly, no new orders, old pending order unpayable, refunds and edits rejected', async () => {
  const f = await fixture();
  const paid = await buy(f, 1);
  const pending = await buyTicket(f.buyer.token, f.event.id, line(f.tt.id, 1));
  expectStatus(pending, 201);
  expectStatus(await cancelEvent(f.t.owner.token, f.t.org.id, f.event.id), 200);
  expectError(await api('GET', `/events/${f.event.id}`), 404, 'not_found');
  const listed = await listAll(`/events?org=${encodeURIComponent(f.t.org.slug)}`);
  assert.ok(!listed.some((e) => e.id === f.event.id), 'cancelled event is not in the public list');
  expectError(await buyTicket(f.buyer.token, f.event.id, line(f.tt.id, 1)), 404, 'not_found');
  expectError(await payOrder(f.buyer.token, pending.body.order.id), 409, 'invalid_order_state');
  expectError(await refund(f.t.owner.token, f.t.org.id, paid.order.id, [paid.tickets[0].id]), 409, 'invalid_order_state');
  expectError(await api('PATCH', `/orgs/${f.t.org.id}/events/${f.event.id}/ticket-types/${f.tt.id}`, { token: f.t.owner.token, body: { name: 'Renamed' } }), 409, 'event_cancelled');
  noInvariantViolations(f.t.org.id);
});

test('T05-38 free orders and import-style tickets: void, no refund, no ledger; free order becomes refunded', async () => {
  const f = await fixture({ price_cents: 0 });
  const o = await buy(f, 2);
  assert.equal(o.order.total_cents, 0);
  const importId = insertImportTicket(f);
  expectStatus(await cancelEvent(f.t.owner.token, f.t.org.id, f.event.id), 200);
  assert.equal(orderStatus(o.order.id), 'refunded');
  assert.equal(ticketCounts(f.event.id), 'void=3');
  assert.equal(psql(`select void_reason from tickets where id='${importId}'`), 'event_cancelled');
  assert.equal(psql(`select count(*) from refunds where org_id='${f.t.org.id}'`), '0');
  assert.equal(psql(`select count(*) from ledger where org_id='${f.t.org.id}'`), '0');
  assert.equal(counters(f.tt.id), '0,0');
  noInvariantViolations(f.t.org.id);
});

test('T05-39 partially refunded order whose remaining tickets are free: void, refunded, no 0-amount ledger row, no extra webhook', async () => {
  const t = await setupTenant();
  const event = await createEvent(t.owner.token, t.org.id);
  const priced = await createTicketType(t.owner.token, t.org.id, event.id, { name: 'Paid', price_cents: 1000, quantity: 10 });
  const free = await createTicketType(t.owner.token, t.org.id, event.id, { name: 'Free', price_cents: 0, quantity: 10 });
  await publishEvent(t.owner.token, t.org.id, event.id);
  subscribe(t.org.id, "'order.refunded'");
  const buyer = await register();
  const o = await paidOrder(buyer.token, event.id, [{ ticket_type_id: priced.id, quantity: 1 }, { ticket_type_id: free.id, quantity: 2 }]);
  const pricedTicket = o.tickets.find((k: any) => k.ticket_type_id === priced.id);
  expectStatus(await refund(t.owner.token, t.org.id, o.order.id, [pricedTicket.id]), 201);
  assert.equal(orderStatus(o.order.id), 'partially_refunded');
  assert.equal(outbox(t.org.id, 'order.refunded'), 1);
  expectStatus(await cancelEvent(t.owner.token, t.org.id, event.id), 200);
  assert.equal(orderStatus(o.order.id), 'refunded');
  assert.equal(ticketCounts(event.id), 'void=3');
  assert.equal(ledgerRows(o.order.id), 'payment:1000,refund:1000', 'no 0-amount ledger row');
  assert.equal(refundRows(o.order.id), '1000', 'no new refund row for free tickets');
  assert.equal(outbox(t.org.id, 'order.refunded'), 1, 'no order.refunded for a 0-amount cancel');
  noInvariantViolations(t.org.id);
});

test('T05-40 check-invariants stays clean after a mixed cancel', async () => {
  const f = await fixture();
  await buy(f, 3);
  const o = await buy(f, 2);
  expectStatus(await refund(f.t.owner.token, f.t.org.id, o.order.id, [o.tickets[1].id]), 201);
  await buyTicket(f.buyer.token, f.event.id, line(f.tt.id, 2));
  expectStatus(await cancelEvent(f.t.owner.token, f.t.org.id, f.event.id), 200);
  noInvariantViolations(f.t.org.id);
});
