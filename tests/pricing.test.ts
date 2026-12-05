// Addendum B section 2: fees and tax, per-ticket pricing, refund and cancel amounts, ledger fees/tax. Fresh tenant per test.
// IDs follow docs/research/addendum-02/05-spec-lawyer.md section 4 (F = fee and tax vectors, R = refunds and ledger).
// Fields do not exist until Addendum B lands: failures here before then are expected.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  addMember, api, cancelEvent, createEvent, expectError, expectStatus, fanOut, ledger, listAll, payOrder, psql, refund, register, setupTenant,
  uniq, type Actor,
} from './helpers.ts';
import { mkMember, mkTeam } from './teams-visibility-helpers.ts';
import { checkIn, HEADER, importCsv, makeCsv } from './checkin-helpers.ts';
import {
  addTt, amounts, assertIdentity, buyAndPay, cancelOrderHttp, createEventRaw, createTicketTypeRaw, fixture, getOrder, ledgerOf, line, mkPromo,
  orderWithPromo, patchEvent, patchTicketType, pricedEvent, sum, ticketSums,
} from './addendum-b-helpers.ts';

/** New priced event on an existing tenant, one order of `qty`, paid if it needs paying. Returns order (as created) and paid {order, tickets}. */
async function quote(t: { owner: Actor; org: { id: string } }, buyer: Actor, o: { price: number; fee?: number; bps?: number; qty?: number; code?: string; promo?: Record<string, unknown> }) {
  const { event, tt } = await pricedEvent(t.owner.token, t.org.id, { price: o.price, fee: o.fee ?? 0, bps: o.bps ?? 0 });
  if (o.promo) await mkPromo(t.owner.token, t.org.id, event.id, { code: o.code, ...o.promo });
  const r = await orderWithPromo(buyer.token, event.id, line(tt.id, o.qty ?? 1), o.code);
  expectStatus(r, 201);
  const paid = r.body.order.status === 'paid' ? r.body : (await (async () => { const p = await payOrder(buyer.token, r.body.order.id); expectStatus(p, 200); return p.body; })());
  return { event, tt, created: r.body.order, order: paid.order, tickets: paid.tickets as any[] };
}
const RX = { price: 1000, fee: 250, bps: 1300 }; // per ticket: price_paid 1000, fee 250, tax 163 (162.5 rounds up), ticket total 1413
const ledgerSummary = async (token: string, orgId: string, q = '') => { const r = await ledger(token, orgId, q); expectStatus(r, 200); return r.body.summary; };

// ======================= fields =======================

test('ADD-2.F16/F17/F18/F19 fee_cents and tax_rate_bps: defaults, ranges, create and PATCH', async () => {
  const t = await setupTenant();
  const o = t.owner.token, org = t.org.id;
  const ev = await createEvent(o, org);
  assert.equal(ev.tax_rate_bps, 0, 'event default');
  const tt0 = await createTicketTypeRaw(o, org, ev.id, { name: 'A', price_cents: 100, quantity: 5 });
  expectStatus(tt0, 201);
  assert.equal(tt0.body.ticket_type.fee_cents, 0, 'ticket type default');
  for (const v of [-1, 100_000_001, 1.5, '5', null]) {
    expectError(await createTicketTypeRaw(o, org, ev.id, { name: `B${uniq()}`, price_cents: 100, quantity: 5, fee_cents: v }), 400, 'validation_error');
    expectError(await patchTicketType(o, org, ev.id, tt0.body.ticket_type.id, { fee_cents: v }), 400, 'validation_error');
  }
  for (const v of [0, 100_000_000]) expectStatus(await createTicketTypeRaw(o, org, ev.id, { name: `C${uniq()}`, price_cents: 100, quantity: 5, fee_cents: v }), 201);
  const p = await patchTicketType(o, org, ev.id, tt0.body.ticket_type.id, { fee_cents: 75 });
  expectStatus(p, 200);
  assert.equal(p.body.ticket_type.fee_cents, 75);
  for (const v of [-1, 2501, 12.5, '1300', null]) {
    expectError(await createEventRaw(o, org, { tax_rate_bps: v }), 400, 'validation_error');
    expectError(await patchEvent(o, org, ev.id, { tax_rate_bps: v }), 400, 'validation_error');
  }
  for (const v of [0, 2500]) { const c = await createEventRaw(o, org, { tax_rate_bps: v }); expectStatus(c, 201); assert.equal(c.body.event.tax_rate_bps, v); }
  const pe = await patchEvent(o, org, ev.id, { tax_rate_bps: 1300 });
  expectStatus(pe, 200);
  assert.equal(pe.body.event.tax_rate_bps, 1300);
  // untouched by a PATCH of something else
  assert.equal((await patchEvent(o, org, ev.id, { title: 'Renamed' })).body.event.tax_rate_bps, 1300);
});

test('ADD-2.F20 public event detail and list carry tax_rate_bps and every ticket type carries fee_cents', async () => {
  const f = await fixture({ price: 1000, fee: 250, bps: 1300 });
  const d = await api('GET', `/events/${f.event.id}`);
  expectStatus(d, 200);
  assert.equal(d.body.event.tax_rate_bps, 1300);
  assert.equal(d.body.ticket_types[0].fee_cents, 250);
  const mine = (await listAll(`/events?org=${f.t.org.slug}`)).find((e) => e.id === f.event.id);
  assert.ok(mine, 'event is in the public list');
  assert.equal(mine.tax_rate_bps, 1300, 'public list item');
});

// ======================= vectors =======================

test('ADD-2.F01 defaults: no fee, no tax, no promo leaves every amount as before', async () => {
  const f = await fixture({ price: 1000 });
  const buyer = await register();
  const r = await orderWithPromo(buyer.token, f.event.id, line(f.tt.id, 3));
  expectStatus(r, 201);
  assert.deepEqual(amounts(r.body.order), { subtotal_cents: 3000, discount_cents: 0, fees_cents: 0, tax_cents: 0, total_cents: 3000 });
  assertIdentity(r.body.order);
});

