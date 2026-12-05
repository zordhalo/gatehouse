// Step 02 black-box rows OR: organizations, listing, pagination, tenancy 404s.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { addMember, api, createOrg, expectError, expectStatus, psql, register, uniq } from './helpers.ts';

const orgCount = (slug: string) => Number(psql(`select count(*) from orgs where slug='${slug}'`));
const mkOrg = (token: string, body: unknown) => api('POST', '/orgs', { token, body });

/** Walk a list endpoint page by page, returning every item and the page count. */
async function walk(path: string, token: string, limit?: number) {
  const items: any[] = [];
  let cursor: string | null = null;
  let pages = 0;
  do {
    const qs: string[] = [];
    if (limit !== undefined) qs.push(`limit=${limit}`);
    if (cursor) qs.push(`cursor=${encodeURIComponent(cursor)}`);
    const r = await api('GET', path + (qs.length ? '?' + qs.join('&') : ''), { token });
    expectStatus(r, 200);
    assert.deepEqual(Object.keys(r.body).sort(), ['items', 'next_cursor']);
    items.push(...r.body.items);
    cursor = r.body.next_cursor;
    pages++;
    assert.ok(pages < 50, 'runaway pagination');
  } while (cursor);
  return { items, pages };
}

test('T02-33 create org: shape, creator is owner and listed with role', async () => {
  const a = await register();
  const slug = `o-${uniq()}`;
  const r = await mkOrg(a.token, { name: 'Acme', slug });
  expectStatus(r, 201);
  assert.deepEqual(Object.keys(r.body), ['org']);
  assert.deepEqual(Object.keys(r.body.org).sort(), ['created_at', 'id', 'name', 'slug']);
  assert.match(r.body.org.id, /^org_[0-9a-f]{32}$/);
  assert.equal(r.body.org.slug, slug);
  assert.match(r.body.org.created_at, /Z$/);
  const list = await api('GET', '/orgs', { token: a.token });
  expectStatus(list, 200);
  assert.equal(list.body.items.length, 1);
  assert.deepEqual(Object.keys(list.body.items[0]).sort(), ['created_at', 'id', 'name', 'role', 'slug']);
  assert.equal(list.body.items[0].id, r.body.org.id);
  assert.equal(list.body.items[0].role, 'owner');
});

test('T02-34 slug table', async () => {
  const a = await register();
  const hex = () => uniq().slice(0, 3);
  const invalid = ['ab', 'x'.repeat(41), 'ABC', 'a_b', 'a b', 'a.b', 'ünï', 'abc\n', 'abc\u0000'];
  for (const slug of invalid) expectError(await mkOrg(a.token, { name: 'N', slug }), 400, 'validation_error');
  // Valid shapes may already exist from an earlier run for short fixed forms: 201 or slug_taken, never 400.
  const valid = [hex(), uniq() + 'x'.repeat(28), `-${hex()}`.slice(0, 3), '---'];
  assert.equal(valid[1]!.length, 40);
  for (const slug of valid) {
    const r = await mkOrg(a.token, { name: 'N', slug });
    assert.ok(r.status === 201 || (r.status === 409 && r.body.error.code === 'slug_taken'), `${slug}: ${r.status} ${r.text.slice(0, 120)}`);
  }
  assert.equal((await mkOrg(a.token, { name: 'N', slug: uniq() + 'x'.repeat(28) })).status, 201);
});

test('T02-35 duplicate slug -> 409 slug_taken, no extra org row', async () => {
  const a = await register();
  const b = await register();
  const { slug } = await createOrg(a.token);
  expectError(await mkOrg(a.token, { name: 'Again', slug }), 409, 'slug_taken');
  expectError(await mkOrg(b.token, { name: 'Again', slug }), 409, 'slug_taken');
  assert.equal(orgCount(slug), 1);
  assert.equal(Number(psql(`select count(*) from memberships m join orgs o on o.id=m.org_id where o.slug='${slug}'`)), 1);
});

test('T02-36 org name table', async () => {
  const a = await register();
  const slug = () => `o-${uniq()}`;
  for (const name of [undefined, '', '  ', 5, 'x'.repeat(201)]) {
    const body: Record<string, unknown> = { slug: slug() };
    if (name !== undefined) body.name = name;
    expectError(await mkOrg(a.token, body), 400, 'validation_error');
  }
  for (const name of ['x'.repeat(200), 'Café 李雷 😀']) {
    const r = await mkOrg(a.token, { name, slug: slug() });
    expectStatus(r, 201);
    assert.equal(r.body.org.name, name);
  }
});

test('T02-37 no token: 401 beats 404 and 400 on every route', async () => {
  const ghostOrg = 'org_' + '0'.repeat(32);
  const ghostUser = 'usr_' + '0'.repeat(32);
  const routes: [string, string, unknown?][] = [
    ['GET', '/me'], ['POST', '/auth/logout'], ['POST', '/orgs'], ['POST', '/orgs', {}], ['GET', '/orgs'],
    ['GET', `/orgs/${ghostOrg}`], ['GET', '/orgs/zzz'],
    ['GET', `/orgs/${ghostOrg}/members`], ['POST', `/orgs/${ghostOrg}/members`], ['POST', `/orgs/${ghostOrg}/members`, { bad: 1 }],
    ['PATCH', `/orgs/${ghostOrg}/members/${ghostUser}`], ['PATCH', `/orgs/${ghostOrg}/members/${ghostUser}`, { role: 'nope' }],
    ['PATCH', '/orgs/zzz/members/zzz', {}], ['DELETE', `/orgs/${ghostOrg}/members/${ghostUser}`], ['DELETE', '/orgs/zzz/members/zzz'],
  ];
  for (const [m, p, body] of routes) {
    const r = await api(m, p, body === undefined ? {} : { body });
    assert.equal(r.status, 401, `${m} ${p}: ${r.status}`);
    expectError(r, 401, 'unauthenticated');
  }
});

