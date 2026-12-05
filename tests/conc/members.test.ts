// Step 02 concurrency rows CM: last_owner under races, duplicate add, same-slug org create.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { addMember, api, fanOut, histogram, psql, register, setupTenant, uniq } from '../helpers.ts';

const owners = (orgId: string) => Number(psql(`select count(*) from memberships where org_id='${orgId}' and role='owner'`));
const ROUNDS = 20;

test('T02-55 two owners demote each other at once, 20 rounds: one 200, one 409 last_owner', async () => {
  let overlapped = 0;
  for (let round = 0; round < ROUNDS; round++) {
    const t = await setupTenant({ secondOwner: true });
    const a = t.owner, b = t.owner2!;
    const rs = await Promise.all([
      api('PATCH', `/orgs/${t.org.id}/members/${b.user.id}`, { token: a.token, body: { role: 'staff' } }),
      api('PATCH', `/orgs/${t.org.id}/members/${a.user.id}`, { token: b.token, body: { role: 'staff' } }),
    ]);
    // Overlapping requests must give 200 + 409. If B only arrives after A's demotion committed,
    // B is already staff and 403 is the correct answer (D: sequential, not a race).
    const h = histogram(rs);
    assert.ok(['{"200":1,"409:last_owner":1}', '{"200":1,"403:forbidden":1}'].includes(JSON.stringify(h)), `round ${round} ${JSON.stringify(h)}`);
    overlapped += h['409:last_owner'] ? 1 : 0;
    assert.equal(owners(t.org.id), 1, `round ${round}`);
  }
  assert.ok(overlapped >= ROUNDS / 2, `only ${overlapped}/${ROUNDS} rounds overlapped`);
});

test('T02-56 two owners remove each other at once, 20 rounds: one 204, one 409 last_owner', async () => {
  let overlapped = 0;
  for (let round = 0; round < ROUNDS; round++) {
    const t = await setupTenant({ secondOwner: true });
    const a = t.owner, b = t.owner2!;
    const rs = await Promise.all([
      api('DELETE', `/orgs/${t.org.id}/members/${b.user.id}`, { token: a.token }),
      api('DELETE', `/orgs/${t.org.id}/members/${a.user.id}`, { token: b.token }),
    ]);
    // Sequential arrival: the loser is no longer a member, so 404 is correct.
    const h = histogram(rs);
    assert.ok(['{"204":1,"409:last_owner":1}', '{"204":1,"404:not_found":1}'].includes(JSON.stringify(h)), `round ${round} ${JSON.stringify(h)}`);
    overlapped += h['409:last_owner'] ? 1 : 0;
    assert.equal(owners(t.org.id), 1, `round ${round}`);
  }
  assert.ok(overlapped >= ROUNDS / 2, `only ${overlapped}/${ROUNDS} rounds overlapped`);
});

test('T02-57 20 parallel adds of one user: one 201, 19 already_member, one row', async () => {
  const t = await setupTenant();
  const u = await register();
  const rs = await fanOut(20, () => addMember(t.owner.token, t.org.id, u.email, 'staff'));
  assert.deepEqual(histogram(rs), { '201': 1, '409:already_member': 19 });
  assert.equal(psql(`select count(*) from memberships where org_id='${t.org.id}' and user_id='${u.user.id}'`), '1');
});

test('T02-58 20 parallel org creates with one slug from 5 users: one 201, no orphan org', async () => {
  const users = await Promise.all(Array.from({ length: 5 }, () => register()));
  const slug = `race-${uniq()}`;
  const rs = await fanOut(20, (i) => api('POST', '/orgs', { token: users[i % 5]!.token, body: { name: `Race ${i}`, slug } }));
  assert.deepEqual(histogram(rs), { '201': 1, '409:slug_taken': 19 });
  assert.equal(psql(`select count(*) from orgs where slug='${slug}'`), '1');
  assert.equal(psql(`select count(*) from memberships m join orgs o on o.id=m.org_id where o.slug='${slug}' and m.role='owner'`), '1');
  assert.equal(psql(`select count(*) from memberships m join orgs o on o.id=m.org_id where o.slug='${slug}'`), '1');
  assert.equal(psql(`select count(*) from orgs o where o.slug='${slug}' and not exists (select 1 from memberships m where m.org_id=o.id)`), '0');
});
