// Step 04 rows that must wait for ORDER_HOLD_SECONDS (test stack runs with 3). Run via `npm run test:slow` (concurrency 1).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  api, buyTicket, CARD_OK, expectError, expectStatus, HOLD_SECONDS, payOrder, psql, publishedEvent, register, setupTenant, waitHealthy,
  type Res,
} from '../helpers.ts';

const skip = HOLD_SECONDS > 10 ? `ORDER_HOLD_SECONDS=${HOLD_SECONDS} is too long for slow tests; use docker-compose.test.yml (ORDER_HOLD_SECONDS=3)` : false;
if (skip) console.warn(`SKIPPING tests/slow/expiry.test.ts: ${skip}`);

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const sleepUntil = (t: number) => sleep(Math.max(0, t - Date.now()));
const line = (ttId: string, quantity = 1) => [{ ticket_type_id: ttId, quantity }];
const remaining = async (eventId: string, ttId: string): Promise<number> =>
  (await api('GET', `/events/${eventId}`)).body.ticket_types.find((t: any) => t.id === ttId).remaining;

async function pending(qty = 2, tt: Record<string, unknown> = {}) {
  const t = await setupTenant();
  const { event, tt: ticketType } = await publishedEvent(t.owner.token, t.org.id, { quantity: 20, price_cents: 100, ...tt });
  const u = await register();
  const o = await buyTicket(u.token, event.id, line(ticketType.id, qty));
  expectStatus(o, 201);
  return { t, event, tt: ticketType, u, order: o.body.order, expiresAt: Date.parse(o.body.order.expires_at) };
}

test('T04-75 hold expiry: list shows expired, remaining restored, GET at expires_at never pending', { skip, timeout: 30_000 }, async () => {
  const f = await pending(3);
  assert.equal(await remaining(f.event.id, f.tt.id), 17);
  // poll GET across the boundary: anything observed at or after expires_at must be expired
  const seen: [number, string][] = [];
  let done = false;
  const poller = (async () => {
    while (!done) {
      const sent = Date.now();
      const r = await api('GET', `/orders/${f.order.id}`, { token: f.u.token });
      seen.push([sent, r.body.order.status]);
      await sleep(50);
    }
  })();
  await sleepUntil(f.expiresAt + 1500);
  done = true;
  await poller;
  for (const [sent, status] of seen) if (sent >= f.expiresAt + 5) assert.equal(status, 'expired', `status ${status} at +${sent - f.expiresAt} ms`);
  assert.ok(seen.some(([, s]) => s === 'pending'), 'sanity: saw pending before expiry');
  assert.equal(seen.at(-1)![1], 'expired');
  const list = await api('GET', '/me/orders', { token: f.u.token });
  assert.equal(list.body.items[0].status, 'expired');
  assert.equal(await remaining(f.event.id, f.tt.id), 20);
  assert.deepEqual(psql(`select sold||','||held from ticket_types where id='${f.tt.id}'`), '0,0');
  assert.equal(psql(`select count(*) from tickets where order_id='${f.order.id}'`), '0');
  assert.equal(psql(`select count(*) from ledger where order_id='${f.order.id}'`), '0');
});

test('T04-76 pay and cancel after expires_at are invalid_order_state, inventory restored', { skip, timeout: 30_000 }, async () => {
  const a = await pending(2);
  const b = await pending(2);
  await sleepUntil(Math.max(a.expiresAt, b.expiresAt) + 100);
  expectError(await payOrder(a.u.token, a.order.id), 409, 'invalid_order_state');
  expectError(await api('POST', `/orders/${b.order.id}/cancel`, { token: b.u.token }), 409, 'invalid_order_state');
  expectError(await payOrder(a.u.token, a.order.id, CARD_OK), 409, 'invalid_order_state');
  for (const f of [a, b]) {
    assert.equal(psql(`select status from orders where id='${f.order.id}'`), 'expired');
    assert.equal(await remaining(f.event.id, f.tt.id), 20);
    assert.equal(psql(`select sold||','||held from ticket_types where id='${f.tt.id}'`), '0,0');
  }
  // a replay of the original create is still the stored 201 snapshot
  const replayKey = `k-${Date.now()}`;
  const o = await buyTicket(a.u.token, a.event.id, line(a.tt.id, 1), replayKey);
  expectStatus(o, 201);
  await sleepUntil(Date.parse(o.body.order.expires_at) + 100);
  const again = await buyTicket(a.u.token, a.event.id, line(a.tt.id, 1), replayKey);
  assert.equal(again.status, 201);
  assert.equal(again.text, o.text);
  assert.equal(await remaining(a.event.id, a.tt.id), 20, 'replay does not hold again');
});

