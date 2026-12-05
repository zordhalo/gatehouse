// Step 02 concurrency rows CA: registration race, throttle exactness, health under scrypt load.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { api, fanOut, histogram, login, newEmail, psql, register, uniq, PASSWORD } from '../helpers.ts';
import type { Res } from '../helpers.ts';

const sq = (s: string) => s.toLowerCase().replace(/'/g, "''");
const BAD_PW = 'definitely-not-the-password';
const attempts = (email: string) => Number(psql(`select count(*) from login_attempts where email_norm='${sq(email)}'`));
const ok = (r: PromiseSettledResult<Res>): Res => {
  assert.equal(r.status, 'fulfilled', r.status === 'rejected' ? String(r.reason) : '');
  return (r as PromiseFulfilledResult<Res>).value;
};

test('T02-29 50 parallel registers of one email in mixed case: exactly one 201', async () => {
  const base = `Race-${uniq()}@Test.example`;
  const variants = [base, base.toLowerCase(), base.toUpperCase()];
  const rs = await fanOut(50, (i) =>
    api('POST', '/auth/register', { body: { email: variants[i % 3], password: PASSWORD, name: `R${i}` } }));
  assert.deepEqual(histogram(rs), { '201': 1, '409:email_taken': 49 });
  assert.equal(psql(`select count(*) from users where email_norm='${sq(base)}'`), '1');
});

test('T02-30 50 parallel wrong logins: exactly 10 x 401 and 40 x 429', async () => {
  const a = await register();
  const rs = await fanOut(50, () => login(a.email, BAD_PW));
  assert.deepEqual(histogram(rs), { '401:unauthenticated': 10, '429:rate_limited': 40 });
  assert.equal(attempts(a.email), 10);
});

test('T02-31 9 failures then 30 correct + 5 wrong in parallel: no 5xx, <= 10 rows, correct never 401', async () => {
  const a = await register();
  for (let i = 0; i < 9; i++) assert.equal((await login(a.email, BAD_PW)).status, 401);
  const rs = await fanOut(35, (i) => login(a.email, i < 30 ? a.password : BAD_PW));
  for (let i = 0; i < 35; i++) {
    const r = ok(rs[i]!);
    assert.ok(r.status < 500, `5xx: ${r.text}`);
    if (i < 30) assert.ok(r.status === 200 || (r.status === 429 && r.body.error.code === 'rate_limited'), `correct login got ${r.status}`);
    else assert.ok(r.status === 401 || r.status === 429, `wrong login got ${r.status}`);
  }
  assert.ok(attempts(a.email) <= 10, `rows ${attempts(a.email)}`);
});

test('T02-32 30 parallel registers keep /health responsive', async () => {
  let done = false;
  const polls: { status: number; ms: number }[] = [];
  const poller = (async () => {
    while (!done) {
      const t0 = Date.now();
      const r = await api('GET', '/health');
      polls.push({ status: r.status, ms: Date.now() - t0 });
      await new Promise((res) => setTimeout(res, 50));
    }
  })();
  const t0 = Date.now();
  const rs = await fanOut(30, () => api('POST', '/auth/register', { body: { email: newEmail(), password: PASSWORD, name: 'Burst' } }));
  const elapsed = Date.now() - t0;
  done = true;
  await poller;
  assert.deepEqual(histogram(rs), { '201': 30 });
  assert.ok(elapsed < 15_000, `burst took ${elapsed} ms`);
  assert.ok(polls.length > 0);
  for (const p of polls) {
    assert.equal(p.status, 200);
    assert.ok(p.ms < 2000, `health poll took ${p.ms} ms`);
  }
});
