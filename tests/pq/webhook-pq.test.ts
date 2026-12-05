// Step 11 rows T11-11..19: ML-DSA-65 webhook signatures. Needs the PQ test stack:
//   docker compose -f docker-compose.yml -f docker-compose.test.yml -f docker-compose.pq.yml  +  WEBHOOK_TEST_STACK=1 PQ_STACK=1
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { api, buyTicket, expectStatus, fanOut, register, uniq, verifySignature } from '../helpers.ts';
import { addHook, buyAndPay, line, orgFixture, SKIP as NO_TEST_STACK, startWebhookReceiver, type RecordedHit, type WebhookReceiver } from '../webhook-receiver.ts';

const PQ = process.env.PQ_STACK === '1';
const SKIP = !PQ ? 'needs PQ_STACK=1 (docker-compose.pq.yml on the test stack)' : NO_TEST_STACK;
const opts = { skip: SKIP };
const WCTX = Buffer.from('gatehouse-webhook-v1');
const TCTX = Buffer.from('gatehouse-ticket-v1');

type Key = { kid: string; kty: string; alg: string; use: string; pub: string };
const getKeys = async (): Promise<Key[]> => {
  const r = await api('GET', '/.well-known/gatehouse-webhook-keys');
  expectStatus(r, 200);
  return r.body.keys;
};
const pubKey = (pub: string) => crypto.createPublicKey({ key: Buffer.from(pub, 'base64url'), format: 'raw-public', asymmetricKeyType: 'ml-dsa-65' } as any);
const verifyWith = (k: Key, ctx: Buffer, data: Buffer, sig: Buffer) => crypto.verify(null, data, { key: pubKey(k.pub), context: ctx } as any, sig);
const sigOf = (h: RecordedHit) => {
  const v = String(h.headers['x-gatehouse-signature-pq']);
  assert.ok(v.startsWith('ml-dsa-65='), `bad prefix: ${v.slice(0, 20)}`);
  return Buffer.from(v.slice('ml-dsa-65='.length), 'base64url');
};
const signedBytes = (ts: string, raw: string, wid: string) => Buffer.from(`${wid}.${ts}.${raw}`); // gate C1: webhook id bound in
/** Verify a delivery against the published key set, selecting the key by X-Gatehouse-Key-Id. */
async function pqOk(h: RecordedHit, ctx = WCTX, ts = String(h.headers['x-gatehouse-timestamp']), raw = h.raw): Promise<boolean> {
  const keys = await getKeys();
  const k = keys.find((x) => x.kid === h.headers['x-gatehouse-key-id']);
  assert.ok(k, `kid ${h.headers['x-gatehouse-key-id']} not in the published set`);
  return verifyWith(k, ctx, signedBytes(ts, raw, String(h.headers['x-gatehouse-webhook-id'])), sigOf(h));
}

let rx: WebhookReceiver;
before(async () => { if (!SKIP) rx = await startWebhookReceiver(); });
after(async () => { if (rx) await rx.close(); });
const newPath = () => `/${uniq()}`;
async function oneHit(behavior?: Parameters<WebhookReceiver['set']>[1]) {
  const f = await orgFixture();
  const path = newPath();
  if (behavior) rx.set(path, behavior);
  const { secret, webhook } = await addHook(f.t.owner.token, f.t.org.id, rx.url(path), ['order.paid']);
  await buyAndPay(f);
  const hits = await rx.waitFor(path, 1);
  return { f, path, secret, webhook, hit: hits[0]! };
}

test('T11-11 both signature headers and the key id are present', opts, async () => {
  const { hit } = await oneHit();
  assert.match(String(hit.headers['x-gatehouse-signature-pq']), /^ml-dsa-65=[A-Za-z0-9_-]+$/);
  assert.match(String(hit.headers['x-gatehouse-key-id']), /^[A-Za-z0-9_-]{22}$/, '16 bytes base64url = 22 chars');
  assert.match(String(hit.headers['x-gatehouse-signature']), /^sha256=[0-9a-f]{64}$/);
  assert.ok((await getKeys()).some((k) => k.kid === hit.headers['x-gatehouse-key-id']), 'kid is in the published key set');
});

test('T11-12 receiver verifies ML-DSA over timestamp.raw_body with the published key', opts, async () => {
  const { hit } = await oneHit();
  assert.equal(sigOf(hit).length, 3309, 'ML-DSA-65 signature is 3309 bytes');
  assert.ok(await pqOk(hit), 'verifies with context gatehouse-webhook-v1');
  const k = (await getKeys()).find((x) => x.kid === hit.headers['x-gatehouse-key-id'])!;
  assert.ok(!verifyWith(k, Buffer.alloc(0), signedBytes(String(hit.headers['x-gatehouse-timestamp']), hit.raw, String(hit.headers['x-gatehouse-webhook-id'])), sigOf(hit)), 'empty context must not verify');
});

test('T11-13 a webhook signature never verifies under the ticket context', opts, async () => {
  const { hit } = await oneHit();
  assert.ok(await pqOk(hit));
  assert.ok(!(await pqOk(hit, TCTX)), 'cross-protocol verification must fail');
});

