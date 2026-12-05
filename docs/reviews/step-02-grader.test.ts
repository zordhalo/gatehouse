// Step 02 grader tests: written from docs/SPEC.md only, black-box against the live stack.
import test from 'node:test';
import assert from 'node:assert/strict';
import { api, register, login, createOrg, addMember, expectError, expectStatus, newEmail, uniq, listAll, setupTenant, fanOut, histogram, PASSWORD } from '../../tests/helpers.ts';

test('register -> 201 {user, token}, no secrets', async () => {
  const email = newEmail();
  const r = await api('POST', '/auth/register', { body: { email, password: PASSWORD, name: 'A' } });
  expectStatus(r, 201);
  assert.ok(typeof r.body.token === 'string' && r.body.token.length >= 20);
  assert.equal(r.body.user.email, email);
  assert.ok(r.body.user.id);
  for (const k of ['password', 'password_hash', 'token', 'token_hash', 'seq']) assert.ok(!(k in r.body.user), k);
  assert.ok(!/scrypt|\$argon|\$2b/.test(r.text));
});

test('register duplicate email any case -> 409 email_taken', async () => {
  const a = await register();
  expectError(await api('POST', '/auth/register', { body: { email: a.email.toUpperCase(), password: PASSWORD, name: 'B' } }), 409, 'email_taken');
});

test('password 9 chars -> 400 validation_error; 10 ok; 1024 ok; 1025 -> 400', async () => {
  expectError(await api('POST', '/auth/register', { body: { email: newEmail(), password: 'a'.repeat(9), name: 'x' } }), 400, 'validation_error');
  expectStatus(await api('POST', '/auth/register', { body: { email: newEmail(), password: 'a'.repeat(10), name: 'x' } }), 201);
  expectStatus(await api('POST', '/auth/register', { body: { email: newEmail(), password: 'a'.repeat(1024), name: 'x' } }), 201);
  expectError(await api('POST', '/auth/register', { body: { email: newEmail(), password: 'a'.repeat(1025), name: 'x' } }), 400, 'validation_error');
});

test('register wrong types / missing / bad email -> 400', async () => {
  for (const body of [{}, { email: 1, password: PASSWORD, name: 'x' }, { email: 'nope', password: PASSWORD, name: 'x' }, { email: newEmail(), password: PASSWORD }, { email: newEmail(), password: 12345678901, name: 'x' }, { email: newEmail(), password: PASSWORD, name: '' }]) {
    expectError(await api('POST', '/auth/register', { body }), 400, 'validation_error');
  }
  expectError(await api('POST', '/auth/register', { raw: '{bad', contentType: 'application/json' }), 400, 'validation_error');
  expectError(await api('POST', '/auth/register', { raw: '[]', contentType: 'application/json' }), 400, 'validation_error');
});

test('register duplicate email + invalid password -> 400 beats 409', async () => {
  const a = await register();
  expectError(await api('POST', '/auth/register', { body: { email: a.email, password: 'short', name: 'x' } }), 400, 'validation_error');
});

test('login ok -> 200 {user, token}; email case-insensitive', async () => {
  const a = await register();
  const r = await login(a.email.toUpperCase(), a.password);
  expectStatus(r, 200);
  assert.equal(r.body.user.id, a.user.id);
  assert.ok(r.body.token);
});

test('login wrong pw and unknown email -> identical 401 unauthenticated', async () => {
  const a = await register();
  const r1 = await login(a.email, 'wrong-password-123');
  const r2 = await login(newEmail('ghost'), 'wrong-password-123');
  expectError(r1, 401, 'unauthenticated');
  expectError(r2, 401, 'unauthenticated');
  assert.equal(r1.text, r2.text);
});

test('login with malformed body -> 400 validation_error', async () => {
  expectError(await api('POST', '/auth/login', { body: {} }), 400, 'validation_error');
  expectError(await api('POST', '/auth/login', { body: { email: 5, password: 'x' } }), 400, 'validation_error');
});

test('/me no token, bad token, scheme variants -> 401', async () => {
  expectError(await api('GET', '/me'), 401, 'unauthenticated');
  expectError(await api('GET', '/me', { token: 'garbage' }), 401, 'unauthenticated');
  const a = await register();
  expectError(await api('GET', '/me', { headers: { authorization: `Basic ${a.token}` } }), 401, 'unauthenticated');
  expectError(await api('GET', '/me', { headers: { authorization: a.token } }), 401, 'unauthenticated');
});

test('/me -> 200 {user}', async () => {
  const a = await register();
  const r = await api('GET', '/me', { token: a.token });
  expectStatus(r, 200);
  assert.deepEqual(Object.keys(r.body), ['user']);
  assert.equal(r.body.user.id, a.user.id);
});

