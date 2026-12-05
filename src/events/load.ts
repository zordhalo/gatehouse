// The one way an org route reaches an event (Addendum A rule 8): an event the caller can't see is 404,
// exactly like an event of another org, before any 403. Every event-scoped org route calls this.
import type { FastifyRequest } from 'fastify';
import type { Sql } from '../db.ts';
import { notFound, validation } from '../errors.ts';
import { ID_RE } from '../lib/ids.ts';
import { canSeeEvent } from '../teams/scope.ts';

export async function orgEvent(sql: Sql, req: FastifyRequest) {
  const id = (req.params as any).eventId as string;
  const [e] = ID_RE.test(id) ? await sql`select * from events where id = ${id} and org_id = ${req.org!.id}` : [];
  if (!e || !canSeeEvent(req.scope!, e.team_id)) throw notFound();
  return e;
}

/** A team of the caller's org (for `team_id` on events), else 404. Returns the team row (id, path). */
export async function orgTeam(sql: Sql, orgId: string, teamId: unknown) {
  if (typeof teamId !== 'string' || teamId === '') throw validation('team_id is invalid'); // wrong type: body error, not a lookup
  const [t] = ID_RE.test(teamId)
    ? await sql`select id, path from teams where id = ${teamId} and org_id = ${orgId}` : [];
  if (!t) throw notFound();
  return t;
}