test('T11-14 tampered body or timestamp fails PQ verification', opts, async () => {
  const { hit } = await oneHit();
  const ts = String(hit.headers['x-gatehouse-timestamp']);
  assert.ok(await pqOk(hit));
  assert.ok(!(await pqOk(hit, WCTX, ts, hit.raw + ' ')), 'changed body');
  assert.ok(!(await pqOk(hit, WCTX, String(Number(ts) + 1))), 'changed timestamp');
  const flipped = Buffer.from(sigOf(hit)); flipped[100] = flipped[100]! ^ 1;
  const k = (await getKeys()).find((x) => x.kid === hit.headers['x-gatehouse-key-id'])!;
  assert.ok(!verifyWith(k, WCTX, signedBytes(ts, hit.raw, String(hit.headers['x-gatehouse-webhook-id'])), flipped), 'flipped signature bit');
});

test('T11-15 retries: fresh timestamp and signature per attempt, same event id', opts, async () => {
  const f = await orgFixture();
  const path = newPath();
  rx.set(path, { failFirst: 1 });
  const { secret } = await addHook(f.t.owner.token, f.t.org.id, rx.url(path), ['order.paid']);
  await buyAndPay(f);
  const [a, b] = await rx.waitFor(path, 2, 20_000);
  assert.equal(a!.json.id, b!.json.id, 'event id identical across attempts');
  assert.ok(await pqOk(a!) && await pqOk(b!), 'each attempt verifies');
  assert.ok(verifySignature(secret, a!.headers, a!.raw) && verifySignature(secret, b!.headers, b!.raw));
  if (a!.headers['x-gatehouse-timestamp'] !== b!.headers['x-gatehouse-timestamp']) {
    assert.notEqual(a!.headers['x-gatehouse-signature-pq'], b!.headers['x-gatehouse-signature-pq'], 'new timestamp, new signature');
    assert.ok(!(await pqOk(a!, WCTX, String(b!.headers['x-gatehouse-timestamp']))), 'attempt 1 signature does not cover attempt 2 timestamp');
  }
});

test('T11-16 PQ signing failure still sends HMAC only', { skip: 'needs the signing key made unreadable inside the app container (compose exec / restart is off limits for this suite); cover on a dedicated stack' }, () => {});

test('T11-17 a receiver that ignores the PQ headers verifies HMAC unchanged', opts, async () => {
  const { hit, secret, f, webhook } = await oneHit();
  const classical = { 'x-gatehouse-timestamp': hit.headers['x-gatehouse-timestamp'], 'x-gatehouse-signature': hit.headers['x-gatehouse-signature'] };
  assert.ok(verifySignature(secret, classical, hit.raw), 'HMAC verifies from the classical headers alone');
  const rows = await api('GET', `/orgs/${f.t.org.id}/webhooks/${webhook.id}/deliveries`, { token: f.t.owner.token });
  expectStatus(rows, 200);
  assert.equal(rows.body.items[0].status_code, 200, 'attempt recorded normally');
});

test('T11-18 header size: 10-char prefix plus 4412 base64url chars; Node default limit accepts', opts, async () => {
  const { hit } = await oneHit();
  const v = String(hit.headers['x-gatehouse-signature-pq']);
  assert.equal(v.length, 'ml-dsa-65='.length + 4412);
  assert.ok(v.length < 16 * 1024, 'under the Node 16 KB header limit (a 4 KB-limit proxy would reject it: documented caveat)');
});

test('T11-19 100 concurrent deliveries: every one carries both signatures; the API stays responsive', opts, async () => {
  const f = await orgFixture({ price_cents: 0, quantity: 200 });
  const path = newPath();
  const { secret } = await addHook(f.t.owner.token, f.t.org.id, rx.url(path), ['order.paid']);
  const buyers = await Promise.all(Array.from({ length: 100 }, () => register()));
  // ponytail: the app's event-loop delay is not visible from outside; /health latency during the burst is the proxy.
  const lat: number[] = [];
  let stop = false;
  const probe = (async () => { while (!stop) { const t = Date.now(); await api('GET', '/health'); lat.push(Date.now() - t); await new Promise((r) => setTimeout(r, 20)); } })();
  const res = await fanOut(100, (i) => buyTicket(buyers[i]!.token, f.event.id, line(f.tt.id)));
  assert.ok(res.every((x) => x.status === 'fulfilled' && x.value.status === 201));
  const hits = await rx.waitFor(path, 100, 60_000);
  stop = true; await probe;
  lat.sort((a, b) => a - b);
  const p99 = lat[Math.floor(lat.length * 0.99)] ?? 0;
  assert.ok(p99 < 500, `health p99 ${p99} ms during the burst`);
  for (const h of hits) {
    assert.ok(verifySignature(secret, h.headers, h.raw), 'HMAC present on all');
    assert.ok(String(h.headers['x-gatehouse-signature-pq']).startsWith('ml-dsa-65='));
  }
  for (const h of hits.slice(0, 10)) assert.ok(await pqOk(h));
});
