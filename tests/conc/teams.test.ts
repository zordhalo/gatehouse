// Addendum A (Teams) concurrency rows (ADD-1.198 to 1.213): the org-row lock serializes every tree and membership mutation.
// Each test builds its own org. Bursts stay well under 100 in flight.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { api, expectStatus, fanOut, histogram, psql, setupTenant, type Res } from '../helpers.ts';
import {
  addTeamMember, createTeam, dbMembershipCount, dbOrphanMemberships, dbTeamsOf, dbTreeViolations, deleteTeam, listTeamMembers,
  mkChain, mkMember, mkTeam, patchTeam, removeTeamMember, staffUser,
} from '../teams-helpers.ts';

const ROUNDS = 20;
const key = (r: Res) => Object.keys(histogram([r]))[0];
const sortedKeys = (rs: Res[]) => rs.map(key).sort();
const eventBody = (team_id: string | null) => ({
  title: 'Race', description: 'd', timezone: 'America/Toronto', starts_at_local: '2027-06-01T10:00', ends_at_local: '2027-06-01T12:00', team_id,
});

test('ADD-1.198 A under B || B under A, 20 rounds: exactly one 200 and one 400 team_cycle, tree stays acyclic', async () => {
  const t = await setupTenant({ secondOwner: true });
  for (let round = 0; round < ROUNDS; round++) {
    const a = await mkTeam(t.owner.token, t.org.id, `A${round}`);
    const b = await mkTeam(t.owner.token, t.org.id, `B${round}`);
    const rs = await Promise.all([
      patchTeam(t.owner.token, t.org.id, a.id, { parent_team_id: b.id }),
      patchTeam(t.owner2!.token, t.org.id, b.id, { parent_team_id: a.id }),
    ]);
    assert.deepEqual(sortedKeys(rs), ['200', '400:team_cycle'], `round ${round}`);
  }
  assert.equal(dbTreeViolations(t.org.id), '');
});

test('ADD-1.199 three-node cycle attempt (A->B, B->C, C->A): at most two succeed, graph stays acyclic', async () => {
  const t = await setupTenant();
  for (let round = 0; round < ROUNDS; round++) {
    const [a, b, c] = [await mkTeam(t.owner.token, t.org.id, 'A'), await mkTeam(t.owner.token, t.org.id, 'B'), await mkTeam(t.owner.token, t.org.id, 'C')];
    const rs = await Promise.all([
      patchTeam(t.owner.token, t.org.id, a.id, { parent_team_id: b.id }),
      patchTeam(t.owner.token, t.org.id, b.id, { parent_team_id: c.id }),
      patchTeam(t.owner.token, t.org.id, c.id, { parent_team_id: a.id }),
    ]);
    const h = histogram(rs);
    assert.ok((h['200'] ?? 0) <= 2 && (h['200'] ?? 0) + (h['400:team_cycle'] ?? 0) === 3, `round ${round} ${JSON.stringify(h)}`);
    assert.ok((h['400:team_cycle'] ?? 0) >= 1, `round ${round} no cycle rejected: ${JSON.stringify(h)}`);
  }
  assert.equal(dbTreeViolations(t.org.id), '');
});

test('ADD-1.200 move a 2-level subtree under Q3 vs create a child under its deepest team: never both, depth <= 5', async () => {
  const t = await setupTenant();
  const q = await mkChain(t.owner.token, t.org.id, 3);
  for (let round = 0; round < ROUNDS; round++) {
    const s = await mkTeam(t.owner.token, t.org.id, `S${round}`);
    const s2 = await mkTeam(t.owner.token, t.org.id, `S${round}b`, s.id);
    const rs = await Promise.all([
      patchTeam(t.owner.token, t.org.id, s.id, { parent_team_id: q[2].id }), // S level 4, S2 level 5
      createTeam(t.owner.token, t.org.id, { name: 'deep', parent_team_id: s2.id }), // S2 child: level 3 now, level 6 after the move
    ]);
    const [move, create] = rs;
    assert.ok(
      (move.status === 200 && create.status === 400 && create.body.error.code === 'team_too_deep') ||
      (move.status === 400 && move.body.error.code === 'team_too_deep' && create.status === 201),
      `round ${round}: ${sortedKeys(rs)}`,
    );
  }
  assert.equal(dbTreeViolations(t.org.id), '');
});

