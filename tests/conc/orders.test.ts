// Step 04 concurrency rows: oversell, idempotency races, double pay, pay vs cancel. Fresh tenant per test, <=100 parallel requests per phase.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  api, buyTicket, CARD_DECLINE, createEvent, createTicketType, expectStatus, fanOut, histogram, payOrder, psql, publishedEvent, register,
  setupTenant, uniq, type Res,
} from '../helpers.ts';

const line = (ttId: string, quantity = 1) => [{ ticket_type_id: ttId, quantity }];
const settled = (xs: PromiseSettledResult<Res>[]): Res[] => xs.map((x) => { assert.equal(x.status, 'fulfilled', 'request rejected'); return (x as PromiseFulfilledResult<Res>).value; });
const noServerError = (rs: Res[]) => rs.forEach((r) => assert.ok(r.status < 500, `5xx: ${r.status} ${r.text.slice(0, 200)}`));
const counters = (ttId: string) => psql(`select sold||','||held||','||quantity from ticket_types where id='${ttId}'`).split(',').map(Number) as [number, number, number];
const remaining = async (eventId: string, ttId: string): Promise<number> =>
  (await api('GET', `/events/${eventId}`)).body.ticket_types.find((t: any) => t.id === ttId).remaining;
const buyers = async (n: number) => settled(await fanOut(n, () => register().then((a) => ({ status: 201, body: a, text: '', headers: new Headers() }) as Res)))
  .map((r) => r.body as Awaited<ReturnType<typeof register>>);

test('T04-61 oversell: qty 5, 40 distinct buyers, 3 rounds with random quantities', async () => {
  const t = await setupTenant();
  const bs = await buyers(40);
  for (let round = 0; round < 3; round++) {
    const { event, tt } = await publishedEvent(t.owner.token, t.org.id, { quantity: 5, price_cents: 100 });
    const qtys = bs.map((_, i) => (round === 0 ? 1 : 1 + ((i * 7 + round * 3) % 3)));
    const rs = settled(await fanOut(40, (i) => buyTicket(bs[i]!.token, event.id, line(tt.id, qtys[i]!))));
    noServerError(rs);
    const h = histogram(rs);
    assert.deepEqual(Object.keys(h).sort(), ['201', '409:sold_out'].filter((k) => h[k]), JSON.stringify(h));
    const units = rs.reduce((s, r) => s + (r.status === 201 ? r.body.order.items.reduce((a: number, i: any) => a + i.quantity, 0) : 0), 0);
    assert.ok(units <= 5, `oversold: ${units} units for quantity 5 (${JSON.stringify(h)})`);
    if (round === 0) assert.deepEqual(h, { '201': 5, '409:sold_out': 35 });
    const [sold, held] = counters(tt.id);
    assert.equal(sold + held, units);
    assert.equal(await remaining(event.id, tt.id), 5 - units);
  }
});

test('T04-62 oversell variant: qty 10, 10 buyers x qty 2 each is 5 winners', async () => {
  const t = await setupTenant();
  const { event, tt } = await publishedEvent(t.owner.token, t.org.id, { quantity: 10, price_cents: 100 });
  const bs = await buyers(10);
  const rs = settled(await fanOut(10, (i) => buyTicket(bs[i]!.token, event.id, line(tt.id, 2))));
  assert.deepEqual(histogram(rs), { '201': 5, '409:sold_out': 5 });
  const [sold, held] = counters(tt.id);
  assert.equal(sold + held, 10);
  assert.equal(await remaining(event.id, tt.id), 0);
});

test('T04-63 multi-line orders in opposite line order never deadlock', async () => {
  const t = await setupTenant();
  const event = await createEvent(t.owner.token, t.org.id);
  const A = await createTicketType(t.owner.token, t.org.id, event.id, { name: 'A', quantity: 3, price_cents: 100 });
  const B = await createTicketType(t.owner.token, t.org.id, event.id, { name: 'B', quantity: 3, price_cents: 100 });
  expectStatus(await api('POST', `/orgs/${t.org.id}/events/${event.id}/publish`, { token: t.owner.token }), 200);
  const bs = await buyers(60);
  const t0 = Date.now();
  const rs = settled(await fanOut(60, (i) => buyTicket(bs[i]!.token, event.id,
    i % 2 ? [{ ticket_type_id: A.id, quantity: 1 }, { ticket_type_id: B.id, quantity: 1 }] : [{ ticket_type_id: B.id, quantity: 1 }, { ticket_type_id: A.id, quantity: 1 }])));
  assert.ok(Date.now() - t0 < 10_000, 'took over 10 s');
  noServerError(rs);
  assert.deepEqual(histogram(rs), { '201': 3, '409:sold_out': 57 });
  for (const tt of [A, B]) { const [sold, held] = counters(tt.id); assert.equal(sold + held, 3); }
  assert.equal(psql(`select count(*) from orders where event_id='${event.id}'`), '3', 'failed orders leave no rows');
});

