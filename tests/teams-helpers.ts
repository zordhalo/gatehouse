// Black-box helpers for Addendum A (Teams). HTTP contract only, plus psql for invariants. Do not import from src/.
import { addMember, api, createOrg, expectStatus, listAll, psql, register, type Actor, type Res } from './helpers.ts';

export const FOREIGN_ID = 'tm_00000000000000000000000000000000';

export const createTeam = (token: string | undefined, orgId: string, body: Record<string, unknown> | undefined) =>
  api('POST', `/orgs/${orgId}/teams`, body === undefined ? { token } : { token, body });

export const patchTeam = (token: string | undefined, orgId: string, teamId: string, body?: unknown) =>
  api('PATCH', `/orgs/${orgId}/teams/${teamId}`, body === undefined ? { token } : { token, body });

export const deleteTeam = (token: string | undefined, orgId: string, teamId: string) =>
  api('DELETE', `/orgs/${orgId}/teams/${teamId}`, { token });

export const listTeams = (token: string | undefined, orgId: string, query = '') =>
  api('GET', `/orgs/${orgId}/teams${query ? `?${query}` : ''}`, { token });

export const addTeamMember = (token: string | undefined, orgId: string, teamId: string, userId: unknown, role: unknown) =>
  api('POST', `/orgs/${orgId}/teams/${teamId}/members`, { token, body: { user_id: userId, role } });

export const addTeamMemberRaw = (token: string | undefined, orgId: string, teamId: string, body?: unknown) =>
  api('POST', `/orgs/${orgId}/teams/${teamId}/members`, body === undefined ? { token } : { token, body });

export const removeTeamMember = (token: string | undefined, orgId: string, teamId: string, userId: string) =>
  api('DELETE', `/orgs/${orgId}/teams/${teamId}/members/${userId}`, { token });

export const listTeamMembers = (token: string | undefined, orgId: string, teamId: string, query = '') =>
  api('GET', `/orgs/${orgId}/teams/${teamId}/members${query ? `?${query}` : ''}`, { token });

/** Create and assert 201; returns the team object. */
export async function mkTeam(token: string, orgId: string, name: string, parent?: string | null) {
  const r = await createTeam(token, orgId, parent ? { name, parent_team_id: parent } : { name });
  expectStatus(r, 201);
  return r.body.team as { id: string; name: string; parent_team_id: string | null; created_at: string };
}

/** Add and assert 201. */
export async function mkMember(token: string, orgId: string, teamId: string, userId: string, role: 'lead' | 'member') {
  const r = await addTeamMember(token, orgId, teamId, userId, role);
  expectStatus(r, 201);
  return r.body;
}

/** Chain of `depth` teams, root first: Q1 > Q2 > ... */
export async function mkChain(token: string, orgId: string, depth: number, prefix = 'Q') {
  const out: { id: string }[] = [];
  for (let i = 1; i <= depth; i++) out.push(await mkTeam(token, orgId, `${prefix}${i}`, out[i - 2]?.id));
  return out;
}

/** Register a user and add them to the org as staff (no team). */
export async function staffUser(owner: Actor, orgId: string, name = 'Staff'): Promise<Actor> {
  const u = await register({ name });
  expectStatus(await addMember(owner.token, orgId, u.email, 'staff'), 201);
  return u;
}

export const teamIdsOf = (r: Res) => (r.body.items as { id: string }[]).map((t) => t.id);
export const memberIdsOf = (r: Res) => (r.body.items as { user: { id: string } }[]).map((m) => m.user.id);

/** Teams of one user in one org straight from the db (invariant checks). */
export const dbTeamsOf = (orgId: string, userId: string): string[] =>
  psql(`select team_id from team_memberships where org_id='${orgId}' and user_id='${userId}' order by team_id`).split('\n').filter(Boolean);

export const dbMembershipCount = (teamId: string) => Number(psql(`select count(*) from team_memberships where team_id='${teamId}'`));

/** Whole-org structural invariants: no dangling parent, no cycle (path is root-first and ends in self), depth <= 5. */
export function dbTreeViolations(orgId: string): string {
  return psql(`select id from teams t where org_id='${orgId}' and (
      cardinality(path) not between 1 and 5
      or path[cardinality(path)] <> id
      or (parent_team_id is null) <> (cardinality(path) = 1)
      or (parent_team_id is not null and (path[cardinality(path)-1] <> parent_team_id
          or not exists (select 1 from teams p where p.org_id=t.org_id and p.id=t.parent_team_id))))`);
}

export const dbOrphanMemberships = (orgId: string) =>
  psql(`select tm.user_id from team_memberships tm where tm.org_id='${orgId}'
        and not exists (select 1 from memberships m where m.org_id=tm.org_id and m.user_id=tm.user_id)`);

/**
 * Org with a tree and the personas the matrix needs.
 *   Toronto(T) > { Music(TM) > Jazz(TMJ), Sports(TS) }   Montreal(M) root
 * Users:
 *   owner, owner2 (second owner), s0 staff in no team,
 *   lt lead of T, ltm lead of TM, lm lead of M,
 *   mj member of TMJ only, ms member of TS only, mtm member of TM only,
 *   mx member of TM and TS (two teams), outsider (not in org), other = a second org with its own team.
 */
export async function orgWithTree() {
  const owner = await register({ name: 'Owner' });
  const owner2 = await register({ name: 'Owner Two' });
  const outsider = await register({ name: 'Outsider' });
  const { org } = await createOrg(owner.token);
  expectStatus(await addMember(owner.token, org.id, owner2.email, 'owner'), 201);
  const mk = (name: string) => staffUser(owner, org.id, name);
  const [s0, lt, ltm, lm, mj, ms, mtm, mx] = await Promise.all(['S0', 'LT', 'LTM', 'LM', 'MJ', 'MS', 'MTM', 'MX'].map(mk));

  const T = await mkTeam(owner.token, org.id, 'Toronto');
  const TM = await mkTeam(owner.token, org.id, 'Music', T.id);
  const TS = await mkTeam(owner.token, org.id, 'Sports', T.id);
  const TMJ = await mkTeam(owner.token, org.id, 'Jazz', TM.id);
  const M = await mkTeam(owner.token, org.id, 'Montreal');

  await mkMember(owner.token, org.id, T.id, lt.user.id, 'lead');
  await mkMember(owner.token, org.id, TM.id, ltm.user.id, 'lead');
  await mkMember(owner.token, org.id, M.id, lm.user.id, 'lead');
  await mkMember(owner.token, org.id, TMJ.id, mj.user.id, 'member');
  await mkMember(owner.token, org.id, TS.id, ms.user.id, 'member');
  await mkMember(owner.token, org.id, TM.id, mtm.user.id, 'member');
  await mkMember(owner.token, org.id, TM.id, mx.user.id, 'member');
  await mkMember(owner.token, org.id, TS.id, mx.user.id, 'member');

  // A second org with its own owner and team, for cross-tenant probes.
  const ownerB = await register({ name: 'Owner B' });
  const { org: orgB } = await createOrg(ownerB.token);
  const TB = await mkTeam(ownerB.token, orgB.id, 'Other Org Team');

  return { owner, owner2, outsider, org, s0, lt, ltm, lm, mj, ms, mtm, mx, T, TM, TS, TMJ, M, ownerB, orgB, TB };
}

export type Tree = Awaited<ReturnType<typeof orgWithTree>>;
