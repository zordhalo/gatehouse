// App-level contract tests via inject (no DB): envelope, parser, precedence, access registry.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { buildApp, type AppCtx } from './app.ts';
import { AppError, conflict } from './errors.ts';
import { bodyObject, int, str } from './http/validate.ts';
import { parseBearer } from './http/access.ts';
import { loadConfig } from './config.ts';

const TOK = 'a'.repeat(43);
const OWNER = 'b'.repeat(43);
const ORG = 'org_' + '1'.repeat(32);
const users: Record<string, any> = {
  [createHash('sha256').update(TOK).digest('hex')]: { id: 'usr_staff', email: 's@x.io', name: 'S', created_at: '' },
  [createHash('sha256').update(OWNER).digest('hex')]: { id: 'usr_owner', email: 'o@x.io', name: 'O', created_at: '' },
};
const seenHashes: Buffer[] = [];
let membershipCalls = 0;

async function mk(extra?: (app: any) => void) {
  const ctx: AppCtx = {
    cfg: loadConfig({ DATABASE_URL: 'postgres://x' }),
    sql: (() => { throw new Error('no db'); }) as any,
    cursorKey: Buffer.alloc(32, 7),
    access: {
      authenticate: async (h) => { seenHashes.push(h); return users[h.toString('hex')] ?? null; },
      membership: async (orgId, userId) => {
        membershipCalls++;
        if (orgId !== ORG) return null;
        return userId === 'usr_owner' ? 'owner' : 'staff';
      },
      scope: async () => ({ owner: false, all: true, covered: [], led: [], leadRoots: [] }), // staff in no team
    },
  };
  const app = await buildApp(ctx, { logger: false });
  app.post('/t/public', { config: { access: 'public' } }, async (req: any) => {
    const b = bodyObject(req.body);
    return { name: str(b, 'name'), n: int(b, 'n', { min: 0, max: 10, optional: true }) ?? null, keys: Object.keys(b) };
  });
  app.get('/t/auth', { config: { access: 'auth' } }, async (req: any) => ({ id: req.user.id }));
  app.post('/t/orgs/:orgId/thing', { config: { access: 'org:owner' } }, async (req: any) => {
    const b = bodyObject(req.body);
    str(b, 'name');
    throw conflict('sold_out', 'Sold out');
  });
  app.get('/t/boom', { config: { access: 'public' } }, async () => { throw new Error('boom password=hunter2'); });
  app.get('/t/pg/:code', { config: { access: 'public' } }, async (req: any) => {
    throw Object.assign(new Error('pg'), { name: 'PostgresError', code: req.params.code });
  });
  extra?.(app);
  await app.ready();
  return app;
}

const env = (r: any) => { const b = r.json(); assert.deepEqual(Object.keys(b), ['error']); return b.error; };

test('T01-25 AppError: valid code passes through, wrong pairs throw at construction', async () => {
  const app = await mk();
  const r = await app.inject({ method: 'POST', url: `/t/orgs/${ORG}/thing`, headers: { authorization: `Bearer ${OWNER}` }, payload: { name: 'x' } });
  assert.equal(r.statusCode, 409);
  assert.deepEqual(r.json(), { error: { code: 'sold_out', message: 'Sold out' } });
  assert.throws(() => new AppError(409, 'not_found' as any, 'x'));
  assert.throws(() => new AppError(418 as any, 'validation_error' as any, 'x'));
});

test('T01-26 unexpected error: fixed 500 envelope, nothing leaked', async () => {
  const app = await mk();
  const r = await app.inject({ method: 'GET', url: '/t/boom' });
  assert.equal(r.statusCode, 500);
  assert.deepEqual(r.json(), { error: { code: 'internal_error', message: 'Internal error' } });
  assert.ok(!r.body.includes('hunter2'));
});

test('T01-27 PG class 22 -> 400, others -> 500', async () => {
  const app = await mk();
  for (const c of ['22021', '22003', '22P02']) assert.equal(env(await app.inject({ url: `/t/pg/${c}` })).code, 'validation_error');
  assert.equal((await app.inject({ url: '/t/pg/23505' })).statusCode, 500);
});