test('T04-64 one user, 50 parallel creates with distinct keys, last 5 units', async () => {
  const t = await setupTenant();
  const { event, tt } = await publishedEvent(t.owner.token, t.org.id, { quantity: 5, price_cents: 100 });
  const u = await register();
  const rs = settled(await fanOut(50, () => buyTicket(u.token, event.id, line(tt.id))));
  assert.deepEqual(histogram(rs), { '201': 5, '409:sold_out': 45 });
  assert.equal(new Set(rs.filter((r) => r.status === 201).map((r) => r.body.order.id)).size, 5);
  const [sold, held] = counters(tt.id);
  assert.equal(sold + held, 5);
});

test('T04-65 same key + same body x30: exactly one order', async () => {
  const t = await setupTenant();
  const { event, tt } = await publishedEvent(t.owner.token, t.org.id, { quantity: 50, price_cents: 100 });
  const u = await register();
  const key = 'k-' + uniq();
  const rs = settled(await fanOut(30, () => buyTicket(u.token, event.id, line(tt.id, 2), key)));
  assert.deepEqual(histogram(rs), { '201': 30 });
  assert.equal(new Set(rs.map((r) => r.text)).size, 1, 'identical bodies');
  assert.equal(psql(`select count(*) from orders where user_id='${u.user.id}'`), '1');
  assert.equal(await remaining(event.id, tt.id), 48);
  assert.equal(psql(`select count(*) from idempotency_keys where user_id='${u.user.id}' and key='${key}'`), '1');
});

test('T04-66 same key, two different bodies x15 each: one winner body, the rest conflict', async () => {
  const t = await setupTenant();
  const { event, tt } = await publishedEvent(t.owner.token, t.org.id, { quantity: 50, price_cents: 100 });
  const u = await register();
  const key = 'k-' + uniq();
  const rs = settled(await fanOut(30, (i) => buyTicket(u.token, event.id, line(tt.id, i % 2 ? 2 : 3), key)));
  noServerError(rs);
  const wins = rs.map((r, i) => ({ r, qty: i % 2 ? 2 : 3 })).filter((x) => x.r.status === 201);
  const winQty = wins[0]!.qty;
  assert.ok(wins.every((x) => x.qty === winQty), 'only one body wins');
  assert.equal(wins.length, 15);
  assert.equal(new Set(wins.map((x) => x.r.body.order.id)).size, 1);
  const losers = rs.filter((_, i) => (i % 2 ? 2 : 3) !== winQty);
  assert.deepEqual(histogram(losers), { '409:idempotency_conflict': 15 });
  assert.equal(psql(`select count(*) from orders where user_id='${u.user.id}'`), '1');
  assert.equal(await remaining(event.id, tt.id), 50 - winQty);
});

test('T04-67 same key, unfillable body x20: nothing stored, key reusable after capacity frees', async () => {
  const t = await setupTenant();
  const { event, tt } = await publishedEvent(t.owner.token, t.org.id, { quantity: 2, price_cents: 100, max_per_order: 2 });
  const filler = await register();
  const hold = await buyTicket(filler.token, event.id, line(tt.id, 2));
  expectStatus(hold, 201);
  const u = await register();
  const key = 'k-' + uniq();
  const rs = settled(await fanOut(20, () => buyTicket(u.token, event.id, line(tt.id, 1), key)));
  assert.deepEqual(histogram(rs), { '409:sold_out': 20 });
  assert.equal(psql(`select count(*) from idempotency_keys where user_id='${u.user.id}' and key='${key}'`), '0');
  expectStatus(await api('POST', `/orders/${hold.body.order.id}/cancel`, { token: filler.token }), 200);
  const retry = await buyTicket(u.token, event.id, line(tt.id, 1), key);
  expectStatus(retry, 201);
  assert.equal(psql(`select count(*) from orders where user_id='${u.user.id}'`), '1');
});

