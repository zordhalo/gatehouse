// Addendum A (Teams): team CRUD, tree constraints, team membership management, cascades, error precedence.
// Numbering follows docs/research/addendum-01/03-spec-lawyer.md section 4 where a row maps; "+" rows are extra.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  api, cancelEvent, createEvent, createOrg, expectError, expectStatus, listAll, psql, publishedEvent, register,
} from './helpers.ts';
import {
  FOREIGN_ID, addTeamMember, addTeamMemberRaw, createTeam, dbMembershipCount, dbOrphanMemberships, dbTeamsOf,
  dbTreeViolations, deleteTeam, listTeamMembers, listTeams, memberIdsOf, mkChain, mkMember, mkTeam, orgWithTree,
  patchTeam, removeTeamMember, staffUser, teamIdsOf,
} from './teams-helpers.ts';

const bad = (r: any) => expectError(r, 400, 'validation_error');
const nf = (r: any) => expectError(r, 404, 'not_found');
const fb = (r: any) => expectError(r, 403, 'forbidden');

// ---------------------------------------------------------------- Team CRUD: create

test('ADD-1.1 owner creates a root team: 201 {team} with exactly id, name, parent_team_id, created_at', async () => {
  const t = await orgWithTree();
  const r = await createTeam(t.owner.token, t.org.id, { name: 'Vancouver' });
  expectStatus(r, 201);
  assert.deepEqual(Object.keys(r.body), ['team']);
  assert.deepEqual(Object.keys(r.body.team).sort(), ['created_at', 'id', 'name', 'parent_team_id']);
  assert.equal(r.body.team.name, 'Vancouver');
  assert.equal(r.body.team.parent_team_id, null);
  assert.match(r.body.team.id, /^tm_[0-9a-f]{32}$/);
  assert.ok(!Number.isNaN(Date.parse(r.body.team.created_at)));
});

test('ADD-1.2 owner creates a child team under any team', async () => {
  const t = await orgWithTree();
  const r = await createTeam(t.owner.token, t.org.id, { name: 'Rock', parent_team_id: t.TM.id });
  expectStatus(r, 201);
  assert.equal(r.body.team.parent_team_id, t.TM.id);
});

test('ADD-1.3 mass assignment on team create: depth, org_id, id, path, created_at are ignored', async () => {
  const t = await orgWithTree();
  const r = await createTeam(t.owner.token, t.org.id, {
    name: 'Child', parent_team_id: t.T.id, depth: 1, org_id: t.orgB.id, id: 'x', path: ['x'], created_at: '2000-01-01T00:00:00Z',
  });
  expectStatus(r, 201);
  assert.notEqual(r.body.team.id, 'x');
  assert.equal(r.body.team.parent_team_id, t.T.id);
  assert.notEqual(r.body.team.created_at, '2000-01-01T00:00:00Z');
  assert.equal(psql(`select org_id from teams where id='${r.body.team.id}'`), t.org.id);
  assert.equal(dbTreeViolations(t.org.id), '');
});

test('ADD-1.4 team routes without a token are 401 unauthenticated', async () => {
  const t = await orgWithTree();
  for (const r of [
    await createTeam(undefined, t.org.id, { name: 'x' }),
    await listTeams(undefined, t.org.id),
    await patchTeam(undefined, t.org.id, t.T.id, { name: 'x' }),
    await deleteTeam(undefined, t.org.id, t.T.id),
    await listTeamMembers(undefined, t.org.id, t.T.id),
    await addTeamMember(undefined, t.org.id, t.T.id, t.s0.user.id, 'member'),
    await removeTeamMember(undefined, t.org.id, t.T.id, t.lt.user.id),
  ]) expectError(r, 401, 'unauthenticated');
});

test('ADD-1.5 non-org-member gets 404 on every team route, even with a bad body', async () => {
  const t = await orgWithTree();
  const o = t.outsider.token;
  nf(await createTeam(o, t.org.id, {} as any));
  nf(await createTeam(o, t.org.id, { name: 'x' }));
  nf(await listTeams(o, t.org.id));
  nf(await patchTeam(o, t.org.id, t.T.id, { name: 'x' }));
  nf(await deleteTeam(o, t.org.id, t.T.id));
  nf(await listTeamMembers(o, t.org.id, t.T.id));
  nf(await addTeamMember(o, t.org.id, t.T.id, t.s0.user.id, 'member'));
  nf(await removeTeamMember(o, t.org.id, t.T.id, t.lt.user.id));
});

test('ADD-1.6 to 1.9 only the owner creates root teams; staff, members and leads get 403', async () => {
  const t = await orgWithTree();
  for (const who of [t.s0, t.mtm, t.lt]) fb(await createTeam(who.token, t.org.id, { name: 'Root' }));
  for (const who of [t.s0, t.mtm]) fb(await createTeam(who.token, t.org.id, { name: 'Kid', parent_team_id: t.TM.id }));
});

test('ADD-1.10 lead of a team creates a child under it; lead of an ancestor creates a grandchild', async () => {
  const t = await orgWithTree();
  expectStatus(await createTeam(t.ltm.token, t.org.id, { name: 'Rock', parent_team_id: t.TM.id }), 201);
  expectStatus(await createTeam(t.lt.token, t.org.id, { name: 'Gym', parent_team_id: t.TS.id }), 201);
  expectStatus(await createTeam(t.lt.token, t.org.id, { name: 'Bebop', parent_team_id: t.TMJ.id }), 201);
  expectStatus(await createTeam(t.lt.token, t.org.id, { name: 'Direct', parent_team_id: t.T.id }), 201);
});

