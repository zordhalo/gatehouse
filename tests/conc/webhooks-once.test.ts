// Step 08 rows T08-42, 53, 54: exactly one logical delivery per subscribed webhook per triggering action, under concurrency.
// Test stack only. Fresh tenant per test, bursts <= 100. T08-57 (two workers on one DB, crash window) needs src access: not written.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { expectStatus, fanOut, histogram, payOrder, refund, uniq, type Res } from '../helpers.ts';
import { checkIn } from '../checkin-helpers.ts';
import {
  addHook, buyAndPay, deleteWebhook, orgFixture, pendingOrders, SKIP, sleep, startWebhookReceiver, warnIfSkipped, type WebhookReceiver,
} from '../webhook-receiver.ts';

warnIfSkipped('tests/conc/webhooks-once.test.ts');
const opts = { skip: SKIP };
let rx: WebhookReceiver;
before(async () => { if (!SKIP) rx = await startWebhookReceiver(); });
after(async () => { if (rx) await rx.close(); });
const newPath = () => `/${uniq()}`;
const settled = (xs: PromiseSettledResult<Res>[]): Res[] => xs.map((x) => { assert.equal(x.status, 'fulfilled', 'request rejected'); return (x as PromiseFulfilledResult<Res>).value; });
const noServerError = (rs: Res[]) => rs.forEach((r) => assert.ok(r.status < 500, `5xx: ${r.status} ${r.text.slice(0, 200)}`));

test('T08-53 30 orders paid concurrently, 3 webhooks: each receiver gets 30 deliveries, 30 unique ids, same ids on all three', opts, async () => {
  const N = 30;
  const f = await orgFixture();
  const paths = [newPath(), newPath(), newPath()];
  for (const p of paths) await addHook(f.t.owner.token, f.t.org.id, rx.url(p), ['order.paid']);
  const pend = await pendingOrders(f, N);
  const rs = settled(await fanOut(N, (i) => payOrder(pend[i]!.buyer.token, pend[i]!.order.id)));
  noServerError(rs);
  assert.deepEqual(histogram(rs), { '200': N });
  for (const p of paths) await rx.waitFor(p, N, 30_000);
  await sleep(3000); // a duplicate would show up by now
  const idSets = paths.map((p) => {
    const hs = rx.hitsFor(p);
    assert.equal(hs.length, N, `${p}: ${hs.length} deliveries, expected exactly ${N}`);
    const ids = hs.map((h) => h.json.id as string);
    assert.equal(new Set(ids).size, N, `${p}: duplicate event ids`);
    assert.deepEqual(hs.map((h) => h.json.data.order.id).sort(), pend.map((x) => x.order.id).sort(), `${p}: wrong set of orders`);
    return ids.sort();
  });
  assert.deepEqual(idSets[1], idSets[0]);
  assert.deepEqual(idSets[2], idSets[0]);
});

test('T08-54a one refund key replayed 20 times in parallel: exactly one order.refunded delivery', opts, async () => {
  const f = await orgFixture();
  const path = newPath();
  await addHook(f.t.owner.token, f.t.org.id, rx.url(path), ['order.refunded']);
  const p = await buyAndPay(f, 3);
  const key = `rk-${uniq()}`;
  const rs = settled(await fanOut(20, () => refund(f.t.owner.token, f.t.org.id, p.order.id, [p.tickets[0].id], key)));
  noServerError(rs);
  assert.deepEqual(histogram(rs), { '201': 20 });
  await rx.waitFor(path, 1);
  await sleep(3000);
  assert.equal(rx.hitsFor(path).length, 1, 'replays of one idempotent refund must not re-emit');
  assert.equal(rx.hitsFor(path)[0]!.json.data.refund.id, rs[0]!.body.refund.id);
});

test('T08-54b same refund ticket with 20 different keys: one wins, one delivery', opts, async () => {
  const f = await orgFixture();
  const path = newPath();
  await addHook(f.t.owner.token, f.t.org.id, rx.url(path), ['order.refunded']);
  const p = await buyAndPay(f, 3);
  const rs = settled(await fanOut(20, () => refund(f.t.owner.token, f.t.org.id, p.order.id, [p.tickets[0].id])));
  noServerError(rs);
  assert.equal(histogram(rs)['201'], 1, JSON.stringify(histogram(rs)));
  await rx.waitFor(path, 1);
  await sleep(3000);
  assert.equal(rx.hitsFor(path).length, 1);
});

test('T08-54c same ticket code checked in 30 times in parallel: one 200, one ticket.checked_in delivery', opts, async () => {
  const f = await orgFixture();
  const path = newPath();
  await addHook(f.t.owner.token, f.t.org.id, rx.url(path), ['ticket.checked_in']);
  const p = await buyAndPay(f, 2);
  const rs = settled(await fanOut(30, () => checkIn(f.t.owner.token, f.t.org.id, f.event.id, p.tickets[0].code)));
  noServerError(rs);
  assert.equal(histogram(rs)['200'], 1, JSON.stringify(histogram(rs)));
  await rx.waitFor(path, 1);
  await sleep(3000);
  assert.equal(rx.hitsFor(path).length, 1, 'only the winning check-in emits');
  assert.equal(rx.hitsFor(path)[0]!.json.data.ticket.id, p.tickets[0].id);
});

test('T08-42 50 parallel pays while the webhook is DELETEd mid-run: every pay is 200, no 5xx', opts, async () => {
  const N = 50;
  const f = await orgFixture();
  const path = newPath();
  const { webhook } = await addHook(f.t.owner.token, f.t.org.id, rx.url(path), ['order.paid']);
  const pend = await pendingOrders(f, N);
  const [rs, del] = await Promise.all([
    fanOut(N, (i) => payOrder(pend[i]!.buyer.token, pend[i]!.order.id)),
    sleep(40).then(() => deleteWebhook(f.t.owner.token, f.t.org.id, webhook.id)),
  ]);
  const pays = settled(rs);
  noServerError(pays);
  assert.deepEqual(histogram(pays), { '200': N }, 'a webhook deleted mid-burst must never break a pay');
  expectStatus(del, 204);
  await sleep(2000);
  const ids = rx.hitsFor(path).map((h) => h.json.id);
  assert.equal(new Set(ids).size, ids.length, 'no duplicate deliveries even while deleting');
  assert.ok(ids.length <= N);
});

test('T08-53b 20 buyers create and pay in one burst each: deliveries equal paid orders (no emit for pending creation)', opts, async () => {
  const N = 20;
  const f = await orgFixture();
  const path = newPath();
  await addHook(f.t.owner.token, f.t.org.id, rx.url(path), ['order.paid']);
  const pend = await pendingOrders(f, N);
  await sleep(300);
  assert.equal(rx.hitsFor(path).length, 0, 'a pending order is not order.paid');
  noServerError(settled(await fanOut(N, (i) => payOrder(pend[i]!.buyer.token, pend[i]!.order.id))));
  await rx.waitFor(path, N, 30_000);
  await sleep(2000);
  assert.equal(rx.hitsFor(path).length, N);
});
