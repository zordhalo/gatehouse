// Step 05 concurrency rows T05-41..45: refund races. Fresh tenant per test, <=100 parallel requests.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  api, expectStatus, fanOut, histogram, orgInvariants, paidOrder, psql, publishedEvent, refund, register, setupTenant, uniq, type Res,
} from '../helpers.ts';

const line = (ttId: string, quantity = 1) => [{ ticket_type_id: ttId, quantity }];
const settled = (xs: PromiseSettledResult<Res>[]): Res[] => xs.map((x) => { assert.equal(x.status, 'fulfilled', 'request rejected'); return (x as PromiseFulfilledResult<Res>).value; });
const noServerError = (rs: Res[]) => rs.forEach((r) => assert.ok(r.status < 500, `5xx: ${r.status} ${r.text.slice(0, 200)}`));
const ledgerRows = (orderId: string) => psql(`select coalesce(string_agg(type||':'||amount_cents, ',' order by seq), '') from ledger where order_id='${orderId}'`);
const clean = (orgId: string) => assert.deepEqual(orgInvariants(orgId), [], 'check-invariants.sql reports violations for this org');

async function fixture(qty: number, price = 1000) {
  const t = await setupTenant();
  const { event, tt } = await publishedEvent(t.owner.token, t.org.id, { price_cents: price, quantity: 200, max_per_order: 50 });
  const buyer = await register();
  const paid = await paidOrder(buyer.token, event.id, line(tt.id, qty));
  return { t, event, tt, buyer, order: paid.order, ids: paid.tickets.map((k: any) => k.id as string) };
}

test('T05-41 same ticket, 20 refunds with different keys on a 3-ticket order: exactly one wins', async () => {
  const f = await fixture(3);
  const rs = settled(await fanOut(20, () => refund(f.t.owner.token, f.t.org.id, f.order.id, [f.ids[0]])));
  noServerError(rs);
  assert.deepEqual(histogram(rs), { '201': 1, '409:already_refunded': 19 });
  assert.equal(ledgerRows(f.order.id), 'payment:3000,refund:1000');
  assert.equal(psql(`select count(*) from refunds where order_id='${f.order.id}'`), '1');
  assert.equal(psql(`select status from tickets where id='${f.ids[0]}'`), 'void');
  assert.equal(psql(`select sold from ticket_types where id='${f.tt.id}'`), '2');
  clean(f.t.org.id);
});

test('T05-41b same ticket on a 1-ticket order: one 201, losers get already_refunded or invalid_order_state', async () => {
  const f = await fixture(1);
  const rs = settled(await fanOut(20, () => refund(f.t.owner.token, f.t.org.id, f.order.id, [f.ids[0]])));
  noServerError(rs);
  const h = histogram(rs);
  assert.equal(h['201'], 1, JSON.stringify(h));
  assert.equal((h['409:already_refunded'] ?? 0) + (h['409:invalid_order_state'] ?? 0), 19, JSON.stringify(h));
  assert.equal(ledgerRows(f.order.id), 'payment:1000,refund:1000');
  clean(f.t.org.id);
});

test('T05-42 same key and body, 20 in parallel: one refund id, identical bodies, one ledger entry', async () => {
  const f = await fixture(3);
  const key = `rk-${uniq()}`;
  const rs = settled(await fanOut(20, (i) => refund(f.t.owner.token, f.t.org.id, f.order.id, i % 2 ? [f.ids[0], f.ids[1]] : [f.ids[1], f.ids[0], f.ids[0]], key)));
  noServerError(rs);
  assert.deepEqual(histogram(rs), { '201': 20 });
  assert.equal(new Set(rs.map((r) => r.body.refund.id)).size, 1);
  assert.equal(new Set(rs.map((r) => r.text)).size, 1, 'byte-identical bodies');
  assert.equal(ledgerRows(f.order.id), 'payment:3000,refund:2000');
  assert.equal(psql(`select count(*) from refunds where order_id='${f.order.id}'`), '1');
  clean(f.t.org.id);
});

test('T05-43 10 different tickets of one order, 10 in parallel: all succeed, no deadlock', async () => {
  const f = await fixture(10);
  const t0 = Date.now();
  const rs = settled(await fanOut(10, (i) => refund(f.t.owner.token, f.t.org.id, f.order.id, [f.ids[i]])));
  assert.ok(Date.now() - t0 < 10_000, 'took over 10 s');
  noServerError(rs);
  assert.deepEqual(histogram(rs), { '201': 10 });
  assert.equal(psql(`select status from orders where id='${f.order.id}'`), 'refunded');
  assert.equal(psql(`select count(*)||','||sum(amount_cents) from ledger where order_id='${f.order.id}' and type='refund'`), '10,10000');
  assert.equal(psql(`select count(*) from tickets where order_id='${f.order.id}' and status='void'`), '10');
  const g = await api('GET', `/orders/${f.order.id}`, { token: f.buyer.token });
  expectStatus(g, 200);
  assert.equal(g.body.order.status, 'refunded');
  clean(f.t.org.id);
});

// Needs the check-in route from step 07.
test.skip('T05-44 refund vs check-in on the same ticket (enabled in step 07)', () => {});

test('T05-45 refunds on 30 different orders of one ticket type: no deadlock, sold matches non-void tickets', async () => {
  const t = await setupTenant();
  const { event, tt } = await publishedEvent(t.owner.token, t.org.id, { price_cents: 500, quantity: 100 });
  const buyers = settled(await fanOut(30, () => register().then((a) => ({ status: 201, body: a, text: '', headers: new Headers() }) as Res))).map((r) => r.body as Awaited<ReturnType<typeof register>>);
  const orders = await Promise.all(buyers.map((b) => paidOrder(b.token, event.id, line(tt.id, 2))));
  const t0 = Date.now();
  const rs = settled(await fanOut(30, (i) => refund(t.owner.token, t.org.id, orders[i]!.order.id, [orders[i]!.tickets[0].id])));
  assert.ok(Date.now() - t0 < 10_000, 'took over 10 s');
  noServerError(rs);
  assert.deepEqual(histogram(rs), { '201': 30 });
  assert.equal(psql(`select sold||','||held from ticket_types where id='${tt.id}'`), '30,0');
  assert.equal(psql(`select count(*) from tickets where ticket_type_id='${tt.id}' and status <> 'void'`), '30');
  assert.equal(psql(`select count(*)||','||sum(amount_cents) from ledger where org_id='${t.org.id}' and type='refund'`), '30,15000');
  clean(t.org.id);
});