test('expired inventory is immediately buyable again', { skip, timeout: 30_000 }, async () => {
  const f = await pending(2, { quantity: 2, max_per_order: 2 });
  const other = await register();
  expectError(await buyTicket(other.token, f.event.id, line(f.tt.id, 1)), 409, 'sold_out');
  await sleepUntil(f.expiresAt + 100);
  expectStatus(await buyTicket(other.token, f.event.id, line(f.tt.id, 2)), 201);
});

test('T04-71 pay and cancel racing the expiry boundary: no 200 after expires_at', { skip, timeout: 60_000 }, async () => {
  const t = await setupTenant();
  const { event, tt } = await publishedEvent(t.owner.token, t.org.id, { quantity: 100, price_cents: 100 });
  const u = await register();
  const os = (await Promise.all(Array.from({ length: 30 }, () => buyTicket(u.token, event.id, line(tt.id, 1))))).map((r) => {
    expectStatus(r, 201);
    return r.body.order;
  });
  const exp = Math.max(...os.map((o) => Date.parse(o.expires_at)));
  const minExp = Math.min(...os.map((o) => Date.parse(o.expires_at)));
  assert.ok(exp - minExp < 2000, 'orders created close together');
  const results: { i: number; kind: 'pay' | 'cancel'; sent: number; r: Res }[] = [];
  await Promise.all(os.map(async (o, i) => {
    // spread requests from 600 ms before to 600 ms after this order's expiry
    await sleepUntil(Date.parse(o.expires_at) + (i - 15) * 40);
    const kind = i % 2 ? 'cancel' : 'pay';
    const sent = Date.now();
    const r = kind === 'pay' ? await payOrder(u.token, o.id) : await api('POST', `/orders/${o.id}/cancel`, { token: u.token });
    results.push({ i, kind, sent, r });
  }));
  let paid = 0;
  for (const { i, kind, r } of results) {
    const o = os[i]!;
    assert.ok(r.status === 200 || (r.status === 409 && r.body.error.code === 'invalid_order_state'), `${kind} ${i}: ${r.status} ${r.text.slice(0, 120)}`);
    const status = psql(`select status from orders where id='${o.id}'`);
    if (r.status === 200 && kind === 'pay') {
      paid++;
      assert.equal(status, 'paid');
      assert.equal(psql(`select (paid_at < expires_at)::text from orders where id='${o.id}'`), 'true', `paid after expiry: order ${i}`);
    } else if (r.status === 200) assert.equal(status, 'cancelled');
    else assert.equal(status, 'expired', `${kind} ${i} refused but order is ${status}`);
  }
  await sleep(1500);
  assert.equal(psql(`select count(*) from orders where event_id='${event.id}' and status='paid' and paid_at >= expires_at`), '0');
  assert.equal(psql(`select count(*) from orders where event_id='${event.id}' and status='pending'`), '0');
  assert.equal(psql(`select sold||','||held from ticket_types where id='${tt.id}'`), `${paid},0`);
  assert.equal(psql(`select count(*) from ledger l join orders o on o.id=l.order_id where o.event_id='${event.id}'`), String(paid));
  assert.equal(await remaining(event.id, tt.id), 100 - paid);
});

test('T04-77 api restart mid-hold: the order still expires on schedule', { skip, timeout: 90_000 }, async () => {
  const f = await pending(2);
  execFileSync('docker', ['compose', 'restart', 'app'], { stdio: 'ignore' });
  await waitHealthy();
  await sleepUntil(f.expiresAt + 1500);
  const g = await api('GET', `/orders/${f.order.id}`, { token: f.u.token });
  assert.equal(g.body.order.status, 'expired');
  assert.equal(await remaining(f.event.id, f.tt.id), 20);
  assert.equal(psql(`select held from ticket_types where id='${f.tt.id}'`), '0');
});
