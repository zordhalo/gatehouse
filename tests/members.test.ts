// Step 02 black-box rows MB: member routes, role rules, precedence 401 > 404 > 403 > 400 > 409.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { addMember, api, createOrg, expectError, expectStatus, psql, register, setupTenant } from './helpers.ts';

const roleOf = (orgId: string, userId: string) => psql(`select role from memberships where org_id='${orgId}' and user_id='${userId}'`);
const owners = (orgId: string) => Number(psql(`select count(*) from memberships where org_id='${orgId}' and role='owner'`));
const memberCount = (orgId: string) => Number(psql(`select count(*) from memberships where org_id='${orgId}'`));
const members = (token: string, orgId: string) => api('GET', `/orgs/${orgId}/members`, { token });
const patch = (token: string | undefined, orgId: string, userId: string, body?: unknown) =>
  api('PATCH', `/orgs/${orgId}/members/${userId}`, body === undefined ? { token } : { token, body });
const del = (token: string | undefined, orgId: string, userId: string) => api('DELETE', `/orgs/${orgId}/members/${userId}`, { token });
const post = (token: string | undefined, orgId: string, body?: unknown) =>
  api('POST', `/orgs/${orgId}/members`, body === undefined ? { token } : { token, body });
const GHOST = 'usr_' + '0'.repeat(32);

test('T02-42 members list: owner and staff see {user, role}, creator first, no secrets', async () => {
  const t = await setupTenant();
  for (const who of [t.owner, t.staff]) {
    const r = await members(who.token, t.org.id);
    expectStatus(r, 200);
    assert.deepEqual(Object.keys(r.body).sort(), ['items', 'next_cursor']);
    assert.equal(r.body.items.length, 2);
    assert.equal(r.body.items[0].user.id, t.owner.user.id);
    assert.equal(r.body.items[0].role, 'owner');
    assert.equal(r.body.items[1].role, 'staff');
    for (const it of r.body.items) {
      assert.deepEqual(Object.keys(it).sort(), ['role', 'user']);
      assert.deepEqual(Object.keys(it.user).sort(), ['created_at', 'email', 'id', 'name']);
    }
    assert.doesNotMatch(r.text, /password|scrypt\$|token_hash|email_norm/i);
  }
});

test('T02-43 non-members and unknown orgs get identical 404s on all member routes, no side effects', async () => {
  const t = await setupTenant();
  const other = await register();
  const { org: otherOrg } = await createOrg(other.token); // `other` is a plain attendee of t.org
  const victim = t.staff.user.id;
  const before = memberCount(t.org.id);
  const ghostOrg = 'org_' + '0'.repeat(32);
  const calls = (tok: string, orgId: string) => [
    members(tok, orgId),
    post(tok, orgId, { email: t.outsider.email, role: 'staff' }),
    patch(tok, orgId, victim, { role: 'owner' }),
    del(tok, orgId, victim),
  ];
  const texts: string[] = [];
  for (const [tok, orgId] of [[t.outsider.token, t.org.id], [other.token, t.org.id], [t.owner.token, ghostOrg]] as const) {
    for (const r of await Promise.all(calls(tok, orgId))) { expectError(r, 404, 'not_found'); texts.push(r.text); }
  }
  assert.equal(new Set(texts).size, 1, 'all 404 bodies identical');
  assert.equal(memberCount(t.org.id), before);
  assert.equal(roleOf(t.org.id, victim), 'staff');
  assert.equal(memberCount(otherOrg.id), 1);
});

test('T02-44 owner adds staff and owner; new members can read, staff cannot add', async () => {
  const t = await setupTenant();
  const s = await register();
  const o = await register();
  const rs = await addMember(t.owner.token, t.org.id, s.email, 'staff');
  expectStatus(rs, 201);
  assert.deepEqual(Object.keys(rs.body).sort(), ['role', 'user']);
  assert.equal(rs.body.role, 'staff');
  assert.deepEqual(rs.body.user, s.user);
  const ro = await addMember(t.owner.token, t.org.id, o.email, 'owner');
  expectStatus(ro, 201);
  assert.equal(ro.body.role, 'owner');
  for (const who of [s, o]) {
    expectStatus(await api('GET', `/orgs/${t.org.id}`, { token: who.token }), 200);
    expectStatus(await members(who.token, t.org.id), 200);
  }
  expectError(await post(s.token, t.org.id, { email: t.outsider.email, role: 'staff' }), 403, 'forbidden');
  expectStatus(await post(o.token, t.org.id, { email: t.outsider.email, role: 'staff' }), 201);
});

test('T02-45 staff 403, non-member 404, nobody self-adds', async () => {
  const t = await setupTenant();
  const before = memberCount(t.org.id);
  expectError(await post(t.staff.token, t.org.id, { email: t.outsider.email, role: 'staff' }), 403, 'forbidden');
  expectError(await post(t.outsider.token, t.org.id, { email: t.outsider.email, role: 'owner' }), 404, 'not_found');
  expectError(await post(t.outsider.token, t.org.id, { email: t.staff.email, role: 'staff' }), 404, 'not_found');
  expectError(await post(t.staff.token, t.org.id, { email: t.staff.email, role: 'owner' }), 403, 'forbidden');
  assert.equal(memberCount(t.org.id), before);
});