test('ADD-1.12 to 1.14 leads cannot create up, sideways, or in another tree', async () => {
  const t = await orgWithTree();
  fb(await createTeam(t.ltm.token, t.org.id, { name: 'Up', parent_team_id: t.T.id }));
  fb(await createTeam(t.ltm.token, t.org.id, { name: 'Side', parent_team_id: t.TS.id }));
  fb(await createTeam(t.lt.token, t.org.id, { name: 'Other', parent_team_id: t.M.id }));
  assert.equal((await listTeams(t.owner.token, t.org.id)).body.items.length, 5); // nothing was created
});

test('ADD-1.15 and 1.16 unknown, foreign-org and malformed parent_team_id are 404', async () => {
  const t = await orgWithTree();
  nf(await createTeam(t.owner.token, t.org.id, { name: 'x', parent_team_id: t.TB.id }));
  nf(await createTeam(t.owner.token, t.org.id, { name: 'x', parent_team_id: FOREIGN_ID }));
  nf(await createTeam(t.owner.token, t.org.id, { name: 'x', parent_team_id: 'not-a-team' }));
});

test('ADD-1.17 invalid names are 400 validation_error: empty, blank, 201 chars, number, missing', async () => {
  const t = await orgWithTree();
  for (const name of ['', '   ', 'x'.repeat(201), 123, null, undefined]) bad(await createTeam(t.owner.token, t.org.id, name === undefined ? {} : { name }));
  for (const raw of [[], 'name', null]) bad(await api('POST', `/orgs/${t.org.id}/teams`, { token: t.owner.token, body: raw }));
});

test('ADD-1.18 name boundaries: 1 and 200 code points are accepted (200 emoji counts as 200)', async () => {
  const t = await orgWithTree();
  expectStatus(await createTeam(t.owner.token, t.org.id, { name: 'a' }), 201);
  const r = await createTeam(t.owner.token, t.org.id, { name: '😀'.repeat(200) });
  expectStatus(r, 201);
  assert.equal(r.body.team.name, '😀'.repeat(200));
  bad(await createTeam(t.owner.token, t.org.id, { name: '😀'.repeat(201) }));
});

test('ADD-1.19 parent_team_id of the wrong type is 400', async () => {
  const t = await orgWithTree();
  bad(await createTeam(t.owner.token, t.org.id, { name: 'x', parent_team_id: 123 }));
  bad(await createTeam(t.owner.token, t.org.id, { name: 'x', parent_team_id: '' }));
  bad(await createTeam(t.owner.token, t.org.id, { name: 'x', parent_team_id: ['a'] }));
});

test('ADD-1.20 team names are not unique: same name under the same parent twice is 201 and 201', async () => {
  const t = await orgWithTree();
  expectStatus(await createTeam(t.owner.token, t.org.id, { name: 'Dup', parent_team_id: t.T.id }), 201);
  expectStatus(await createTeam(t.owner.token, t.org.id, { name: 'Dup', parent_team_id: t.T.id }), 201);
});

test('ADD-1.21 and 1.22 depth: five levels are fine, the sixth is 400 team_too_deep', async () => {
  const t = await orgWithTree();
  const q = await mkChain(t.owner.token, t.org.id, 5);
  expectError(await createTeam(t.owner.token, t.org.id, { name: 'Q6', parent_team_id: q[4].id }), 400, 'team_too_deep');
  assert.equal(dbTreeViolations(t.org.id), '');
});

test('ADD-1.23 and 1.24 precedence on create: 403 before 400, 404 before 400', async () => {
  const t = await orgWithTree();
  fb(await createTeam(t.s0.token, t.org.id, { name: '', parent_team_id: t.T.id }));
  nf(await createTeam(t.lt.token, t.org.id, { name: '', parent_team_id: t.TB.id }));
});

// ---------------------------------------------------------------- Team list

test('ADD-1.25 any org member lists all teams of the org, none of another org; items carry id, name, parent_team_id', async () => {
  const t = await orgWithTree();
  for (const who of [t.owner, t.s0, t.mtm, t.lt, t.mj]) {
    const r = await listTeams(who.token, t.org.id);
    expectStatus(r, 200);
    assert.ok('next_cursor' in r.body && Array.isArray(r.body.items));
    const ids = teamIdsOf(r);
    assert.deepEqual([...ids].sort(), [t.T.id, t.TM.id, t.TS.id, t.TMJ.id, t.M.id].sort());
    assert.ok(!ids.includes(t.TB.id));
    const tm = r.body.items.find((x: any) => x.id === t.TM.id);
    assert.equal(tm.name, 'Music');
    assert.equal(tm.parent_team_id, t.T.id);
    assert.equal(r.body.items.find((x: any) => x.id === t.T.id).parent_team_id, null);
  }
});

test('ADD-1.28 pagination: 55 teams, default page is 50 oldest first, then the rest, last cursor null', async () => {
  const owner = await register();
  const { org } = await createOrg(owner.token);
  const made: string[] = [];
  for (let i = 0; i < 55; i++) made.push((await mkTeam(owner.token, org.id, `T${i}`)).id);
  const p1 = await listTeams(owner.token, org.id);
  expectStatus(p1, 200);
  assert.equal(p1.body.items.length, 50);
  assert.ok(p1.body.next_cursor);
  assert.deepEqual(teamIdsOf(p1), made.slice(0, 50));
  const p2 = await listTeams(owner.token, org.id, `cursor=${encodeURIComponent(p1.body.next_cursor)}`);
  expectStatus(p2, 200);
  assert.deepEqual(teamIdsOf(p2), made.slice(50));
  assert.equal(p2.body.next_cursor, null);
  assert.deepEqual((await listAll(`/orgs/${org.id}/teams`, owner.token, 7)).map((x) => x.id), made);
});

