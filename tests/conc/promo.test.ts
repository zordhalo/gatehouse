// Addendum B concurrency: promo code redemption caps, once-per-user, idempotency, PATCH races, expiry races, storm + invariants.
// Fresh tenant per test, bursts <= 100. IDs follow docs/research/addendum-02/05-spec-lawyer.md (U20-U22, U32, P05, P41).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { api, cancelEvent, expectStatus, fanOut, histogram, listAll, orgInvariants, payOrder, psql, refund, register, uniq, type Actor, type Res } from '../helpers.ts';
import {
  cancelOrderHttp, createPromo, dbRedemptions, fixture, line, mkPromo, noServerError, orderWithPromo, patchPromo, pricedEvent, promoPath, redemptions, settled,
  sleep, users,
} from '../addendum-b-helpers.ts';

const live = (promoId: string) =>
  Number(psql(`select count(*) from orders where promo_code_id='${promoId}' and status in ('pending','paid','partially_refunded','refunded')`));
const clean = (orgId: string) => assert.deepEqual(orgInvariants(orgId), [], 'check-invariants.sql reports violations for this org');
const rnd = (n: number) => Math.floor(Math.random() * n);

test('ADD-2.U20 50 users race one code with max_redemptions 10: exactly 10 get it, 40 are exhausted, counter is 10', async () => {
  const f = await fixture({ price: 1000, quantity: 200 });
  const p = await mkPromo(f.owner, f.orgId, f.event.id, { max_redemptions: 10, discount_value: 20 });
  const us = await users(50);
  const rs = settled(await fanOut(50, (i) => orderWithPromo(us[i]!.token, f.event.id, line(f.tt.id, 1 + (i % 3)), i % 2 ? p.code : p.code.toLowerCase())));
  noServerError(rs);
  assert.deepEqual(histogram(rs), { '201': 10, '409:promo_code_exhausted': 40 });
  for (const r of rs.filter((x) => x.status === 201)) assert.equal(r.body.order.discount_cents, Math.floor(1000 * 20 / 100) * r.body.order.items[0].quantity);
  assert.equal(dbRedemptions(p.id), 10);
  assert.equal(await redemptions(f.owner, f.orgId, f.event.id, p.id), 10);
  assert.equal(live(p.id), 10);
  // the 40 losers left nothing behind
  const loserIds = us.filter((_, i) => rs[i]!.status !== 201).map((u) => u.user.id);
  assert.equal(psql(`select count(*) from orders where user_id = any(array[${loserIds.map((i) => `'${i}'`).join(',')}])`), '0');
  clean(f.orgId);
});

test('ADD-2.U20b max_redemptions 1, three rounds of 30 users: one winner each time', async () => {
  const f = await fixture({ price: 500, quantity: 500 });
  const us = await users(30);
  for (let round = 0; round < 3; round++) {
    const p = await mkPromo(f.owner, f.orgId, f.event.id, { max_redemptions: 1 });
    const rs = settled(await fanOut(30, (i) => orderWithPromo(us[i]!.token, f.event.id, line(f.tt.id), p.code)));
    noServerError(rs);
    assert.deepEqual(histogram(rs), { '201': 1, '409:promo_code_exhausted': 29 }, `round ${round}`);
    assert.equal(dbRedemptions(p.id), 1);
    assert.equal(live(p.id), 1);
  }
  clean(f.orgId);
});

test('ADD-2.U21 one user fires 20 orders with the same code under different keys: exactly one is created', async () => {
  const f = await fixture({ quantity: 200 });
  const [u] = await users(1);
  const p = await mkPromo(f.owner, f.orgId, f.event.id);
  const rs = settled(await fanOut(20, () => orderWithPromo(u!.token, f.event.id, line(f.tt.id, 2), p.code)));
  noServerError(rs);
  assert.deepEqual(histogram(rs), { '201': 1, '409:promo_code_already_used': 19 });
  assert.equal(dbRedemptions(p.id), 1);
  assert.equal(psql(`select count(*) from orders where user_id='${u!.user.id}'`), '1');
  clean(f.orgId);
});

test('ADD-2.U21b the same user with a capped code: one 201, the rest are 409 (used or exhausted), never two orders', async () => {
  const f = await fixture({ quantity: 200 });
  const [u] = await users(1);
  const p = await mkPromo(f.owner, f.orgId, f.event.id, { max_redemptions: 1 });
  const rs = settled(await fanOut(20, () => orderWithPromo(u!.token, f.event.id, line(f.tt.id), p.code)));
  noServerError(rs);
  const h = histogram(rs);
  assert.equal(h['201'], 1, JSON.stringify(h));
  assert.equal(Object.entries(h).filter(([k]) => k !== '201' && !['409:promo_code_already_used', '409:promo_code_exhausted'].includes(k)).length, 0, JSON.stringify(h));
  assert.equal(dbRedemptions(p.id), 1);
});

