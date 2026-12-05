// Addendum B seat races [C]. Fresh tenant per test, <= 100 requests in flight, every request must get a normal answer.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createEvent, expectStatus, fanOut, histogram, orgInvariants, payOrder, publishEvent, register, setupTenant } from '../helpers.ts';
import {
  buySeats, getOrder, heldCounter, labels, makeOverdue, order, orderStatus, noServerError, seatedEvent, seatedType, settled, soldCounter, statusOf,
  countStatus, until, users,
} from '../seats-transfers-helpers.ts';

const clean = (orgId: string) => assert.deepEqual(orgInvariants(orgId), [], 'check-invariants.sql reports violations for this org');

test('ADD-2.C.1 30 buyers race for overlapping 3-seat sets: no 5xx, each seat held at most once, held counter agrees', async () => {
  const f = await seatedEvent(20);
  const us = await users(30);
  const want = (i: number) => { const s = i % 18; return [`A${s + 1}`, `A${s + 2}`, `A${s + 3}`]; };
  const rs = settled(await fanOut(30, (i) => buySeats(us[i]!.token, f.event.id, f.tt.id, want(i))));
  noServerError(rs);
  const h = histogram(rs);
  assert.deepEqual(Object.keys(h).filter((k) => k !== '201' && k !== '409:seat_unavailable'), [], `unexpected answers ${JSON.stringify(h)}`);
  assert.ok((h['201'] ?? 0) >= 1, 'at least one buyer wins');
  const taken = new Set<string>();
  rs.forEach((r, i) => {
    if (r.status !== 201) return;
    for (const s of want(i)) { assert.ok(!taken.has(s), `seat ${s} sold to two orders`); taken.add(s); }
  });
  const m = await statusOf(f.event.id, f.tt.id);
  assert.equal(countStatus(m, 'held'), taken.size);
  assert.deepEqual(Object.keys(m).filter((s) => m[s] === 'held').sort(), [...taken].sort());
  assert.equal(heldCounter(f.tt.id), taken.size, 'held counter == held seats');
  assert.equal(heldCounter(f.tt.id), (h['201'] ?? 0) * 3);
  clean(f.t.org.id);
});

test('ADD-2.C.2 60 buyers fight for the same single seat: exactly one 201', async () => {
  const f = await seatedEvent(5);
  const us = await users(60);
  const rs = settled(await fanOut(60, (i) => buySeats(us[i]!.token, f.event.id, f.tt.id, i % 2 ? ['a3'] : ['A3'])));
  noServerError(rs);
  assert.deepEqual(histogram(rs), { '201': 1, '409:seat_unavailable': 59 });
  assert.equal((await statusOf(f.event.id, f.tt.id)).A3, 'held');
  assert.equal(heldCounter(f.tt.id), 1);
  clean(f.t.org.id);
});

test('ADD-2.C.3 same key, same seats in any order, fired 12 times at once: one order, replays for the rest', async () => {
  const f = await seatedEvent(6);
  const b = await register();
  const rs = settled(await fanOut(12, (i) => buySeats(b.token, f.event.id, f.tt.id, i % 2 ? ['A1', 'A2'] : ['a2', 'a1'], 'same-key-seats')));
  noServerError(rs);
  assert.deepEqual(histogram(rs), { '201': 12 });
  assert.equal(new Set(rs.map((r) => r.body.order.id)).size, 1);
  assert.equal(heldCounter(f.tt.id), 2);
  assert.equal(countStatus(await statusOf(f.event.id, f.tt.id), 'held'), 2);
  clean(f.t.org.id);
});

test('ADD-2.C.4 crossing multi-type orders in opposite line order: no deadlock, no 5xx, exactly one wins', async () => {
  const t = await setupTenant();
  const ev = await createEvent(t.owner.token, t.org.id);
  const t1 = await seatedType(t.owner.token, t.org.id, ev.id, ['A1', 'A2'], { name: 'One' });
  const t2 = await seatedType(t.owner.token, t.org.id, ev.id, ['B1', 'B2'], { name: 'Two' });
  await publishEvent(t.owner.token, t.org.id, ev.id);
  const us = await users(20);
  const rs = settled(await fanOut(20, (i) => order(us[i]!.token, ev.id, i % 2
    ? [{ ticket_type_id: t1.id, seats: ['A1'] }, { ticket_type_id: t2.id, seats: ['B1'] }]
    : [{ ticket_type_id: t2.id, seats: ['b1'] }, { ticket_type_id: t1.id, seats: ['a1'] }])));
  noServerError(rs);
  assert.deepEqual(histogram(rs), { '201': 1, '409:seat_unavailable': 19 });
  assert.equal(heldCounter(t1.id), 1);
  assert.equal(heldCounter(t2.id), 1);
  clean(t.org.id);
});

test('ADD-2.C.5 pay vs expiry on 20 seated orders: each ends paid with the seat sold, or expired with the seat available', async () => {
  const f = await seatedEvent(20);
  const us = await users(20);
  const orders = await Promise.all(us.map(async (u, i) => {
    const r = await buySeats(u.token, f.event.id, f.tt.id, [`A${i + 1}`]);
    expectStatus(r, 201);
    return r.body.order.id as string;
  }));
  orders.forEach(makeOverdue);
  const rs = settled(await fanOut(20, (i) => payOrder(us[i]!.token, orders[i]!)));
  noServerError(rs);
  const m = await until(() => statusOf(f.event.id, f.tt.id), (x) => countStatus(x, 'held') === 0);
  let paid = 0;
  for (let i = 0; i < 20; i++) {
    const st = orderStatus(orders[i]!);
    assert.ok(st === 'paid' || st === 'expired', `order ${i} ended ${st}`);
    assert.equal(rs[i]!.status === 200, st === 'paid', `pay answer ${rs[i]!.status} disagrees with final status ${st}`);
    assert.equal(m[`A${i + 1}`], st === 'paid' ? 'sold' : 'available');
    if (st === 'paid') {
      paid++;
      const g = await getOrder(us[i]!.token, orders[i]!);
      assert.deepEqual(g.body.tickets.map((k: any) => k.seat), [`A${i + 1}`]);
    }
  }
  assert.equal(soldCounter(f.tt.id), paid);
  assert.equal(heldCounter(f.tt.id), 0);
  clean(f.t.org.id);
});

test('ADD-2.C.6 re-buying freed seats while the sweeper releases them: nobody holds a seat twice', async () => {
  const f = await seatedEvent(10);
  const first = await users(10);
  const held = await Promise.all(first.map(async (u, i) => {
    const r = await buySeats(u.token, f.event.id, f.tt.id, [`A${i + 1}`]);
    expectStatus(r, 201);
    return r.body.order.id as string;
  }));
  held.forEach(makeOverdue);
  const second = await users(10);
  const rs = settled(await fanOut(10, (i) => buySeats(second[i]!.token, f.event.id, f.tt.id, [`A${i + 1}`])));
  noServerError(rs);
  for (const k of Object.keys(histogram(rs))) assert.ok(k === '201' || k === '409:seat_unavailable', k);
  const m = await until(() => statusOf(f.event.id, f.tt.id), (x) => countStatus(x, 'held') === (histogram(rs)['201'] ?? 0));
  assert.equal(countStatus(m, 'held'), histogram(rs)['201'] ?? 0);
  assert.equal(heldCounter(f.tt.id), countStatus(m, 'held'));
  clean(f.t.org.id);
});