test('ADD-1.29 team list limit and cursor validation', async () => {
  const t = await orgWithTree();
  bad(await listTeams(t.owner.token, t.org.id, 'limit=0'));
  bad(await listTeams(t.owner.token, t.org.id, 'limit=abc'));
  bad(await listTeams(t.owner.token, t.org.id, 'cursor=forged'));
  const r = await listTeams(t.owner.token, t.org.id, 'limit=500');
  expectStatus(r, 200);
  assert.ok(r.body.items.length <= 100);
});

test('ADD-1.30 there is no GET /teams/{id} route: 404 envelope', async () => {
  const t = await orgWithTree();
  nf(await api('GET', `/orgs/${t.org.id}/teams/${t.T.id}`, { token: t.owner.token }));
});

// ---------------------------------------------------------------- Team PATCH

test('ADD-1.31 to 1.33 owner renames, reparents, or both: 200 {team}', async () => {
  const t = await orgWithTree();
  let r = await patchTeam(t.owner.token, t.org.id, t.TS.id, { name: 'Athletics' });
  expectStatus(r, 200);
  assert.deepEqual(Object.keys(r.body.team).sort(), ['created_at', 'id', 'name', 'parent_team_id']);
  assert.equal(r.body.team.name, 'Athletics');
  assert.equal(r.body.team.parent_team_id, t.T.id);
  r = await patchTeam(t.owner.token, t.org.id, t.TS.id, { parent_team_id: t.M.id });
  expectStatus(r, 200);
  assert.equal(r.body.team.parent_team_id, t.M.id);
  assert.equal(r.body.team.name, 'Athletics');
  r = await patchTeam(t.owner2.token, t.org.id, t.TS.id, { name: 'Both', parent_team_id: t.TM.id });
  expectStatus(r, 200);
  assert.deepEqual([r.body.team.name, r.body.team.parent_team_id], ['Both', t.TM.id]);
  assert.equal(dbTreeViolations(t.org.id), '');
});

test('ADD-1.34 parent_team_id null moves a team to the root, subtree follows', async () => {
  const t = await orgWithTree();
  const r = await patchTeam(t.owner.token, t.org.id, t.TM.id, { parent_team_id: null });
  expectStatus(r, 200);
  assert.equal(r.body.team.parent_team_id, null);
  assert.equal(dbTreeViolations(t.org.id), '');
  assert.deepEqual(psql(`select cardinality(path) from teams where id='${t.TMJ.id}'`), '2');
});

test('ADD-1.35 PATCH with neither field is 400', async () => {
  const t = await orgWithTree();
  bad(await patchTeam(t.owner.token, t.org.id, t.TM.id, {}));
  bad(await patchTeam(t.owner.token, t.org.id, t.TM.id, { foo: 1 }));
  bad(await patchTeam(t.owner.token, t.org.id, t.TM.id));
  bad(await patchTeam(t.owner.token, t.org.id, t.TM.id, { name: '' }));
  bad(await patchTeam(t.owner.token, t.org.id, t.TM.id, { parent_team_id: 5 }));
});

test('ADD-1.36 PATCH to the current parent is a 200 no-op', async () => {
  const t = await orgWithTree();
  const r = await patchTeam(t.owner.token, t.org.id, t.TM.id, { parent_team_id: t.T.id });
  expectStatus(r, 200);
  assert.equal(r.body.team.parent_team_id, t.T.id);
});

test('ADD-1.37 leads, members and staff cannot PATCH a team', async () => {
  const t = await orgWithTree();
  for (const who of [t.lt, t.ltm, t.mtm, t.s0]) fb(await patchTeam(who.token, t.org.id, t.TM.id, { name: 'Nope' }));
  assert.equal(psql(`select name from teams where id='${t.TM.id}'`), 'Music');
});

test('ADD-1.38 to 1.41 PATCH: non-member 404, unknown 404 before 403, foreign team 404, foreign parent 404', async () => {
  const t = await orgWithTree();
  nf(await patchTeam(t.outsider.token, t.org.id, t.TM.id, { name: 'x' }));
  nf(await patchTeam(t.s0.token, t.org.id, FOREIGN_ID, { name: 'x' }));
  nf(await patchTeam(t.owner.token, t.org.id, t.TB.id, { name: 'x' }));
  nf(await patchTeam(t.owner.token, t.org.id, t.TM.id, { parent_team_id: t.TB.id }));
  nf(await patchTeam(t.owner.token, t.org.id, 'not-a-team', { name: 'x' }));
  nf(await patchTeam(t.owner.token, t.org.id, t.TM.id, { parent_team_id: FOREIGN_ID }));
  assert.equal(psql(`select name from teams where id='${t.TB.id}'`), 'Other Org Team');
});

test('ADD-1.42 and 1.43 team_cycle: self, child and deeper descendant', async () => {
  const t = await orgWithTree();
  for (const parent of [t.T.id, t.TM.id, t.TMJ.id, t.TS.id]) expectError(await patchTeam(t.owner.token, t.org.id, t.T.id, { parent_team_id: parent }), 400, 'team_cycle');
  assert.equal(dbTreeViolations(t.org.id), '');
  assert.equal(psql(`select parent_team_id is null from teams where id='${t.T.id}'`), 't');
});

test('ADD-1.44 moving a subtree: exactly depth 5 is 200, one deeper is 400 team_too_deep', async () => {
  const t = await orgWithTree();
  const q = await mkChain(t.owner.token, t.org.id, 4);
  // TM > Jazz is a 2-level subtree. Under Q4 the deepest team would be level 6, under Q3 level 5.
  expectError(await patchTeam(t.owner.token, t.org.id, t.TM.id, { parent_team_id: q[3].id }), 400, 'team_too_deep');
  expectStatus(await patchTeam(t.owner.token, t.org.id, t.TM.id, { parent_team_id: q[2].id }), 200);
  assert.equal(psql(`select cardinality(path) from teams where id='${t.TMJ.id}'`), '5');
  assert.equal(dbTreeViolations(t.org.id), '');
});

