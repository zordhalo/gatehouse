// Step 08 rows T08-25, 27, 32, 43..48, 49 (partial): retry timing, attempt rows, timeout, redirects, status table, isolation of slow
// receivers. Test stack only (WEBHOOK_RETRY_BASE_SECONDS=1). Run via `npm run test:slow` (concurrency 1).
// Not written, by design: T08-51 (needs /etc/hosts edits in the app container), T08-55/56 (restart is out of scope: the harness
// forbids restarting the stack), T08-57 (needs src access).
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { expectError, expectStatus, uniq, verifySignature } from '../helpers.ts';
import {
  addHook, buyAndPay, deleteWebhook, deliveriesOf, deliveriesRes, orgFixture, SKIP, sleep, startWebhookReceiver, waitDeliveries, warnIfSkipped,
  type WebhookReceiver,
} from '../webhook-receiver.ts';

warnIfSkipped('tests/slow/webhooks-retry.test.ts');
const opts = { skip: SKIP };
let rx: WebhookReceiver;
before(async () => { if (!SKIP) rx = await startWebhookReceiver(); });
after(async () => { if (rx) await rx.close(); });
const newPath = () => `/${uniq()}`;
const BASE_MS = 1000;
const SLACK_MS = 1500;
const DOWN_MS = 200; // timer jitter allowed below the nominal delay

/** One failing webhook for order.paid; returns everything a test needs. */
async function failing(b: Parameters<WebhookReceiver['set']>[1] = { status: 500 }, events = ['order.paid']) {
  const f = await orgFixture();
  const path = newPath();
  rx.set(path, b);
  const hook = await addHook(f.t.owner.token, f.t.org.id, rx.url(path), events);
  return { f, path, ...hook };
}

test('T08-43 + T08-32 always-500 receiver: exactly 5 attempts, gaps ~1,2,4,8 s, one event id, fresh timestamp and signature per attempt', opts, async () => {
  const x = await failing({ status: 500 });
  await buyAndPay(x.f);
  const hits = await rx.waitFor(x.path, 5, 30_000);
  assert.equal(hits.length, 5);
  for (let n = 1; n <= 4; n++) {
    const gap = hits[n]!.at - hits[n - 1]!.at;
    const want = BASE_MS * 2 ** (n - 1);
    assert.ok(gap >= want - DOWN_MS && gap <= want + SLACK_MS, `gap after attempt ${n} was ${gap} ms, expected ~${want} ms (+${SLACK_MS})`);
  }
  assert.equal(new Set(hits.map((h) => h.json.id)).size, 1, 'the event id is identical on every retry');
  assert.match(hits[0]!.json.created_at, /Z$/);
  assert.equal(new Set(hits.map((h) => h.json.created_at)).size, 1, 'created_at of the event does not change');
  const ts = hits.map((h) => Number(h.headers['x-gatehouse-timestamp']));
  assert.ok(ts.every((t, i) => i === 0 || t > ts[i - 1]!), `timestamps must be fresh per attempt: ${ts}`);
  assert.equal(new Set(hits.map((h) => h.headers['x-gatehouse-signature'])).size, 5, 'signature differs per attempt (timestamp is signed)');
  for (const h of hits) assert.ok(verifySignature(x.secret, h.headers, h.raw), 'every attempt verifies');
  await sleep(10_000);
  assert.equal(rx.hitsFor(x.path).length, 5, 'no 6th attempt');
  const rows = await deliveriesOf(x.f.t.owner.token, x.f.t.org.id, x.webhook.id);
  assert.deepEqual(rows.map((r) => r.attempt), [1, 2, 3, 4, 5]);
  assert.ok(rows.every((r) => r.status_code === 500 && r.type === 'order.paid' && r.event_id === hits[0]!.json.id));
});

test('T08-44 failFirst 2: three attempts, rows [500, 500, 200], nothing after the success', opts, async () => {
  const x = await failing({ failFirst: 2 });
  await buyAndPay(x.f);
  await rx.waitFor(x.path, 3, 20_000);
  const rows = await waitDeliveries(x.f.t.owner.token, x.f.t.org.id, x.webhook.id, (r) => r.length >= 3);
  assert.deepEqual(rows.map((r) => r.status_code), [500, 500, 200]);
  assert.deepEqual(rows.map((r) => r.attempt), [1, 2, 3]);
  await sleep(5000);
  assert.equal(rx.hitsFor(x.path).length, 3, 'no more attempts after a 2xx');
  assert.equal((await deliveriesOf(x.f.t.owner.token, x.f.t.org.id, x.webhook.id)).length, 3);
});

test('T08-45 redirects (301, 302, 307, 308) are failures and are never followed', opts, async () => {
  const f = await orgFixture();
  const target = newPath();
  const codes = [301, 302, 307, 308];
  const hooks: { code: number; path: string; id: string }[] = [];
  for (const code of codes) {
    const path = newPath();
    rx.set(path, { redirectTo: target, redirectStatus: code });
    const { webhook } = await addHook(f.t.owner.token, f.t.org.id, rx.url(path), ['order.paid']);
    hooks.push({ code, path, id: webhook.id });
  }
  await buyAndPay(f);
  for (const h of hooks) await rx.waitFor(h.path, 2, 15_000); // a retry proves a redirect counts as failure
  for (const h of hooks) {
    const rows = await waitDeliveries(f.t.owner.token, f.t.org.id, h.id, (r) => r.length >= 2);
    assert.equal(rows[0].status_code, h.code, `row status_code for ${h.code}`);
  }
  assert.equal(rx.hitsFor(target).length, 0, 'the redirect target must never be contacted');
});

