// Step 06 concurrency rows T06-33..41 and 46. Fresh tenant per test, <= 100 requests in flight per phase.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import {
  api, buyTicket, expectStatus, fanOut, histogram, orgInvariants, payOrder, psql, publishedEvent, register, setupTenant, type Actor,
} from '../helpers.ts';
import {
  cancelOrderHttp, counters, join, joinMany, leave, line, me, myOrders, patchTt, pendingOf, posOf, positions, refundTickets, remaining,
  settled, soldOutTt, users, waitlistRows, noServerError,
} from '../waitlist-helpers.ts';

const clean = (orgId: string) => assert.deepEqual(orgInvariants(orgId), [], 'check-invariants.sql reports violations for this org');

// T06-46: the whole-database invariant script must show no waitlist branch after this file.
after(() => {
  const out = execFileSync('docker', ['compose', 'exec', '-T', 'db', 'psql', '-U', 'gatehouse', '-d', 'gatehouse', '-At', '-f', '-'], {
    encoding: 'utf8', input: readFileSync('scripts/check-invariants.sql', 'utf8'),
  });
  const bad = out.split('\n').filter((l) => /^(waitlist_|promoted_)/.test(l));
  assert.deepEqual(bad, [], 'T06-46: waitlist invariants violated somewhere in the database');
});

const rounds = async (n: number, batch: number, fn: (i: number) => Promise<void>) => {
  for (let i = 0; i < n; i += batch) await Promise.all(Array.from({ length: Math.min(batch, n - i) }, (_, j) => fn(i + j)));
};

test('T06-33 30 parallel joins: positions are exactly 1..30, unique, me agrees; 3 runs', async () => {
  for (let run = 0; run < 3; run++) {
    const f = await soldOutTt(1);
    const us = await users(30);
    const rs = settled(await fanOut(30, (i) => join(us[i]!.token, f.event.id, f.tt.id)));
    noServerError(rs);
    assert.deepEqual(histogram(rs), { '201': 30 });
    const got = rs.map((r) => r.body.position).sort((a, b) => a - b);
    assert.deepEqual(got, Array.from({ length: 30 }, (_, i) => i + 1));
    const mine = await Promise.all(us.map((u) => posOf(u, f.event.id, f.tt.id)));
    assert.deepEqual(mine, rs.map((r) => r.body.position), 'me agrees with the join response');
    assert.equal(waitlistRows(f.tt.id), 30);
    clean(f.t.org.id);
  }
});

test('T06-34 same user joins 10 times in parallel: one 201, nine already_on_waitlist', async () => {
  const f = await soldOutTt(1);
  const u = await register();
  const rs = settled(await fanOut(10, () => join(u.token, f.event.id, f.tt.id)));
  noServerError(rs);
  assert.deepEqual(histogram(rs), { '201': 1, '409:already_on_waitlist': 9 });
  assert.equal(waitlistRows(f.tt.id), 1);
  assert.equal(await posOf(u, f.event.id, f.tt.id), 1);
  clean(f.t.org.id);
});

test('T06-35 qty 2 sold out, 5 waiting: 2 cancels race 20 public buyers; exactly 2 promoted, public all sold_out', async () => {
  const f = await soldOutTt(2);
  const ws = await joinMany(f.event.id, f.tt.id, 5);
  const pubs = await users(20);
  const rs = settled(await fanOut(22, (i) => i < 2
    ? cancelOrderHttp(f.buyers[i]!.token, f.orders[i].id)
    : buyTicket(pubs[i - 2]!.token, f.event.id, line(f.tt.id))));
  noServerError(rs);
  assert.deepEqual(histogram(rs.slice(0, 2)), { '200': 2 });
  assert.deepEqual(histogram(rs.slice(2)), { '409:sold_out': 20 });
  assert.deepEqual(await positions(ws, f.event.id, f.tt.id), [null, null, 1, 2, 3]);
  for (const u of ws.slice(0, 2)) assert.equal((await pendingOf(u.token)).length, 1);
  for (const u of pubs) assert.equal((await myOrders(u.token)).length, 0);
  assert.equal(await remaining(f.event.id, f.tt.id), 0);
  assert.equal(counters(f.tt.id), '0,2');
  clean(f.t.org.id);
});