test('ADD-1.200b two moves that together exceed depth 5: exactly one succeeds, the other is team_too_deep', async () => {
  const t = await setupTenant();
  const q = await mkChain(t.owner.token, t.org.id, 3);
  for (let round = 0; round < ROUNDS; round++) {
    const s = await mkTeam(t.owner.token, t.org.id, `S${round}`);
    const s2 = await mkTeam(t.owner.token, t.org.id, `S${round}b`, s.id);
    const u = await mkTeam(t.owner.token, t.org.id, `U${round}`);
    const rs = await Promise.all([
      patchTeam(t.owner.token, t.org.id, s.id, { parent_team_id: q[2].id }), // S2 becomes level 5
      patchTeam(t.owner.token, t.org.id, u.id, { parent_team_id: s2.id }), // U under S2: level 6 once S is moved
    ]);
    assert.deepEqual(sortedKeys(rs).filter((k) => k !== '200'), ['400:team_too_deep'], `round ${round}: ${sortedKeys(rs)}`);
    assert.equal(rs.filter((r) => r.status === 200).length, 1, `round ${round}`);
  }
  assert.equal(dbTreeViolations(t.org.id), '');
});

test('ADD-1.201 DELETE parent vs POST child under it: (204 and 404) or (201 and 409 team_not_empty), no dangling parent', async () => {
  const t = await setupTenant();
  for (let round = 0; round < ROUNDS; round++) {
    const p = await mkTeam(t.owner.token, t.org.id, `P${round}`);
    const rs = await Promise.all([
      deleteTeam(t.owner.token, t.org.id, p.id),
      createTeam(t.owner.token, t.org.id, { name: 'kid', parent_team_id: p.id }),
    ]);
    const k = sortedKeys(rs).join(' ');
    assert.ok(['204 404:not_found', '201 409:team_not_empty'].includes(k), `round ${round}: ${k}`);
  }
  assert.equal(dbTreeViolations(t.org.id), '');
});

test('ADD-1.202 DELETE team vs POST event with that team_id: (204 and 404) or (201 and 409), no event points at a missing team', async () => {
  const t = await setupTenant();
  for (let round = 0; round < ROUNDS; round++) {
    const team = await mkTeam(t.owner.token, t.org.id, `E${round}`);
    const rs = await Promise.all([
      deleteTeam(t.owner.token, t.org.id, team.id),
      api('POST', `/orgs/${t.org.id}/events`, { token: t.owner.token, body: eventBody(team.id) }),
    ]);
    const k = sortedKeys(rs).join(' ');
    assert.ok(['204 404:not_found', '201 409:team_not_empty'].includes(k), `round ${round}: ${k}`);
  }
  assert.equal(psql(`select count(*) from events e where org_id='${t.org.id}' and team_id is not null and not exists (select 1 from teams x where x.org_id=e.org_id and x.id=e.team_id)`), '0');
});

test('ADD-1.203 DELETE team vs PATCH event team_id to it: (204 and 404) or (200 and 409)', async () => {
  const t = await setupTenant();
  const ev = await api('POST', `/orgs/${t.org.id}/events`, { token: t.owner.token, body: eventBody(null) });
  expectStatus(ev, 201);
  for (let round = 0; round < ROUNDS; round++) {
    const team = await mkTeam(t.owner.token, t.org.id, `E${round}`);
    const rs = await Promise.all([
      deleteTeam(t.owner.token, t.org.id, team.id),
      api('PATCH', `/orgs/${t.org.id}/events/${ev.body.event.id}`, { token: t.owner.token, body: { team_id: team.id } }),
    ]);
    const k = sortedKeys(rs).join(' ');
    assert.ok(['204 404:not_found', '200 409:team_not_empty'].includes(k), `round ${round}: ${k}`);
    // put the event back so the next round's team is empty again
    expectStatus(await api('PATCH', `/orgs/${t.org.id}/events/${ev.body.event.id}`, { token: t.owner.token, body: { team_id: null } }), 200);
  }
  assert.equal(psql(`select count(*) from events e where org_id='${t.org.id}' and team_id is not null and not exists (select 1 from teams x where x.org_id=e.org_id and x.id=e.team_id)`), '0');
});

