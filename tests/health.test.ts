// Step 01 black-box rows against the running stack.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { api, BASE, expectError, psql } from './helpers.ts';

const ROOT = BASE.replace(/\/api$/, '');

test('T01-01/02/03 health', async () => {
  for (const [path, auth] of [['/health', undefined], ['/health/', undefined], ['/health?x=1', undefined], ['/health', 'garbage']] as const) {
    const r = await fetch(BASE + path, { headers: auth ? { authorization: auth } : {} });
    assert.equal(r.status, 200, path);
    assert.match(r.headers.get('content-type') ?? '', /^application\/json/);
    assert.deepEqual(await r.json(), { status: 'ok' });
    assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(r.headers.get('x-powered-by'), null);
    assert.equal(r.headers.get('access-control-allow-origin'), null);
  }
});

test('T01-04/05/08 unknown routes and methods are 404 envelopes', async () => {
  for (const p of ['/api/nope', '/nope', '/', '/api', '/api/nope/', '/api/' + 'x'.repeat(5000), '/api/' + 'y'.repeat(200) + '/z']) {
    const r = await fetch(ROOT + p);
    assert.equal(r.status, 404, p.slice(0, 40));
    const b = await r.json();
    assert.equal(b.error.code, 'not_found');
  }
  for (const m of ['POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']) expectError(await api(m, '/health'), 404, 'not_found');
});

test('T01-06/07 junk bodies and paths never 5xx', async () => {
  const r1 = await fetch(BASE + '/health', { method: 'POST', body: '{', headers: { 'content-type': 'application/json' } });
  assert.equal(r1.status, 404);
  const r2 = await fetch(BASE + '/health', { method: 'POST', body: 'a'.repeat(2 * 1024 * 1024), headers: { 'content-type': 'application/json' } });
  assert.ok([404, 413].includes(r2.status));
  for (const p of ['/api/%zz', '/api/health%00', '/api/%2e%2e/health', '/api/health;x']) {
    const r = await fetch(ROOT + p);
    assert.ok(r.status < 500 && r.status >= 200, `${p} ${r.status}`);
    if (r.status >= 400) {
      const b = await r.json();
      assert.deepEqual(Object.keys(b), ['error'], p);
      assert.ok(!JSON.stringify(b).includes('FST_'), p);
      assert.equal(r.headers.get('x-content-type-options'), 'nosniff', p);
    }
  }
});

test('T01-09 oversized header gets a JSON envelope and the server lives', async () => {
  const u = new URL(BASE);
  const raw = await new Promise<string>((res, rej) => {
    const s = net.connect(Number(u.port || 80), u.hostname, () =>
      s.write(`GET /api/health HTTP/1.1\r\nhost: x\r\nx-big: ${'a'.repeat(20_000)}\r\n\r\n`));
    let d = ''; s.on('data', (c) => (d += c)); s.on('end', () => res(d)); s.on('error', rej);
  });
  assert.match(raw, /^HTTP\/1\.1 431/);
  assert.match(raw, /\{"error":\{"code":"validation_error","message":"[^"]+"\}\}$/);
  assert.equal((await fetch(BASE + '/health')).status, 200);
});

test('T01-10/13 burst of 200 stays within the pool', async () => {
  const rs = await Promise.all(Array.from({ length: 200 }, () => fetch(BASE + '/health')));
  assert.ok(rs.every((r) => r.status === 200));
  assert.ok(Number(psql("select count(*) from pg_stat_activity where application_name='gatehouse'")) <= 20);
  assert.equal(Number(psql("select count(*) from pg_stat_activity where state='idle in transaction'")), 0);
});

test('T01-11/12 migrations, cursor key, db settings', () => {
  assert.equal(psql("select count(*) from schema_migrations where version='001_base.sql'"), '1');
  assert.equal(psql("select length(value) from app_config where key='cursor_key'"), '32');
  assert.equal(psql('show max_connections'), '100');
  assert.equal(psql('show shared_buffers'), '256MB');
  assert.equal(psql('show synchronous_commit'), 'on');
});