async function pendingOrder(price = 1000, qty = 2) {
  const t = await setupTenant();
  const { event, tt } = await publishedEvent(t.owner.token, t.org.id, { quantity: 100, price_cents: price });
  const u = await register();
  const o = await buyTicket(u.token, event.id, line(tt.id, qty));
  expectStatus(o, 201);
  return { t, event, tt, u, order: o.body.order, qty };
}

test('T04-68 double pay x30: one 200, one ticket set, one ledger row', async () => {
  const f = await pendingOrder(1000, 3);
  const rs = settled(await fanOut(30, () => payOrder(f.u.token, f.order.id)));
  noServerError(rs);
  assert.deepEqual(histogram(rs), { '200': 1, '409:invalid_order_state': 29 });
  assert.equal(psql(`select count(*) from tickets where order_id='${f.order.id}'`), '3');
  assert.equal(psql(`select count(*)||','||sum(amount_cents) from ledger where order_id='${f.order.id}' and type='payment'`), '1,3000');
  const [sold, held] = counters(f.tt.id);
  assert.deepEqual([sold, held], [3, 0]);
});

test('T04-69 pay vs cancel: 40 orders, one of each fired together', async () => {
  const t = await setupTenant();
  const { event, tt } = await publishedEvent(t.owner.token, t.org.id, { quantity: 200, price_cents: 100 });
  const u = await register();
  const os = settled(await fanOut(40, () => buyTicket(u.token, event.id, line(tt.id, 2)))).map((r) => r.body.order.id as string);
  const rs = settled(await fanOut(80, (i) => (i % 2 ? api('POST', `/orders/${os[i >> 1]}/cancel`, { token: u.token }) : payOrder(u.token, os[i >> 1]!))));
  noServerError(rs);
  let paid = 0;
  for (let k = 0; k < 40; k++) {
    const pay = rs[2 * k]!, can = rs[2 * k + 1]!;
    const status = psql(`select status from orders where id='${os[k]}'`);
    assert.ok(status === 'paid' || status === 'cancelled', `order ${k} ended ${status}`);
    assert.ok([pay.status, can.status].filter((s) => s === 200).length === 1, `order ${k}: ${pay.status}/${can.status}`);
    const tickets = Number(psql(`select count(*) from tickets where order_id='${os[k]}'`));
    const ledger = Number(psql(`select count(*) from ledger where order_id='${os[k]}'`));
    if (status === 'paid') { paid++; assert.equal(pay.status, 200); assert.equal(tickets, 2); assert.equal(ledger, 1); } else {
      assert.equal(can.status, 200); assert.equal(tickets, 0); assert.equal(ledger, 0);
    }
  }
  const [sold, held] = counters(tt.id);
  assert.deepEqual([sold, held], [paid * 2, 0]);
  assert.equal(await remaining(event.id, tt.id), 200 - paid * 2);
});

test('T04-70 10 declines racing 10 good cards: at most one success', async () => {
  const f = await pendingOrder(500, 1);
  const rs = settled(await fanOut(20, (i) => payOrder(f.u.token, f.order.id, i % 2 ? CARD_DECLINE : undefined)));
  noServerError(rs);
  const h = histogram(rs);
  assert.equal(h['200'], 1, JSON.stringify(h));
  for (const k of Object.keys(h)) assert.ok(['200', '402:payment_declined', '409:invalid_order_state'].includes(k), `unexpected ${k}`);
  assert.equal(psql(`select status from orders where id='${f.order.id}'`), 'paid');
  assert.equal(psql(`select count(*) from ledger where order_id='${f.order.id}'`), '1');
  assert.equal(psql(`select count(*) from tickets where order_id='${f.order.id}'`), '1');
});

test('T04-72 stampede of GETs and cancels on one order never double-releases', async () => {
  const f = await pendingOrder(100, 4);
  const rs = settled(await fanOut(50, (i) => (i % 5 === 0 ? api('POST', `/orders/${f.order.id}/cancel`, { token: f.u.token }) : api('GET', `/orders/${f.order.id}`, { token: f.u.token }))));
  noServerError(rs);
  const h = histogram(rs);
  assert.equal(h['200'], 50 - (h['409:invalid_order_state'] ?? 0));
  assert.equal(psql(`select status from orders where id='${f.order.id}'`), 'cancelled');
  assert.deepEqual(counters(f.tt.id).slice(0, 2), [0, 0], 'held never negative, released once');
  assert.equal(await remaining(f.event.id, f.tt.id), 100);
});