test('ADD-1.204 DELETE team vs POST member to it: (204 and 404) or add then gone, no orphan membership rows', async () => {
  const t = await setupTenant();
  for (let round = 0; round < ROUNDS; round++) {
    const team = await mkTeam(t.owner.token, t.org.id, `D${round}`);
    const rs = await Promise.all([
      deleteTeam(t.owner.token, t.org.id, team.id),
      addTeamMember(t.owner.token, t.org.id, team.id, t.staff.user.id, 'member'),
    ]);
    assert.equal(rs[0].status, 204, `round ${round}: delete ${rs[0].status} ${rs[0].text}`);
    assert.ok([201, 404].includes(rs[1].status), `round ${round}: add ${rs[1].status} ${rs[1].text}`);
    assert.equal(dbMembershipCount(team.id), 0, `round ${round}`);
  }
  assert.equal(psql(`select count(*) from team_memberships m where org_id='${t.org.id}' and not exists (select 1 from teams x where x.id=m.team_id)`), '0');
});

test('ADD-1.205 two leads remove the same user from their two teams at once: one 204, one 403, user keeps one team', async () => {
  const t = await setupTenant();
  for (let round = 0; round < ROUNDS; round++) {
    const [a, b] = [await mkTeam(t.owner.token, t.org.id, `A${round}`), await mkTeam(t.owner.token, t.org.id, `B${round}`)];
    const [la, lb, u] = [await staffUser(t.owner, t.org.id, 'LA'), await staffUser(t.owner, t.org.id, 'LB'), await staffUser(t.owner, t.org.id, 'U')];
    await mkMember(t.owner.token, t.org.id, a.id, la.user.id, 'lead');
    await mkMember(t.owner.token, t.org.id, b.id, lb.user.id, 'lead');
    await mkMember(t.owner.token, t.org.id, a.id, u.user.id, 'member');
    await mkMember(t.owner.token, t.org.id, b.id, u.user.id, 'member');
    const rs = await Promise.all([
      removeTeamMember(la.token, t.org.id, a.id, u.user.id),
      removeTeamMember(lb.token, t.org.id, b.id, u.user.id),
    ]);
    assert.deepEqual(sortedKeys(rs), ['204', '403:forbidden'], `round ${round}`);
    assert.equal(dbTeamsOf(t.org.id, u.user.id).length, 1, `round ${round}`);
  }
});

test('ADD-1.206 owner and lead remove the same user\'s last two memberships at once: the lead never leaves them with zero', async () => {
  const t = await setupTenant();
  for (let round = 0; round < ROUNDS; round++) {
    const [a, b] = [await mkTeam(t.owner.token, t.org.id, `A${round}`), await mkTeam(t.owner.token, t.org.id, `B${round}`)];
    const [lb, u] = [await staffUser(t.owner, t.org.id, 'LB'), await staffUser(t.owner, t.org.id, 'U')];
    await mkMember(t.owner.token, t.org.id, b.id, lb.user.id, 'lead');
    await mkMember(t.owner.token, t.org.id, a.id, u.user.id, 'member');
    await mkMember(t.owner.token, t.org.id, b.id, u.user.id, 'member');
    const [byOwner, byLead] = await Promise.all([
      removeTeamMember(t.owner.token, t.org.id, a.id, u.user.id),
      removeTeamMember(lb.token, t.org.id, b.id, u.user.id),
    ]);
    assert.equal(byOwner.status, 204, `round ${round}`);
    assert.ok([204, 403].includes(byLead.status), `round ${round}: lead ${byLead.status}`);
    // 403 means the owner won and B was the last team; 204 means the lead ran first and only the owner emptied the user.
    assert.deepEqual(dbTeamsOf(t.org.id, u.user.id), byLead.status === 403 ? [b.id] : [], `round ${round}`);
  }
});

test('ADD-1.207 a lead removes themselves from both of their two teams at once: one 204, one 403', async () => {
  const t = await setupTenant();
  for (let round = 0; round < ROUNDS; round++) {
    const [a, b] = [await mkTeam(t.owner.token, t.org.id, `A${round}`), await mkTeam(t.owner.token, t.org.id, `B${round}`)];
    const l = await staffUser(t.owner, t.org.id, 'L');
    await mkMember(t.owner.token, t.org.id, a.id, l.user.id, 'lead');
    await mkMember(t.owner.token, t.org.id, b.id, l.user.id, 'lead');
    const rs = await Promise.all([
      removeTeamMember(l.token, t.org.id, a.id, l.user.id),
      removeTeamMember(l.token, t.org.id, b.id, l.user.id),
    ]);
    assert.deepEqual(sortedKeys(rs), ['204', '403:forbidden'], `round ${round}`);
    assert.equal(dbTeamsOf(t.org.id, l.user.id).length, 1, `round ${round}`);
  }
});

