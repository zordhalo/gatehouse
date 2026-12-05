// Teams (Addendum A). Every mutation: withTx, lock the org row FOR NO KEY UPDATE first (D82), then re-read
// and re-check everything, lead rights included (the request-start scope is only a fast path).
// Precedence: 401 > 404 > 403 > 400 > 409. All routes are org:member so 404s run before owner/lead 403s (D85).
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { AppCtx } from '../app.ts';
import { type Sql, type Tx, tx as withTx } from '../db.ts';
import { err, forbidden, notFound, validation } from '../errors.ts';
import { parsePage, toPage } from '../http/pagination.ts';
import { bodyObject, name } from '../http/validate.ts';
import { userDto } from '../lib/dto.ts';
import { ID_RE, newId } from '../lib/ids.ts';
import { teamDto } from './dto.ts';
import { loadScope } from './scope.ts';

const MAX_DEPTH = 5;
const notEmpty = () => err(409, 'team_not_empty', 'Team still has child teams or events');
const lockOrg = (t: Tx, orgId: string) => t`select id from orgs where id = ${orgId} for no key update`;
// loadScope is typed for the pool; a tx handle is a tagged template too (scope.ts is not mine to retype).
const scopeIn = (t: Tx, orgId: string, userId: string) => loadScope(t as unknown as Sql, orgId, userId);
const isOwner = (req: FastifyRequest) => req.org!.role === 'owner';

/** Body parsed without throwing: [body or {}, the 400 to throw once the 404/403 checks have run]. */
function parseLater(raw: unknown): [Record<string, unknown>, unknown] {
  try { return [bodyObject(raw), null]; } catch (e) { return [{}, e]; }
}