test('ADD-2.F02-F08 tax vectors, half up per ticket: price, fee, bps -> tax and total', async () => {
  const t = await setupTenant();
  const buyer = await register();
  // [label, price, fee, bps, qty, tax per ticket, total of the whole order]
  const rows: [string, number, number, number, number, number, number][] = [
    ['F02 1250@13% = 162.5 up', 1000, 250, 1300, 1, 163, 1413],
    ['F03 999@13% = 129.87', 999, 0, 1300, 1, 130, 1129],
    ['F04 333@13% x3 = 43.29 each', 333, 0, 1300, 3, 43, 1128],
    ['F05 50@1% = 0.5 up', 50, 0, 100, 1, 1, 51],
    ['F06 150@1% = 1.5 up', 150, 0, 100, 1, 2, 152],
    ['F07 250@1% = 2.5 up (not banker)', 250, 0, 100, 1, 3, 253],
    ['F08 49@1% = 0.49', 49, 0, 100, 1, 0, 49],
    ['50@13% = 6.5 up', 50, 0, 1300, 1, 7, 57],
    ['150@13% = 19.5 up', 150, 0, 1300, 1, 20, 170],
    ['250@13% = 32.5 up', 250, 0, 1300, 1, 33, 283],
    ['49@13% = 6.37', 49, 0, 1300, 1, 6, 55],
    ['51@13% = 6.63', 51, 0, 1300, 1, 7, 58],
    ['10@5% = 0.5 up', 10, 0, 500, 1, 1, 11],
    ['30@5% = 1.5 up', 30, 0, 500, 1, 2, 32],
    ['70@5% = 3.5 up', 70, 0, 500, 1, 4, 74],
    ['1@5% = 0.05', 1, 0, 500, 1, 0, 1],
    ['5000@0.01% = 0.5 up', 5000, 0, 1, 1, 1, 5001],
    ['4999@0.01% = 0.4999', 4999, 0, 1, 1, 0, 4999],
    ['15000@0.01% = 1.5 up', 15000, 0, 1, 1, 2, 15002],
    ['fee is taxed too: 900+150 at 13%', 900, 150, 1300, 1, 137, 1187],
  ];
  for (const [label, price, fee, bps, qty, tax, total] of rows) {
    const q = await quote(t, buyer, { price, fee, bps, qty });
    assert.equal(q.created.tax_cents, tax * qty, `${label}: tax at creation`);
    assert.equal(q.created.total_cents, total, `${label}: total at creation`);
    assert.equal(q.created.fees_cents, fee * qty, `${label}: fees`);
    assertIdentity(q.created, label);
    assert.equal(q.tickets.length, qty, label);
    for (const k of q.tickets) assert.deepEqual([k.price_paid_cents, k.fee_cents, k.tax_cents], [price, fee, tax], `${label}: ticket amounts`);
  }
});

test('ADD-2.F11 bounds: max price, max fee, max tax rate use exact integer math', async () => {
  const f = await fixture({ price: 100_000_000, fee: 100_000_000, bps: 2500 });
  const buyer = await register();
  const r = await orderWithPromo(buyer.token, f.event.id, line(f.tt.id));
  expectStatus(r, 201);
  assert.deepEqual(amounts(r.body.order), { subtotal_cents: 100_000_000, discount_cents: 0, fees_cents: 100_000_000, tax_cents: 50_000_000, total_cents: 250_000_000 });
});

test('ADD-2.F04b tax is rounded per ticket, not once per order: 3 x (1000 - 10% + 150 fee) at 13% is 411, not 410', async () => {
  const f = await fixture({ price: 1000, fee: 150, bps: 1300 });
  const buyer = await register();
  await mkPromo(f.owner, f.orgId, f.event.id, { code: 'TENP', discount_value: 10 });
  const r = await orderWithPromo(buyer.token, f.event.id, line(f.tt.id, 3), 'tenp');
  expectStatus(r, 201);
  // per ticket: discount 100, price_paid 900, taxable 1050 -> 136.5 -> 137
  assert.deepEqual(amounts(r.body.order), { subtotal_cents: 3000, discount_cents: 300, fees_cents: 450, tax_cents: 411, total_cents: 3561 });
  assertIdentity(r.body.order);
  const p = await payOrder(buyer.token, r.body.order.id);
  expectStatus(p, 200);
  for (const k of p.body.tickets) assert.deepEqual([k.price_paid_cents, k.fee_cents, k.tax_cents], [900, 150, 137]);
  // two tickets of the same example: the worked order from the research note
  const b2 = await register();
  const r2 = await orderWithPromo(b2.token, f.event.id, line(f.tt.id, 2));
  expectStatus(r2, 201);
  assert.deepEqual(amounts(r2.body.order), { subtotal_cents: 2000, discount_cents: 0, fees_cents: 300, tax_cents: 2 * 150, total_cents: 2000 + 300 + 300 });
});