test('T01-29/32/33/36/37 malformed or wrong-typed bodies are 400 validation_error', async () => {
  const app = await mk();
  const cases: [string, string][] = [
    ['{', 'application/json'], ['{"a":}', 'application/json'], ['{"name":"x"} junk', 'application/json'],
    ['name=x', 'application/x-www-form-urlencoded'], ['<a/>', 'application/xml'], ['hi', 'text/plain'],
    ['null', 'application/json'], ['[]', 'application/json'], ['"s"', 'application/json'], ['1', 'application/json'],
    ['true', 'application/json'], ['{}', 'application/json'], ['{"name":"a\\u0000b"}', 'application/json'],
    ['{"name":5}', 'application/json'], ['{"name":["a"]}', 'application/json'], ['{"name":"x","n":"5"}', 'application/json'],
    ['{"name":"x","n":1.5}', 'application/json'], ['{"name":"x","n":true}', 'application/json'],
  ];
  for (const [payload, ct] of cases) {
    const r = await app.inject({ method: 'POST', url: '/t/public', payload, headers: { 'content-type': ct } });
    assert.equal(r.statusCode, 400, `${ct} ${payload}`);
    assert.equal(env(r).code, 'validation_error');
  }
});

test('T01-34 prototype pollution keys rejected', async () => {
  const app = await mk();
  for (const p of ['{"__proto__":{"polluted":1},"name":"x"}', '{"name":"x","a":{"constructor":{"prototype":{"polluted":1}}}}']) {
    const r = await app.inject({ method: 'POST', url: '/t/public', payload: p, headers: { 'content-type': 'application/json' } });
    assert.equal(r.statusCode, 400);
  }
  assert.equal(({} as any).polluted, undefined);
});

test('T01-35 deep nesting survives; >1 MiB is 413', async () => {
  const app = await mk();
  const deep = '['.repeat(100_000);
  assert.equal((await app.inject({ method: 'POST', url: '/t/public', payload: deep, headers: { 'content-type': 'application/json' } })).statusCode, 400);
  const big = JSON.stringify({ name: 'x', pad: 'a'.repeat(1_048_577) });
  const r = await app.inject({ method: 'POST', url: '/t/public', payload: big, headers: { 'content-type': 'application/json' } });
  assert.equal(r.statusCode, 413);
  assert.equal(env(r).code, 'payload_too_large');
});

test('T01-31/38 empty JSON body is fine; unknown fields are not bound', async () => {
  const app = await mk((a) => a.get('/t/empty', { config: { access: 'public' } }, async (req: any) => ({ b: bodyObject(req.body) })));
  const r = await app.inject({ method: 'GET', url: '/t/empty', headers: { 'content-type': 'application/json' } });
  assert.equal(r.statusCode, 200);
  const r2 = await app.inject({ method: 'POST', url: '/t/public', payload: { name: 'x', role: 'owner' } });
  assert.equal(r2.statusCode, 200);
  assert.equal(r2.json().name, 'x');
});

test('T01-30 precedence 401 > 404 > 403 > 400 > 409', async () => {
  const app = await mk();
  const send = (tok: string | null, org: string, payload: string) => app.inject({
    method: 'POST', url: `/t/orgs/${org}/thing`, payload,
    headers: { 'content-type': 'application/json', ...(tok ? { authorization: `Bearer ${tok}` } : {}) },
  });
  assert.equal((await send(null, ORG, '{')).statusCode, 401);
  assert.equal((await send(TOK, 'org_' + '2'.repeat(32), '{')).statusCode, 404);
  assert.equal((await send(TOK, ORG, '{')).statusCode, 403);
  assert.equal((await send(OWNER, ORG, '{')).statusCode, 400);
  assert.equal((await send(OWNER, ORG, '{"name":"x"}')).statusCode, 409);
});

