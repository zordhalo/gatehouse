// Unit tests for tests/helpers.ts against a local fake API (no compose stack needed). Rows T00-05..T00-15.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHmac } from 'node:crypto';
import type { AddressInfo } from 'node:net';

type Seen = { method?: string; url?: string; headers: http.IncomingHttpHeaders; body: Buffer };
let seen: Seen;
let reply: (req: http.IncomingMessage, res: http.ServerResponse) => void = (_q, s) => s.end();
const fake = http.createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    seen = { method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks) };
    reply(req, res);
  });
});
let h: typeof import('./helpers.ts');

before(async () => {
  await new Promise<void>((r) => fake.listen(0, '127.0.0.1', r));
  process.env.BASE_URL = `http://127.0.0.1:${(fake.address() as AddressInfo).port}/api`;
  h = await import('./helpers.ts');
});
after(() => new Promise<void>((r) => { fake.closeAllConnections(); fake.close(() => r()); }));

const json = (status: number, body: unknown) => (_q: http.IncomingMessage, s: http.ServerResponse) =>
  s.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));

test('T00-06 api() sends Bearer only when a token is given', async () => {
  await h.api('GET', '/me', { token: 'tok123' });
  assert.equal(seen.headers.authorization, 'Bearer tok123');
  await h.api('GET', '/me');
  assert.equal(seen.headers.authorization, undefined);
});

test('T00-07 api() JSON body vs raw bytes', async () => {
  await h.api('POST', '/x', { body: { a: 1 } });
  assert.equal(seen.headers['content-type'], 'application/json');
  assert.equal(seen.body.toString(), '{"a":1}');
  await h.api('POST', '/x', { raw: '{bad json' });
  assert.equal(seen.body.toString(), '{bad json');
  assert.notEqual(seen.headers['content-type'], 'application/json');
  await h.api('POST', '/x', { raw: 'a,b', contentType: 'text/csv' });
  assert.equal(seen.headers['content-type'], 'text/csv');
});

test('T00-06b api() sends an empty token as an empty Bearer and never follows redirects', async () => {
  await h.api('GET', '/me', { token: '' });
  assert.match(seen.headers.authorization ?? '', /^Bearer ?$/); // fetch trims trailing whitespace
  reply = (_q, s) => s.writeHead(301, { location: '/elsewhere' }).end();
  assert.equal((await h.api('GET', '/x')).status, 301);
});

test('T00-08 api() sends idempotency-key', async () => {
  await h.api('POST', '/x', { idem: 'key-1', body: {} });
  assert.equal(seen.headers['idempotency-key'], 'key-1');
});

test('T00-09 api() tolerates non-JSON and empty bodies', async () => {
  reply = (_q, s) => s.writeHead(404, { 'content-type': 'text/html' }).end('<h1>nope</h1>');
  const r = await h.api('GET', '/x');
  assert.equal(r.body, '<h1>nope</h1>');
  reply = (_q, s) => s.writeHead(204).end();
  assert.equal((await h.api('GET', '/x')).body, null);
});

test('T00-10 expectError is strict', async () => {
  const ok = { status: 409, body: { error: { code: 'sold_out', message: 'm' } }, text: 'x', headers: new Headers({ 'content-type': 'application/json' }) };
  h.expectError(ok, 409, 'sold_out');
  assert.throws(() => h.expectError(ok, 400, 'sold_out'));
  assert.throws(() => h.expectError(ok, 409, 'slug_taken'));
  assert.throws(() => h.expectError({ ...ok, body: { error: { code: 'sold_out' } } }, 409, 'sold_out'));
  assert.throws(() => h.expectError({ ...ok, body: { error: { code: 'sold_out', message: 'm' }, x: 1 } }, 409, 'sold_out'));
  assert.throws(() => h.expectError({ ...ok, body: '<html>' }, 409, 'sold_out'));
  assert.throws(() => h.expectError({ ...ok, body: { error: { code: 'sold_out', message: 'm', stack: 'x' } } }, 409, 'sold_out'));
  assert.throws(() => h.expectError({ ...ok, body: { error: null } }, 409, 'sold_out'), assert.AssertionError);
  assert.throws(() => h.expectError({ ...ok, body: { error: { code: 'sold_out', message: '' } } }, 409, 'sold_out'));
  assert.throws(() => h.expectError({ ...ok, headers: new Headers({ 'content-type': 'text/html' }) }, 409, 'sold_out'));
});

test('T00-11 listAll follows cursors across pages in order', async () => {
  const pages: Record<string, unknown> = {
    '': { items: [1, 2], next_cursor: 'c1' },
    c1: { items: [3, 4], next_cursor: 'c2' },
    c2: { items: [5], next_cursor: null },
  };
  reply = (q, s) => json(200, pages[new URL(q.url!, 'http://x').searchParams.get('cursor') ?? ''])(q, s);
  assert.deepEqual(await h.listAll('/items'), [1, 2, 3, 4, 5]);
});

test('T00-12 listAll throws on a repeated cursor', async () => {
  reply = json(200, { items: [1], next_cursor: 'same' });
  await assert.rejects(h.listAll('/items'), /repeated cursor/);
});

test('T00-13 register asserts 201 and returns distinct actors', async () => {
  reply = (q, s) => json(201, { user: { id: 'u' }, token: 't' })(q, s);
  const a = await h.register();
  const b = await h.register();
  assert.notEqual(a.email, b.email);
  assert.equal(a.token, 't');
  reply = json(409, { error: { code: 'email_taken', message: 'm' } });
  await assert.rejects(h.register());
});

test('T00-14 receiver records hits, failFirst, waitFor', async () => {
  const rcv = await h.startReceiver({ failFirst: 2, host: '127.0.0.1' });
  const codes: number[] = [];
  for (let i = 0; i < 3; i++) codes.push((await fetch(rcv.url, { method: 'POST', body: `{"n":${i}}` })).status);
  assert.deepEqual(codes, [500, 500, 200]);
  assert.equal((await rcv.waitFor(3)).length, 3);
  assert.equal(rcv.hits[2].json.n, 2);
  await assert.rejects(rcv.waitFor(4, 200), /got 3\/4 hooks/);
  await rcv.close();
});

test('T00-15 verifySignature accepts only the exact HMAC', () => {
  const secret = 's3cret', ts = '1700000000', raw = '{"id":"e1"}';
  const sig = 'sha256=' + createHmac('sha256', secret).update(`${ts}.${raw}`).digest('hex');
  const hd = { 'x-gatehouse-timestamp': ts, 'x-gatehouse-signature': sig };
  assert.equal(h.verifySignature(secret, hd, raw), true);
  assert.equal(h.verifySignature(secret, hd, raw + ' '), false);
  assert.equal(h.verifySignature('other', hd, raw), false);
  assert.equal(h.verifySignature(secret, { ...hd, 'x-gatehouse-timestamp': '1700000001' }, raw), false);
  assert.equal(h.verifySignature(secret, { ...hd, 'x-gatehouse-signature': sig.slice(0, -2) }, raw), false);
  assert.equal(h.verifySignature(secret, { 'x-gatehouse-timestamp': ts }, raw), false);
});