test('T02-46 add-member input table', async () => {
  const t = await setupTenant();
  const o = t.owner.token;
  expectError(await post(o, t.org.id, { email: `nobody-${Date.now()}@test.example`, role: 'staff' }), 404, 'not_found');
  const u = await register();
  const r = await post(o, t.org.id, { email: u.email.toUpperCase(), role: 'staff' });
  expectStatus(r, 201);
  assert.equal(r.body.user.id, u.user.id);
  expectError(await post(o, t.org.id, { email: 'not-an-email', role: 'staff' }), 400, 'validation_error');
  const v = await register();
  const roles: [string, unknown][] = [['missing', undefined], ['admin', 'admin'], ['OWNER', 'OWNER'], ['number', 1], ['null', null]];
  for (const [label, role] of roles) {
    const body: Record<string, unknown> = { email: v.email };
    if (role !== undefined) body.role = role;
    const x = await post(o, t.org.id, body);
    assert.equal(x.status, 400, `role ${label}: ${x.text.slice(0, 120)}`);
    expectError(x, 400, 'validation_error');
  }
  assert.equal(roleOf(t.org.id, v.user.id), '');
});

test('T02-47 already_member whatever the role, role unchanged', async () => {
  const t = await setupTenant({ secondOwner: true });
  const o = t.owner.token;
  expectError(await addMember(o, t.org.id, t.staff.email, 'staff'), 409, 'already_member');
  expectError(await addMember(o, t.org.id, t.staff.email, 'owner'), 409, 'already_member');
  expectError(await addMember(o, t.org.id, t.owner2!.email, 'staff'), 409, 'already_member');
  expectError(await addMember(o, t.org.id, t.owner.email, 'owner'), 409, 'already_member');
  assert.equal(roleOf(t.org.id, t.staff.user.id), 'staff');
  assert.equal(roleOf(t.org.id, t.owner2!.user.id), 'owner');
  assert.equal(roleOf(t.org.id, t.owner.user.id), 'owner');
});

test('T02-48 precedence on POST members: 401, 404, 403, 400, 404, 409', async () => {
  const t = await setupTenant();
  const bad = { nonsense: true };
  expectError(await post(undefined, t.org.id, bad), 401, 'unauthenticated');
  expectError(await post(t.outsider.token, t.org.id, bad), 404, 'not_found');
  expectError(await post(t.staff.token, t.org.id, bad), 403, 'forbidden');
  expectError(await post(t.owner.token, t.org.id, bad), 400, 'validation_error');
  expectError(await post(t.owner.token, t.org.id, { email: 'ghost-nobody@test.example', role: 'staff' }), 404, 'not_found');
  expectError(await post(t.owner.token, t.org.id, { email: t.staff.email, role: 'staff' }), 409, 'already_member');
});

test('T02-49 PATCH role changes', async () => {
  const t = await setupTenant({ secondOwner: true });
  const o = t.owner.token;
  const up = await patch(o, t.org.id, t.staff.user.id, { role: 'owner' });
  expectStatus(up, 200);
  assert.deepEqual(Object.keys(up.body).sort(), ['role', 'user']);
  assert.equal(up.body.role, 'owner');
  assert.equal(up.body.user.id, t.staff.user.id);
  assert.equal(roleOf(t.org.id, t.staff.user.id), 'owner');
  expectStatus(await patch(o, t.org.id, t.owner2!.user.id, { role: 'staff' }), 200);
  assert.equal(roleOf(t.org.id, t.owner2!.user.id), 'staff');
  const same = await patch(o, t.org.id, t.owner2!.user.id, { role: 'staff' });
  expectStatus(same, 200);
  assert.equal(same.body.role, 'staff');
});

test('T02-50 PATCH error table and precedence', async () => {
  const t = await setupTenant();
  const other = await register();
  const { org: otherOrg } = await createOrg(other.token);
  const o = t.owner.token;
  expectError(await patch(o, t.org.id, GHOST, { role: 'staff' }), 404, 'not_found');
  expectError(await patch(o, t.org.id, 'zzz', { role: 'staff' }), 404, 'not_found');
  expectError(await patch(o, t.org.id, other.user.id, { role: 'staff' }), 404, 'not_found'); // member of another org only
  expectError(await patch(o, t.org.id, other.user.id, { role: 'bogus' }), 404, 'not_found'); // 404 beats 400
  expectError(await patch(o, t.org.id, t.staff.user.id, { role: 'bogus' }), 400, 'validation_error');
  expectError(await patch(t.staff.token, t.org.id, t.owner.user.id, { role: 'staff' }), 403, 'forbidden');
  expectError(await patch(t.staff.token, t.org.id, other.user.id, { role: 'staff' }), 404, 'not_found'); // 404 beats 403
  expectError(await patch(t.staff.token, t.org.id, GHOST, {}), 404, 'not_found'); // 404 beats 403 and 400
  expectError(await patch(o, t.org.id, t.staff.user.id), 400, 'validation_error');
  assert.equal(roleOf(t.org.id, t.staff.user.id), 'staff');
  assert.equal(roleOf(otherOrg.id, other.user.id), 'owner');
});

