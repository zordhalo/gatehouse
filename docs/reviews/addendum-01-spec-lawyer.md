# Addendum A (Teams): Spec Lawyer report (gate G1)

Scope: `docs/addenda/01-teams.md` read sentence by sentence against `src/teams/*`, `src/events/{load,routes}.ts`, `src/orders/{routes,core}.ts`, `src/refunds/routes.ts`, `src/webhooks/routes.ts`, `src/attendees/routes.ts`, `src/covers/routes.ts`, `src/orgs/routes.ts`, `src/http/access.ts`, `migrations/009_teams.sql`, DECISIONS D81 to D96, and the live stack. Test citations use the existing suite's own ids (`ADD-1.n` in the tests follow the research matrix, not the checklist row numbers, see M-doc below).
Verified live: 59 grader tests (`docs/reviews/addendum-01-grader.test.ts`, 55 pass), plus throwaway probes for malformed bodies, hidden-event + bad body, and delivery rows by SQL.

## Findings (severity table: blocker / major / minor / note)

| ID | Sev | What | Repro | file:line | Fix |
|---|---|---|---|---|---|
| S1 | **blocker** | Lead adds a team member with missing `user_id` -> **500** (`UNDEFINED_VALUE`) instead of 400 | `POST /api/orgs/$ORG/teams/$CHILD/members` with a lead's token (lead of parent), body `{"role":"member"}` or `{}`; log shows `errCode":"UNDEFINED_VALUE"`. Grader test G58. Owner gets the correct 400. | `src/teams/routes.ts:152` (`${uid as string}` bound before validation at `:154`) | Validate `uid` and `role` before the lead-only query, or skip that query unless `typeof uid === 'string'` |
| S2 | **major** | 400 beats 403 on unparseable / non-object bodies in team routes (staff, lead-without-right) | as staff (no team): `curl -X PATCH $B/orgs/$ORG/teams/$T -H "authorization: Bearer $STAFF" -H 'content-type: application/json' -d '{bad'` -> 400 `validation_error` (expected 403). Same for `POST /teams` (`:42`), `POST /teams/{id}/members` (`:138`), lead-without-right on other tree. Grader test G59. Events/ticket types/check-in/refund do not have this (hidden event + `{bad` is 404, covered-not-led refund + `{bad` is 403). | `src/teams/routes.ts:42`, `:75`, `:138` (`bodyObject` before the checks at `:46`, `:78`, `:141`) | Run the owner/lead check first, parse the body after. Downgraded from blocker: every precedence probe with a parseable JSON object passes |
| S3 | minor | Teamless staff sends `team_id: 42` on event PATCH -> 400, strict precedence says 403 (staff can never change a team) | `PATCH /orgs/$ORG/events/$E` as teamless staff `{"team_id":42}` -> 400; `{"team_id":null}` -> 403; `{"team_id":"unknown"}` -> 404 | `src/events/load.ts:19` (`orgTeam` throws 400 before the move-right check at `src/events/routes.ts:82`) | Check `mayMove` for non-owners with no led teams first, or accept (404 > 400 for unknown ids is already the choice) |
| S4 | minor | Lead with non-string / empty `user_id` gets 403 instead of 400 | lead `POST .../members {"user_id":5,"role":"member"}` -> 403 | `src/teams/routes.ts:152` (empty `ok`) | Falls out of the S1 fix |
| S5 | minor | Test gap: ADD-1.61 ("bad role or user_id is 400") only runs as owner; no lead-caller body validation test (this is why S1 shipped). Webhook delivery tests (`tests/teams-leads.test.ts:233` to `:292`) need the test stack and are skipped on the live stack | `grep -n "lead" tests/teams.test.ts:394` | `tests/teams.test.ts:394` | Add lead variants; G57 (SQL based) runs on any stack |
| S6 | minor | Checklist drift: all 46 `ADD-1.n` rows in `docs/spec-checklist.md` are `[ ]`, yet ~134 `ADD-1.*` tests exist and pass; test ids use the research matrix (ADD-1.1 to 1.222, e.g. `ADD-1.3` is mass assignment, row 1.3 is PATCH) so "tick only when a test named ADD-1.x proves it" cannot be verified mechanically | `grep -c '^- \[ \] ADD-1\.' docs/spec-checklist.md` = 46, `[x]` = 0 | `docs/spec-checklist.md:347-392` | Add a row to test map (row id -> test names) and tick; rows with no obviously matching test: 1.7 (member DELETE 204 happy path is `tests/teams.test.ts:512`), 1.9, 1.11, 1.13, 1.14, 1.16, 1.22, 1.24, 1.26, 1.27, 1.32, 1.33, 1.39 to 1.41, 1.43 are all proven, just under other ids |
| S7 | note | Ex-lead's own webhooks become unmanageable for them (`org:lead` -> 403 on list/delete/deliveries) until they lead again; only an owner can delete them. Spec says only "keeps their webhooks, which receive nothing until they lead events again" | demote: `DELETE /teams/$T/members/$LEAD` as owner, then lead `GET /orgs/$ORG/webhooks` -> 403 | `src/http/access.ts:70`, D90 | Defensible, add one sentence to D90 |
| S8 | note | An owner-created webhook keeps receiving everything after that owner is demoted to staff or put in a team (`lead_scoped` is fixed at creation) | `src/orders/core.ts:48` (`not w.lead_scoped`); literal reading of "Webhooks created by an org owner receive everything" | `src/orders/core.ts:48`, D89 | Defensible, document the persistence in D89 or re-derive from the creator's current role |
| S9 | note | A team that holds a cancelled event can never be deleted (edit of a cancelled event is 409, so `team_id` cannot be cleared) | README line 282, D96 | `src/events/routes.ts:98` + `src/teams/routes.ts:113` | Literal reading, keep; hidden suite unlikely to hit it |
| S10 | note | Event PATCH and refund authorise against the scope loaded at request start (re-checks inside the tx use `req.scope`, not a fresh read), so a lead removed in the few ms while their request is in flight still succeeds. Linearisable as "request ordered before the removal" | `src/events/routes.ts:91-92`, `src/refunds/routes.ts:56` | same | None needed; D83 text says "re-read under the lock" only for team mutations |
| S11 | note | Ledger rows for a lead follow the event's *current* team (history moves with a moved event) | test `tests/teams-leads.test.ts:137` documents it | `src/refunds/routes.ts:109-115` | Keep |