test('T02-38 GET /orgs shows only own orgs with roles', async () => {
  const a = await register();
  const b = await register();
  const owner2 = await register();
  const { org: o1 } = await createOrg(a.token);
  const { org: o2 } = await createOrg(owner2.token);
  expectStatus(await addMember(owner2.token, o2.id, a.email, 'staff'), 201);
  const { org: o3 } = await createOrg(b.token);
  const la = (await api('GET', '/orgs', { token: a.token })).body.items;
  assert.deepEqual(la.map((o: any) => [o.id, o.role]), [[o1.id, 'owner'], [o2.id, 'staff']]);
  const lb = (await api('GET', '/orgs', { token: b.token })).body.items;
  assert.deepEqual(lb.map((o: any) => [o.id, o.role]), [[o3.id, 'owner']]);
});

test('T02-39 pagination: limits, oldest first, 101 behaves as 100', async () => {
  const a = await register();
  const ids: string[] = [];
  for (let i = 0; i < 5; i++) ids.push((await createOrg(a.token)).org.id);
  for (const limit of [2, 1, 100, undefined]) {
    const { items, pages } = await walk('/orgs', a.token, limit);
    assert.deepEqual(items.map((o) => o.id), ids, `limit=${limit}`);
    if (limit === 2) assert.equal(pages, 3);
    if (limit === 1) assert.equal(pages, 5);
  }
  const r101 = await api('GET', '/orgs?limit=101', { token: a.token });
  expectStatus(r101, 200);
  assert.ok(r101.body.items.length <= 100);
  // Members list of a 5-member org.
  const { org } = await createOrg(a.token);
  const memberIds = [a.user.id];
  for (let i = 0; i < 4; i++) {
    const m = await register();
    expectStatus(await addMember(a.token, org.id, m.email, i % 2 ? 'owner' : 'staff'), 201);
    memberIds.push(m.user.id);
  }
  for (const limit of [2, 1, 100, undefined]) {
    const { items } = await walk(`/orgs/${org.id}/members`, a.token, limit);
    assert.deepEqual(items.map((i) => i.user.id), memberIds, `members limit=${limit}`);
  }
  expectStatus(await api('GET', `/orgs/${org.id}/members?limit=101`, { token: a.token }), 200);
});

test('T02-40 bad limit/cursor -> 400; cursors are scoped to list, user and org', async () => {
  const a = await register();
  const b = await register();
  const { org: o1 } = await createOrg(a.token);
  const { org: o2 } = await createOrg(b.token);
  await createOrg(a.token);
  for (const [o, owner] of [[o1, a], [o2, b]] as const) {
    const extra = await register();
    expectStatus(await addMember(owner.token, o.id, extra.email, 'staff'), 201);
  }
  const orgsCursor = (await api('GET', '/orgs?limit=1', { token: a.token })).body.next_cursor as string;
  const m1Cursor = (await api('GET', `/orgs/${o1.id}/members?limit=1`, { token: a.token })).body.next_cursor as string;
  assert.ok(orgsCursor && m1Cursor);
  const q = (s: string) => encodeURIComponent(s);
  const bad = ['limit=0', 'limit=-1', 'limit=abc', 'limit=1.5', 'limit=', 'cursor=x', 'cursor=!!!', 'cursor='];
  for (const p of ['/orgs', `/orgs/${o1.id}/members`]) {
    for (const qs of bad) expectError(await api('GET', `${p}?${qs}`, { token: a.token }), 400, 'validation_error');
  }
  expectError(await api('GET', `/orgs/${o1.id}/members?cursor=${q(orgsCursor)}`, { token: a.token }), 400, 'validation_error');
  expectError(await api('GET', `/orgs?cursor=${q(m1Cursor)}`, { token: a.token }), 400, 'validation_error');
  expectError(await api('GET', `/orgs?cursor=${q(orgsCursor)}`, { token: b.token }), 400, 'validation_error');
  expectError(await api('GET', `/orgs/${o2.id}/members?cursor=${q(m1Cursor)}`, { token: b.token }), 400, 'validation_error');
});

test('T02-41 GET /orgs/:id: member 200, everything else an identical 404', async () => {
  const a = await register();
  const b = await register();
  const { org } = await createOrg(a.token);
  const r = await api('GET', `/orgs/${org.id}`, { token: a.token });
  expectStatus(r, 200);
  assert.deepEqual(Object.keys(r.body), ['org']);
  assert.deepEqual(r.body.org, org);
  const nonMember = await api('GET', `/orgs/${org.id}`, { token: b.token });
  expectError(nonMember, 404, 'not_found');
  const ids = [
    'org_' + '0'.repeat(32), '..%2Fx', '%00', 'x'.repeat(500), 'ORG_' + 'A'.repeat(32), encodeURIComponent("1' or '1'='1"),
  ];
  for (const id of ids) {
    const x = await api('GET', `/orgs/${id}`, { token: a.token });
    expectError(x, 404, 'not_found');
    assert.equal(x.text, nonMember.text, `body differs for ${id.slice(0, 20)}`);
  }
});
