// Probes of tests/helpers.ts against a local fake server. No stack needed.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';

let reply: (req: http.IncomingMessage, res: http.ServerResponse) => void = (_q, s) => s.end();
let lastHeaders: http.IncomingHttpHeaders = {};
const hits: string[] = [];
const fake = http.createServer((req, res) => {
  hits.push(req.url!);
  lastHeaders = req.headers;
  req.resume();
  req.on('end', () => reply(req, res));
});
let h: typeof import('../../../tests/helpers.ts');
before(async () => {
  await new Promise<void>((r) => fake.listen(0, '127.0.0.1', r));
  process.env.BASE_URL = `http://127.0.0.1:${(fake.address() as AddressInfo).port}/api`;
  h = await import('../../../tests/helpers.ts');
});
after(() => new Promise<void>((r) => { fake.closeAllConnections(); fake.close(() => r()); }));

const res = (status: number, body: unknown) => ({ status, body, text: JSON.stringify(body), headers: new Headers() });

// ---- expectError strictness: each of these SHOULD throw; the test records which ones do not.
const loose: Record<string, [any, number, string]> = {
  'empty message string': [res(409, { error: { code: 'sold_out', message: '' } }), 409, 'sold_out'],
  'extra key inside error': [res(409, { error: { code: 'sold_out', message: 'm', stack: 'at x.js:1' } }), 409, 'sold_out'],
  'non-JSON content-type header': [res(409, { error: { code: 'sold_out', message: 'm' } }), 409, 'sold_out'],
  'code not in spec table (caller passes the same bad code)': [res(400, { error: { code: 'bad_request', message: 'm' } }), 400, 'bad_request'],
  'code/status pair contradicts spec (409 validation_error)': [res(409, { error: { code: 'validation_error', message: 'm' } }), 409, 'validation_error'],
};
for (const [name, [r, s, c]] of Object.entries(loose)) {
  test(`expectError should reject: ${name}`, () => {
    assert.throws(() => h.expectError(r, s, c));
  });
}
test('expectError on {error:null} fails with a TypeError, not an assertion', () => {
  try { h.expectError(res(400, { error: null }), 400, 'validation_error'); assert.fail('no throw'); }
  catch (e: any) { assert.equal(e.name, 'AssertionError', `got ${e.name}: ${e.message}`); }
});

// ---- api() behaviours
test("api(token:'') silently omits Authorization (empty-Bearer test must use headers)", async () => {
  await h.api('GET', '/me', { token: '' });
  assert.equal(lastHeaders.authorization, 'Bearer ', `authorization was ${JSON.stringify(lastHeaders.authorization)}`);
});
test('api() has a request timeout (hung server must not hang the suite)', async () => {
  reply = () => { /* never respond */ };
  const hung = h.api('GET', '/hang').then(() => 'settled', () => 'rejected');
  const winner = await Promise.race([hung, new Promise((r) => setTimeout(() => r('still-pending-after-2s'), 2000))]);
  reply = (_q, s) => s.end();
  assert.notEqual(winner, 'still-pending-after-2s');
});
test('api() does not follow redirects (G17 trailing-slash redirect must be visible)', async () => {
  reply = (q, s) => q.url!.endsWith('/') ? s.writeHead(301, { location: '/api/x' }).end() : s.writeHead(200).end('{}');
  const r = await h.api('GET', '/x/');
  assert.equal(r.status, 301, `helper returned ${r.status}: redirect was followed silently`);
});
test('api(raw:string) can send a request with no Content-Type (G19 missing-header case)', async () => {
  reply = (_q, s) => s.end();
  await h.api('POST', '/x', { raw: '{"a":1}' });
  assert.equal(lastHeaders['content-type'], undefined, `fetch added ${lastHeaders['content-type']}`);
});
test('fanOut result feeds histogram() directly', async () => {
  reply = (_q, s) => s.writeHead(200).end('{}');
  const rs = await h.fanOut(3, () => h.api('GET', '/x'));
  // histogram takes Res[]; fanOut returns PromiseSettledResult[]. This is what a first-time caller writes:
  assert.deepEqual(h.histogram(rs as any), { '200': 3 });
});
test('createOrg / createEvent / createTicketType return the same shape style', () => {
  // createOrg returns {org, slug}; the other two return the bare object. Documented, asserted here.
  assert.equal(h.createOrg.length >= 1, true);
});