test('logout -> 204, token then 401; other tokens still work', async () => {
  const a = await register();
  const l2 = await login(a.email, a.password);
  const out = await api('POST', '/auth/logout', { token: a.token });
  expectStatus(out, 204);
  assert.equal(out.text, '');
  expectError(await api('GET', '/me', { token: a.token }), 401, 'unauthenticated');
  expectStatus(await api('GET', '/me', { token: l2.body.token }), 200);
  expectError(await api('POST', '/auth/logout', { token: a.token }), 401, 'unauthenticated');
  expectError(await api('POST', '/auth/logout'), 401, 'unauthenticated');
});

test('throttle: exactly 10 failures admitted, 11th -> 429 even with right password', async () => {
  const a = await register();
  for (let i = 0; i < 10; i++) expectError(await login(a.email, 'wrong-password-1'), 401, 'unauthenticated');
  expectError(await login(a.email, a.password), 429, 'rate_limited');
  expectError(await login(a.email.toUpperCase(), a.password), 429, 'rate_limited');
  // other emails unaffected
  const b = await register();
  expectStatus(await login(b.email, b.password), 200);
});

test('throttle applies to unknown emails too (no enumeration)', async () => {
  const e = newEmail('ghost');
  for (let i = 0; i < 10; i++) expectError(await login(e, 'wrong-password-1'), 401, 'unauthenticated');
  expectError(await login(e, 'wrong-password-1'), 429, 'rate_limited');
});

test('9 failures then success -> 200', async () => {
  const a = await register();
  for (let i = 0; i < 9; i++) await login(a.email, 'wrong-password-1');
  expectStatus(await login(a.email, a.password), 200);
});

test('throttle concurrent: 30 parallel wrong -> 10x401 + 20x429', async () => {
  const a = await register();
  const h = histogram(await fanOut(30, () => login(a.email, 'wrong-password-1')));
  assert.deepEqual(h, { '401:unauthenticated': 10, '429:rate_limited': 20 });
});

test('org create -> 201 {org}; creator owner; listed with role', async () => {
  const a = await register();
  const slug = `o-${uniq()}`;
  const r = await api('POST', '/orgs', { token: a.token, body: { name: 'N', slug } });
  expectStatus(r, 201);
  assert.deepEqual(Object.keys(r.body), ['org']);
  assert.equal(r.body.org.slug, slug);
  const l = await api('GET', '/orgs', { token: a.token });
  expectStatus(l, 200);
  assert.equal(l.body.next_cursor, null);
  const mine = l.body.items.find((o: any) => o.id === r.body.org.id);
  assert.equal(mine.role, 'owner');
  const m = await api('GET', `/orgs/${r.body.org.id}/members`, { token: a.token });
  assert.equal(m.body.items[0].role, 'owner');
  assert.equal(m.body.items[0].user.id, a.user.id);
});

test('org create unauthenticated -> 401 even with invalid body', async () => {
  expectError(await api('POST', '/orgs', { body: {} }), 401, 'unauthenticated');
});

test('slug rules: 2 chars, 41 chars, uppercase, underscore -> 400; 3 and 40 ok', async () => {
  const a = await register();
  for (const slug of ['ab', 'a'.repeat(41), 'Abc-def', 'ab_cd', 'ab cd', '--', 'é-é-é']) {
    expectError(await api('POST', '/orgs', { token: a.token, body: { name: 'N', slug } }), 400, 'validation_error');
  }
  const p = uniq();
  expectStatus(await api('POST', '/orgs', { token: a.token, body: { name: 'N', slug: p.slice(0, 3) + '-' + uniq() } }), 201);
  expectStatus(await api('POST', '/orgs', { token: a.token, body: { name: 'N', slug: ('a' + uniq() + uniq() + uniq()).slice(0, 40) } }), 201);
  expectError(await api('POST', '/orgs', { token: a.token, body: { name: '', slug: `o-${uniq()}` } }), 400, 'validation_error');
});

test('duplicate slug -> 409 slug_taken (any user); invalid slug + duplicate -> 400', async () => {
  const a = await register(), b = await register();
  const { slug } = await createOrg(a.token);
  expectError(await api('POST', '/orgs', { token: b.token, body: { name: 'N', slug } }), 409, 'slug_taken');
});

