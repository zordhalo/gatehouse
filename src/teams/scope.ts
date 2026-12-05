// What an org member may see and lead (Addendum A). Computed once per org request in onRequest.
//   owner             -> sees and leads everything (rule 2)
//   staff, no team    -> sees every event (rule 3), leads nothing
//   staff in >= 1 team-> sees events with no team or in a covered subtree (rules 4, 6, 7); leads the subtrees of lead teams
// Every route enforces this through orgEvent(), orderAccess(), the refund lookup and visibleSql()/ledSql(): never per route.
import type { Sql } from '../db.ts';

export interface Scope {
  owner: boolean;
  all: boolean; // sees every event of the org
  covered: string[]; // team ids whose events are visible (union of subtrees of the user's teams)
  led: string[]; // team ids whose events the user leads (union of subtrees of lead teams)
  leadRoots: string[]; // teams where the user is directly `lead`
}

export const OWNER_SCOPE: Scope = { owner: true, all: true, covered: [], led: [], leadRoots: [] };

export async function loadScope(sql: Sql, orgId: string, userId: string): Promise<Scope> {
  const [r] = await sql`
    with mine as (select team_id, role from team_memberships where org_id = ${orgId} and user_id = ${userId}),
         a as (select coalesce(array_agg(team_id), '{}'::text[]) ids,
                      coalesce(array_agg(team_id) filter (where role = 'lead'), '{}'::text[]) lead_ids,
                      count(*)::int n from mine)
    select a.n, a.lead_ids,
      coalesce((select array_agg(t.id) from teams t where t.org_id = ${orgId} and t.path && a.ids), '{}'::text[]) as covered,
      coalesce((select array_agg(t.id) from teams t where t.org_id = ${orgId} and t.path && a.lead_ids), '{}'::text[]) as led
    from a`;
  return { owner: false, all: r!.n === 0, covered: r!.covered, led: r!.led, leadRoots: r!.lead_ids };
}

export const canSeeEvent = (s: Scope, teamId: string | null) => s.all || teamId === null || s.covered.includes(teamId);
/** Nobody leads an event without a team; owners lead everything. */
export const leadsEvent = (s: Scope, teamId: string | null) => s.owner || (teamId !== null && s.led.includes(teamId));
export const isLead = (s: Scope) => s.owner || s.leadRoots.length > 0;

/** WHERE fragment: events (alias via `col`) the viewer can see. `true` for owners and staff in no team. */
export const visibleSql = (sql: Sql, s: Scope, col = sql`e.team_id`) =>
  s.all ? sql`true` : sql`(${col} is null or ${col} = any(${s.covered}::text[]))`;
/** WHERE fragment: events the viewer leads. `true` for owners. */
export const ledSql = (sql: Sql, s: Scope, col = sql`e.team_id`) => (s.owner ? sql`true` : sql`${col} = any(${s.led}::text[])`);