test('ADD-2.U22 20 concurrent requests with the same key and code: one order, one redemption, identical answers', async () => {
  const f = await fixture({ quantity: 200 });
  const [u] = await users(1);
  const p = await mkPromo(f.owner, f.orgId, f.event.id, { max_redemptions: 1 });
  const key = `k-${uniq()}`;
  const rs = settled(await fanOut(20, () => orderWithPromo(u!.token, f.event.id, line(f.tt.id, 2), p.code, key)));
  noServerError(rs);
  assert.deepEqual(histogram(rs), { '201': 20 });
  assert.equal(new Set(rs.map((r) => r.body.order.id)).size, 1);
  assert.equal(new Set(rs.map((r) => r.text)).size, 1, 'byte-identical replays');
  assert.equal(dbRedemptions(p.id), 1);
  assert.equal(psql(`select count(*) from orders where user_id='${u!.user.id}'`), '1');
});

test('ADD-2.P05 10 concurrent creates of the same new code (mixed case): one 201, nine promo_code_taken', async () => {
  const f = await fixture();
  const base = `RACE-${uniq().toUpperCase()}`.slice(0, 16);
  const rs = settled(await fanOut(10, (i) => createPromo(f.owner, f.orgId, f.event.id, { code: i % 2 ? base : base.toLowerCase(), discount_type: 'percent', discount_value: 10 })));
  noServerError(rs);
  assert.deepEqual(histogram(rs), { '201': 1, '409:promo_code_taken': 9 });
  assert.equal((await listAll(promoPath(f.orgId, f.event.id), f.owner)).filter((x) => x.code === base).length, 1);
});

test('ADD-2.P41 PATCH lowering max_redemptions races 40 redeemers: the cap is never exceeded, no 5xx, only legal answers', async () => {
  for (let round = 0; round < 3; round++) {
    const f = await fixture({ quantity: 300 });
    const p = await mkPromo(f.owner, f.orgId, f.event.id, { max_redemptions: 30 });
    const us = await users(40);
    const all = await Promise.all([
      fanOut(40, (i) => orderWithPromo(us[i]!.token, f.event.id, line(f.tt.id), p.code)),
      (async () => { await sleep(rnd(40)); return patchPromo(f.owner, f.orgId, f.event.id, p.id, { max_redemptions: 8 }); })(),
    ]);
    const rs = settled(all[0] as PromiseSettledResult<Res>[]);
    const pr = all[1];
    noServerError([...rs, pr]);
    assert.ok(pr.status === 200 || (pr.status === 409 && pr.body.error.code === 'max_redemptions_below_used'), `PATCH: ${pr.status} ${pr.text}`);
    for (const r of rs) assert.ok(r.status === 201 || (r.status === 409 && r.body.error.code === 'promo_code_exhausted'), `redeem: ${r.status} ${r.text.slice(0, 160)}`);
    const wins = rs.filter((r) => r.status === 201).length;
    const max = Number(psql(`select max_redemptions from promo_codes where id='${p.id}'`));
    assert.equal(dbRedemptions(p.id), wins);
    assert.equal(live(p.id), wins);
    assert.ok(wins <= max, `redemptions ${wins} exceed max_redemptions ${max}`);
    if (pr.status === 200) assert.equal(max, 8); else assert.equal(max, 30, 'a refused PATCH leaves the cap alone');
    clean(f.orgId);
  }
});

test('ADD-2.U32 a hold expiring while another user orders with a capped code: never over the cap, counter equals the live orders', async () => {
  const f = await fixture({ quantity: 400 });
  for (let round = 0; round < 5; round++) {
    const [a, b] = await users(2);
    const p = await mkPromo(f.owner, f.orgId, f.event.id, { max_redemptions: 1 });
    const o = await orderWithPromo(a!.token, f.event.id, line(f.tt.id), p.code);
    expectStatus(o, 201);
    psql(`update orders set expires_at = clock_timestamp() - interval '2 seconds' where id='${o.body.order.id}'`);
    const rs = settled(await fanOut(6, (i) => (i < 4 ? orderWithPromo(b!.token, f.event.id, line(f.tt.id), p.code) : api('GET', `/orders/${o.body.order.id}`, { token: a!.token }))));
    noServerError(rs);
    for (const r of rs.slice(0, 4)) assert.ok(r.status === 201 || r.status === 409, `order with code: ${r.status} ${r.text.slice(0, 160)}`);
    assert.ok(rs.slice(0, 4).filter((r) => r.status === 201).length <= 1, 'at most one order of b holds the code');
    // let the sweeper finish, then the counter must equal the live orders and never exceed the cap
    const deadline = Date.now() + 6000;
    while (live(p.id) > 1 && Date.now() < deadline) await sleep(100);
    await sleep(200);
    assert.equal(dbRedemptions(p.id), live(p.id), `round ${round}: counter drifted`);
    assert.ok(live(p.id) <= 1, `round ${round}: cap exceeded`);
    assert.equal(psql(`select status from orders where id='${o.body.order.id}'`), 'expired');
  }
  clean(f.orgId);
});