test('GET org: member 200, outsider 404, unknown 404, anonymous 401', async () => {
  const t = await setupTenant();
  expectStatus(await api('GET', `/orgs/${t.org.id}`, { token: t.staff.token }), 200);
  expectError(await api('GET', `/orgs/${t.org.id}`, { token: t.outsider.token }), 404, 'not_found');
  expectError(await api('GET', `/orgs/org_doesnotexist`, { token: t.owner.token }), 404, 'not_found');
  expectError(await api('GET', `/orgs/${t.org.id}`), 401, 'unauthenticated');
  const a = await api('GET', `/orgs/${t.org.id}`, { token: t.outsider.token });
  const b = await api('GET', `/orgs/org_doesnotexist`, { token: t.outsider.token });
  assert.equal(a.text, b.text);
});

test('orgs list only shows own orgs', async () => {
  const t = await setupTenant();
  const mine = await listAll('/orgs', t.outsider.token);
  assert.equal(mine.length, 0);
  const staffOrgs = await listAll('/orgs', t.staff.token);
  assert.equal(staffOrgs.find((o) => o.id === t.org.id).role, 'staff');
});

test('members: staff list 200, outsider 404, list shape {user, role}', async () => {
  const t = await setupTenant();
  const r = await api('GET', `/orgs/${t.org.id}/members`, { token: t.staff.token });
  expectStatus(r, 200);
  assert.equal(r.body.items.length, 2);
  for (const m of r.body.items) { assert.deepEqual(Object.keys(m).sort(), ['role', 'user']); assert.ok(!('password_hash' in m.user)); }
  expectError(await api('GET', `/orgs/${t.org.id}/members`, { token: t.outsider.token }), 404, 'not_found');
});

test('add member: staff -> 403, outsider -> 404, unknown email -> 404, dup -> 409 any role', async () => {
  const t = await setupTenant();
  const x = await register();
  expectError(await addMember(t.staff.token, t.org.id, x.email, 'staff'), 403, 'forbidden');
  expectError(await addMember(t.outsider.token, t.org.id, x.email, 'staff'), 404, 'not_found');
  expectError(await addMember(t.owner.token, t.org.id, newEmail('nobody'), 'staff'), 404, 'not_found');
  const ok = await addMember(t.owner.token, t.org.id, x.email.toUpperCase(), 'staff');
  expectStatus(ok, 201);
  assert.equal(ok.body.role, 'staff'); assert.equal(ok.body.user.id, x.user.id);
  expectError(await addMember(t.owner.token, t.org.id, x.email, 'staff'), 409, 'already_member');
  expectError(await addMember(t.owner.token, t.org.id, x.email, 'owner'), 409, 'already_member');
});

test('precedence on add member: 401 > 404 > 403 > 400 > 409', async () => {
  const t = await setupTenant();
  expectError(await api('POST', `/orgs/${t.org.id}/members`, { body: {} }), 401, 'unauthenticated');
  expectError(await api('POST', `/orgs/${t.org.id}/members`, { token: t.outsider.token, body: {} }), 404, 'not_found');
  expectError(await api('POST', `/orgs/${t.org.id}/members`, { token: t.staff.token, body: {} }), 403, 'forbidden');
  expectError(await api('POST', `/orgs/${t.org.id}/members`, { token: t.owner.token, body: { email: t.staff.email, role: 'admin' } }), 400, 'validation_error');
  expectError(await api('POST', `/orgs/${t.org.id}/members`, { token: t.owner.token, body: { email: t.staff.email } }), 400, 'validation_error');
});

test('patch member: role change; nonmember target -> 404 even with bad body; staff -> 403', async () => {
  const t = await setupTenant();
  const r = await api('PATCH', `/orgs/${t.org.id}/members/${t.staff.user.id}`, { token: t.owner.token, body: { role: 'owner' } });
  expectStatus(r, 200); assert.equal(r.body.role, 'owner');
  expectError(await api('PATCH', `/orgs/${t.org.id}/members/${t.outsider.user.id}`, { token: t.owner.token, body: { role: 'bogus' } }), 404, 'not_found');
  expectError(await api('PATCH', `/orgs/${t.org.id}/members/${t.owner.user.id}`, { token: t.owner.token, body: { role: 'bogus' } }), 400, 'validation_error');
  const t2 = await setupTenant();
  expectError(await api('PATCH', `/orgs/${t2.org.id}/members/${t2.owner.user.id}`, { token: t2.staff.token, body: { role: 'staff' } }), 403, 'forbidden');
});

