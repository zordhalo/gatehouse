# Step A1: Addendum A (Teams)

← [master](README.md) · [addenda drill](addenda.md) · [review protocol](review-protocol.md) · raw + analysis: [`../addenda/01-teams.md`](../addenda/01-teams.md)

Research (read the section named in each phase, not the whole file):
[01 data model](../research/addendum-01/01-data-model.md) ·
[02 access impact](../research/addendum-01/02-access-impact.md) ·
[03 spec lawyer + test matrix](../research/addendum-01/03-spec-lawyer.md) ·
[04 leads, ledger, webhooks](../research/addendum-01/04-leads-ledger-webhooks.md)

## Goal

Nested teams inside an org, with permissions that inherit down the tree, without touching the ~25 org routes
one by one. Every rule lives in four places only:
1. **Schema** (`migrations/009_teams.sql`): `teams.path text[]` (ancestor ids, root first), composite FKs that make
   cross-org references, non-empty deletes and orphan memberships impossible.
2. **Scope** (`src/teams/scope.ts`): computed once per org request in `onRequest`, after membership.
3. **Shared loaders**: one `orgEvent()` (404 for invisible events), `orderAccess()`, the refund lookup, and one
   SQL fragment (`visibleSql` / `ledSql`) for every list.
4. **`emit()` / `emitMany()`**: lead-scoped webhooks filtered inside the business transaction ("when the event fires").

## Time box

Received 12:59 ET. The 30-minute addendum budget does not fit a cross-cutting permission change; budget **2 h 30**:

| ET | Phase | Who |
|---|---|---|
| 13:10 to 13:25 | 0. Close in-flight work at a green commit (step 8 delivery suites on the test stack; read the steps 5-7 gate) | builder |
| 13:25 to 13:45 | 1. Foundation: decisions, checklist, migration, ids, error codes, scope, shared helpers | builder (serial, everything depends on it) |
| 13:25 to 13:55 | 2. Tests first (2 test-writer agents, disjoint files) | agents T1, T2 |
| 13:45 to 14:45 | 3. Build (1 agent + builder, disjoint files) | agent B1 + builder |
| 14:45 to 15:05 | 4. Integrate and verify (full, conc, slow, load, fresh boot) | builder |
| 15:05 to 15:35 | 5. Review gate (background) while docs are written | 5 reviewers |
| 15:35 to 15:55 | 6. Fix blockers and majors, final push | builder |

Behind-schedule cut list (in order): T08/W rows not tied to teams; Load Breaker (keep a single `npm run load -- --route
events-list` instead); ADD rows tagged `edge`. Never cut: rule 8 (404 on every event-scoped route), list filtering,
lead webhook filtering, last-team rule, cycle/depth checks.

## Binding decisions (write into DECISIONS.md as D81+, mark any superseded entry `SUPERSEDED by ADD-1`)

Taken from 03 §3 (D-A1.x) unless noted; where research notes disagreed, this table wins.