test('ADD-2.F12 discounts: percent floors, amount is capped at the price', async () => {
  const t = await setupTenant();
  const buyer = await register();
  // [price, promo, qty, discount per ticket]
  const rows: [number, Record<string, unknown>, number, number][] = [
    [999, { discount_type: 'percent', discount_value: 15 }, 2, 149], // 149.85 floors
    [5, { discount_type: 'percent', discount_value: 10 }, 1, 0], // 0.5 floors to 0, the code is still valid
    [100, { discount_type: 'percent', discount_value: 33 }, 3, 33],
    [1, { discount_type: 'percent', discount_value: 99 }, 1, 0],
    [999, { discount_type: 'percent', discount_value: 100 }, 1, 999],
    [300, { discount_type: 'amount', discount_value: 500 }, 2, 300], // min(500, 300)
    [1000, { discount_type: 'amount', discount_value: 500 }, 2, 500],
    [1000, { discount_type: 'amount', discount_value: 1000 }, 1, 1000],
  ];
  for (const [price, promo, qty, per] of rows) {
    const code = `D${uniq().toUpperCase()}`;
    const buyerN = await register();
    const q = await quote(t, buyerN, { price, qty, code, promo });
    const label = `${price} ${JSON.stringify(promo)} x${qty}`;
    assert.equal(q.created.discount_cents, per * qty, label);
    assert.equal(q.created.subtotal_cents, price * qty, label);
    assert.equal(q.created.total_cents, (price - per) * qty, label);
    assertIdentity(q.created, label);
    for (const k of q.tickets) assert.equal(k.price_paid_cents, price - per, `${label}: ticket price_paid`);
  }
  // 5 cents at 10%: discount 0 but the code was consumed all the same
  const code = `Z${uniq().toUpperCase()}`;
  const { event, tt } = await pricedEvent(t.owner.token, t.org.id, { price: 5 });
  const p = await mkPromo(t.owner.token, t.org.id, event.id, { code, discount_type: 'percent', discount_value: 10 });
  expectStatus(await orderWithPromo(buyer.token, event.id, line(tt.id), code), 201);
  assert.equal(psql(`select redemptions from promo_codes where id='${p.id}'`), '1');
});

test('ADD-2.F13/U02/U26/U27 a promo never discounts fees; free only when the total is exactly 0', async () => {
  const t = await setupTenant();
  const buyer = await register();
  // 100% code, ticket fee 100: total 100, pending, not free
  const a = await quote(t, buyer, { price: 1000, fee: 100, qty: 1, code: 'ALL-FREE', promo: { discount_value: 100 } });
  assert.deepEqual(amounts(a.created), { subtotal_cents: 1000, discount_cents: 1000, fees_cents: 100, tax_cents: 0, total_cents: 100 });
  assert.equal(a.created.status, 'pending');
  assert.deepEqual([a.tickets[0].price_paid_cents, a.tickets[0].fee_cents], [0, 100]);
  // 500-cent amount code on a 300 ticket with fee 50: discount 300, total 50
  const b = await quote(t, await register(), { price: 300, fee: 50, qty: 1, code: 'AMT-500', promo: { discount_type: 'amount', discount_value: 500 } });
  assert.deepEqual(amounts(b.created), { subtotal_cents: 300, discount_cents: 300, fees_cents: 50, tax_cents: 0, total_cents: 50 });
  // fee kept and taxed: 1000 with a 5000 amount code, fee 150, 13%
  const c = await quote(t, await register(), { price: 1000, fee: 150, bps: 1300, qty: 1, code: 'AMT-5K', promo: { discount_type: 'amount', discount_value: 5000 } });
  assert.deepEqual(amounts(c.created), { subtotal_cents: 1000, discount_cents: 1000, fees_cents: 150, tax_cents: 20, total_cents: 170 });
  assert.deepEqual([c.tickets[0].price_paid_cents, c.tickets[0].fee_cents, c.tickets[0].tax_cents], [0, 150, 20]);
  // 100% code with no fee and no tax: free, paid at creation, tickets issued, nothing in the ledger, redemption kept
  const buyerF = await register();
  const { event, tt } = await pricedEvent(t.owner.token, t.org.id, { price: 1000 });
  const p = await mkPromo(t.owner.token, t.org.id, event.id, { code: 'FULL-100', discount_value: 100 });
  const r = await orderWithPromo(buyerF.token, event.id, line(tt.id, 2), 'full-100');
  expectStatus(r, 201);
  assert.equal(r.body.order.status, 'paid');
  assert.equal(r.body.order.total_cents, 0);
  assert.equal(r.body.tickets.length, 2);
  assert.ok(r.body.order.paid_at);
  assert.equal(ledgerOf(r.body.order.id), '');
  assert.equal(psql(`select redemptions from promo_codes where id='${p.id}'`), '1');
  expectError(await orderWithPromo(buyerF.token, event.id, line(tt.id), 'full-100'), 409, 'promo_code_already_used');
});

test('ADD-2.F09/F10 price 0 with a fee is not free and must be paid; price 0, fee 0 is free even with a tax rate', async () => {
  const t = await setupTenant();
  const buyer = await register();
  const a = await quote(t, buyer, { price: 0, fee: 100, bps: 1300 });
  assert.deepEqual(amounts(a.created), { subtotal_cents: 0, discount_cents: 0, fees_cents: 100, tax_cents: 13, total_cents: 113 });
  assert.equal(a.created.status, 'pending');
  assert.equal(a.order.status, 'paid');
  assert.equal(ledgerOf(a.order.id), 'payment:113');
  const { event, tt } = await pricedEvent(t.owner.token, t.org.id, { price: 0, fee: 0, bps: 1300 });
  const r = await orderWithPromo(buyer.token, event.id, line(tt.id, 2));
  expectStatus(r, 201);
  assert.equal(r.body.order.status, 'paid');
  assert.equal(r.body.order.total_cents, 0);
  assert.equal(r.body.tickets.length, 2);
  assert.equal(ledgerOf(r.body.order.id), '');
});