export function teamRoutes(app: FastifyInstance, { sql, cursorKey }: AppCtx) {
  type TeamRow = { id: string; name: string; parent_team_id: string | null; path: string[]; created_at: Date };
  const getTeam = async (db: typeof sql | Tx, orgId: string, id: unknown) => {
    if (typeof id !== 'string' || !ID_RE.test(id)) return undefined;
    const [t] = await db`select id, name, parent_team_id, path, created_at from teams where id = ${id} and org_id = ${orgId}`;
    return t as TeamRow | undefined;
  };
  const teamParam = async (req: FastifyRequest) => {
    const t = await getTeam(sql, req.org!.id, (req.params as any).teamId);
    if (!t) throw notFound();
    return t;
  };
  const orgMember = async (db: typeof sql | Tx, orgId: string, userId: unknown) => {
    if (typeof userId !== 'string' || !ID_RE.test(userId)) return false;
    const [m] = await db`select 1 from memberships where org_id = ${orgId} and user_id = ${userId}`;
    return !!m;
  };

  app.post('/api/orgs/:orgId/teams', { config: { access: 'org:member' } }, async (req, reply) => {
    const orgId = req.org!.id;
    const [b, bodyErr] = parseLater(req.body);
    const raw = b.parent_team_id;
    const parentId = typeof raw === 'string' && raw !== '' ? raw : null; // wrong type or '' is a 400 below, not a lookup
    if (parentId !== null && !(await getTeam(sql, orgId, parentId))) throw notFound();
    if (!isOwner(req) && (parentId === null || !req.scope!.led.includes(parentId))) throw forbidden();
    if (bodyErr) throw bodyErr;
    if (raw !== undefined && raw !== null && parentId === null) throw validation('parent_team_id is invalid');
    const nm = name(b)!;
    const row = await withTx(sql, async (t) => {
      await lockOrg(t, orgId);
      const parent = parentId === null ? undefined : await getTeam(t, orgId, parentId);
      if (parentId !== null && !parent) throw notFound();
      if (!isOwner(req) && !(await scopeIn(t, orgId, req.user!.id)).led.includes(parentId!)) throw forbidden();
      if (parent && parent.path.length >= MAX_DEPTH) throw err(400, 'team_too_deep', 'Teams nest at most 5 levels');
      const id = newId('tm');
      const path = [...(parent?.path ?? []), id];
      const [r] = await t`insert into teams (id, org_id, name, parent_team_id, path)
        values (${id}, ${orgId}, ${nm}, ${parentId}, ${path}::text[]) returning id, name, parent_team_id, created_at`;
      return r!;
    });
    return reply.code(201).send({ team: teamDto(row as any) });
  });

  app.get('/api/orgs/:orgId/teams', { config: { access: 'org:member' } }, async (req) => {
    const pc = { key: cursorKey, tag: 'teams', scope: req.org!.id };
    const { limit, after } = parsePage(req.query, pc);
    const rows = await sql`select id, name, parent_team_id, created_at, seq from teams
      where org_id = ${req.org!.id} and seq > ${after} order by seq limit ${limit + 1}`;
    return toPage(rows as any[], limit, pc, teamDto);
  });

  app.patch('/api/orgs/:orgId/teams/:teamId', { config: { access: 'org:member' } }, async (req) => {
    const orgId = req.org!.id;
    const cur = await teamParam(req);
    const [b, bodyErr] = parseLater(req.body);
    const rawParent = b.parent_team_id;
    if (typeof rawParent === 'string' && rawParent !== '' && !(await getTeam(sql, orgId, rawParent))) throw notFound();
    if (!isOwner(req)) throw forbidden();
    if (bodyErr) throw bodyErr;
    if (b.name === undefined && rawParent === undefined) throw validation('name or parent_team_id is required');
    if (rawParent !== undefined && rawParent !== null && (typeof rawParent !== 'string' || rawParent === '')) throw validation('parent_team_id is invalid');
    const nm = name(b, 'name', true);
    const row = await withTx(sql, async (t) => {
      await lockOrg(t, orgId);
      const r = await getTeam(t, orgId, cur.id);
      if (!r) throw notFound();
      if (rawParent !== undefined) {
        const np = rawParent === null ? null : await getTeam(t, orgId, rawParent);
        if (rawParent !== null && !np) throw notFound();
        if (np && np.path.includes(r.id)) throw err(400, 'team_cycle', 'A team cannot move under itself or its descendants');
        const [{ h }] = (await t`select max(cardinality(path))::int as h from teams where org_id = ${orgId} and path @> array[${r.id}]::text[]`) as any;
        if ((np?.path.length ?? 0) + 1 + (h - r.path.length) > MAX_DEPTH) throw err(400, 'team_too_deep', 'Teams nest at most 5 levels');
        await t`update teams x set
            path = ${np?.path ?? []}::text[] || x.path[${r.path.length}::int : cardinality(x.path)],
            parent_team_id = case when x.id = ${r.id} then ${np?.id ?? null} else x.parent_team_id end,
            updated_at = clock_timestamp()
          where x.org_id = ${orgId} and x.path @> array[${r.id}]::text[]`;
      }
      if (nm !== undefined) await t`update teams set name = ${nm}, updated_at = clock_timestamp() where id = ${r.id}`;
      const [u] = await t`select id, name, parent_team_id, created_at from teams where id = ${r.id}`;
      return u!;
    });
    return { team: teamDto(row as any) };
  });

  app.delete('/api/orgs/:orgId/teams/:teamId', { config: { access: 'org:member' } }, async (req, reply) => {
    const orgId = req.org!.id;
    const cur = await teamParam(req);
    if (!isOwner(req)) throw forbidden();
    try {
      await withTx(sql, async (t) => {
        await lockOrg(t, orgId);
        if (!(await getTeam(t, orgId, cur.id))) throw notFound();
        const [{ busy }] = (await t`select (exists (select 1 from teams where org_id = ${orgId} and parent_team_id = ${cur.id})
          or exists (select 1 from events where org_id = ${orgId} and team_id = ${cur.id})) as busy`) as any;
        if (busy) throw notEmpty();
        await t`delete from teams where id = ${cur.id}`;
      });
    } catch (e: any) {
      if (e?.code === '23503') throw notEmpty(); // race backstop: teams_parent_fk / events_team_fk
      throw e;
    }
    return reply.code(204).send();
  });

  app.get('/api/orgs/:orgId/teams/:teamId/members', { config: { access: 'org:member' } }, async (req) => {
    const team = await teamParam(req);
    const pc = { key: cursorKey, tag: 'team-members', scope: team.id };
    const { limit, after } = parsePage(req.query, pc);
    const rows = await sql`select u.id, u.email, u.name, u.created_at, tm.role, tm.seq
      from team_memberships tm join users u on u.id = tm.user_id
      where tm.team_id = ${team.id} and tm.seq > ${after} order by tm.seq limit ${limit + 1}`;
    return toPage(rows as any[], limit, pc, (r) => ({ user: userDto(r), role: r.role }));
  });

  app.post('/api/orgs/:orgId/teams/:teamId/members', { config: { access: 'org:member' } }, async (req, reply) => {
    const orgId = req.org!.id;
    const cur = await teamParam(req);
    const [b, bodyErr] = parseLater(req.body);
    const uid = b.user_id;
    if (typeof uid === 'string' && uid !== '' && !(await orgMember(sql, orgId, uid))) throw notFound();
    if (!isOwner(req) && !req.scope!.led.includes(cur.id)) throw forbidden();
    if (bodyErr) throw bodyErr;
    const out = await withTx(sql, async (t) => {
      await lockOrg(t, orgId);
      const team = await getTeam(t, orgId, cur.id);
      if (!team) throw notFound();
      if (typeof uid === 'string' && uid !== '' && !(await orgMember(t, orgId, uid))) throw notFound();
      if (!isOwner(req)) {
        const s = await scopeIn(t, orgId, req.user!.id);
        const roots = s.leadRoots.filter((r) => team.path.includes(r));
        if (!s.led.includes(team.id) || !roots.length) throw forbidden();
        // The lead may manage this team, so a malformed user_id is now a 400 (never a 500 from an undefined SQL param).
        if (typeof uid !== 'string' || uid === '') throw validation('user_id is invalid');
        const [{ ok }] = (await t`select exists (select 1 from team_memberships um join teams x on x.id = um.team_id
          where um.org_id = ${orgId} and um.user_id = ${uid as string} and x.path && ${roots}::text[]) as ok`) as any;
        if (!ok) throw forbidden();
      }
      if (typeof uid !== 'string' || uid === '') throw validation('user_id is invalid');
      if (b.role !== 'lead' && b.role !== 'member') throw validation('role must be lead or member');
      const ins = await t`insert into team_memberships (team_id, user_id, org_id, role) values (${team.id}, ${uid}, ${orgId}, ${b.role})
        on conflict (team_id, user_id) do nothing returning role`;
      if (!ins.length) throw err(409, 'already_member', 'User is already in this team');
      const [u] = await t`select id, email, name, created_at from users where id = ${uid}`;
      return { team_id: team.id, user: userDto(u as any), role: b.role };
    });
    return reply.code(201).send(out);
  });

  app.delete('/api/orgs/:orgId/teams/:teamId/members/:userId', { config: { access: 'org:member' } }, async (req, reply) => {
    const orgId = req.org!.id;
    const cur = await teamParam(req);
    const userId = (req.params as any).userId as string;
    const inTeam = async (db: typeof sql | Tx) => {
      if (!ID_RE.test(userId)) return false;
      const [m] = await db`select 1 from team_memberships where team_id = ${cur.id} and user_id = ${userId}`;
      return !!m;
    };
    if (!(await inTeam(sql))) throw notFound();
    if (!isOwner(req) && !req.scope!.led.includes(cur.id)) throw forbidden();
    await withTx(sql, async (t) => {
      await lockOrg(t, orgId);
      if (!(await getTeam(t, orgId, cur.id)) || !(await inTeam(t))) throw notFound();
      if (!isOwner(req)) {
        const s = await scopeIn(t, orgId, req.user!.id);
        const [{ n }] = (await t`select count(*)::int as n from team_memberships where org_id = ${orgId} and user_id = ${userId}`) as any;
        if (!s.led.includes(cur.id) || n <= 1) throw forbidden();
      }
      await t`delete from team_memberships where team_id = ${cur.id} and user_id = ${userId}`;
    });
    return reply.code(204).send();
  });
}
