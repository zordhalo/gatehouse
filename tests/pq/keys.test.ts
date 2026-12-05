// Step 11 rows T11-10 (read side), 20..24: GET /api/.well-known/gatehouse-webhook-keys.
// Flags-off row runs without PQ_STACK; flags-on rows need PQ_STACK=1.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { api, BASE, expectError, fanOut } from '../helpers.ts';

const PQ = process.env.PQ_STACK === '1';
const ON = { skip: PQ ? false : 'flags-on row: needs PQ_STACK=1' } as const;
const OFF = { skip: PQ ? 'flags-off row: run without PQ_STACK' : false } as const;
const PATH = '/.well-known/gatehouse-webhook-keys';
const kidOf = (raw: Buffer) => crypto.createHash('sha256').update(raw).digest().subarray(0, 16).toString('base64url');

test('T11-21 flags off: 404 not_found in the standard error envelope', OFF, async () => {
  expectError(await api('GET', PATH), 404, 'not_found');
});

test('T11-20 flags on: 200, public, keys are ML-DSA-65 AKP keys of 1952 bytes with the right kid; cache header set', ON, async () => {
  const r = await api('GET', PATH); // no Authorization header: public
  assert.equal(r.status, 200, r.text);
  assert.match(r.headers.get('content-type') ?? '', /application\/json/);
  assert.equal(r.headers.get('cache-control'), 'public, max-age=300');
  assert.deepEqual(Object.keys(r.body), ['keys']);
  assert.ok(Array.isArray(r.body.keys) && r.body.keys.length >= 1);
  for (const k of r.body.keys) {
    assert.deepEqual(Object.keys(k).sort(), ['alg', 'kid', 'kty', 'pub', 'use']);
    assert.equal(k.kty, 'AKP');
    assert.equal(k.alg, 'ML-DSA-65');
    assert.equal(k.use, 'sig');
    assert.match(k.pub, /^[A-Za-z0-9_-]+$/, 'base64url, no padding');
    const raw = Buffer.from(k.pub, 'base64url');
    assert.equal(raw.length, 1952);
    assert.equal(k.kid, kidOf(raw), 'kid = base64url(first 16 bytes of sha256(raw public key))');
    crypto.createPublicKey({ key: raw, format: 'raw-public', asymmetricKeyType: 'ml-dsa-65' } as any); // must import
  }
});

test('T11-10 (read side) the kid and key are stable across requests; restart persistence needs a dedicated stack', ON, async () => {
  const a = (await api('GET', PATH)).body.keys[0];
  const b = (await api('GET', PATH)).body.keys[0];
  assert.deepEqual(a, b);
});

test('T11-22 the key endpoint leaks nothing private', ON, async () => {
  const r = await api('GET', PATH);
  assert.equal(r.status, 200);
  for (const k of r.body.keys) assert.ok(!('priv' in k) && !('d' in k) && !('seed' in k) && !('private' in k));
  assert.ok(!/priv|seed|"d"|secret|BEGIN/i.test(r.text.replace(/"pub":"[^"]*"/g, '')), 'no private-looking field outside pub');
  assert.ok(r.text.length < 8 * 1024, 'only public material: a few KB at most');
});

test('T11-23 abuse: HEAD/OPTIONS/POST give 404 or 405 envelopes; 100 rapid GETs stay 200 and fast', ON, async () => {
  const head = await fetch(BASE + PATH, { method: 'HEAD', redirect: 'manual' });
  assert.ok([200, 404, 405].includes(head.status), `HEAD ${head.status}`); // Fastify may serve HEAD from GET
  for (const method of ['POST', 'PUT', 'DELETE', 'PATCH']) {
    const r = await api(method, PATH, { body: {} });
    assert.ok(r.status === 404 || r.status === 405, `${method} ${r.status}`);
    assert.deepEqual(Object.keys(r.body), ['error']);
    assert.deepEqual(Object.keys(r.body.error).sort(), ['code', 'message']);
  }
  const opt = await api('OPTIONS', PATH);
  assert.ok([200, 204, 404, 405].includes(opt.status), `OPTIONS ${opt.status}`);
  const t0 = Date.now();
  const rs = await fanOut(100, () => api('GET', PATH));
  assert.ok(rs.every((x) => x.status === 'fulfilled' && x.value.status === 200), 'all 200');
  assert.ok(Date.now() - t0 < 5000, `100 GETs took ${Date.now() - t0} ms`);
});

test('T11-24 rotation: old signatures verify via the previous key in the set', { skip: 'needs a second signing seed and an app restart, which this suite may not do; cover on a dedicated stack' }, () => {});