test('ADD-2.F14/F26 mixed order: every amount is the sum over its tickets, identity holds, tickets add up to the order', async () => {
  const f = await fixture({ price: 1000, fee: 100, bps: 1000 });
  const t2 = await addTt(f, { price_cents: 500, fee_cents: 0 });
  const buyer = await register();
  const r = await orderWithPromo(buyer.token, f.event.id, [{ ticket_type_id: f.tt.id, quantity: 2 }, { ticket_type_id: t2.id, quantity: 3 }]);
  expectStatus(r, 201);
  // T1: tax round_half_up(1100 x 10%) = 110, T2: 50. subtotal 3500, fees 200, tax 2 x 110 + 3 x 50 = 370, total 4070
  assert.deepEqual(amounts(r.body.order), { subtotal_cents: 3500, discount_cents: 0, fees_cents: 200, tax_cents: 370, total_cents: 4070 });
  assertIdentity(r.body.order);
  const p = await payOrder(buyer.token, r.body.order.id);
  expectStatus(p, 200);
  const s = ticketSums(p.body.tickets);
  assert.deepEqual([s.price_paid, s.fee, s.tax], [3500, 200, 370]);
  assert.equal(p.body.tickets.length, 5);
  assert.equal(ledgerOf(r.body.order.id), 'payment:4070');
});

test('ADD-2.U05b ineligible ticket types are not discounted, fee and tax still apply to them', async () => {
  const f = await fixture({ price: 1000, fee: 100, bps: 1000 });
  const t2 = await addTt(f, { price_cents: 2000, fee_cents: 50 });
  const buyer = await register();
  await mkPromo(f.owner, f.orgId, f.event.id, { code: 'ONLY-T1', discount_value: 50, ticket_type_ids: [f.tt.id] });
  const r = await orderWithPromo(buyer.token, f.event.id, [{ ticket_type_id: f.tt.id, quantity: 2 }, { ticket_type_id: t2.id, quantity: 1 }], 'only-t1');
  expectStatus(r, 201);
  // T1: discount 500, paid 500, fee 100, tax round(600 x 10%) = 60. T2: no discount, fee 50, tax round(2050 x 10%) = 205
  assert.equal(r.body.order.discount_cents, 1000);
  assert.equal(r.body.order.subtotal_cents, 4000);
  assert.equal(r.body.order.fees_cents, 250);
  assert.equal(r.body.order.tax_cents, 2 * 60 + 205);
  assert.equal(r.body.order.total_cents, 4000 - 1000 + 250 + 325);
  const p = await payOrder(buyer.token, r.body.order.id);
  const byType = (id: string) => p.body.tickets.filter((k: any) => k.ticket_type_id === id);
  for (const k of byType(t2.id)) assert.equal(k.price_paid_cents, 2000);
  for (const k of byType(f.tt.id)) assert.equal(k.price_paid_cents, 500);
});

test('ADD-2.F15 every order object carries the five money fields: create, GET, my orders, org orders, pay, refund, order.paid webhook', async () => {
  const f = await fixture(RX);
  const buyer = await register();
  psql(`insert into webhooks(org_id, url, events, secret) values ('${f.orgId}', 'http://example.invalid/hook', array['order.paid'], 'whsec_t')`);
  const c = await orderWithPromo(buyer.token, f.event.id, line(f.tt.id, 2));
  expectStatus(c, 201);
  const want = { subtotal_cents: 2000, discount_cents: 0, fees_cents: 500, tax_cents: 326, total_cents: 2826 };
  assert.deepEqual(amounts(c.body.order), want);
  assert.deepEqual(amounts((await getOrder(buyer.token, c.body.order.id)).body.order), want);
  const mine = (await listAll('/me/orders', buyer.token)).find((o) => o.id === c.body.order.id);
  assert.deepEqual(amounts(mine), want);
  const org = (await listAll(`/orgs/${f.orgId}/orders`, f.owner)).find((o) => o.id === c.body.order.id);
  assert.deepEqual(amounts(org), want);
  const p = await payOrder(buyer.token, c.body.order.id);
  expectStatus(p, 200);
  assert.deepEqual(amounts(p.body.order), want);
  const rf = await refund(f.owner, f.orgId, c.body.order.id, [p.body.tickets[0].id]);
  expectStatus(rf, 201);
  assert.deepEqual(amounts(rf.body.order), want, 'amounts of the order never change, whatever is refunded');
  const hook = JSON.parse(psql(`select data::text from webhook_events where org_id='${f.orgId}' and type='order.paid' limit 1`));
  assert.deepEqual(amounts(hook.order), want);
  assert.ok(hook.tickets.every((k: any) => 'price_paid_cents' in k && 'fee_cents' in k && 'tax_cents' in k), 'webhook tickets carry amounts');
});

test('ADD-2.F26b tickets carry price_paid_cents, fee_cents, tax_cents, refunded_cents on every read path', async () => {
  const f = await fixture(RX);
  const buyer = await register();
  const p = await buyAndPay(buyer.token, f.event.id, line(f.tt.id, 2));
  for (const k of p.tickets) {
    assert.deepEqual([k.price_paid_cents, k.fee_cents, k.tax_cents, k.refunded_cents], [1000, 250, 163, 0]);
    assert.ok(Number.isInteger(k.price_paid_cents));
  }
  const g = await getOrder(buyer.token, p.order.id);
  assert.deepEqual(g.body.tickets.map((k: any) => [k.price_paid_cents, k.fee_cents, k.tax_cents, k.refunded_cents]), [[1000, 250, 163, 0], [1000, 250, 163, 0]]);
  const mine = (await listAll('/me/tickets', buyer.token)).filter((k) => k.order_id === p.order.id);
  assert.equal(mine.length, 2);
  for (const k of mine) assert.deepEqual([k.price_paid_cents, k.fee_cents, k.tax_cents, k.refunded_cents], [1000, 250, 163, 0]);
});

// ======================= immutability =======================