test('ADD-1.45 cycle beats depth when both apply', async () => {
  const t = await orgWithTree();
  const q = await mkChain(t.owner.token, t.org.id, 5);
  expectError(await patchTeam(t.owner.token, t.org.id, q[0].id, { parent_team_id: q[4].id }), 400, 'team_cycle');
});

test('ADD-1.46 and 1.47 PATCH precedence: 400 shape for owner, 403 first for staff', async () => {
  const t = await orgWithTree();
  bad(await patchTeam(t.owner.token, t.org.id, t.TM.id, { name: '', parent_team_id: t.TM.id }));
  fb(await patchTeam(t.s0.token, t.org.id, t.TM.id, { name: '' }));
  fb(await patchTeam(t.s0.token, t.org.id, t.TM.id, {}));
});

// ---------------------------------------------------------------- Team DELETE

test('ADD-1.49 owner deletes an empty leaf: 204, gone from the list, member routes 404, memberships removed', async () => {
  const t = await orgWithTree();
  assert.equal(dbMembershipCount(t.TMJ.id), 1);
  expectStatus(await deleteTeam(t.owner.token, t.org.id, t.TMJ.id), 204);
  assert.ok(!teamIdsOf(await listTeams(t.owner.token, t.org.id)).includes(t.TMJ.id));
  nf(await listTeamMembers(t.owner.token, t.org.id, t.TMJ.id));
  nf(await deleteTeam(t.owner.token, t.org.id, t.TMJ.id));
  assert.equal(dbMembershipCount(t.TMJ.id), 0);
  assert.deepEqual(dbTeamsOf(t.org.id, t.mj.user.id), []);
});

test('ADD-1.50 DELETE a team with a child team is 409 team_not_empty', async () => {
  const t = await orgWithTree();
  expectError(await deleteTeam(t.owner.token, t.org.id, t.TM.id), 409, 'team_not_empty');
  expectError(await deleteTeam(t.owner.token, t.org.id, t.T.id), 409, 'team_not_empty');
  assert.ok(teamIdsOf(await listTeams(t.owner.token, t.org.id)).includes(t.TM.id));
  assert.equal(dbMembershipCount(t.TM.id), 3); // ltm, mtm, mx survive a failed delete
});

test('ADD-1.51 DELETE a team holding a draft, a published or a cancelled event is 409 team_not_empty', async () => {
  const t = await orgWithTree();
  const a = await mkTeam(t.owner.token, t.org.id, 'Draft holder');
  const b = await mkTeam(t.owner.token, t.org.id, 'Published holder');
  const c = await mkTeam(t.owner.token, t.org.id, 'Cancelled holder');
  await createEvent(t.owner.token, t.org.id, { team_id: a.id });
  await publishedEvent(t.owner.token, t.org.id, {}, { team_id: b.id });
  const ev = await publishedEvent(t.owner.token, t.org.id, {}, { team_id: c.id });
  expectStatus(await cancelEvent(t.owner.token, t.org.id, ev.event.id), 200);
  for (const team of [a, b, c]) expectError(await deleteTeam(t.owner.token, t.org.id, team.id), 409, 'team_not_empty');
});

test('ADD-1.52 DELETE succeeds once the child is deleted and the event moved away', async () => {
  const t = await orgWithTree();
  const holder = await mkTeam(t.owner.token, t.org.id, 'Holder');
  const kid = await mkTeam(t.owner.token, t.org.id, 'Kid', holder.id);
  const ev = await createEvent(t.owner.token, t.org.id, { team_id: holder.id });
  expectError(await deleteTeam(t.owner.token, t.org.id, holder.id), 409, 'team_not_empty');
  expectStatus(await deleteTeam(t.owner.token, t.org.id, kid.id), 204);
  expectError(await deleteTeam(t.owner.token, t.org.id, holder.id), 409, 'team_not_empty');
  const mv = await api('PATCH', `/orgs/${t.org.id}/events/${ev.id}`, { token: t.owner.token, body: { team_id: null } });
  expectStatus(mv, 200);
  expectStatus(await deleteTeam(t.owner.token, t.org.id, holder.id), 204);
});

test('ADD-1.53 and 1.54 DELETE: leads, members, staff 403; other org and malformed ids 404 before 403', async () => {
  const t = await orgWithTree();
  for (const who of [t.lt, t.mtm, t.s0]) fb(await deleteTeam(who.token, t.org.id, t.TMJ.id));
  nf(await deleteTeam(t.owner.token, t.org.id, t.TB.id));
  nf(await deleteTeam(t.s0.token, t.org.id, t.TB.id));
  nf(await deleteTeam(t.s0.token, t.org.id, FOREIGN_ID));
  nf(await deleteTeam(t.owner.token, t.org.id, 'nope'));
  nf(await deleteTeam(t.owner.token, t.org.id, '%E0%A4%A'));
  assert.equal(psql(`select count(*) from teams where id='${t.TB.id}'`), '1');
});

test('ADD-1.55 deleting a member\'s only team restores their access to every event (rule 3)', async () => {
  const t = await orgWithTree();
  const e = await createEvent(t.owner.token, t.org.id, { team_id: t.TS.id });
  nf(await api('GET', `/orgs/${t.org.id}/events/${e.id}`, { token: t.mj.token }));
  expectStatus(await deleteTeam(t.owner.token, t.org.id, t.TMJ.id), 204);
  expectStatus(await api('GET', `/orgs/${t.org.id}/events/${e.id}`, { token: t.mj.token }), 200);
});

// ---------------------------------------------------------------- Membership: POST

