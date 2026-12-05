// Step 06 rows that need real hold expiry (test stack runs with ORDER_HOLD_SECONDS=3): T06-16, 18, 28, 42, 45.
// T06-44 (docker compose restart api between expiries) is intentionally not written: the harness forbids restarting the stack.
// Run via `npm run test:slow` (concurrency 1).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { api, expectError, HOLD_SECONDS, orgInvariants, payOrder, psql } from '../helpers.ts';
import { counters, joinMany, myOrders, pendingOf, posOf, positions, remaining, soldOutTt, waitlistRows } from '../waitlist-helpers.ts';

const skip = HOLD_SECONDS > 10 ? `ORDER_HOLD_SECONDS=${HOLD_SECONDS} is too long for slow tests; use docker-compose.test.yml (ORDER_HOLD_SECONDS=3)` : false;
if (skip) console.warn(`SKIPPING tests/slow/waitlist-chain.test.ts: ${skip}`);

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const sleepUntil = (t: number) => sleep(Math.max(0, t - Date.now()));
const LINK_MS = HOLD_SECONDS * 1000 + 2500; // one hold plus a sweeper tick (500 ms) plus slack
const clean = (orgId: string) => assert.deepEqual(orgInvariants(orgId), [], 'check-invariants.sql reports violations for this org');
const waitFor = async <T>(what: string, fn: () => Promise<T | undefined | null | false>, ms = LINK_MS): Promise<T> => {
  const deadline = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(100);
  }
};
const promotedFor = (u: { token: string }, what: string) => waitFor(what, async () => (await pendingOf(u.token))[0]);

test('T06-16 held type: waiter joins while held, is promoted when the hold expires (me is 404)', { skip, timeout: 40_000 }, async () => {
  const f = await soldOutTt(1);
  const [a] = await joinMany(f.event.id, f.tt.id, 1);
  assert.equal(await posOf(a!, f.event.id, f.tt.id), 1);
  const o = await promotedFor(a!, 'waiter promoted after expiry');
  assert.equal(o.status, 'pending');
  assert.equal(await posOf(a!, f.event.id, f.tt.id), null);
  assert.equal(await remaining(f.event.id, f.tt.id), 0);
  const first = await api('GET', `/orders/${f.orders[0].id}`, { token: f.buyers[0]!.token });
  assert.equal(first.body.order.status, 'expired');
  clean(f.t.org.id);
});

test('T06-18 sweeper release promotes the head of line without any request from them; others shift', { skip, timeout: 40_000 }, async () => {
  const f = await soldOutTt(1);
  const [a, b, c] = await joinMany(f.event.id, f.tt.id, 3);
  await promotedFor(a!, 'head promoted by the sweeper');
  assert.deepEqual(await positions([a!, b!, c!], f.event.id, f.tt.id), [null, 1, 2]);
  assert.equal((await pendingOf(b!.token)).length, 0);
  clean(f.t.org.id);
});

test('T06-28 chain by expiry: A, B, C promoted one after another; unit returns to public sale at the end', { skip, timeout: 60_000 }, async () => {
  const f = await soldOutTt(1);
  const [a, b, c] = await joinMany(f.event.id, f.tt.id, 3);
  const oa = await promotedFor(a!, 'A promoted');
  assert.equal((await pendingOf(b!.token)).length, 0, 'B waits while A holds');
  const ob = await promotedFor(b!, 'B promoted after A expired');
  assert.equal((await pendingOf(a!.token)).length, 0, 'A expired');
  assert.equal((await pendingOf(c!.token)).length, 0, 'C waits while B holds');
  const oc = await promotedFor(c!, 'C promoted after B expired');
  for (const [u, o] of [[a, oa], [b, ob], [c, oc]] as const) {
    const mine = await myOrders(u!.token);
    assert.equal(mine.length, 1, 'exactly one promoted order each');
    assert.equal(mine[0].id, o.id);
  }
  assert.equal(psql(`select count(*) from orders where org_id='${f.t.org.id}' and source='waitlist'`), '3');
  assert.equal(waitlistRows(f.tt.id), 0);
  await waitFor('C hold to expire and the unit to go public', async () => (await remaining(f.event.id, f.tt.id)) === 1);
  assert.equal((await myOrders(c!.token))[0].status, 'expired');
  assert.equal(counters(f.tt.id), '0,0');
  clean(f.t.org.id);
});

test("T06-42 pay around the promoted order's expires_at: no 200 after expiry; next in line promoted exactly once", { skip, timeout: 60_000 }, async () => {
  for (const offset of [-150, +150]) {
    const f = await soldOutTt(1);
    const [a, b] = await joinMany(f.event.id, f.tt.id, 2);
    const oa = await promotedFor(a!, 'A promoted');
    const exp = Date.parse(oa.expires_at);
    await sleepUntil(exp + offset);
    const sent = Date.now();
    const p = await payOrder(a!.token, oa.id);
    if (sent > exp + 5) expectError(p, 409, 'invalid_order_state');
    if (p.status === 200) {
      assert.equal((await pendingOf(b!.token)).length, 0, 'A paid in time, B must not be promoted');
      assert.equal(await posOf(b!, f.event.id, f.tt.id), 1);
    } else {
      expectError(p, 409, 'invalid_order_state');
      await promotedFor(b!, 'B promoted after A expired');
      await sleep(1_200);
      assert.equal((await myOrders(b!.token)).length, 1, 'B promoted exactly once');
      assert.equal(psql(`select count(*) from orders where user_id='${b!.user.id}' and source='waitlist'`), '1');
    }
    clean(f.t.org.id);
  }
});

test("T06-45 a sweeper-created promotion gets its own fresh hold (~ expiry time + hold), not the old order's", { skip, timeout: 40_000 }, async () => {
  const f = await soldOutTt(1);
  const [a] = await joinMany(f.event.id, f.tt.id, 1);
  const oa = await promotedFor(a!, 'A promoted');
  const dt = Date.parse(oa.expires_at) - Date.parse(f.orders[0].expires_at);
  assert.ok(dt >= HOLD_SECONDS * 1000 - 100, `hold too short: ${dt} ms after the previous expiry`);
  assert.ok(dt <= HOLD_SECONDS * 1000 + 3_000, `hold not fresh: ${dt} ms after the previous expiry`);
  clean(f.t.org.id);
});
