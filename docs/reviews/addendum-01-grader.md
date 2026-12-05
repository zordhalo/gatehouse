# Addendum A (Teams): Grader report (gate G1)

Tests: `docs/reviews/addendum-01-grader.test.ts`, 59 tests (G01 to G59), written from `docs/addenda/01-teams.md` and `docs/SPEC.md` only, before `src/` or `tests/` was read.
Run: `node --test docs/reviews/addendum-01-grader.test.ts` against http://localhost:8080. Result: **55 pass, 2 fail, 2 skipped (stack limitation), 0 ambiguous failures.**
Stack note: the live stack has `WEBHOOK_ALLOWED_HOSTS=""`, so `startReceiver()` URLs (host.docker.internal) are rejected with 400. G39 and G40 (receiver based delivery) are `skip`ped unless `WEBHOOK_TEST_STACK=1`. Their behaviour is covered live by G57, which inserts webhook rows with SQL and counts `webhook_deliveries` (nothing leaves the host).

## Results

| # | Test | Spec sentence | Result |
|---|---|---|---|
| G01 | owner creates root team, 201 `{team}` | POST teams, "Only org owners can create root teams" | pass |
| G02 | no token 401, outsider 404, staff 403 on create | "Staff without the right to manage a team get 403" | pass |
| G03 | precedence on create: 404 > 403 > 400 | SPEC precedence | pass (parsed JSON bodies only, see G59) |
| G04 | lead creates child under own/ancestor team; member, sibling lead, up-tree 403 | "The lead of a team, or of any of its ancestors, can create child teams" | pass |
| G05 | parent from other org / unknown -> 404 | "Teams of other orgs are 404" | pass |
| G06 | 5 levels ok, 6th `team_too_deep` | "Teams nest up to 5 levels deep" | pass |
| G07 | PATCH move beyond 5 -> `team_too_deep`, boundary move ok | "Creating or moving a team so that any team would be deeper" | pass |
| G08 | parent = self / descendant -> `team_cycle` | "Setting a parent that is the team itself or one of its descendants" | pass |
| G09 | PATCH rename / make root / both; owner only | PATCH row | pass |
| G10 | DELETE: child or event -> 409 `team_not_empty`, empty 204, non-owner 403 | "Deleting a team with child teams or events returns 409" | pass |
| G11 | list: any member, fields, oldest first, pagination 400s | GET teams row + pagination contract | pass |
| G12 | other org's team via my org path -> 404 on all 4 routes | "Teams of other orgs are 404" | pass |
| G13 | owner adds member, `{team_id,user,role}`, no secrets | POST members row | pass |
| G14 | non org member joins -> 404 | Rule 1 | pass |
| G15 | bad role / missing user_id 400; precedence | error table | pass (owner path; lead path is G58) |
| G16 | already in team any role -> 409 `already_member` | "whatever the role" | pass |
| G17 | several teams, one role each; remove non-member 404 | membership bullets | pass |
| G18 | lead adds only users already in the subtree; first team owner-only | "a lead can only add users who are already in a team of that subtree" | pass |
| G19 | lead removal: ok if another team remains, 403 last team incl. self | "Only an org owner can ... remove a user from their last team ... leads removing themselves too" | pass |
| G20 | members, teamless staff, outsiders cannot manage | "Staff without the right to manage a team get 403" | pass |
| G21 | org member removal removes all team memberships | "Removing a user from the org removes them from all its teams" | pass |
| G22 | deleting a team removes memberships, sole-member staff sees all again | "Deleting a team removes its memberships" + rule 3 | pass |
| G23 | `team_id` default null, set on create/update, on every event object incl. public | "returned on every event object" | pass |
| G24 | team_id other org / unknown 404, wrong type 400 | "`team_id` must be a team of the same org, otherwise 404" | pass |
| G25 | create: staff in team limited to covered/no team; teamless any | "On create, staff in teams can set ..." | pass |
| G26 | change team_id matrix (owner, lead both, lead one side, lead->null, member, teamless) | "Changing an existing event's team_id needs one of these" | pass |
| G27 | hidden event + team move: 404 beats 403 | rule 8 + precedence | pass |
| G28 | lists filtered; leaving last team restores everything | rules 3, 4, 8 | pass |
| G29 | Toronto>Music: no flow up or sideways; Toronto sees Music | rule 7 | pass |
| G30 | 11 event-scoped routes 404 `not_found` for hidden event | rule 8 | pass |
| G31 | order detail 404, org order list filtered, own order unaffected, pay/cancel 403 vs 404 | rules 8, 9 | pass |
| G32 | team staff buys/pays/sees own order for hidden event; public routes | rule 9 | pass |
| G33 | owner in a team still sees everything | rule 2 | pass |
| G34 | attendees/CSV for covered and team-less events | rule 8 | pass |
| G35 | lead refunds: led ok; covered-not-led 403; team-less 403; hidden 404; member 403 | Rule 5 + Leads | pass |
| G36 | lead ledger: only led entries, summary same set, page-independent; others 403 | "A lead can view the ledger ..." | pass |
| G37 | lead of event-less team: empty ledger, zero summary | same | pass |
| G38 | lead webhooks CRUD private to the lead; non-leads 403 | "the lead only sees and deletes their own webhooks" | pass (public IP URL used) |
| G39 | receiver based delivery filtering | "only receives events for events the lead leads" | skipped (live stack, see above) |
| G40 | ex-lead keeps hook, receives nothing; `event.cancelled` | "A lead whose team membership is removed keeps their webhooks" | skipped (live stack) |
| G41 | lead of ancestor leads descendant events | "leads an event if its team is in the subtree" | pass |
| G42 | lead of child does not lead parent event (hidden, 404) | rule 7 | pass |
| G43 | delete blocked until event moved out | `team_not_empty` | pass |
| G44 | 2 leads race to add same user: one 201, one 409 | `already_member` | pass |
| G45 | race removing last team two ways: exactly one succeeds | "only an org owner can ... last team" | pass |
| G46 | limit=1 paging across interleaved hidden rows, forged owner cursor | pagination under rule 8 | pass |
| G47 | org orders and lead ledger page cleanly under the filter | rule 8 | pass |
| G48 | promote staff-in-team to owner restores full access | rule 2 | pass |
| G49 | staff cancel covered 403, hidden 404 | rule 8, Permissions | pass |
| G50 | check-in with a hidden event's code on a covered event 404 | SPEC check-in + rule 8 | pass |
| G51 | A under B vs B under A: one 200, one 400 `team_cycle` (5 rounds) | cycle | pass |
| G52 | concurrent child creation / move never exceeds depth 5 | depth | pass |
| G53 | create event in team vs delete team: never both succeed (8 rounds) | `team_not_empty` | pass |
| G54 | 10 concurrent adds of one user: 1x 201, 9x 409 | `already_member` | pass |
| G55 | owner removes first team vs lead adds second team: no stranded first-team bypass | first/last team rule | pass |
| G56 | PATCH edge cases: empty body 400, duplicate names, unicode, 10k name | spec silent, D95 | pass |
| G57 | delivery filtering at fire time via SQL: lead hook gets led events only, moved event follows, ex-lead hook gets nothing, owner hook all | "when the event fires", "keeps their webhooks" | pass |
| G58 | lead POST member with missing user_id -> 400 | error table, never 500 | **FAIL** |
| G59 | staff / lead-without-right + unparseable body on team routes -> 403 | precedence 403 > 400 | **FAIL** |