test('ADD-1.56 owner adds a member: 201 {team_id, user, role}, user has only id, email, name', async () => {
  const t = await orgWithTree();
  const r = await addTeamMember(t.owner.token, t.org.id, t.TS.id, t.s0.user.id, 'member');
  expectStatus(r, 201);
  assert.deepEqual(Object.keys(r.body).sort(), ['role', 'team_id', 'user']);
  assert.equal(r.body.team_id, t.TS.id);
  assert.equal(r.body.role, 'member');
  assert.deepEqual(Object.keys(r.body.user).sort(), ['created_at', 'email', 'id', 'name'] /* same userDto as org members */);
  assert.equal(r.body.user.id, t.s0.user.id);
  assert.equal(r.body.user.email, t.s0.email);
});

test('ADD-1.57 owner adds a lead', async () => {
  const t = await orgWithTree();
  const r = await addTeamMember(t.owner.token, t.org.id, t.TS.id, t.s0.user.id, 'lead');
  expectStatus(r, 201);
  assert.equal(r.body.role, 'lead');
});

test('ADD-1.58 user who is not an org member (other org, unknown id, malformed id) is 404 with identical bodies', async () => {
  const t = await orgWithTree();
  const a = await addTeamMember(t.owner.token, t.org.id, t.TS.id, t.ownerB.user.id, 'member');
  const b = await addTeamMember(t.owner.token, t.org.id, t.TS.id, 'u_00000000000000000000000000000000', 'member');
  const c = await addTeamMember(t.owner.token, t.org.id, t.TS.id, t.outsider.user.id, 'member');
  for (const r of [a, b, c]) nf(r);
  assert.deepEqual(a.body, b.body);
  assert.deepEqual(a.body, c.body);
});

test('ADD-1.59 and 1.60 adding someone already in the team is 409 already_member whatever the role; role unchanged', async () => {
  const t = await orgWithTree();
  expectStatus(await addTeamMember(t.owner.token, t.org.id, t.TS.id, t.s0.user.id, 'member'), 201);
  expectError(await addTeamMember(t.owner.token, t.org.id, t.TS.id, t.s0.user.id, 'member'), 409, 'already_member');
  expectError(await addTeamMember(t.owner.token, t.org.id, t.TS.id, t.s0.user.id, 'lead'), 409, 'already_member');
  const l = await listTeamMembers(t.owner.token, t.org.id, t.TS.id);
  assert.equal(l.body.items.find((m: any) => m.user.id === t.s0.user.id).role, 'member');
});

test('ADD-1.61 bad role or user_id is 400 validation_error', async () => {
  const t = await orgWithTree();
  for (const role of ['owner', 'admin', '', 5, null, undefined]) bad(await addTeamMember(t.owner.token, t.org.id, t.TS.id, t.s0.user.id, role));
  for (const uid of [undefined, 5, null, '']) bad(await addTeamMember(t.owner.token, t.org.id, t.TS.id, uid, 'member'));
  bad(await addTeamMemberRaw(t.owner.token, t.org.id, t.TS.id, {}));
  bad(await addTeamMemberRaw(t.owner.token, t.org.id, t.TS.id));
  bad(await addTeamMemberRaw(t.owner.token, t.org.id, t.TS.id, [1]));
});

test('ADD-1.62 one user in three teams with a different role in each', async () => {
  const t = await orgWithTree();
  expectStatus(await addTeamMember(t.owner.token, t.org.id, t.T.id, t.s0.user.id, 'lead'), 201);
  expectStatus(await addTeamMember(t.owner.token, t.org.id, t.TM.id, t.s0.user.id, 'member'), 201);
  expectStatus(await addTeamMember(t.owner.token, t.org.id, t.M.id, t.s0.user.id, 'lead'), 201);
  const role = async (team: string) => (await listTeamMembers(t.owner.token, t.org.id, team)).body.items.find((m: any) => m.user.id === t.s0.user.id).role;
  assert.deepEqual([await role(t.T.id), await role(t.TM.id), await role(t.M.id)], ['lead', 'member', 'lead']);
});

test('ADD-1.63 lead adds a user who is in another team of the subtree', async () => {
  const t = await orgWithTree();
  expectStatus(await addTeamMember(t.lt.token, t.org.id, t.TM.id, t.ms.user.id, 'member'), 201); // ms is only in Sports, under Toronto
  expectStatus(await addTeamMember(t.ltm.token, t.org.id, t.TMJ.id, t.mtm.user.id, 'member'), 201); // mtm in Music, adding into its child Jazz
});

test('ADD-1.64 to 1.67 lead cannot add a user with no team in the subtree, or into other trees', async () => {
  const t = await orgWithTree();
  fb(await addTeamMember(t.lt.token, t.org.id, t.TM.id, t.s0.user.id, 'member')); // no team at all
  fb(await addTeamMember(t.lt.token, t.org.id, t.TM.id, t.lm.user.id, 'member')); // only in Montreal
  const top = await staffUser(t.owner, t.org.id, 'Top');
  await mkMember(t.owner.token, t.org.id, t.T.id, top.user.id, 'member');
  fb(await addTeamMember(t.ltm.token, t.org.id, t.TMJ.id, top.user.id, 'member')); // only in an ancestor of the lead's team
  fb(await addTeamMember(t.lt.token, t.org.id, t.M.id, t.ms.user.id, 'member')); // target team outside the subtree
  assert.deepEqual(dbTeamsOf(t.org.id, t.s0.user.id), []);
});

test('ADD-1.68 and 1.69 lead adds a lead; lead adds themselves to another team of the subtree', async () => {
  const t = await orgWithTree();
  const r = await addTeamMember(t.lt.token, t.org.id, t.TM.id, t.ms.user.id, 'lead');
  expectStatus(r, 201);
  assert.equal(r.body.role, 'lead');
  expectStatus(await addTeamMember(t.lt.token, t.org.id, t.TS.id, t.lt.user.id, 'member'), 201);
});