test('ADD-1.208 10 concurrent adds of the same user to the same team: one 201, nine already_member, one row', async () => {
  const t = await setupTenant();
  const team = await mkTeam(t.owner.token, t.org.id, 'Solo');
  const rs = await fanOut(10, () => addTeamMember(t.owner.token, t.org.id, team.id, t.staff.user.id, 'member'));
  assert.deepEqual(histogram(rs), { '201': 1, '409:already_member': 9 });
  assert.equal(dbMembershipCount(team.id), 1);
});

test('ADD-1.209 concurrent add and remove of the same user and team: no 500, final state matches one order', async () => {
  const t = await setupTenant();
  const keep = await mkTeam(t.owner.token, t.org.id, 'Keep');
  const team = await mkTeam(t.owner.token, t.org.id, 'Flip');
  await mkMember(t.owner.token, t.org.id, keep.id, t.staff.user.id, 'member');
  for (let round = 0; round < ROUNDS; round++) {
    const [add, rem] = await Promise.all([
      addTeamMember(t.owner.token, t.org.id, team.id, t.staff.user.id, 'member'),
      removeTeamMember(t.owner.token, t.org.id, team.id, t.staff.user.id),
    ]);
    const present = (await listTeamMembers(t.owner.token, t.org.id, team.id)).body.items.length === 1;
    // add first -> 201 + 204 (absent). remove first -> 404 + 201 (present). add while already present is impossible here.
    const ok = (add.status === 201 && rem.status === 204 && !present) || (rem.status === 404 && add.status === 201 && present);
    assert.ok(ok, `round ${round}: add ${add.status} remove ${rem.status} present ${present}`);
    if (present) expectStatus(await removeTeamMember(t.owner.token, t.org.id, team.id, t.staff.user.id), 204);
  }
});

test('ADD-1.210 org member removal vs team member add: no team membership left for a non-member', async () => {
  const t = await setupTenant();
  const team = await mkTeam(t.owner.token, t.org.id, 'Crew');
  for (let round = 0; round < ROUNDS; round++) {
    const u = await staffUser(t.owner, t.org.id, 'U');
    const [rem, add] = await Promise.all([
      api('DELETE', `/orgs/${t.org.id}/members/${u.user.id}`, { token: t.owner.token }),
      addTeamMember(t.owner.token, t.org.id, team.id, u.user.id, 'member'),
    ]);
    assert.equal(rem.status, 204, `round ${round}: ${rem.status} ${rem.text}`);
    assert.ok([201, 404].includes(add.status), `round ${round}: add ${add.status} ${add.text}`);
    assert.deepEqual(dbTeamsOf(t.org.id, u.user.id), [], `round ${round}`);
  }
  assert.equal(dbOrphanMemberships(t.org.id), '');
});

test('ADD-1.211 concurrent renames of the same team: no 500, final name is one of the two', async () => {
  const t = await setupTenant({ secondOwner: true });
  const team = await mkTeam(t.owner.token, t.org.id, 'Orig');
  const rs = await Promise.all([
    patchTeam(t.owner.token, t.org.id, team.id, { name: 'One' }),
    patchTeam(t.owner2!.token, t.org.id, team.id, { name: 'Two' }),
  ]);
  assert.deepEqual(histogram(rs), { '200': 2 });
  assert.ok(['One', 'Two'].includes(psql(`select name from teams where id='${team.id}'`)));
});

test('ADD-1.212 50 team mutations beside 50 team reads: no 500, no deadlock, tree and memberships consistent', async () => {
  const t = await setupTenant();
  const root = await mkTeam(t.owner.token, t.org.id, 'Root');
  const rs = await fanOut(50, async (i) => {
    if (i % 5 === 0) return patchTeam(t.owner.token, t.org.id, root.id, { name: `R${i}` });
    if (i % 5 === 1) return addTeamMember(t.owner.token, t.org.id, root.id, t.staff.user.id, 'member');
    if (i % 5 === 2) return removeTeamMember(t.owner.token, t.org.id, root.id, t.staff.user.id);
    return createTeam(t.owner.token, t.org.id, { name: `K${i}`, parent_team_id: root.id });
  });
  const reads = await fanOut(50, () => api('GET', `/orgs/${t.org.id}/teams?limit=100`, { token: t.staff.token }));
  assert.equal(histogram(reads)['200'], 50);
  const h = histogram(rs);
  for (const k of Object.keys(h)) assert.ok(!k.startsWith('5') && k !== 'rejected', `bad outcome ${k}: ${JSON.stringify(h)}`);
  assert.equal(dbTreeViolations(t.org.id), '');
  assert.equal(dbOrphanMemberships(t.org.id), '');
});