test('ADD-2.F21 changing price, fee or tax rate never changes an existing order: pending keeps its total and pays it, paid stays', async () => {
  const f = await fixture({ price: 1000, fee: 100, bps: 1000 });
  const [a, b, c] = await Promise.all([register(), register(), register()]);
  const paidFirst = await buyAndPay(a.token, f.event.id, line(f.tt.id)); // 1000 + 100 + 110 = 1210
  const pend = await orderWithPromo(b.token, f.event.id, line(f.tt.id, 2));
  expectStatus(pend, 201);
  assert.equal(pend.body.order.total_cents, 2420);
  expectStatus(await patchTicketType(f.owner, f.orgId, f.event.id, f.tt.id, { price_cents: 5000, fee_cents: 999 }), 200);
  expectStatus(await patchEvent(f.owner, f.orgId, f.event.id, { tax_rate_bps: 2500 }), 200);
  assert.deepEqual(amounts((await getOrder(b.token, pend.body.order.id)).body.order), amounts(pend.body.order), 'pending order unchanged');
  const p = await payOrder(b.token, pend.body.order.id);
  expectStatus(p, 200);
  assert.equal(p.body.order.total_cents, 2420);
  for (const k of p.body.tickets) assert.deepEqual([k.price_paid_cents, k.fee_cents, k.tax_cents], [1000, 100, 110], 'tickets keep the old amounts');
  assert.equal(ledgerOf(pend.body.order.id), 'payment:2420');
  assert.deepEqual(amounts((await getOrder(a.token, paidFirst.order.id)).body.order), amounts(paidFirst.order));
  // new orders use the new values: 5000 + 999 + 25% of 5999 (1499.75 -> 1500)
  const n = await orderWithPromo(c.token, f.event.id, line(f.tt.id));
  expectStatus(n, 201);
  assert.deepEqual(amounts(n.body.order), { subtotal_cents: 5000, discount_cents: 0, fees_cents: 999, tax_cents: 1500, total_cents: 7499 });
});

test('ADD-2.F22 refunds use the amounts stored on the ticket, not today\'s fee and rate', async () => {
  const f = await fixture(RX);
  const buyer = await register();
  const paid = await buyAndPay(buyer.token, f.event.id, line(f.tt.id, 2));
  expectStatus(await patchTicketType(f.owner, f.orgId, f.event.id, f.tt.id, { price_cents: 7000, fee_cents: 1 }), 200);
  expectStatus(await patchEvent(f.owner, f.orgId, f.event.id, { tax_rate_bps: 0 }), 200);
  const r = await refund(f.owner, f.orgId, paid.order.id, [paid.tickets[0].id]);
  expectStatus(r, 201);
  assert.equal(r.body.refund.amount_cents, 1163);
});

test('ADD-2.F24 CSV import tickets cost nothing: price, fee and tax are all 0 and the ledger does not move', async () => {
  const f = await fixture({ price: 1000, fee: 100, bps: 1300 });
  const holder = await register();
  const csv = makeCsv([HEADER, [holder.email, 'Holder', f.tt.name], [`imp-${uniq()}@test.example`, 'Other', f.tt.name]]);
  const r = await importCsv(f.owner, f.orgId, f.event.id, csv);
  expectStatus(r, 200);
  assert.equal(r.body.imported, 2, r.text);
  const mine = (await listAll('/me/tickets', holder.token)).filter((k) => k.event_id === f.event.id);
  assert.equal(mine.length, 1);
  assert.deepEqual([mine[0].price_paid_cents, mine[0].fee_cents, mine[0].tax_cents, mine[0].refunded_cents], [0, 0, 0, 0]);
  assert.equal(psql(`select sum(price_cents)||'|'||sum(price_paid_cents)||'|'||sum(fee_cents)||'|'||sum(tax_cents) from tickets where event_id='${f.event.id}'`), '0|0|0|0');
  assert.deepEqual(await ledgerSummary(f.owner, f.orgId), { gross_cents: 0, refunded_cents: 0, net_cents: 0, fees_cents: 0, tax_cents: 0 });
});

test('ADD-2.F27 a waitlist promotion is priced when the order is created: current fee and tax, never a promo', async () => {
  const f = await fixture({ price: 1000, fee: 100, bps: 1000, quantity: 1 });
  const [a, w] = await Promise.all([register(), register()]);
  const held = await orderWithPromo(a.token, f.event.id, line(f.tt.id));
  expectStatus(held, 201);
  expectStatus(await api('POST', `/events/${f.event.id}/ticket-types/${f.tt.id}/waitlist`, { token: w.token }), 201);
  expectStatus(await patchTicketType(f.owner, f.orgId, f.event.id, f.tt.id, { fee_cents: 200 }), 200);
  expectStatus(await patchEvent(f.owner, f.orgId, f.event.id, { tax_rate_bps: 500 }), 200);
  expectStatus(await cancelOrderHttp(a.token, held.body.order.id), 200);
  const o = (await listAll('/me/orders', w.token)).find((x) => x.status === 'pending');
  assert.ok(o, 'promoted order exists');
  // 1000 + 200 fee + round_half_up(1200 x 5%) = 60 -> 1260
  assert.deepEqual(amounts(o), { subtotal_cents: 1000, discount_cents: 0, fees_cents: 200, tax_cents: 60, total_cents: 1260 });
});

// ======================= refunds, cancel, ledger =======================

async function rx(qty = 2) {
  const f = await fixture(RX);
  const buyer = await register();
  const paid = await buyAndPay(buyer.token, f.event.id, line(f.tt.id, qty));
  return { f, buyer, paid };
}
const voidTickets = async (buyer: Actor, orderId: string) => (await getOrder(buyer.token, orderId)).body.tickets.filter((k: any) => k.status === 'void');