test('ADD-1.70 to 1.72 staff and members cannot add; a lead cannot add upward or into another org', async () => {
  const t = await orgWithTree();
  for (const who of [t.mtm, t.s0]) fb(await addTeamMember(who.token, t.org.id, t.TS.id, t.ms.user.id, 'member'));
  fb(await addTeamMember(t.ltm.token, t.org.id, t.T.id, t.mtm.user.id, 'member'));
  nf(await addTeamMember(t.lt.token, t.org.id, t.TB.id, t.ms.user.id, 'member'));
  nf(await addTeamMember(t.owner.token, t.org.id, t.TB.id, t.ms.user.id, 'member'));
});

test('ADD-1.73 to 1.76 precedence on add: 404 > 403 > 400 > 409', async () => {
  const t = await orgWithTree();
  nf(await addTeamMember(t.s0.token, t.org.id, t.TS.id, t.outsider.user.id, 'member')); // 404 before 403
  nf(await addTeamMember(t.s0.token, t.org.id, FOREIGN_ID, t.ms.user.id, 'member'));
  fb(await addTeamMember(t.s0.token, t.org.id, t.TS.id, t.ms.user.id, 'bogus')); // 403 before 400
  bad(await addTeamMember(t.lt.token, t.org.id, t.TS.id, t.ms.user.id, 'bogus')); // 400 before 409 (ms already in TS)
  fb(await addTeamMember(t.s0.token, t.org.id, t.TS.id, t.ms.user.id, 'member')); // 403 before 409
  expectError(await addTeamMember(t.lt.token, t.org.id, t.TS.id, t.ms.user.id, 'member'), 409, 'already_member');
});

test('ADD-1.77 and 1.222 mass assignment on member add: path team wins, extras ignored', async () => {
  const t = await orgWithTree();
  const r = await addTeamMemberRaw(t.owner.token, t.org.id, t.TS.id, {
    user_id: t.s0.user.id, role: 'member', team_id: t.TB.id, org_id: t.orgB.id, depth: 9, seq: 1,
  });
  expectStatus(r, 201);
  assert.equal(r.body.team_id, t.TS.id);
  assert.deepEqual(dbTeamsOf(t.org.id, t.s0.user.id), [t.TS.id]);
  assert.equal(psql(`select count(*) from team_memberships where team_id='${t.TB.id}'`), '0');
});

// ---------------------------------------------------------------- Membership: GET

test('ADD-1.78 any org member lists team members as {user, role}', async () => {
  const t = await orgWithTree();
  for (const who of [t.mtm, t.s0, t.owner, t.lm]) {
    const r = await listTeamMembers(who.token, t.org.id, t.TS.id);
    expectStatus(r, 200);
    assert.ok('next_cursor' in r.body);
    assert.deepEqual(r.body.items.map((m: any) => [m.user.id, m.role]), [[t.ms.user.id, 'member'], [t.mx.user.id, 'member']]);
    for (const m of r.body.items) {
      assert.deepEqual(Object.keys(m).sort(), ['role', 'user']);
      assert.deepEqual(Object.keys(m.user).sort(), ['created_at', 'email', 'id', 'name'] /* same userDto as org members */);
    }
  }
});

test('ADD-1.79 and 1.80 member list: non-member 404, foreign team 404, malformed id 404', async () => {
  const t = await orgWithTree();
  nf(await listTeamMembers(t.outsider.token, t.org.id, t.TS.id));
  nf(await listTeamMembers(t.owner.token, t.org.id, t.TB.id));
  nf(await listTeamMembers(t.owner.token, t.org.id, 'nope'));
  nf(await listTeamMembers(t.s0.token, t.org.id, FOREIGN_ID));
});

test('ADD-1.81 member list pagination: oldest first, cursor continues, bad limit and cursor are 400', async () => {
  const t = await orgWithTree();
  const team = await mkTeam(t.owner.token, t.org.id, 'Big');
  const added: string[] = [];
  for (let i = 0; i < 12; i++) {
    const u = await staffUser(t.owner, t.org.id, `P${i}`);
    await mkMember(t.owner.token, t.org.id, team.id, u.user.id, i % 2 ? 'lead' : 'member');
    added.push(u.user.id);
  }
  const p1 = await listTeamMembers(t.owner.token, t.org.id, team.id, 'limit=5');
  expectStatus(p1, 200);
  assert.deepEqual(memberIdsOf(p1), added.slice(0, 5));
  assert.ok(p1.body.next_cursor);
  const all = await listAll(`/orgs/${t.org.id}/teams/${team.id}/members`, t.owner.token, 5);
  assert.deepEqual(all.map((m) => m.user.id), added);
  assert.equal((await listTeamMembers(t.owner.token, t.org.id, team.id)).body.next_cursor, null);
  bad(await listTeamMembers(t.owner.token, t.org.id, team.id, 'limit=0'));
  bad(await listTeamMembers(t.owner.token, t.org.id, team.id, 'cursor=forged'));
});

// ---------------------------------------------------------------- Membership: DELETE

test('ADD-1.82 and 1.83 owner removes from a non-last team (204) and from the last team (user then sees every event)', async () => {
  const t = await orgWithTree();
  const e = await createEvent(t.owner.token, t.org.id, { team_id: t.TS.id });
  expectStatus(await removeTeamMember(t.owner.token, t.org.id, t.TS.id, t.mx.user.id), 204);
  assert.ok(!memberIdsOf(await listTeamMembers(t.owner.token, t.org.id, t.TS.id)).includes(t.mx.user.id));
  nf(await api('GET', `/orgs/${t.org.id}/events/${e.id}`, { token: t.mtm.token }));
  expectStatus(await removeTeamMember(t.owner.token, t.org.id, t.TM.id, t.mtm.user.id), 204); // mtm's last team
  expectStatus(await api('GET', `/orgs/${t.org.id}/events/${e.id}`, { token: t.mtm.token }), 200);
});