test('T06-36 head of line leaves while a release promotes, 20 rounds: leave 204 XOR promoted, never both', async () => {
  let leftFirst = 0, promotedFirst = 0;
  await rounds(20, 10, async () => {
    const f = await soldOutTt(1);
    const [a, b] = await joinMany(f.event.id, f.tt.id, 2);
    const [l, c] = settled(await Promise.allSettled([leave(a!.token, f.event.id, f.tt.id), cancelOrderHttp(f.buyers[0]!.token, f.orders[0].id)]));
    noServerError([l!, c!]);
    expectStatus(c!, 200);
    const aOrders = await pendingOf(a!.token);
    const bOrders = await pendingOf(b!.token);
    if (l!.status === 204) {
      leftFirst++;
      assert.equal(aOrders.length, 0, 'leaver must not also be promoted');
      assert.equal(bOrders.length, 1, 'next person promoted when the head left first');
      assert.equal(await posOf(b!, f.event.id, f.tt.id), null);
    } else {
      assert.equal(l!.status, 404, `leave: ${l!.status} ${l!.text}`);
      promotedFirst++;
      assert.equal(aOrders.length, 1, 'head was promoted');
      assert.equal(bOrders.length, 0);
      assert.equal(await posOf(b!, f.event.id, f.tt.id), 1);
    }
    assert.equal(await posOf(a!, f.event.id, f.tt.id), null);
    clean(f.t.org.id);
  });
  assert.equal(leftFirst + promotedFirst, 20);
});

test('T06-37 join racing a release, 20 rounds: 409 not_sold_out or 201 then promoted; never a waiter on a type with stock', async () => {
  await rounds(20, 10, async () => {
    const f = await soldOutTt(1);
    const u = await register();
    const [j, c] = settled(await Promise.allSettled([join(u.token, f.event.id, f.tt.id), cancelOrderHttp(f.buyers[0]!.token, f.orders[0].id)]));
    noServerError([j!, c!]);
    expectStatus(c!, 200);
    if (j!.status === 201) {
      assert.equal((await pendingOf(u.token)).length, 1, 'joined, so promoted');
      assert.equal(await posOf(u, f.event.id, f.tt.id), null);
      assert.equal(await remaining(f.event.id, f.tt.id), 0);
    } else {
      assert.equal(j!.status, 409);
      assert.equal(j!.body.error.code, 'not_sold_out');
      assert.equal(waitlistRows(f.tt.id), 0);
      assert.equal(await remaining(f.event.id, f.tt.id), 1);
    }
    clean(f.t.org.id);
  });
});

test('T06-38 10 refunds on a 10-ticket order with 10 waiters: 10 promotions, one per unit, FIFO, none twice', async () => {
  const t = await setupTenant();
  const { event, tt } = await publishedEvent(t.owner.token, t.org.id, { quantity: 10, price_cents: 300 });
  const buyer = await register();
  const o = await buyTicket(buyer.token, event.id, line(tt.id, 10));
  expectStatus(o, 201);
  const p = await payOrder(buyer.token, o.body.order.id);
  expectStatus(p, 200);
  const tickets: any[] = p.body.tickets;
  assert.equal(tickets.length, 10);
  const ws = await joinMany(event.id, tt.id, 10);
  const rs = settled(await fanOut(10, (i) => refundTickets(t.owner.token, t.org.id, o.body.order.id, [tickets[i].id])));
  noServerError(rs);
  assert.deepEqual(histogram(rs), { '201': 10 });
  for (const u of ws) assert.equal((await pendingOf(u.token)).length, 1, 'each waiter promoted exactly once');
  assert.deepEqual(await positions(ws, event.id, tt.id), Array(10).fill(null));
  const order = psql(`select user_id from orders where org_id='${t.org.id}' and source='waitlist' order by created_at, id`).split('\n');
  assert.deepEqual(order, ws.map((u) => u.user.id), 'promotions happened in line order');
  assert.equal(await remaining(event.id, tt.id), 0);
  assert.equal(counters(tt.id), '0,10');
  clean(t.org.id);
});