test('ADD-2.R01/R03/R09/R10 one ticket refund returns price_paid + tax and keeps the fee; ledger and summary agree', async () => {
  const { f, buyer, paid } = await rx(2);
  assert.equal(paid.order.total_cents, 2826);
  assert.equal(ledgerOf(paid.order.id), 'payment:2826', 'payment entry is the order total');
  const r = await refund(f.owner, f.orgId, paid.order.id, [paid.tickets[0].id]);
  expectStatus(r, 201);
  assert.equal(r.body.refund.amount_cents, 1163);
  assert.equal(r.body.order.status, 'partially_refunded');
  const v = await voidTickets(buyer, paid.order.id);
  assert.equal(v.length, 1);
  assert.equal(v[0].refunded_cents, 1163);
  const live = (await getOrder(buyer.token, paid.order.id)).body.tickets.filter((k: any) => k.status !== 'void');
  assert.deepEqual(live.map((k: any) => k.refunded_cents), [0]);
  const l = await ledger(f.owner, f.orgId);
  expectStatus(l, 200);
  assert.deepEqual(Object.keys(l.body.summary).sort(), ['fees_cents', 'gross_cents', 'net_cents', 'refunded_cents', 'tax_cents']);
  assert.deepEqual(l.body.summary, { gross_cents: 2826, refunded_cents: 1163, net_cents: 1663, fees_cents: 500, tax_cents: 163 });
  assert.deepEqual(l.body.items.map((e: any) => [e.type, e.amount_cents]), [['payment', 2826], ['refund', 1163]]);
  for (const x of Object.values(l.body.summary)) assert.ok(Number.isInteger(x));
});

test('ADD-2.R02/R04 refunding every ticket: amount is the sum, order refunded, fees stay in the summary, tax is gone', async () => {
  const { f, buyer, paid } = await rx(2);
  const r = await refund(f.owner, f.orgId, paid.order.id, paid.tickets.map((k: any) => k.id));
  expectStatus(r, 201);
  assert.equal(r.body.refund.amount_cents, 2326);
  assert.equal(r.body.order.status, 'refunded');
  const v = await voidTickets(buyer, paid.order.id);
  assert.deepEqual(v.map((k: any) => k.refunded_cents), [1163, 1163]);
  assert.equal(r.body.refund.amount_cents, sum(v.map((k: any) => k.refunded_cents)), 'refund amount = sum of its tickets refunded_cents');
  assert.deepEqual(await ledgerSummary(f.owner, f.orgId), { gross_cents: 2826, refunded_cents: 2326, net_cents: 500, fees_cents: 500, tax_cents: 0 });
  assert.equal(ledgerOf(paid.order.id), 'payment:2826,refund:2326');
});

test('ADD-2.R05/R07 event cancel refunds everything paid, fees included; checked-in tickets in full, imported tickets 0', async () => {
  const { f, buyer, paid } = await rx(2);
  expectStatus(await checkIn(f.owner, f.orgId, f.event.id, paid.tickets[0].code), 200);
  const holder = await register();
  expectStatus(await importCsv(f.owner, f.orgId, f.event.id, makeCsv([HEADER, [holder.email, 'Imp', f.tt.name]])), 200);
  expectStatus(await cancelEvent(f.owner, f.orgId, f.event.id), 200);
  const v = await voidTickets(buyer, paid.order.id);
  assert.deepEqual(v.map((k: any) => k.refunded_cents), [1413, 1413], 'price_paid + fee + tax each, checked-in included');
  const imp = (await listAll('/me/tickets', holder.token)).find((k) => k.event_id === f.event.id);
  assert.equal(imp.status, 'void');
  assert.equal(imp.refunded_cents, 0);
  const l = await ledger(f.owner, f.orgId);
  assert.deepEqual(l.body.items.map((e: any) => [e.type, e.amount_cents]), [['payment', 2826], ['refund', 2826]]);
  assert.deepEqual(l.body.summary, { gross_cents: 2826, refunded_cents: 2826, net_cents: 0, fees_cents: 0, tax_cents: 0 });
});

test('ADD-2.R05b the worked example: pay, refund one ticket, then cancel the event (fee of the first stays, tax is fully returned)', async () => {
  const f = await fixture({ price: 1000, fee: 150, bps: 1300 });
  const buyer = await register();
  await mkPromo(f.owner, f.orgId, f.event.id, { code: 'WORKED', discount_value: 10 });
  const paid = await buyAndPay(buyer.token, f.event.id, line(f.tt.id, 2), 'worked');
  assert.deepEqual(amounts(paid.order), { subtotal_cents: 2000, discount_cents: 200, fees_cents: 300, tax_cents: 274, total_cents: 2374 });
  assert.deepEqual(await ledgerSummary(f.owner, f.orgId), { gross_cents: 2374, refunded_cents: 0, net_cents: 2374, fees_cents: 300, tax_cents: 274 });
  const r = await refund(f.owner, f.orgId, paid.order.id, [paid.tickets[0].id]);
  expectStatus(r, 201);
  assert.equal(r.body.refund.amount_cents, 1037); // 900 + 137, fee 150 kept
  assert.deepEqual(await ledgerSummary(f.owner, f.orgId), { gross_cents: 2374, refunded_cents: 1037, net_cents: 1337, fees_cents: 300, tax_cents: 137 });
  expectStatus(await cancelEvent(f.owner, f.orgId, f.event.id), 200);
  // the remaining ticket returns 900 + 150 + 137 = 1187
  assert.deepEqual(await ledgerSummary(f.owner, f.orgId), { gross_cents: 2374, refunded_cents: 2224, net_cents: 150, fees_cents: 150, tax_cents: 0 });
  const v = await voidTickets(buyer, paid.order.id);
  assert.deepEqual(v.map((k: any) => k.refunded_cents).sort((a: number, b: number) => a - b), [1037, 1187]);
});