test('ADD-2.U33 cancel racing a second order of the same user: either order is legal, the counter matches and the user never holds two', async () => {
  const f = await fixture({ quantity: 400 });
  for (let round = 0; round < 5; round++) {
    const [a] = await users(1);
    const p = await mkPromo(f.owner, f.orgId, f.event.id);
    const first = await orderWithPromo(a!.token, f.event.id, line(f.tt.id), p.code);
    expectStatus(first, 201);
    const rs = settled(await fanOut(5, (i) => (i === 0 ? cancelOrderHttp(a!.token, first.body.order.id) : orderWithPromo(a!.token, f.event.id, line(f.tt.id), p.code))));
    noServerError(rs);
    for (const r of rs.slice(1)) assert.ok(r.status === 201 || (r.status === 409 && r.body.error.code === 'promo_code_already_used'), `${r.status} ${r.text.slice(0, 160)}`);
    assert.ok(rs.slice(1).filter((r) => r.status === 201).length <= 1);
    assert.equal(dbRedemptions(p.id), live(p.id));
    assert.ok(live(p.id) <= 1);
  }
  clean(f.orgId);
});

test('ADD-2.R11 storm: buyers with codes pay, cancel and get refunded while the event is cancelled; caps hold and the invariants are clean', async () => {
  const f = await fixture({ price: 700, fee: 90, bps: 1300, quantity: 600, max_per_order: 5 });
  const e2 = await pricedEvent(f.owner, f.orgId, { price: 450, fee: 25, bps: 500, quantity: 600, max_per_order: 5 });
  const codes = await Promise.all([
    mkPromo(f.owner, f.orgId, f.event.id, { max_redemptions: 12, discount_value: 15 }),
    mkPromo(f.owner, f.orgId, f.event.id, { max_redemptions: 5, discount_type: 'amount', discount_value: 300 }),
    mkPromo(f.owner, f.orgId, f.event.id, { discount_value: 100 }),
    mkPromo(f.owner, f.orgId, e2.event.id, { max_redemptions: 8, discount_value: 50 }),
  ]);
  const bs: Actor[] = await users(60);
  const results: Res[] = [];
  const paid: { b: Actor; orderId: string; ticketIds: string[]; total: number }[] = [];
  const worker = async (i: number) => {
    await sleep(rnd(200));
    const onE2 = i % 4 === 3;
    const ev = onE2 ? e2 : f;
    const code = onE2 ? codes[3]! : codes[i % 3]!;
    const r = await orderWithPromo(bs[i]!.token, ev.event.id, line(ev.tt.id, 1 + (i % 3)), rnd(4) === 0 ? undefined : code.code);
    results.push(r);
    if (r.status !== 201) return;
    const id = r.body.order.id;
    const roll = rnd(5);
    if (roll === 0) { results.push(await cancelOrderHttp(bs[i]!.token, id)); return; }
    if (roll === 1) return; // left pending
    const p = r.body.order.status === 'paid' ? r.body : (await payOrder(bs[i]!.token, id)).body;
    if (p.order?.status === 'paid') paid.push({ b: bs[i]!, orderId: id, ticketIds: p.tickets.map((k: any) => k.id), total: p.order.total_cents });
  };
  await Promise.all(Array.from({ length: 60 }, (_, i) => worker(i)));
  // refund workers + one event cancel while the dust settles
  await Promise.all([
    Promise.all(paid.filter((_, i) => i % 3 === 0).map((x) => refund(f.owner, f.orgId, x.orderId, [x.ticketIds[0]]).then((r) => results.push(r)).catch(() => {}))),
    sleep(30).then(() => cancelEvent(f.owner, f.orgId, e2.event.id)).then((r) => results.push(r)),
  ]);
  noServerError(results);
  // each code: counter equals live orders, never above its cap
  for (const c of codes) {
    const max = psql(`select coalesce(max_redemptions, 1000000) from promo_codes where id='${c.id}'`);
    assert.equal(dbRedemptions(c.id), live(c.id), `counter drift on ${c.code}`);
    assert.ok(live(c.id) <= Number(max), `cap exceeded on ${c.code}`);
  }
  // no user holds a code twice
  assert.equal(psql(`select count(*) from (select promo_code_id, user_id from orders where promo_code_id is not null and status in ('pending','paid','partially_refunded','refunded') group by 1,2 having count(*) > 1) x`), '0');
  clean(f.orgId);
});
