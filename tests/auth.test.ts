// Step 02 black-box rows AU: register, login, logout, /me, throttle, token hygiene.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { randomBytes } from 'node:crypto';
import { api, BASE, createOrg, expectError, expectStatus, login, newEmail, psql, register, uniq, PASSWORD } from './helpers.ts';
import type { Res } from './helpers.ts';

const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;
const BAD_PW = 'definitely-not-the-password';
const sq = (s: string) => s.toLowerCase().replace(/'/g, "''");
const attempts = (email: string) => Number(psql(`select count(*) from login_attempts where email_norm='${sq(email)}'`));
const sessionCount = (email: string) =>
  Number(psql(`select count(*) from sessions s join users u on u.id=s.user_id where u.email_norm='${sq(email)}'`));
const userCount = (email: string) => Number(psql(`select count(*) from users where email_norm='${sq(email)}'`));
const reg = (body: unknown) => api('POST', '/auth/register', { body });
const fail = async (email: string, n: number) => {
  for (let i = 0; i < n; i++) expectError(await login(email, BAD_PW), 401, 'unauthenticated');
};
const validReg = (o: Record<string, unknown> = {}) => ({ email: newEmail(), password: PASSWORD, name: 'N', ...o });

/** Raw HTTP/1.1 request so we control duplicate headers and trailing whitespace (fetch normalises both). */
function rawStatus(method: string, path: string, headerLines: string[]): Promise<number> {
  const u = new URL(BASE);
  return new Promise((res, rej) => {
    const s = net.connect(Number(u.port || 80), u.hostname, () =>
      s.write(`${method} ${u.pathname.replace(/\/$/, '')}${path} HTTP/1.1\r\nhost: ${u.host}\r\nconnection: close\r\ncontent-length: 0\r\n${headerLines.join('\r\n')}\r\n\r\n`));
    let d = '';
    s.on('data', (c) => (d += c));
    s.on('end', () => res(Number(d.split(' ')[1])));
    s.on('error', rej);
  });
}

test('T02-01 register shape: exact keys, id format, token format', async () => {
  const email = newEmail();
  const r = await reg({ email, password: PASSWORD, name: 'Ada Lovelace' });
  expectStatus(r, 201);
  assert.deepEqual(Object.keys(r.body).sort(), ['token', 'user']);
  assert.deepEqual(Object.keys(r.body.user).sort(), ['created_at', 'email', 'id', 'name']);
  assert.match(r.body.user.id, /^usr_[0-9a-f]{32}$/);
  assert.equal(r.body.user.email, email);
  assert.equal(r.body.user.name, 'Ada Lovelace');
  assert.match(r.body.user.created_at, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z$/);
  assert.match(r.body.token, TOKEN_RE);
});

test('T02-02 no secrets in auth/org/member responses', async () => {
  const a = await register();
  const b = await register();
  const { org } = await createOrg(a.token);
  await api('POST', `/orgs/${org.id}/members`, { token: a.token, body: { email: b.email, role: 'staff' } });
  const rs: Res[] = [
    await reg(validReg()),
    await login(a.email, a.password),
    await api('GET', '/me', { token: a.token }),
    await api('GET', '/orgs', { token: a.token }),
    await api('GET', `/orgs/${org.id}`, { token: a.token }),
    await api('GET', `/orgs/${org.id}/members`, { token: a.token }),
    await api('POST', `/orgs/${org.id}/members`, { token: a.token, body: { email: b.email, role: 'staff' } }),
    await login(a.email, BAD_PW),
  ];
  for (const r of rs) {
    const text = r.text.replace(/"token":"[^"]+"/g, '"token":"<t>"');
    assert.doesNotMatch(text, /"password"|password_hash|scrypt\$|token_hash|email_norm|"seq"/i, text.slice(0, 200));
  }
});

test('T02-03 password length bounds (code points)', async () => {
  const cases: [string, string, number][] = [
    ['9 chars', 'a'.repeat(9), 400],
    ['10 chars', 'a'.repeat(10), 201],
    ['1024 chars', 'a'.repeat(1024), 201],
    ['1025 chars', 'a'.repeat(1025), 400],
    ['10 spaces', ' '.repeat(10), 201],
    ['10 emoji', '😀'.repeat(10), 201],
    ['1024 emoji', '😀'.repeat(1024), 201],
    ['1025 emoji', '😀'.repeat(1025), 400],
  ];
  for (const [label, password, status] of cases) {
    const r = await reg(validReg({ password }));
    assert.equal(r.status, status, `${label}: ${r.text.slice(0, 150)}`);
    if (status === 400) expectError(r, 400, 'validation_error');
  }
});

test('T02-04 missing/wrong-typed fields -> 400 validation_error (18 cases)', async () => {
  for (const field of ['email', 'password', 'name']) {
    for (const v of [undefined, null, 5, ['a'], { a: 1 }, ''] as const) {
      const body: Record<string, unknown> = validReg();
      if (v === undefined) delete body[field]; else body[field] = v;
      expectError(await reg(body), 400, 'validation_error');
    }
  }
});

test('T02-05 email table', async () => {
  const u = uniq();
  const ok254 = `${u}${'a'.repeat(254 - 5 - u.length)}@b.co`;
  assert.equal(ok254.length, 254);
  const bad = ['a', 'a@', '@b.co', 'a b@c.co', 'a@b', 'a@@b.co', ok254 + 'a', `${uniq()}@b.co\n`, `${uniq()}@b.co\u0000`, `ü${uniq()}@b.co`];
  for (const email of bad) expectError(await reg(validReg({ email })), 400, 'validation_error');
  expectStatus(await reg(validReg({ email: ok254 })), 201);
});

test('T02-06 name table', async () => {
  const bad = ['', '   ', 'x'.repeat(201)];
  for (const name of bad) expectError(await reg(validReg({ name })), 400, 'validation_error');
  for (const name of ['x', 'x'.repeat(200), 'Zoë 李雷 😀', '<script>x</script>']) {
    const r = await reg(validReg({ name }));
    expectStatus(r, 201);
    assert.equal(r.body.user.name, name);
  }
});

test('T02-07 extra body fields are ignored and not reflected', async () => {
  const fakeId = 'usr_' + '0'.repeat(32);
  const r = await reg(validReg({ id: fakeId, role: 'owner', is_admin: true, password_hash: 'x', created_at: '2000-01-01T00:00:00Z', user: { id: fakeId } }));
  expectStatus(r, 201);
  assert.deepEqual(Object.keys(r.body.user).sort(), ['created_at', 'email', 'id', 'name']);
  assert.notEqual(r.body.user.id, fakeId);
  assert.ok(!r.body.user.created_at.startsWith('2000'));
});

test('T02-08 duplicate email -> 409 email_taken, one row', async () => {
  const email = `Dup-${uniq()}@X.test`;
  expectStatus(await reg({ email, password: PASSWORD, name: 'A' }), 201);
  for (const e of [email, email.toLowerCase(), email.toUpperCase(), email.replace('Dup', 'dUP')]) {
    expectError(await reg({ email: e, password: PASSWORD, name: 'Other' }), 409, 'email_taken');
  }
  assert.equal(userCount(email), 1);
});

test('T02-09 mixed-case email echoed as typed, login case-insensitive', async () => {
  const email = `MiXed-${uniq()}@Test.example`;
  const r = await reg({ email, password: PASSWORD, name: 'M' });
  expectStatus(r, 201);
  assert.equal(r.body.user.email, email);
  for (const e of [email.toLowerCase(), email.toUpperCase()]) expectStatus(await login(e, PASSWORD), 200);
});

test('T02-10 junk bodies on register and login: 400, never 5xx; 1.1 MiB is 413', async () => {
  const big = `{"email":"a@b.co","password":"${'x'.repeat(Math.floor(1.1 * 1024 * 1024))}"}`;
  for (const path of ['/auth/register', '/auth/login']) {
    for (const raw of ['{', '{"a":}', '', '[]', 'null']) {
      const r = await api('POST', path, { raw, contentType: 'application/json' });
      expectError(r, 400, 'validation_error');
    }
    const t = await api('POST', path, { raw: JSON.stringify(validReg()), contentType: 'text/plain' });
    assert.equal(t.status, 400, t.text);
    assert.ok(['validation_error', 'unsupported_media_type'].includes(t.body?.error?.code), t.text);
    expectError(await api('POST', path, { raw: big, contentType: 'application/json' }), 413, 'payload_too_large');
  }
});

test('T02-11 login: new token differs, both tokens work', async () => {
  const a = await register();
  const r = await login(a.email, a.password);
  expectStatus(r, 200);
  assert.deepEqual(Object.keys(r.body).sort(), ['token', 'user']);
  assert.match(r.body.token, TOKEN_RE);
  assert.notEqual(r.body.token, a.token);
  assert.deepEqual(r.body.user, a.user);
  for (const t of [a.token, r.body.token]) expectStatus(await api('GET', '/me', { token: t }), 200);
});

test('T02-12 login email case and whitespace', async () => {
  const a = await register();
  expectStatus(await login(a.email.toUpperCase(), a.password), 200);
  expectError(await login(' ' + a.email, a.password), 401, 'unauthenticated');
  expectError(await login(a.email + '\t', a.password), 401, 'unauthenticated');
});

test('T02-13 login failures are indistinguishable', async () => {
  const a = await register();
  const rs = [await login(a.email, BAD_PW), await login(newEmail('ghost'), BAD_PW), await login('not an email', BAD_PW)];
  for (const r of rs) expectError(r, 401, 'unauthenticated');
  assert.equal(rs[0]!.text, rs[1]!.text);
  assert.equal(rs[0]!.text, rs[2]!.text);
});

test('T02-14 login input table', async () => {
  const a = await register();
  const long254 = `${uniq()}${'z'.repeat(254 - 5 - 12)}@b.co`;
  const bodies: [unknown, number][] = [
    [{}, 400], [{ email: a.email }, 400], [{ password: PASSWORD }, 400],
    [{ email: 5, password: PASSWORD }, 400], [{ email: a.email, password: 5 }, 400], [{ email: null, password: PASSWORD }, 400],
    [{ email: a.email, password: '' }, 400], [{ email: a.email, password: 'x'.repeat(1025) }, 400],
    [{ email: 'x'.repeat(255) + '@b.co', password: PASSWORD }, 400],
    [{ email: 'not-an-email', password: PASSWORD }, 401],
    [{ email: long254, password: PASSWORD }, 401],
  ];
  for (const [body, status] of bodies) {
    const r = await api('POST', '/auth/login', { body });
    assert.equal(r.status, status, JSON.stringify(body).slice(0, 80) + ' -> ' + r.text.slice(0, 150));
    expectError(r, status, status === 400 ? 'validation_error' : 'unauthenticated');
  }
});

test('T02-16 password is not normalised or trimmed', async () => {
  const pw = ' pässwörd😀 ';
  const a = await register({ password: pw });
  expectStatus(await login(a.email, pw), 200);
  expectError(await login(a.email, pw.trim()), 401, 'unauthenticated');
});

test('T02-17 10 failures admitted, 11th and 12th are 429', async () => {
  const a = await register();
  await fail(a.email, 10);
  for (let i = 0; i < 2; i++) expectError(await login(a.email, BAD_PW), 429, 'rate_limited');
});

test('T02-18 correct password after 10 failures is still 429 and mints no session', async () => {
  const a = await register();
  const before = sessionCount(a.email);
  await fail(a.email, 10);
  expectError(await login(a.email, a.password), 429, 'rate_limited');
  assert.equal(sessionCount(a.email), before);
});

test('T02-19 throttle key is the lowercased email, not the IP', async () => {
  const a = await register();
  const other = await register();
  await fail(a.email, 10);
  expectError(await login(a.email.toUpperCase(), a.password), 429, 'rate_limited');
  expectStatus(await login(other.email, other.password), 200);
  const b = await register();
  for (let i = 0; i < 10; i++) {
    const r = await api('POST', '/auth/login', {
      body: { email: b.email, password: BAD_PW },
      headers: { 'x-forwarded-for': `10.0.${i}.${i + 1}`, 'x-real-ip': `192.168.1.${i + 1}` },
    });
    expectError(r, 401, 'unauthenticated');
  }
  const r11 = await api('POST', '/auth/login', { body: { email: b.email, password: BAD_PW }, headers: { 'x-forwarded-for': '203.0.113.99', 'x-real-ip': '198.51.100.7' } });
  expectError(r11, 429, 'rate_limited');
});

test('T02-20 never-registered email throttles identically', async () => {
  const ghost = newEmail('ghost');
  await fail(ghost, 10);
  expectError(await login(ghost, BAD_PW), 429, 'rate_limited');
});

test('T02-21 window slides: rewinding attempts re-opens login', async () => {
  const a = await register();
  await fail(a.email, 10);
  expectError(await login(a.email, a.password), 429, 'rate_limited');
  psql(`update login_attempts set at = at - interval '61 seconds' where email_norm='${sq(a.email)}'`);
  expectStatus(await login(a.email, a.password), 200);
});

test('T02-22 only failures consume slots (successes and 429s do not)', async () => {
  const a = await register();
  await fail(a.email, 9);
  for (let i = 0; i < 20; i++) expectStatus(await login(a.email, a.password), 200);
  expectError(await login(a.email, BAD_PW), 401, 'unauthenticated');
  expectError(await login(a.email, BAD_PW), 429, 'rate_limited');
  expectError(await login(a.email, BAD_PW), 429, 'rate_limited');
  assert.equal(attempts(a.email), 10);
});

test('T02-23 GET /me returns exactly {user}', async () => {
  const a = await register();
  const r = await api('GET', '/me', { token: a.token });
  expectStatus(r, 200);
  assert.deepEqual(Object.keys(r.body), ['user']);
  assert.deepEqual(r.body.user, a.user);
});

test('T02-24 Authorization header table on /me, logout, /orgs', async () => {
  const routes: [string, string][] = [['GET', '/me'], ['POST', '/auth/logout'], ['GET', '/orgs']];
  for (const [method, path] of routes) {
    const a = await register();
    const tok = a.token;
    const rand = randomBytes(32).toString('base64url');
    const headers: (string | undefined)[] = [
      undefined, 'Basic x', 'Bearer', `Bearer ${rand}`, `Bearer ${tok.slice(0, 42)}`, `Bearer ${tok}A`,
      `Bearer ${tok}, Bearer ${tok}`, 'Bearer ' + 'a'.repeat(10 * 1024), tok,
    ];
    for (const h of headers) {
      const r = await api(method, path, { headers: h === undefined ? {} : { authorization: h } });
      assert.equal(r.status, 401, `${method} ${path} [${h?.slice(0, 30)}] -> ${r.status}`);
      expectError(r, 401, 'unauthenticated');
    }
    assert.equal(await rawStatus(method, path, [`authorization: Bearer ${rand}`, `authorization: Bearer ${tok}`]), 401, `${path} dup headers`);
    // last: logout revokes the token
    const ok = await api(method, path, { headers: { authorization: `bearer ${tok}` } });
    assert.ok(ok.status === 200 || ok.status === 204, `${path} lower-case scheme -> ${ok.status}`);
    const tok2 = (await login(a.email, a.password)).body.token as string;
    assert.ok([200, 204].includes(await rawStatus(method, path, [`authorization: Bearer ${tok2} `])), `${path} trailing OWS is stripped (RFC 9110)`);
  }
});

test('T02-25 logout revokes only that token', async () => {
  const a = await register();
  const second = (await login(a.email, a.password)).body.token as string;
  const out = await api('POST', '/auth/logout', { token: a.token });
  expectStatus(out, 204);
  assert.equal(out.text, '');
  for (const [m, p] of [['GET', '/me'], ['GET', '/orgs'], ['POST', '/auth/logout']] as const) {
    expectError(await api(m, p, { token: a.token }), 401, 'unauthenticated');
  }
  expectStatus(await api('GET', '/me', { token: second }), 200);
});

test('T02-26 expired session rejected, near-expiry accepted', async () => {
  const a = await register();
  const near = (await login(a.email, a.password)).body.token as string;
  const hash = (t: string) => `sha256(convert_to('${t}','UTF8'))`;
  psql(`update sessions set expires_at = clock_timestamp() - interval '1 second' where token_hash = ${hash(a.token)}`);
  psql(`update sessions set expires_at = clock_timestamp() + interval '1 minute' where token_hash = ${hash(near)}`);
  expectError(await api('GET', '/me', { token: a.token }), 401, 'unauthenticated');
  expectError(await api('GET', '/orgs', { token: a.token }), 401, 'unauthenticated');
  expectStatus(await api('GET', '/me', { token: near }), 200);
  expectStatus(await api('GET', '/orgs', { token: near }), 200);
});

test('T02-26b fresh session expires about 24h out', async () => {
  const a = await register();
  const secs = Number(psql(`select extract(epoch from (expires_at - created_at)) from sessions where token_hash = sha256(convert_to('${a.token}','UTF8'))`));
  assert.ok(Math.abs(secs - 86400) < 5, `ttl ${secs}s`);
});

test('T02-27 storage: scrypt hashes with salt, sha256 token hashes, no plaintext', async () => {
  const a = await register();
  const b = await register();
  const h = (e: string) => psql(`select password_hash from users where email_norm='${sq(e)}'`);
  assert.ok(h(a.email).startsWith('scrypt$'), h(a.email).slice(0, 12));
  assert.ok(h(b.email).startsWith('scrypt$'));
  assert.notEqual(h(a.email), h(b.email));
  assert.ok(!h(a.email).includes(PASSWORD));
  assert.equal(psql(`select octet_length(token_hash) from sessions where token_hash = sha256(convert_to('${a.token}','UTF8'))`), '32');
  assert.equal(psql(`select count(*) from sessions s where s::text like '%${a.token}%'`), '0');
  assert.equal(psql(`select count(*) from users u where u::text like '%${a.token}%'`), '0');
});

test('T02-28 tokens are unique and well-formed', async () => {
  const a = await register();
  const seen = new Set<string>([a.token]);
  for (let batch = 0; batch < 5; batch++) {
    const rs = await Promise.all(Array.from({ length: 10 }, () => login(a.email, a.password)));
    for (const r of rs) { expectStatus(r, 200); seen.add(r.body.token); }
  }
  assert.equal(seen.size, 51);
  for (const t of seen) assert.match(t, TOKEN_RE);
});