test('T06-39 pay and cancel of promoted orders racing, causing a chain: nobody promoted twice', async () => {
  const f = await soldOutTt(10);
  const ws = await joinMany(f.event.id, f.tt.id, 20);
  const rs1 = settled(await fanOut(10, (i) => cancelOrderHttp(f.buyers[i]!.token, f.orders[i].id)));
  assert.deepEqual(histogram(rs1), { '200': 10 });
  const promoted = new Map<number, any>();
  for (let i = 0; i < 10; i++) promoted.set(i, (await pendingOf(ws[i]!.token))[0]);
  assert.ok([...promoted.values()].every(Boolean), 'first ten promoted');
  // even: pay, odd: cancel (five cancels promote waiters 10..14); 20 calls, each promoted order hit twice (pay + cancel race)
  const rs2 = settled(await fanOut(20, (i) => (i < 10
    ? (i % 2 ? cancelOrderHttp(ws[i]!.token, promoted.get(i).id) : payOrder(ws[i]!.token, promoted.get(i).id))
    : (i % 2 ? payOrder(ws[i - 10]!.token, promoted.get(i - 10).id) : cancelOrderHttp(ws[i - 10]!.token, promoted.get(i - 10).id)))));
  noServerError(rs2);
  const h2 = histogram(rs2);
  assert.ok(Object.keys(h2).every((k) => k === '200' || k === '409:invalid_order_state'), JSON.stringify(h2));
  assert.equal(h2['200'], 10, 'exactly one of pay/cancel wins per promoted order');
  const firstTen = ws.slice(0, 10).map((u) => `'${u.user.id}'`).join(',');
  const cancelledN = Number(psql(`select count(*) from orders where org_id='${f.t.org.id}' and source='waitlist' and status='cancelled' and user_id in (${firstTen})`));
  const paidN = Number(psql(`select count(*) from orders where org_id='${f.t.org.id}' and source='waitlist' and status='paid' and user_id in (${firstTen})`));
  assert.equal(cancelledN + paidN, 10);
  const total = Number(psql(`select count(*) from orders where org_id='${f.t.org.id}' and source='waitlist'`));
  const distinct = Number(psql(`select count(distinct user_id) from orders where org_id='${f.t.org.id}' and source='waitlist'`));
  assert.equal(total, 10 + cancelledN, 'one chained promotion per cancelled promoted order');
  assert.equal(total, distinct, 'no user promoted twice');
  const waitingNow = waitlistRows(f.tt.id);
  assert.equal(waitingNow, 10 - cancelledN);
  assert.equal(await remaining(f.event.id, f.tt.id), 0);
  const left = await positions(ws.slice(10 + cancelledN), f.event.id, f.tt.id);
  assert.deepEqual(left, Array.from({ length: waitingNow }, (_, i) => i + 1), 'positions contiguous from 1');
  clean(f.t.org.id);
});

test('T06-40 quantity PATCH +5 racing 20 joiners on a full type: no waiter left with stock, counts add up', async () => {
  const f = await soldOutTt(2);
  const us = await users(20);
  const rs = settled(await fanOut(21, (i) => i < 20
    ? join(us[i]!.token, f.event.id, f.tt.id)
    : patchTt(f.t.owner.token, f.t.org.id, f.event.id, f.tt.id, { quantity: 7 })));
  noServerError(rs);
  expectStatus(rs[20]!, 200);
  const h = histogram(rs.slice(0, 20));
  assert.ok(Object.keys(h).every((k) => k === '201' || k === '409:not_sold_out'), JSON.stringify(h));
  const joined = h['201'] ?? 0;
  const promotedN = Number(psql(`select count(*) from orders where org_id='${f.t.org.id}' and source='waitlist'`));
  assert.equal(promotedN, Math.min(joined, 5), 'promoted = units added (capped by joiners)');
  assert.equal(waitlistRows(f.tt.id), Math.max(0, joined - 5));
  assert.equal(await remaining(f.event.id, f.tt.id), 5 - promotedN);
  assert.equal(counters(f.tt.id), `0,${2 + promotedN}`);
  clean(f.t.org.id);
});

test('T06-41 15 waiters leave in parallel while one release occurs: contiguous positions, one promoted', async () => {
  const f = await soldOutTt(1);
  const ws = await joinMany(f.event.id, f.tt.id, 20);
  const rs = settled(await fanOut(16, (i) => i < 15
    ? leave(ws[5 + i]!.token, f.event.id, f.tt.id)
    : cancelOrderHttp(f.buyers[0]!.token, f.orders[0].id)));
  noServerError(rs);
  assert.deepEqual(histogram(rs.slice(0, 15)), { '204': 15 });
  assert.equal(rs[15]!.status, 200);
  assert.equal((await pendingOf(ws[0]!.token)).length, 1, 'head promoted');
  assert.deepEqual(await positions(ws, f.event.id, f.tt.id), [null, 1, 2, 3, 4, ...Array(15).fill(null)]);
  assert.equal(waitlistRows(f.tt.id), 4);
  clean(f.t.org.id);
});