test('ADD-2.R06 a refund after a discount returns the discounted price plus tax: 900 + 130', async () => {
  const f = await fixture({ price: 1000, fee: 100, bps: 1300 });
  const buyer = await register();
  await mkPromo(f.owner, f.orgId, f.event.id, { code: 'TENOFF', discount_value: 10 });
  const paid = await buyAndPay(buyer.token, f.event.id, line(f.tt.id), 'tenoff');
  assert.deepEqual([paid.tickets[0].price_paid_cents, paid.tickets[0].fee_cents, paid.tickets[0].tax_cents], [900, 100, 130]);
  const r = await refund(f.owner, f.orgId, paid.order.id, [paid.tickets[0].id]);
  expectStatus(r, 201);
  assert.equal(r.body.refund.amount_cents, 1030);
  assert.equal((await voidTickets(buyer, paid.order.id))[0].refunded_cents, 1030);
});

test('ADD-2.R08 refunded_cents is 0 on every ticket that is not void, and the sum over void tickets equals the ledger refunds', async () => {
  const f = await fixture(RX);
  const t2 = await addTt(f, { price_cents: 400, fee_cents: 30 });
  const buyer = await register();
  const paid = await buyAndPay(buyer.token, f.event.id, [{ ticket_type_id: f.tt.id, quantity: 2 }, { ticket_type_id: t2.id, quantity: 2 }]);
  const pick = [paid.tickets.find((k: any) => k.ticket_type_id === f.tt.id), paid.tickets.find((k: any) => k.ticket_type_id === t2.id)];
  const r = await refund(f.owner, f.orgId, paid.order.id, pick.map((k: any) => k.id)); // two ticket types in one refund
  expectStatus(r, 201);
  const all = (await getOrder(buyer.token, paid.order.id)).body.tickets;
  for (const k of all) if (k.status !== 'void') assert.equal(k.refunded_cents, 0, `valid ticket ${k.id}`);
  const void_ = all.filter((k: any) => k.status === 'void');
  assert.equal(void_.length, 2);
  assert.equal(sum(void_.map((k: any) => k.refunded_cents)), r.body.refund.amount_cents);
  const s = await ledgerSummary(f.owner, f.orgId);
  assert.equal(s.refunded_cents, sum(void_.map((k: any) => k.refunded_cents)));
  assert.equal(s.net_cents, s.gross_cents - s.refunded_cents);
});

test('ADD-2.R13/R14/R15 edge refunds: price 0 + fee refunds only the tax, a free order refunds 0 without a ledger entry, replay is identical', async () => {
  const t = await setupTenant();
  const buyer = await register();
  const a = await quote(t, buyer, { price: 0, fee: 100, bps: 1300 }); // total 113, ticket tax 13
  const r = await refund(t.owner.token, t.org.id, a.order.id, [a.tickets[0].id]);
  expectStatus(r, 201);
  assert.equal(r.body.refund.amount_cents, 13);
  assert.equal(ledgerOf(a.order.id), 'payment:113,refund:13');
  // 100% promo: free order, refund is 0, no ledger entry
  const b = await quote(t, buyer, { price: 1000, qty: 1, code: 'FREE-ALL', promo: { discount_value: 100 } });
  assert.equal(b.order.total_cents, 0);
  const rb = await refund(t.owner.token, t.org.id, b.order.id, [b.tickets[0].id]);
  expectStatus(rb, 201);
  assert.equal(rb.body.refund.amount_cents, 0);
  assert.equal(ledgerOf(b.order.id), '');
  // replay with the same key
  const c = await quote(t, buyer, { price: 1000, fee: 250, bps: 1300, qty: 2 });
  const key = `rk-${uniq()}`;
  const r1 = await refund(t.owner.token, t.org.id, c.order.id, [c.tickets[0].id], key);
  const r2 = await refund(t.owner.token, t.org.id, c.order.id, [c.tickets[0].id], key);
  expectStatus(r1, 201);
  expectStatus(r2, 201);
  assert.equal(r2.text, r1.text);
  assert.equal(ledgerOf(c.order.id), 'payment:2826,refund:1163');
});

test('ADD-2.R17 cancelling an event writes no refund for orders whose tickets all cost 0', async () => {
  const f = await fixture({ price: 0, fee: 0, bps: 1300 });
  const buyer = await register();
  const r = await orderWithPromo(buyer.token, f.event.id, line(f.tt.id, 2));
  expectStatus(r, 201);
  expectStatus(await cancelEvent(f.owner, f.orgId, f.event.id), 200);
  assert.equal(psql(`select count(*) from refunds where order_id='${r.body.order.id}'`), '0');
  assert.equal(ledgerOf(r.body.order.id), '');
  assert.deepEqual(await ledgerSummary(f.owner, f.orgId), { gross_cents: 0, refunded_cents: 0, net_cents: 0, fees_cents: 0, tax_cents: 0 });
});