test('T02-51 last_owner on PATCH; staff cannot self-promote; two owners demote in turn', async () => {
  const t = await setupTenant();
  expectError(await patch(t.owner.token, t.org.id, t.owner.user.id, { role: 'staff' }), 409, 'last_owner');
  expectError(await patch(t.staff.token, t.org.id, t.staff.user.id, { role: 'owner' }), 403, 'forbidden');
  assert.equal(roleOf(t.org.id, t.owner.user.id), 'owner');
  assert.equal(roleOf(t.org.id, t.staff.user.id), 'staff');
  const u = await setupTenant({ secondOwner: true });
  expectStatus(await patch(u.owner.token, u.org.id, u.owner2!.user.id, { role: 'staff' }), 200);
  expectError(await patch(u.owner.token, u.org.id, u.owner.user.id, { role: 'staff' }), 409, 'last_owner');
  assert.equal(owners(u.org.id), 1);
  assert.equal(roleOf(u.org.id, u.owner.user.id), 'owner');
});

test('T02-52 DELETE rules', async () => {
  const t = await setupTenant({ secondOwner: true });
  const o = t.owner.token;
  expectError(await del(t.staff.token, t.org.id, t.owner2!.user.id), 403, 'forbidden');
  expectError(await del(t.staff.token, t.org.id, t.outsider.user.id), 404, 'not_found');
  expectError(await del(o, t.org.id, t.outsider.user.id), 404, 'not_found');
  const gone = await del(o, t.org.id, t.staff.user.id);
  expectStatus(gone, 204);
  assert.equal(gone.text, '');
  expectError(await api('GET', `/orgs/${t.org.id}`, { token: t.staff.token }), 404, 'not_found');
  expectStatus(await del(t.owner2!.token, t.org.id, t.owner2!.user.id), 204); // self-removal, other owner remains
  assert.equal(owners(t.org.id), 1);
  expectError(await api('GET', `/orgs/${t.org.id}`, { token: t.owner2!.token }), 404, 'not_found');
});

test('T02-53 last_owner on DELETE; removing a demoted ex-owner is fine', async () => {
  const t = await setupTenant({ secondOwner: true });
  const o = t.owner.token;
  expectStatus(await patch(o, t.org.id, t.owner2!.user.id, { role: 'staff' }), 200);
  expectError(await del(o, t.org.id, t.owner.user.id), 409, 'last_owner');
  expectStatus(await del(o, t.org.id, t.owner2!.user.id), 204);
  assert.equal(owners(t.org.id), 1);
  assert.equal(roleOf(t.org.id, t.owner.user.id), 'owner');
});

test('T02-54 mass assignment: foreign fields ignored', async () => {
  const t = await setupTenant({ secondOwner: true });
  const other = await register();
  const { org: otherOrg } = await createOrg(other.token);
  const p = await patch(t.owner.token, t.org.id, t.staff.user.id, {
    role: 'staff', user_id: other.user.id, org_id: otherOrg.id, email: 'hijack@test.example', name: 'Hijacked',
  });
  expectStatus(p, 200);
  assert.deepEqual(p.body.user, t.staff.user);
  assert.equal(roleOf(otherOrg.id, other.user.id), 'owner');
  assert.equal(memberCount(otherOrg.id), 1);

  const fresh = await register();
  const a = await post(t.owner.token, t.org.id, { email: fresh.email, role: 'staff', org_id: otherOrg.id, user: { id: other.user.id } });
  expectStatus(a, 201);
  assert.equal(a.body.user.id, fresh.user.id);
  assert.equal(roleOf(t.org.id, fresh.user.id), 'staff');
  assert.equal(roleOf(otherOrg.id, fresh.user.id), '');

  const wanted = 'org_' + '0'.repeat(32);
  const c = await api('POST', '/orgs', { token: fresh.token, body: { name: 'X', slug: `m-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`, id: wanted, role: 'staff' } });
  expectStatus(c, 201);
  assert.notEqual(c.body.org.id, wanted);
  assert.equal(roleOf(c.body.org.id, fresh.user.id), 'owner');

  const reg = await api('POST', '/auth/register', { body: { email: `ma-${Date.now()}-${Math.random().toString(36).slice(2)}@test.example`, password: 'correct-horse-battery-9', name: 'M', role: 'owner' } });
  expectStatus(reg, 201);
  assert.deepEqual(Object.keys(reg.body.user).sort(), ['created_at', 'email', 'id', 'name']);
});