| ID | Decision |
|---|---|
| D81 | Tree = materialized path `teams.path text[]` (01 §Recommendation). Depth = `cardinality(path)`, CHECK 1..5. Subtree of T: `path @> ARRAY[T]`. Covered set of a user: teams whose `path && <user's team ids>`. |
| D82 | Every team-tree and team-membership mutation locks the org row `FOR NO KEY UPDATE` first (same lock member PATCH/DELETE use), then re-reads state. Event writes don't take it; the composite FK is the backstop (01 §Lock protocol). |
| D83 | Scope per org request: owner -> `{owner}`; staff in no team -> `{all}`; else `{covered: Set, led: Set}`. Computed in `onRequest` in the membership round trip; owners skip the team query. |
| D84 | Rule 8: an event (or order/ticket inside it) the caller can't see is 404 on every org route, before any 403. Buyers' own order/ticket routes and public routes ignore teams (rule 9). |
| D85 | Precedence on team routes: 404 (team of another org, unknown team, user not an org member, or target not in the team on DELETE) > 403 (no right to manage) > 400 (body, `team_cycle`, `team_too_deep`) > 409 (`already_member`, `team_not_empty`). `team_cycle` beats `team_too_deep`. PATCH/DELETE team routes are declared `org:member` and check ownership AFTER the team lookup (an `org:owner` hook would turn foreign teams into 403). |
| D86 | Lead add/remove: "that subtree" = the subtree of a team the caller LEADS that contains the target team (03 D-A1.7, 01 `leadRoots`). A lead may add `lead` or `member`. Adding a user with zero teams in that subtree, or removing a user's last team in the org, is 403 for leads (themselves included). Counted under the org lock. |
| D87 | Event `team_id` on create: owner or staff in no team: any team of the org or null; staff in teams: null or a team they cover; else 403. Unknown/foreign team: 404. |
| D88 | Event `team_id` change: owner always; lead of current AND new team (both non-null); anyone else who can see the event: 403. Resending the current value is a no-op (no permission needed). Leads can never set null (403). |
| D89 | Webhook ownership: `created_by` + `lead_scoped` stored at creation (`lead_scoped = creator is not an owner then`). Fan-out when the event fires: `NOT lead_scoped` (owner-created: everything, as the spec says) OR creator is an owner NOW OR creator currently leads the event's team. A lead removed from their teams keeps the webhook, which then receives nothing. Existing webhooks backfill `lead_scoped = false`. |
| D90 | Webhook routes and the ledger: new access kind `org:lead` (owner, or lead of at least one team) -> others 403 in the hook. Owners list/delete every webhook of the org; leads only their own (another user's webhook is 404, including its deliveries). |
| D91 | Refunds: order whose event the caller can't see -> 404; can see but not owner and not leading the event -> 403. Inside the transaction the event row is read `FOR SHARE` before the order lock and the lead check is re-done, so a concurrent team move can't bypass it. |
| D92 | Ledger for a lead: rows and `summary` both filtered to events they lead, one repeatable-read snapshot; cursor scope `ledger:<org>:<viewer>` so a cursor never crosses viewers. Owners keep today's query. |
| D93 | Lists (org events, org orders, attendees, CSV export, ledger) use one fragment: `(e.team_id IS NULL OR e.team_id = ANY(covered))`, `e.team_id = ANY(led)` for lead-only lists. Owner/all-scope run today's SQL unchanged. |
| D94 | `team_id` is returned on every event object, public routes included (the addendum says "returned on every event object"). Team list/detail objects: `{id, name, parent_team_id, created_at}`. Team member item: `{user, role}`; POST member returns `{team_id, user, role}`. |
| D95 | Team names: 1..200 code points, at least one non-space (reuse `name()`), not unique. PATCH team with neither field: 400. `parent_team_id: null` in PATCH moves to root (owner only, like creating a root). |
| D96 | Deleting a team with child teams or events (any status, cancelled included) is 409 `team_not_empty` (literal reading; README notes that a team holding a cancelled event can't be deleted). |

## File ownership (disjoint, so agents never collide)

| Owner | Files |
|---|---|
| builder (phase 1) | `migrations/009_teams.sql`, `src/lib/ids.ts`, `src/errors.ts`, `src/http/access.ts`, `src/teams/scope.ts`, `src/app.test.ts` (AccessDeps mock), `DECISIONS.md`, `docs/spec-checklist.md` |
| agent T1 (tests) | `tests/teams.test.ts`, `tests/conc/teams.test.ts`, `tests/teams-helpers.ts` |
| agent T2 (tests) | `tests/teams-visibility.test.ts`, `tests/teams-leads.test.ts`, `tests/conc/teams-visibility.test.ts` (imports `tests/teams-helpers.ts` read-only once T1 lands it; until then a local copy) |
| agent B1 (build) | `src/teams/routes.ts`, `src/teams/dto.ts`, `src/routes/index.ts` (one line) |
| builder (phase 3) | `src/events/routes.ts`, `src/events/dto.ts`, `src/attendees/routes.ts`, `src/covers/routes.ts`, `src/orders/routes.ts`, `src/orders/core.ts`, `src/events/cancel.ts`, `src/refunds/routes.ts`, `src/webhooks/routes.ts`, `scripts/check-invariants.sql` |

Rules for every agent: Sonnet, `run_in_background: true`; never `docker compose up/down/build/restart` or colima
(only the builder rebuilds, one build at a time); heavy commands alone through
`node /Users/zordhalo/.claude/gate/gated.mjs sh -c '<cmd>'`; never commit; edit only owned files; final message =
files, counts, assumptions.

## Phase 0: close in-flight work (builder)

1. Steps 5-7 gate: read `docs/reviews/step-05-07-*.md` when the agent finishes; fix only blockers now, log the rest.
2. Step 8: switch to the test stack, run `WEBHOOK_TEST_STACK=1 ORDER_HOLD_SECONDS=3` delivery, once and retry suites;
   fix, commit `feat(step8): ...`, push. Switch back to the main stack. Green commit = permission to start.

## Phase 1: foundation (builder, serial)

1. **Decisions + checklist.** Append D81 to D96 (table above). Append `ADD-1.*` rows to `docs/spec-checklist.md`
   from 03 §1 classification (C1..C46), flags `[C]`/`[S]`.
2. **Migration** `migrations/009_teams.sql`: copy 01 §Migration SQL verbatim, plus
   `UPDATE webhooks SET lead_scoped = false WHERE lead_scoped IS DISTINCT FROM false` (no-op today; documents D89).
3. **`src/lib/ids.ts`**: add prefix `tm`. **`src/errors.ts`**: add `team_too_deep`, `team_cycle` (400),
   `team_not_empty` (409); `already_member` already exists.
4. **Error mapping** in `src/app.ts` error handler (from 01 §Migration "Error mapping"): `23503` on `teams_parent_fk` /
   `events_team_fk` during a team DELETE -> 409 `team_not_empty` (map in the route, not globally); `events_team_fk` on an
   event write -> 404; `team_memberships_member_fk` -> 404; `teams_path_depth` (23514) -> 400 `team_too_deep`.
5. **`src/teams/scope.ts`** (02 §Scope design, 01 §Query catalogue "scope query"):
   ```ts
   export type Scope = { owner: true } | { owner: false; all: true } | { owner: false; all: false; covered: string[]; led: string[]; leadRoots: string[] };
   export const canSeeEvent = (s: Scope, teamId: string | null) => s.owner || s.all || teamId === null || s.covered.includes(teamId);
   export const leadsEvent  = (s: Scope, teamId: string | null) => s.owner || (teamId !== null && !s.all && s.led.includes(teamId));
   export const isLead      = (s: Scope) => s.owner || (!s.all && s.led.length > 0);
   export const visibleSql  = (sql, s, col = sql`e.team_id`) => s.owner || s.all ? sql`true` : sql`(${col} is null or ${col} = any(${s.covered}::text[]))`;
   export const ledSql      = (sql, s, col = sql`e.team_id`) => s.owner ? sql`true` : sql`${col} = any(${s.all ? [] : s.led}::text[])`;
   ```
   `leadsEvent` for staff in no team is false (they lead nothing). Scope query (one round trip, staff only): user's
   `(team_id, role)` rows, then covered = `select id from teams where org_id = $org and path && $myTeams`, led =
   same with lead teams, leadRoots = lead team ids. Use the SQL from 01 verbatim.
6. **`src/http/access.ts`**: after the membership check, set `req.scope` (owners skip the team query). Add access kind
   `org:lead` (`isLead(scope)` else 403). Keep `membership()` in `AccessDeps` and add `scope()`; update the hand-built
   mock in `src/app.test.ts:28`.
7. Typecheck, rebuild, full suite must stay green (no behaviour changes yet: nobody is in a team). Commit
   `feat(addendum-01): teams schema, scope, access kind` and push.

## Phase 2: tests first (agents T1, T2, launched at the start of phase 1)

Both port rows from 03 §4 (ADD-1.1..223, trim bundled duplicates to about 120 total), named `"ADD-1.x ..."`, fresh
tenant per test, bursts <= 100. They may run tests against the live stack but must not chase failures.
- **T1**: team CRUD + constraints (depth 5 ok / 6 `team_too_deep`, `team_cycle`, `team_not_empty` for child and for
  event), team membership management (owner anywhere; lead in subtree; lead first/last-team 403; `already_member`;
  remove absent 404; non-org-member 404), org member removal cascades, precedence rows, `[C]` rows (cycle race: A under B
  || B under A -> exactly one 200; depth race; delete vs child create; delete vs event create; two leads removing the
  same user's last two teams -> one 204 one 403). Files: `tests/teams.test.ts`, `tests/conc/teams.test.ts`,
  `tests/teams-helpers.ts` (createTeam, addTeamMember, setup builders like `orgWithTree()` returning owner, staff
  `music`, lead `toronto`, etc.).
- **T2**: event `team_id` create/patch matrix (D87, D88); rule 8 on EVERY event-scoped org route (detail, patch,
  publish, cancel, ticket-type create/patch, org orders list, order detail by member, pay/cancel by member 404 vs 403,
  refund, check-in, attendees, CSV import + export, cover PUT): visible 200, invisible 404, sideways/upward 404 (rule
  7); list filtering (events, orders, attendees, CSV, ledger); rule 3 (staff in no team sees all; leaving the last
  team restores all); rule 9 (buyer and public unaffected); leads: refunds (lead of event 201, covering non-lead 403),
  ledger rows + summary for led events only, webhooks (lead creates/lists/deletes own only; other lead's 404; owner
  sees all; delivery filtered by lead-of-event at fire time, using the outbox rows in `webhook_deliveries` via psql so
  it runs on the main stack; lead removed from team keeps webhook, receives nothing). Files:
  `tests/teams-visibility.test.ts`, `tests/teams-leads.test.ts`, `tests/conc/teams-visibility.test.ts` (event move
  vs refund by the old lead; promote/demote while listing).

## Phase 3: build

**Agent B1: team routes** (`src/teams/routes.ts`, `src/teams/dto.ts`), read 01 §Query catalogue + §Lock protocol,
03 D-A1.x, D81-D96. Every mutation: `withTx`, lock org row `FOR NO KEY UPDATE`, re-read, check, write.
- `POST /teams`: `org:member`; no parent -> owner only (403); parent: 404 if not in org, else owner or lead of parent's
  subtree (`leadsEvent(scope, parent)` semantics on the team: `scope.led.includes(parent)`); depth = parent path + 1 <= 5
  else `team_too_deep`; insert with `path = parent.path || id` (id generated app-side with `newId('tm')`).
- `GET /teams`: any member, paginated oldest first (`seq`), all teams of the org (the addendum doesn't filter it).
- `PATCH /teams/:id`: `org:member`, 404 then owner-only 403, then body 400 (neither field -> 400), then cycle
  (`newParent.path @> ARRAY[id]` or self) -> `team_cycle`, then depth (`len(newParent.path) + subtreeHeight <= 5`)
  -> `team_too_deep`, then one UPDATE that rewrites the subtree paths (01 §Moves SQL).
- `DELETE /teams/:id`: 404, owner 403, then delete; FK violation -> 409 `team_not_empty`.
- `GET /teams/:id/members`: any member, 404 for foreign team, paginated `{user, role}`.
- `POST /teams/:id/members`: 404 team, 404 user not an org member, then permission (owner; or lead whose lead root
  contains the team AND the user already has a team in that lead root subtree, D86) -> 403, then body 400 (role), then
  409 `already_member`. Returns 201 `{team_id, user, role}`.
- `DELETE /teams/:id/members/:userId`: 404 team, 404 not in team, then permission (owner; or lead of a root containing
  the team AND it is not the user's last team in the org) -> 403, then delete 204.
- Register in `src/routes/index.ts` (one line).

**Builder: visibility, leads, emit** (in this order, each followed by the T2 tests that cover it):
1. Merge `loadEvent` (events) and `orgEvent` (attendees/covers) into one exported `orgEvent(sql, req)` in
   `src/events/load.ts`: `select ... where id and org_id`, then `if (!canSeeEvent(req.scope, ev.team_id)) throw notFound()`.
   Covers 11 handlers. `eventDto` gains `team_id`.
2. Event create/PATCH `team_id` (D87, D88): lenient pre-read so 404 (team) beats 400 (body), `requireTeamOfOrg()`.
3. Lists: org events, org orders (`join events e`), attendees, CSV export: add `and ${visibleSql(sql, req.scope)}`.
4. `orderAccess` (orders/routes.ts): buyer first; member must `canSeeEvent` (404) before the pay/cancel 403.
5. Refunds (D91), ledger (D92) with `org:lead`, webhooks routes (D89, D90) with `created_by`, `lead_scoped`.
6. `emit(tx, orgId, type, data, eventId)` and `emitMany(..., eventId)`: subscriber CTE from 04 §emit() SQL using
   `teams.path` (`exists (select 1 from team_memberships tm join teams t on ... where tm.user_id = w.created_by and
   tm.role = 'lead' and ev_team.path @> array[tm.team_id])`). Update all 8 call sites (04 §Call-site table): pay,
   free order, free promotion, waitlist.promoted, refund, cancel bulk refunds, event.cancelled, check-in.
7. `scripts/check-invariants.sql`: add I14 (team path consistent with parent: `path[n-1] = parent_team_id`, depth <= 5),
   I15 (no team_membership without an org membership), I16 (event team in same org).

## Phase 4: integrate and verify (builder)

`npm run typecheck`; rebuild; `npm test` (whole suite, including every earlier step: the addendum must not break
public or buyer behaviour); `npm run test:conc`; `npm run test:slow` on the test stack; `npm run invariants` (no
rows except legacy I1/I2 fixtures); `npm run seed` then `npm run load -- --route events-list`, `ledger`, `attendees`,
`org-orders` as owner AND as a team member (add a `--token` flag if needed): p95 < 500 ms; fresh boot
`docker compose down -v && docker compose up -d --build`, health < 60 s. Commit `feat(addendum-01): teams` with tests,
decisions and checklist together; push.

## Phase 5: review gate (background, Sonnet, one agent running all personas in sequence like the step 4 gate)

Personas in order: Grader (drafts tests from `docs/addenda/01-teams.md` alone before reading src), Spec Lawyer,
Adversary (cross-org team ids, IDOR on team members, mass assignment of `path`/`org_id`/`lead_scoped`/`created_by`,
privilege escalation: lead adding themselves to a parent team, lead creating a root, staff moving an event into a team they
lead to gain refunds), Chaos Engineer (races from 01 §Race analysis a..j, exactly-once webhooks with lead scoping, invariants
after a mixed storm), Load Breaker (filtered lists p95 as a team member on the seeded dataset). Use the "Gate filled
prompt" from `addenda.md` with the same HARD LIMITS as the step 4 gate (no compose up/down/build, at most one
`restart app`, bursts < 200, write only `docs/reviews/addendum-01-*.md`). Builder writes README "Teams" section, HARNESS
"Spec changes absorbed" row and the Implementation notes in `docs/addenda/01-teams.md` while it runs.

## Phase 6: fix and ship

Fix every blocker and major (each fix gets a test), log minors in `docs/review-log.md`, rerun the suite, push
`fix(addendum-01): ...`. Update `docs/STATUS.md`. Then resume step 9 (load on the seeded dataset now includes the team
filters) and step 10.

## Exit criteria

- [ ] All ADD-1 tests green; whole suite, conc and slow green; invariants clean.
- [ ] Rule 8 proven on every event-scoped org route (404 for an invisible event), lists filtered, buyers/public unchanged.
- [ ] Lead refunds, ledger (rows + summary) and webhooks (own only, fire-time filter, exactly once) proven.
- [ ] Cycle, depth, not-empty, already_member, first/last team rules proven, including races.
- [ ] p95 < 500 ms on filtered lists as a team member; fresh boot healthy < 60 s.
- [ ] Gate filed with zero open blockers/majors; DECISIONS D81-D96, checklist ADD-1 rows, README, HARNESS updated; pushed.

## Risks and fallbacks

- **Scope query on every org request**: owners and staff in no team skip it; if p95 moves, cache scope per request only
  (never across requests: membership changes must apply immediately).
- **Lead-subtree reading (D86) differs from the hidden test**: isolated in one function `canManageTeamMember()`; swapping
  the reading is a one-line change.
- **`fast-json-stringify` drops `team_id`**: we don't use response schemas, but grep for `schema: { response` before shipping.
- **emit() signature change breaks a call site silently**: make `eventId` a required parameter so `tsc` lists every caller.
- **Running out of time**: ship phases 1-3 for rules 1-4, 7, 8 and team CRUD first (largest scored surface), then
  leads (refunds, ledger, webhooks) in a follow-up commit; a later commit still counts.