test('ADD-2.R18 ledger identities across several events and refunds: gross = sum of paid totals, refunded = sum over void tickets, net = non-void price_paid + fees + tax', async () => {
  const t = await setupTenant();
  const o = t.owner.token, org = t.org.id;
  const buyers = await Promise.all([register(), register(), register()]);
  const evs = [await pricedEvent(o, org, RX), await pricedEvent(o, org, { price: 999, fee: 0, bps: 500 }), await pricedEvent(o, org, { price: 0, fee: 40, bps: 1300 })];
  const paids: { p: Awaited<ReturnType<typeof buyAndPay>>; b: Actor }[] = [];
  for (let i = 0; i < 3; i++) paids.push({ p: await buyAndPay(buyers[i]!.token, evs[i]!.event.id, line(evs[i]!.tt.id, 3)), b: buyers[i]! });
  await mkPromo(o, org, evs[0]!.event.id, { code: 'IDENT-10', discount_value: 10 });
  paids.push({ p: await buyAndPay(buyers[1]!.token, evs[0]!.event.id, line(evs[0]!.tt.id, 2), 'ident-10'), b: buyers[1]! });
  expectStatus(await refund(o, org, paids[0]!.p.order.id, [paids[0]!.p.tickets[0].id]), 201);
  expectStatus(await refund(o, org, paids[1]!.p.order.id, paids[1]!.p.tickets.slice(0, 2).map((k: any) => k.id)), 201);
  expectStatus(await refund(o, org, paids[2]!.p.order.id, [paids[2]!.p.tickets[2].id]), 201);
  expectStatus(await cancelEvent(o, org, evs[2]!.event.id), 200);
  const s = await ledgerSummary(o, org);
  const tickets = (await Promise.all(paids.map((x) => getOrder(x.b.token, x.p.order.id)))).flatMap((r) => r.body.tickets as any[]);
  const live = tickets.filter((k) => k.status !== 'void');
  assert.equal(s.gross_cents, sum(paids.map((x) => x.p.order.total_cents)));
  assert.equal(s.refunded_cents, sum(tickets.filter((k) => k.status === 'void').map((k) => k.refunded_cents)));
  assert.equal(s.net_cents, s.gross_cents - s.refunded_cents);
  assert.equal(s.tax_cents, sum(live.map((k) => k.tax_cents)), 'tax charged and not refunded');
  // fees are only ever returned by an event cancel
  const keptFees = Number(psql(`select coalesce(sum(t.fee_cents) filter (where not (t.status = 'void' and t.void_reason = 'event_cancelled')), 0)
    from tickets t join orders od on od.id = t.order_id where od.org_id = '${org}' and od.paid_at is not null`));
  assert.equal(s.fees_cents, keptFees, 'fees charged and not returned');
  assert.equal(s.net_cents, sum(live.map((k) => k.price_paid_cents)) + s.fees_cents + s.tax_cents, 'net = non-void price_paid + fees + tax');
  assert.deepEqual((await ledger(o, org, 'limit=2')).body.summary, s, 'the summary is the same on every page');
});

test('ADD-2.R12 a lead\'s ledger covers only their events: rows and all five summary fields partition the owner\'s', async () => {
  const t = await setupTenant();
  const o = t.owner.token, org = t.org.id;
  const lead = await register();
  expectStatus(await addMember(o, org, lead.email, 'staff'), 201);
  const X = await mkTeam(o, org, 'X');
  const Y = await mkTeam(o, org, 'Y');
  await mkMember(o, org, X.id, lead.user.id, 'lead');
  const ex = await pricedEvent(o, org, { ...RX, ev: { team_id: X.id } });
  const ey = await pricedEvent(o, org, { price: 800, fee: 60, bps: 500, ev: { team_id: Y.id } });
  const [bx, by] = await Promise.all([register(), register()]);
  const px = await buyAndPay(bx.token, ex.event.id, line(ex.tt.id, 2));
  const py = await buyAndPay(by.token, ey.event.id, line(ey.tt.id, 3));
  expectStatus(await refund(lead.token, org, px.order.id, [px.tickets[0].id]), 201); // lead refunds on the event they lead
  const lead_ = await ledgerSummary(lead.token, org);
  const owner_ = await ledgerSummary(o, org);
  // X only: gross 2826, refunded 1163, fees 500, tax 163 (as in R01)
  assert.deepEqual(lead_, { gross_cents: 2826, refunded_cents: 1163, net_cents: 1663, fees_cents: 500, tax_cents: 163 });
  const yTotal = py.order.total_cents;
  assert.deepEqual(owner_, {
    gross_cents: 2826 + yTotal, refunded_cents: 1163, net_cents: 1663 + yTotal,
    fees_cents: 500 + py.order.fees_cents, tax_cents: 163 + py.order.tax_cents,
  });
  const rows = await listAll(`/orgs/${org}/ledger`, lead.token);
  assert.ok(rows.every((r) => r.order_id === px.order.id), 'lead sees only the led event');
  assert.equal(sum(rows.filter((r) => r.type === 'payment').map((r) => r.amount_cents)), lead_.gross_cents);
  assert.equal(sum(rows.filter((r) => r.type === 'refund').map((r) => r.amount_cents)), lead_.refunded_cents);
});

test('ADD-2.R19 summary fees and tax are 0 and keys are present on a fresh org', async () => {
  const t = await setupTenant();
  assert.deepEqual(await ledgerSummary(t.owner.token, t.org.id), { gross_cents: 0, refunded_cents: 0, net_cents: 0, fees_cents: 0, tax_cents: 0 });
});

test('ADD-2.F25 PATCH tax_rate_bps during a burst of orders: each order is priced entirely at the old or entirely at the new rate', async () => {
  const f = await fixture({ price: 1000, fee: 100, bps: 1000, quantity: 200 });
  const bs = await Promise.all(Array.from({ length: 30 }, () => register()));
  const run = await Promise.all([
    fanOut(30, (i) => orderWithPromo(bs[i]!.token, f.event.id, line(f.tt.id, 1 + (i % 3)))),
    (async () => { await new Promise((r) => setTimeout(r, 10)); return patchEvent(f.owner, f.orgId, f.event.id, { tax_rate_bps: 2500 }); })(),
  ]);
  expectStatus(run[1], 200);
  for (const x of run[0]) {
    assert.equal(x.status, 'fulfilled');
    const r = (x as PromiseFulfilledResult<any>).value;
    expectStatus(r, 201);
    const n = r.body.order.items.reduce((s: number, i: any) => s + i.quantity, 0);
    const tax = r.body.order.tax_cents;
    assert.ok(tax === n * 110 || tax === n * 275, `order of ${n} tickets has mixed or unexpected tax ${tax}`); // 1100 x 10% = 110, 1100 x 25% = 275
    assertIdentity(r.body.order);
  }
});