No other blockers or majors found: no rule is missing, no old (owner-only) behaviour is left on the refund, ledger and webhook routes, and no org-scoped route reads an event without `orgEvent()` / `orderAccess()` / the refund lookup (grep below).

## Sentence by sentence

| # | Addendum text (short) | Code | Test | Verdict |
|---|---|---|---|---|
| R1 | 7 new team endpoints, statuses, bodies | `src/teams/routes.ts:41,66,73,105,124,135,166` | `tests/teams.test.ts:20,150,200,291,468,356,512` | ok |
| R2 | `GET teams` items have `id`,`name`,`parent_team_id`; paginated; any member | `:66-72`, `src/teams/dto.ts` | `tests/teams.test.ts:150,166,183` | ok (extra `created_at` is fine) |
| R3 | `GET members` = `{user, role}`, any member | `:124-133` | `tests/teams.test.ts:468,490` | ok |
| R4 | `POST members` -> `201 {team_id,user,role}` | `:135-164` | `tests/teams.test.ts:356` | ok for owners, **wrong** for lead + missing user_id (S1) |
| R5 | Events: optional `team_id`, settable on create/update, on every event object, null = no team | `src/events/routes.ts:42-53,77-108`, `src/events/dto.ts:6` | `tests/teams-visibility.test.ts:27,56` | ok (public and webhook DTO included) |
| R6 | Defs: subtree, covers, leads; nobody leads a team-less event | `src/teams/scope.ts:18-33`, `migrations/009_teams.sql` (path, GIN) | `tests/teams-visibility.test.ts:300`, `tests/teams-leads.test.ts:31` | ok |
| R7 | Rule 1: join needs org membership, else 404 | `src/teams/routes.ts:140,149` | `tests/teams.test.ts:375` | ok |
| R8 | Rule 2: owners full access, may be in teams | `src/http/access.ts:65` (OWNER_SCOPE) | `tests/teams.test.ts:576`, `tests/teams-visibility.test.ts:317` | ok |
| R9 | Rule 3: staff in no team keep access to every event | `scope.ts:30` (`all: n === 0`) | `tests/teams-visibility.test.ts:317,338` | ok |
| R10 | Rule 4 and 6: staff/member in teams see and manage only covered events | `src/events/load.ts:11-14`, `visibleSql` in lists | `tests/teams-visibility.test.ts:300,361` | ok |
| R11 | Rule 5: lead can refund, view ledger, manage webhooks, only for led events | `src/refunds/routes.ts:33,56,98-117`, `src/webhooks/routes.ts:21-60`, `src/orders/core.ts:46-53` | `tests/teams-leads.test.ts:19,73,172,233` | ok |
| R12 | Rule 7: no access up or sideways | `scope.ts:30-31` (`path && ids`) | `tests/teams-visibility.test.ts:300` | ok |
| R13 | Rule 8: hidden event is 404 (not 403) on every route that takes an event or something inside it | `orgEvent()` (attendees `:51,70,84,101`, covers `:21`, events `:38`), `orderAccess()` (`src/orders/routes.ts:87-98`), refund lookup (`:29-33`) | `tests/teams-visibility.test.ts:175,278,294,392` | ok. Grep: every `from events` / `join events` outside `src/teams` is either public (published only), a locked re-read after `orgEvent`, or has `visibleSql`/`led`; no raw `org_id = ${req.org` event read bypasses the loader |
| R14 | Rule 8: event, attendee, order lists, ledger, CSV filtered the same way | `events/routes.ts:59-64`, `orders/routes.ts:174-179`, ledger `refunds/routes.ts:98-117`, attendees/CSV via `orgEvent` | `tests/teams-visibility.test.ts:361,378,406` | ok. Cursors are not viewer-scoped for events/orders but the filter is in the SQL, so an owner cursor cannot widen a staff view (grader G46) |
| R15 | Rule 9: public routes and buyers' own orders unaffected | `orderAccess` buyer branch first (`orders/routes.ts:93`); public routes never read scope | `tests/teams-visibility.test.ts:436,460` | ok |
| R16 | Owners create root teams; leads create children under their team or any ancestor-led team | `teams/routes.ts:41-64` (lines `:46`, `:55`) | `tests/teams.test.ts:78,84,92` | ok |
| R17 | Owners add/remove anywhere; lead in their subtree; lead adds only users already in that subtree | `:135-164`, `:166-189` (`roots`, `path && roots`) | `tests/teams.test.ts:412,418,429` | ok (reading D86) |
| R18 | First team / last team owner-only, 403 for leads incl. self | `:154-157`(add), `:180-183` (`n <= 1`) | `tests/teams.test.ts:418,530,539`; race `tests/conc/teams.test.ts:146,183` | ok |
| R19 | Several teams, one role each; existing member 409 `already_member` whatever the role; not in team on remove 404 | PK `(team_id,user_id)`, `on conflict do nothing` (`:161`), `inTeam` (`:177`) | `tests/teams.test.ts:385,403,560`; `tests/conc/teams.test.ts:199` | ok |
| R20 | Org removal removes all team memberships | `migrations/009_teams.sql` FK `team_memberships_member_fk ... ON DELETE CASCADE` | `tests/teams.test.ts:596`; `tests/conc/teams.test.ts:225` | ok |
| R21 | Team delete removes memberships | FK `team_memberships_team_fk ... CASCADE` | `tests/teams.test.ts:291`, `tests/teams-visibility.test.ts:338` | ok |
| R22 | Leaving last team -> rule 3 applies again | `scope.ts:30` | `tests/teams.test.ts:512`, `tests/teams-visibility.test.ts:326` | ok |
| R23 | Staff without manage right 403; other-org teams 404 | `teamParam` (404) before `forbidden()` (D85) | `tests/teams.test.ts:335,437,633` | ok |
| R24 | Event `team_id` of same org else 404 | `src/events/load.ts:17-24` | `tests/teams-visibility.test.ts:70` | ok |
| R25 | Create: staff in teams -> none or covered; staff in no team -> any team | `events/routes.ts:44-45` | `tests/teams-visibility.test.ts:84,93` | ok |
| R26 | Change `team_id`: owner, or lead of current AND new; leads cannot null; others 403 if visible | `events/routes.ts:80-82,92` | `tests/teams-visibility.test.ts:121,136,146,161,167` | ok (resend of current = no-op, D88) |
| R27 | Lead refunds via existing route | `refunds/routes.ts:26-33,56` | `tests/teams-leads.test.ts:19` | ok |
| R28 | Lead ledger filtered; summary same set | `refunds/routes.ts:98-117` (one RR snapshot) | `tests/teams-leads.test.ts:73,99,150` | ok |
| R29 | Lead webhooks create/list/delete, own only; owner's receive everything | `webhooks/routes.ts:21-60` (`created_by`, `mine()`) | `tests/teams-leads.test.ts:172,195` | ok |
| R30 | Lead hook delivered only for events the lead leads "when the event fires" | `orders/core.ts:46-53` `subscribers()` inside the business tx, all 7 `emit`/`emitMany` call sites pass the event id (`attendees:58`, `refunds:88`, `orders/routes:123`, `core:113,152`, `cancel:51,55`) | `tests/teams-leads.test.ts:233,262` (test stack); grader G57 on the live stack: counts 3/1/1, move follows new team, ex-lead gets nothing, promote-to-owner gets all | ok |
| R31 | Removed lead keeps webhooks, receive nothing | same SQL, row stays | `tests/teams-leads.test.ts:274`; G57 | ok (see S7) |
| R32 | Depth 5, `team_too_deep` on create and move (whole subtree) | `routes.ts:55-58,89-92`; CHECK `teams_path_depth` | `tests/teams.test.ts:135,266`; `tests/conc/teams.test.ts:48,68` | ok |
| R33 | `team_cycle` for self/descendant | `routes.ts:87` | `tests/teams.test.ts:259,276`; race `tests/conc/teams.test.ts:18` | ok |
| R34 | Delete with children or events -> 409 `team_not_empty` | `routes.ts:113-120` + FK backstop `:121-123` | `tests/teams.test.ts:302,310`; races `tests/conc/teams.test.ts:85,99,113` | ok |
| R35 | Error codes 400 `team_too_deep`,`team_cycle`; 409 `team_not_empty`,`already_member` spelled exactly | `routes.ts:15,55,87,92,161` | `tests/teams.test.ts:276` | ok (envelope shape checked by `expectError` in every grader assertion) |