test('T01-40/47/48 headers and byte-identical 401/404 bodies', async () => {
  const app = await mk();
  const r = await app.inject({ url: '/t/auth', headers: { authorization: `Bearer ${TOK}` } });
  assert.equal(r.statusCode, 200);
  assert.equal(r.headers['x-content-type-options'], 'nosniff');
  assert.equal(r.headers['cache-control'], 'no-store');
  assert.equal(r.headers['x-powered-by'], undefined);
  const a = await Promise.all([undefined, 'Bearer junk', `Bearer ${'z'.repeat(43)}`].map((h) =>
    app.inject({ url: '/t/auth', headers: h ? { authorization: h } : {} })));
  for (const x of a) assert.equal(x.statusCode, 401);
  assert.equal(new Set(a.map((x) => x.body)).size, 1);
  const n = await Promise.all([`/t/orgs/${'org_' + '2'.repeat(32)}/thing`, '/t/nope'].map((url) =>
    app.inject({ method: 'POST', url, headers: { authorization: `Bearer ${TOK}` } })));
  assert.equal(n[0]!.body, n[1]!.body);
});

test('T01-41/42 access registry refuses bad routes at boot', async () => {
  for (const [url, access] of [['/x', undefined], ['/x', 'Public'], ['/x', ''], ['/x', 'owner'],
    ['/o/:orgId', 'public'], ['/o/:orgId', 'auth'], ['/x', 'org:member']] as const) {
    await assert.rejects(mk((a) => a.get(url, { config: access === undefined ? {} : { access } }, async () => ({}))));
  }
});

test('T01-43/45 public ignores auth; authenticate gets sha256, never the raw token', async () => {
  const app = await mk();
  const r = await app.inject({ method: 'POST', url: '/t/public', payload: { name: 'x' }, headers: { authorization: 'garbage' } });
  assert.equal(r.statusCode, 200);
  seenHashes.length = 0;
  await app.inject({ url: '/t/auth', headers: { authorization: `Bearer ${TOK}` } });
  assert.deepEqual(seenHashes[0], createHash('sha256').update(TOK).digest());
});

test('T01-44 parseBearer table', () => {
  const ok = 'A'.repeat(43);
  assert.equal(parseBearer(`Bearer ${ok}`), ok);
  assert.equal(parseBearer(`bearer ${ok}`), ok);
  for (const h of ['Bearer', 'Bearer ', 'Basic x', `Bearer ${ok} b`, `Bearer ${'a'.repeat(42)}`, `Bearer ${'a'.repeat(44)}`,
    `Bearer ${'+'.repeat(43)}`, `Bearer ${'a'.repeat(42)}\u0000`, `Bearer\t${ok}`, `Bearer  ${ok}`, [`Bearer ${ok}`], undefined]) {
    assert.equal(parseBearer(h), null, String(h));
  }
});

test('T01-46 malformed org ids are 404 and never reach membership', async () => {
  const app = await mk();
  membershipCalls = 0;
  for (const id of ['..', 'ORG_' + '1'.repeat(32), 'o'.repeat(190), '%00', 'org_zzz', "org_1'or'1'='1"]) {
    const r = await app.inject({ method: 'POST', url: `/t/orgs/${encodeURIComponent(id)}/thing`, headers: { authorization: `Bearer ${OWNER}` } });
    assert.equal(r.statusCode, 404, id);
  }
  assert.equal(membershipCalls, 0);
});

test('SL-2 non-member/staff beat body errors (bad content-type, oversize)', async () => {
  const app = await mk();
  const other = 'org_' + '2'.repeat(32);
  const big = JSON.stringify({ pad: 'a'.repeat(1_048_577) });
  const go = (tok: string, org: string, payload: string, ct: string) => app.inject({ method: 'POST', url: `/t/orgs/${org}/thing`, payload, headers: { 'content-type': ct, authorization: `Bearer ${tok}` } });
  assert.equal((await go(TOK, other, big, 'application/json')).statusCode, 404);
  assert.equal((await go(TOK, other, 'x', 'text/plain')).statusCode, 404);
  assert.equal((await go(TOK, ORG, big, 'application/json')).statusCode, 403);
  assert.equal((await go(OWNER, ORG, big, 'application/json')).statusCode, 413);
});