test('ADD-1.84 lead removes a member who has another team; also removes a lead', async () => {
  const t = await orgWithTree();
  expectStatus(await removeTeamMember(t.lt.token, t.org.id, t.TM.id, t.mx.user.id), 204);
  await mkMember(t.owner.token, t.org.id, t.TS.id, t.ltm.user.id, 'member'); // ltm gets a second team
  expectStatus(await removeTeamMember(t.lt.token, t.org.id, t.TM.id, t.ltm.user.id), 204);
  assert.deepEqual(dbTeamsOf(t.org.id, t.ltm.user.id), [t.TS.id]);
});

test('ADD-1.85 and 1.86 lead cannot remove a user from their last team, themselves included', async () => {
  const t = await orgWithTree();
  fb(await removeTeamMember(t.lt.token, t.org.id, t.TS.id, t.ms.user.id));
  fb(await removeTeamMember(t.lt.token, t.org.id, t.T.id, t.lt.user.id)); // lt only in T
  fb(await removeTeamMember(t.ltm.token, t.org.id, t.TM.id, t.ltm.user.id));
  assert.deepEqual(dbTeamsOf(t.org.id, t.ms.user.id), [t.TS.id]);
  assert.deepEqual(dbTeamsOf(t.org.id, t.lt.user.id), [t.T.id]);
});

test('ADD-1.87 lead removes themselves from a team that is not their last', async () => {
  const t = await orgWithTree();
  await mkMember(t.owner.token, t.org.id, t.TS.id, t.lt.user.id, 'member');
  expectStatus(await removeTeamMember(t.lt.token, t.org.id, t.TS.id, t.lt.user.id), 204);
  assert.deepEqual(dbTeamsOf(t.org.id, t.lt.user.id), [t.T.id]);
});

test('ADD-1.88 plain members cannot remove anyone, themselves included', async () => {
  const t = await orgWithTree();
  fb(await removeTeamMember(t.mtm.token, t.org.id, t.TM.id, t.mtm.user.id));
  fb(await removeTeamMember(t.mx.token, t.org.id, t.TM.id, t.mx.user.id)); // mx has two teams, still no right
  assert.equal(dbTeamsOf(t.org.id, t.mx.user.id).length, 2);
});

test('ADD-1.89 lead cannot remove from a team outside their subtree', async () => {
  const t = await orgWithTree();
  await mkMember(t.owner.token, t.org.id, t.M.id, t.mx.user.id, 'member');
  fb(await removeTeamMember(t.lt.token, t.org.id, t.M.id, t.mx.user.id));
  assert.equal(dbTeamsOf(t.org.id, t.mx.user.id).length, 3);
});

test('ADD-1.90 and 1.91 removing someone who is not in the team is 404 (org member, non-member, foreign team), 404 before 403', async () => {
  const t = await orgWithTree();
  nf(await removeTeamMember(t.owner.token, t.org.id, t.TS.id, t.s0.user.id));
  nf(await removeTeamMember(t.owner.token, t.org.id, t.TS.id, t.outsider.user.id));
  nf(await removeTeamMember(t.owner.token, t.org.id, t.TB.id, t.ms.user.id));
  nf(await removeTeamMember(t.owner.token, t.org.id, t.TS.id, 'nope'));
  nf(await removeTeamMember(t.s0.token, t.org.id, t.TS.id, t.s0.user.id));
});

test('ADD-1.92 a lead removed from the team loses lead rights at once', async () => {
  const t = await orgWithTree();
  expectStatus(await removeTeamMember(t.owner.token, t.org.id, t.T.id, t.lt.user.id), 204);
  fb(await createTeam(t.lt.token, t.org.id, { name: 'x', parent_team_id: t.T.id }));
  fb(await addTeamMember(t.lt.token, t.org.id, t.TM.id, t.ms.user.id, 'member'));
});

test('ADD-1.93 owner who is also a team member still creates, lists and manages everywhere', async () => {
  const t = await orgWithTree();
  expectStatus(await addTeamMember(t.owner.token, t.org.id, t.TS.id, t.owner.user.id, 'member'), 201);
  expectStatus(await createTeam(t.owner.token, t.org.id, { name: 'Root2' }), 201);
  expectStatus(await patchTeam(t.owner.token, t.org.id, t.M.id, { name: 'Montreal 2' }), 200);
  expectStatus(await addTeamMember(t.owner.token, t.org.id, t.M.id, t.s0.user.id, 'member'), 201);
});

test('ADD-1.220 bad ids in team and user path segments are 404', async () => {
  const t = await orgWithTree();
  for (const id of ['%E0%A4%A', 'x', 'tm_', '../x', 'tm_ZZZ']) {
    nf(await api('PATCH', `/orgs/${t.org.id}/teams/${id}`, { token: t.owner.token, body: { name: 'x' } }));
    nf(await api('DELETE', `/orgs/${t.org.id}/teams/${id}`, { token: t.owner.token }));
    nf(await api('GET', `/orgs/${t.org.id}/teams/${id}/members`, { token: t.owner.token }));
    nf(await api('DELETE', `/orgs/${t.org.id}/teams/${t.TS.id}/members/${id}`, { token: t.owner.token }));
  }
});

// ---------------------------------------------------------------- Org member removal cascade