## Precedence matrix (live)

| Probe | Observed | Expected | OK |
|---|---|---|---|
| no token POST/PATCH/DELETE teams or members (valid, bad JSON, 2 MB) | 401 `unauthenticated` | 401 | yes |
| outsider POST teams, bad JSON / 2 MB / text/plain | 404 `not_found` | 404 | yes |
| outsider vs other org's team id | 404 | 404 | yes |
| staff (no team) POST root team, body `{}` | 403 | 403 | yes |
| staff POST root team, malformed JSON / 2 MB / text/plain | 400 / 413 / 400 | 403 | **no (S2)** |
| staff PATCH team, malformed JSON | 400 | 403 | **no (S2)** |
| lead PATCH team, malformed JSON | 400 | 403 | **no (S2)** |
| staff / lead (other tree) POST member, malformed JSON | 400 | 403 | **no (S2)** |
| owner POST team `{}` / `name` number / `parent_team_id` number | 400 | 400 | yes |
| unknown parent + staff | 404 (before 403) | 404 | yes |
| lead POST member, unknown (well-formed) user | 404 | 404 | yes |
| lead POST member, `{"role":"member"}` | **500** | 400 | **no (S1)** |
| owner POST member, bad role + already member | 400 | 400 | yes |
| lead PATCH team (valid body) | 403 | 403 | yes |
| lead DELETE non-empty team | 403 (before 409) | 403 | yes |
| staff in team A PATCH / POST tt / check-in / refund of hidden event, malformed JSON | 404 | 404 | yes |
| staff in team, refund covered-not-led event, malformed JSON | 403 | 403 | yes |
| staff in team, hidden event + team move | 404 (before 403) | 404 | yes |
| teamless staff PATCH event `team_id:42` | 400 | 403 | no (S3, minor) |
| teamless staff PATCH event `team_id:null` / bad title + null | 403 | 403 | yes |
| lead ledger, member/staff ledger | 200 / 403 | 200 / 403 | yes |

## Missing DECISIONS entries
- Ex-lead can no longer list or delete their own webhooks (403 via `org:lead`); only an owner can (S7).
- Owner-created webhooks keep receiving everything after the creator is demoted or placed in teams (S8).
- Lead role changes: there is no role-change route, so changing a sole-team member's role needs an owner (remove last team is owner-only); implied by the spec but unrecorded.
- Order of 400 `validation_error` vs 403 for a lead with a bad `user_id` (S4).

## Checklist drift
- All 46 `ADD-1.n` rows are unticked although the behaviours are proven (S6). Unticked rows that are proven: all of them (ids differ between the checklist and the tests; map needed).
- `[C]` rows with a real mechanism confirmed: 1.3 (org row `FOR NO KEY UPDATE` then re-read, `routes.ts:80-83`), 1.4 (lock plus FK backstop), 1.6/1.7 (lock plus PK), 1.26 (counted under lock `:179-183`), 1.29/1.30 (ON DELETE CASCADE), 1.39 (`subscribers()` in the business tx with `FOR KEY SHARE`), 1.42 to 1.44 (lock + `CHECK` depth + FK).