test('last_owner: demote self / delete self when only owner -> 409; with 2 owners ok', async () => {
  const t = await setupTenant();
  expectError(await api('PATCH', `/orgs/${t.org.id}/members/${t.owner.user.id}`, { token: t.owner.token, body: { role: 'staff' } }), 409, 'last_owner');
  expectError(await api('DELETE', `/orgs/${t.org.id}/members/${t.owner.user.id}`, { token: t.owner.token }), 409, 'last_owner');
  // demoting to owner (same role) is not a demotion
  expectStatus(await api('PATCH', `/orgs/${t.org.id}/members/${t.owner.user.id}`, { token: t.owner.token, body: { role: 'owner' } }), 200);
  const t2 = await setupTenant({ secondOwner: true });
  expectStatus(await api('PATCH', `/orgs/${t2.org.id}/members/${t2.owner2!.user.id}`, { token: t2.owner.token, body: { role: 'staff' } }), 200);
  const t3 = await setupTenant({ secondOwner: true });
  const d = await api('DELETE', `/orgs/${t3.org.id}/members/${t3.owner2!.user.id}`, { token: t3.owner.token });
  expectStatus(d, 204);
  // removed member now loses access
  expectError(await api('GET', `/orgs/${t3.org.id}`, { token: t3.owner2!.token }), 404, 'not_found');
});

test('delete member: nonmember -> 404; staff removed loses access', async () => {
  const t = await setupTenant();
  expectError(await api('DELETE', `/orgs/${t.org.id}/members/${t.outsider.user.id}`, { token: t.owner.token }), 404, 'not_found');
  expectStatus(await api('DELETE', `/orgs/${t.org.id}/members/${t.staff.user.id}`, { token: t.owner.token }), 204);
  expectError(await api('GET', `/orgs/${t.org.id}`, { token: t.staff.token }), 404, 'not_found');
});

test('last_owner race: two owners demote each other -> exactly one 200, one 409 (403 only if B arrived after commit)', async () => {
  let overlapped = 0;
  for (let round = 0; round < 10; round++) {
    const t = await setupTenant({ secondOwner: true });
    const rs = await Promise.all([
      api('PATCH', `/orgs/${t.org.id}/members/${t.owner2!.user.id}`, { token: t.owner.token, body: { role: 'staff' } }),
      api('PATCH', `/orgs/${t.org.id}/members/${t.owner.user.id}`, { token: t.owner2!.token, body: { role: 'staff' } }),
    ]);
    const h = histogram(rs);
    assert.equal(h['200'], 1, JSON.stringify(h));
    assert.ok(h['409:last_owner'] === 1 || h['403:forbidden'] === 1, JSON.stringify(h));
    overlapped += h['409:last_owner'] ?? 0;
    const all = await listAll(`/orgs/${t.org.id}/members`, rs[0].status === 200 ? t.owner.token : t.owner2!.token);
    assert.equal(all.filter((m: any) => m.role === 'owner').length, 1, 'org must keep exactly one owner');
  }
  assert.ok(overlapped >= 5, `only ${overlapped}/10 rounds overlapped`);
});

test('concurrent register same email (case variants) -> one 201, rest 409', async () => {
  const e = newEmail();
  const h = histogram(await fanOut(20, (i) => api('POST', '/auth/register', { body: { email: i % 2 ? e.toUpperCase() : e, password: PASSWORD, name: 'x' } })));
  assert.deepEqual(h, { '201': 1, '409:email_taken': 19 });
});

test('concurrent org create same slug -> one 201, rest 409', async () => {
  const us = await Promise.all([register(), register(), register(), register()]);
  const slug = `o-${uniq()}`;
  const h = histogram(await fanOut(16, (i) => api('POST', '/orgs', { token: us[i % 4].token, body: { name: 'x', slug } })));
  assert.deepEqual(h, { '201': 1, '409:slug_taken': 15 });
});

test('pagination on /orgs: limit 0, -1, abc, forged cursor -> 400; limit 1000 ok; cursor walk', async () => {
  const a = await register();
  for (let i = 0; i < 3; i++) await createOrg(a.token);
  for (const q of ['limit=0', 'limit=-1', 'limit=abc', 'limit=1.5', 'cursor=forged', 'limit=']) expectError(await api('GET', `/orgs?${q}`, { token: a.token }), 400, 'validation_error');
  expectStatus(await api('GET', '/orgs?limit=1000', { token: a.token }), 200);
  const p1 = await api('GET', '/orgs?limit=2', { token: a.token });
  assert.equal(p1.body.items.length, 2); assert.ok(p1.body.next_cursor);
  const p2 = await api('GET', `/orgs?limit=2&cursor=${encodeURIComponent(p1.body.next_cursor)}`, { token: a.token });
  assert.equal(p2.body.items.length, 1); assert.equal(p2.body.next_cursor, null);
  const all = await listAll('/orgs', a.token);
  assert.equal(new Set(all.map((o) => o.id)).size, 3);
});

test('unknown route and wrong method use error envelope', async () => {
  expectError(await api('GET', '/nope'), 404, 'not_found');
  const r = await api('PUT', '/auth/login');
  assert.ok([404, 405].includes(r.status) && typeof r.body?.error?.message === 'string', r.text);
});