## Failures

### G58 BLOCKER (implementation bug): lead adds a team member without `user_id` -> 500
- Request: `POST /api/orgs/{org}/teams/{childTeamId}/members` as a lead of the parent team, body `{"role":"member"}` or `{}`.
- Expected: 400 `validation_error`. Actual: `500 {"error":{"code":"internal_error"}}`; app log: `errCode":"UNDEFINED_VALUE"` (postgres.js rejects an `undefined` parameter).
- Cause: `src/teams/routes.ts:152` binds `${uid as string}` for the lead-only "already in the subtree" query before `user_id` is validated (validation comes at line 154 onward). Owners are fine (they skip that query).
- Fix: validate `uid` (string, non-empty) and `role` before the lead check query, or guard `ok` with `typeof uid === 'string'`. Add an ADD-1.61 variant for a lead caller.

### G59 MAJOR (implementation bug, narrow): 400 before 403 on unparseable bodies in team routes
- Request: staff (no team) or lead-without-right sends `{bad` (content-type json) or a JSON array to `POST /teams`, `PATCH /teams/{id}`, `POST /teams/{id}/members`: gets 400 `validation_error`; spec precedence says 403.
- Events, ticket types, check-in and refunds do not have this problem (they 404/403 first), so the team handlers are the odd ones out.
- Cause: `bodyObject(req.body)` runs first in `src/teams/routes.ts:42`, `:75`, `:138`, before the permission checks at `:46`, `:78`, `:141`.
- Fix: do the ownership/lead check first, parse the body after (for root create a non-owner with a bad body has no valid parent, so 403 is correct).
- Severity: major, not blocker, because every precedence probe with a parseable JSON object (the form hidden tests use) passes (G03, G15, G20).

## Defensible readings (no action unless the author disagrees)
- Lead rights over "that subtree" are read as the subtree of a team the caller leads (D86). G18 passes under that reading; the stricter reading (subtree of the target team) would give 403 for a user who sits only in the lead's team above the target. Proposed: keep, it is the natural reading of "any team in their subtree ... a team of that subtree".
- Resending an event's current `team_id` is a 200 no-op for anyone who can see the event (D88).
- `PATCH` team with `{}` is 400 (D95). G56 asserts it.
- A team holding a cancelled event cannot be deleted (D96, README limitation). Literal reading of the spec.
- Lead with a non-string / empty `user_id` gets 403 (target is not in the lead's subtree) rather than 400; consistent with 403 > 400 once G58 is fixed.

## Proposed additions to `tests/`
Not already covered: G58 (lead + missing user_id) and G59 (403 before unparseable body) into `tests/teams.test.ts` as `ADD-1.61b` and `ADD-1.73b`; G57 into `tests/teams-leads.test.ts` as a stack independent delivery check (it does not need WEBHOOK_ALLOWED_HOSTS); G51/G52/G55 as additional races in `tests/conc/teams.test.ts` if not already equivalent (ADD-1.198, 1.200b, 1.209 look equivalent).