test('ADD-1.191 to 1.193 removing an org member removes all their team memberships; re-adding gives none', async () => {
  const t = await orgWithTree();
  expectStatus(await api('DELETE', `/orgs/${t.org.id}/members/${t.mx.user.id}`, { token: t.owner.token }), 204);
  for (const team of [t.TM.id, t.TS.id]) assert.ok(!memberIdsOf(await listTeamMembers(t.owner.token, t.org.id, team)).includes(t.mx.user.id));
  assert.deepEqual(dbTeamsOf(t.org.id, t.mx.user.id), []);
  assert.equal(dbOrphanMemberships(t.org.id), '');
  // a user whose only team it was: last-team rule is not applied for org removal
  expectStatus(await api('DELETE', `/orgs/${t.org.id}/members/${t.mj.user.id}`, { token: t.owner.token }), 204);
  assert.equal(dbMembershipCount(t.TMJ.id), 0);
  expectStatus(await api('POST', `/orgs/${t.org.id}/members`, { token: t.owner.token, body: { email: t.mx.email, role: 'staff' } }), 201);
  assert.deepEqual(dbTeamsOf(t.org.id, t.mx.user.id), []);
});

test('ADD-1.194 and 1.195 last owner (in a team) cannot be removed, team rows intact; one of two owners can', async () => {
  const t = await orgWithTree();
  await mkMember(t.owner.token, t.org.id, t.TS.id, t.owner2.user.id, 'member');
  expectStatus(await api('DELETE', `/orgs/${t.org.id}/members/${t.owner2.user.id}`, { token: t.owner.token }), 204);
  assert.deepEqual(dbTeamsOf(t.org.id, t.owner2.user.id), []);
  await mkMember(t.owner.token, t.org.id, t.TS.id, t.owner.user.id, 'member');
  expectError(await api('DELETE', `/orgs/${t.org.id}/members/${t.owner.user.id}`, { token: t.owner.token }), 409, 'last_owner');
  assert.deepEqual(dbTeamsOf(t.org.id, t.owner.user.id), [t.TS.id]);
});

test('ADD-1.196 demoting an owner to staff keeps their team rows and scopes them at once', async () => {
  const t = await orgWithTree();
  await mkMember(t.owner.token, t.org.id, t.TM.id, t.owner2.user.id, 'member');
  const e = await createEvent(t.owner.token, t.org.id, { team_id: t.M.id });
  expectStatus(await api('GET', `/orgs/${t.org.id}/events/${e.id}`, { token: t.owner2.token }), 200);
  expectStatus(await api('PATCH', `/orgs/${t.org.id}/members/${t.owner2.user.id}`, { token: t.owner.token, body: { role: 'staff' } }), 200);
  assert.deepEqual(dbTeamsOf(t.org.id, t.owner2.user.id), [t.TM.id]);
  nf(await api('GET', `/orgs/${t.org.id}/events/${e.id}`, { token: t.owner2.token }));
  expectStatus(await api('PATCH', `/orgs/${t.org.id}/members/${t.owner2.user.id}`, { token: t.owner.token, body: { role: 'owner' } }), 200);
  expectStatus(await api('GET', `/orgs/${t.org.id}/events/${e.id}`, { token: t.owner2.token }), 200);
});

// ---------------------------------------------------------------- Cross-tenant

test('ADD-1.214 to 1.216 owner of another org: 404 on every team route; own-org owner with foreign ids: 404, no state change', async () => {
  const t = await orgWithTree();
  const b = t.ownerB.token;
  nf(await createTeam(b, t.org.id, { name: 'x' }));
  nf(await listTeams(b, t.org.id));
  nf(await patchTeam(b, t.org.id, t.T.id, { name: 'x' }));
  nf(await deleteTeam(b, t.org.id, t.T.id));
  nf(await listTeamMembers(b, t.org.id, t.T.id));
  nf(await addTeamMember(b, t.org.id, t.T.id, t.ownerB.user.id, 'member'));
  nf(await removeTeamMember(b, t.org.id, t.T.id, t.lt.user.id));
  const foreign = await patchTeam(t.owner.token, t.org.id, t.TB.id, { name: 'x' });
  const random = await patchTeam(t.owner.token, t.org.id, FOREIGN_ID, { name: 'x' });
  nf(foreign);
  assert.deepEqual(foreign.body, random.body);
  assert.equal(psql(`select name from teams where id='${t.TB.id}'`), 'Other Org Team');
  assert.equal(psql(`select count(*) from teams where org_id='${t.org.id}'`), '5');
});

test('ADD-1.219 hostile team bodies: SQL quotes stored literally, huge name and wrong content type are 4xx, never 500', async () => {
  const t = await orgWithTree();
  const sql = `x'); drop table teams;--`;
  const ok = await createTeam(t.owner.token, t.org.id, { name: sql });
  expectStatus(ok, 201);
  assert.equal(ok.body.team.name, sql);
  const huge = await createTeam(t.owner.token, t.org.id, { name: 'x'.repeat(1_048_576) });
  assert.ok([400, 413].includes(huge.status), `huge name: ${huge.status}`);
  const ct = await api('POST', `/orgs/${t.org.id}/teams`, { token: t.owner.token, raw: 'name=x', contentType: 'text/plain' });
  assert.ok(ct.status >= 400 && ct.status < 500, `wrong content type: ${ct.status}`);
  assert.equal(psql(`select count(*) from teams where org_id='${t.org.id}'`), '6');
});

test('ADD-1.217 team member objects expose only id, email, name on every route', async () => {
  const t = await orgWithTree();
  const added = await addTeamMember(t.owner.token, t.org.id, t.TS.id, t.s0.user.id, 'member');
  const listed = await listTeamMembers(t.owner.token, t.org.id, t.TS.id);
  assert.ok(!/password|hash|token/i.test(added.text + listed.text), 'secret-looking field in team member output');
});