test('T08-46 timeout: no answer within 5 s is a failed attempt with status_code null, then a retry follows', opts, async () => {
  const x = await failing({ delayMs: 6500 });
  await buyAndPay(x.f);
  const [first] = await rx.waitFor(x.path, 1);
  let seenAt = 0;
  let rows: any[] = [];
  while (Date.now() - first!.at < 12_000) {
    rows = await deliveriesOf(x.f.t.owner.token, x.f.t.org.id, x.webhook.id);
    if (rows.length) { seenAt = Date.now(); break; }
    await sleep(100);
  }
  assert.ok(rows.length >= 1, 'no attempt row appeared');
  const waited = seenAt - first!.at;
  assert.ok(waited >= 4000 && waited <= 8000, `attempt row appeared ${waited} ms after the request landed, expected ~5000`);
  assert.equal(rows[0].attempt, 1);
  assert.equal(rows[0].status_code, null);
  await rx.waitFor(x.path, 2, 15_000);
});

test('T08-47 status table: 200, 201, 204 succeed with one attempt; 301, 400, 404, 429, 500, 503 fail and retry', opts, async () => {
  const f = await orgFixture();
  const ok = [200, 201, 204];
  const bad = [301, 400, 404, 429, 500, 503];
  const paths = new Map<number, string>();
  for (const code of [...ok, ...bad]) {
    const path = newPath();
    rx.set(path, { status: code });
    await addHook(f.t.owner.token, f.t.org.id, rx.url(path), ['order.paid']);
    paths.set(code, path);
  }
  await buyAndPay(f);
  for (const code of bad) await rx.waitFor(paths.get(code)!, 2, 15_000);
  for (const code of ok) assert.equal(rx.hitsFor(paths.get(code)!).length, 1, `${code} is a success: exactly one attempt, got ${rx.hitsFor(paths.get(code)!).length}`);
});

test('T08-48 a hanging receiver does not delay a healthy one', opts, async () => {
  const f = await orgFixture();
  const [slow, fast] = [newPath(), newPath()];
  rx.set(slow, { delayMs: 30_000 });
  await addHook(f.t.owner.token, f.t.org.id, rx.url(slow), ['order.paid']);
  await addHook(f.t.owner.token, f.t.org.id, rx.url(fast), ['order.paid']);
  const t0 = Date.now();
  for (let i = 0; i < 3; i++) await buyAndPay(f);
  await rx.waitFor(fast, 3, 5000);
  const last = rx.hitsFor(fast)[2]!.at - t0;
  assert.ok(rx.hitsFor(fast).every((h) => h.at - t0 < 5000));
  assert.ok(last < 5000, `the healthy receiver's 3rd delivery took ${last} ms behind a hung one`);
  // the first delivery lands within 2 s of its own trigger: re-check with a fresh order
  const t1 = Date.now();
  await buyAndPay(f);
  await rx.waitFor(fast, 4, 3000);
  assert.ok(rx.hitsFor(fast)[3]!.at - t1 < 2000, 'a fresh delivery to the healthy receiver took over 2 s');
});

test('T08-25 DELETE stops everything: no further attempts, deliveries route is 404', opts, async () => {
  const x = await failing({ status: 500 });
  await buyAndPay(x.f);
  await rx.waitFor(x.path, 1);
  expectStatus(await deleteWebhook(x.f.t.owner.token, x.f.t.org.id, x.webhook.id), 204);
  await sleep(700); // an in-flight attempt may still land
  const frozen = rx.hitsFor(x.path).length;
  await sleep(5000); // would cover the 1 s and 2 s retries
  assert.equal(rx.hitsFor(x.path).length, frozen, 'attempts continued after DELETE');
  expectError(await deliveriesRes(x.f.t.owner.token, x.f.t.org.id, x.webhook.id), 404, 'not_found');
});

test('T08-27 connection refused: the attempt row exists with status_code null (never 0)', opts, async () => {
  const closedPort = await new Promise<number>((res) => {
    const s = net.createServer().listen(0, '0.0.0.0', () => { const p = (s.address() as net.AddressInfo).port; s.close(() => res(p)); });
  });
  const f = await orgFixture();
  const { webhook } = await addHook(f.t.owner.token, f.t.org.id, `http://host.docker.internal:${closedPort}/hook`, ['order.paid']);
  await buyAndPay(f);
  const rows = await waitDeliveries(f.t.owner.token, f.t.org.id, webhook.id, (r) => r.length >= 1, 10_000);
  assert.strictEqual(rows[0].status_code, null);
  assert.ok('status_code' in rows[0]);
});

test('T08-49 a 20 MB response body is not stored or echoed: rows show only the status', opts, async () => {
  const x = await failing({ bigBodyBytes: 20 * 1024 * 1024 });
  await buyAndPay(x.f);
  await rx.waitFor(x.path, 1);
  const rows = await waitDeliveries(x.f.t.owner.token, x.f.t.org.id, x.webhook.id, (r) => r.length >= 1);
  for (const r of rows) assert.deepEqual(Object.keys(r).sort(), ['attempt', 'created_at', 'event_id', 'id', 'status_code', 'type']);
  const list = await deliveriesRes(x.f.t.owner.token, x.f.t.org.id, x.webhook.id);
  expectStatus(list, 200);
  assert.ok(!list.text.includes('FAKESECRET'));
  assert.ok(list.text.length < 5_000);
});
