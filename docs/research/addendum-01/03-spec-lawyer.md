# Addendum 01 (Teams): spec-lawyer research

Source text: `docs/addenda/01-teams.md` (received 12:59 ET, read twice). Base: `docs/SPEC.md`. Decisions: `DECISIONS.md` D1..D80. Procedure: `docs/plan/addenda.md`.
Flags: **[C]** concurrency, **[S]** security. Precedence is the base rule: 401 > 404 > 403 > 400 > 409.

Implementation hazards found while reading the code (not spec text, but they decide test outcomes):
- `src/http/access.ts` runs `org:owner` as an `onRequest` hook, so a staff caller gets 403 **before** any resource lookup. The addendum says "Teams of other orgs are 404" and 404 beats 403, so `PATCH/DELETE /teams/{id}` must be `org:member` routes with the owner check after the team lookup. Otherwise staff on a foreign or unknown team get 403 instead of 404.
- `emit()` (D63/D77) writes one delivery per *subscribed* webhook. It must now also filter per webhook by creator scope. Fix it once in `emit()`, not at the 5+ call sites.
- Ledger summary (D66) is an org-wide aggregate. A lead needs the same aggregate restricted to led events, read in the same snapshot as the page.
- Every event-scoped handler needs one shared "can this user see this event" check. That includes `GET /orders/{id}`, `pay` and `cancel` (they take an order, which sits inside an event). Grep every route that loads an event or an order.

---

## 1. Classification

Kinds: NEW route, CHANGED rule, NEW error code, CLARIFICATION. Behaviour added to existing routes counts as CHANGED.

| # | Sentence or rule | Kind | Flags |
|---|---|---|---|
| C1 | `POST /orgs/{orgId}/teams`, body `name`, optional `parent_team_id`, `201 {team}` | NEW route | S |
| C2 | `GET /orgs/{orgId}/teams`, any org member, paginated, items `id`, `name`, `parent_team_id` | NEW route | S |
| C3 | `PATCH /orgs/{orgId}/teams/{teamId}`, org owner, `name`/`parent_team_id` either or both, `200 {team}` | NEW route | C S |
| C4 | `DELETE /orgs/{orgId}/teams/{teamId}`, org owner, `204` | NEW route | C |
| C5 | `GET .../teams/{teamId}/members`, any org member, paginated `{user, role}` | NEW route | S |
| C6 | `POST .../teams/{teamId}/members`, `user_id`, `role` (`lead`/`member`), `201 {team_id, user, role}` | NEW route | C S |
| C7 | `DELETE .../teams/{teamId}/members/{userId}`, `204` | NEW route | C S |
| C8 | Events gain optional `team_id`, settable on create and update, returned on every event object; null = no team | CHANGED rule (event schema, create/PATCH, every DTO incl. public and webhook) | S |
| C9 | Definition: subtree = team + descendants | CLARIFICATION | |
| C10 | Definition: user **covers** an event if it has no team, or its team is in the subtree of a team the user belongs to | CLARIFICATION (core predicate) | S |
| C11 | Definition: user **leads** an event if its team is in the subtree of a team where they are `lead`; nobody leads a no-team event | CLARIFICATION (core predicate) | S |
| C12 | Rule 1: must already be an org member to join a team, otherwise 404 | CHANGED rule (404 on missing org membership) | S |
| C13 | Rule 2: owners keep full access; owners may belong to teams, nothing changes | CLARIFICATION | S |
| C14 | Rule 3: staff in no team keep current access to every event | CLARIFICATION | S |
| C15 | Rule 4: staff in at least one team can only see and manage events they cover | CHANGED rule (events, ticket types, orders, attendees, ...) | S |
| C16 | Rule 5: a lead can additionally refund, view ledger, manage webhooks, only for events they lead | CHANGED rule (3 owner-only permissions) | S |
| C17 | Rule 6: a `member` has staff access limited by rule 4 | CLARIFICATION | |
| C18 | Rule 7: access never flows up or sideways | CLARIFICATION | S |
| C19 | Rule 8: invisible events are 404 (not 403) on every route that takes an event or something inside it | CHANGED rule (404 over 403, incl. owner-only routes for staff) | S |
| C20 | Rule 8: event lists, attendee lists, order lists, ledger, CSV exports filtered by the same rule | CHANGED rule (list filtering) | S |
| C21 | Rule 9: public routes and buyers' own orders/tickets unaffected | CLARIFICATION | S |
| C22 | Only org owners create root teams; a lead of a team or any ancestor creates child teams under it | NEW rule (403 matrix) | S |
| C23 | Owners add/remove team members anywhere | NEW rule | |
| C24 | Lead adds/removes members and leads in any team in their subtree | NEW rule | S |
| C25 | Lead can only add users who are already in a team of that subtree | NEW rule | S |
| C26 | Only an owner can add a user to their first team or remove them from their last; a lead gets 403, also removing themselves | NEW rule | C S |
| C27 | User in several teams, one role each; adding an existing member -> 409 `already_member`, whatever the role | NEW rule (error reuse) | C |
| C28 | Removing a user who isn't in the team -> 404 | NEW rule | |
| C29 | Removing a user from the org removes them from all teams | CHANGED rule (org member DELETE) | C |
| C30 | Deleting a team removes its memberships | NEW rule | C S |
| C31 | Leaving the last team -> rule 3 applies again (intended); org removal doesn't count | CLARIFICATION | S |
| C32 | Staff without the right to manage a team -> 403; teams of other orgs -> 404 | NEW rule | S |
| C33 | Event `team_id` must be a team of the same org, otherwise 404 | NEW rule | S |
| C34 | On create: staff in teams: no team or any team whose events they would cover; staff in no team: any team of the org | NEW rule | S |
| C35 | Changing `team_id` needs owner, or leading the current AND new team; leads can't move to no team; others 403 if they can see the event | NEW rule | S |
| C36 | Lead can refund orders for events they lead via the existing refund route | CHANGED rule | S |
| C37 | Lead can view the ledger; only entries for events they lead; `summary` covers the same entries | CHANGED rule (summary no longer "whole org") | S |
| C38 | Lead can create, list, delete webhooks via existing routes; own only | CHANGED rule | S |
| C39 | A lead's webhook only receives events for events the lead leads **when the event fires** | CHANGED rule (`emit()`) | C S |
| C40 | Owner-created webhooks receive everything, as before | CLARIFICATION | |
| C41 | A lead whose membership is removed keeps their webhooks, which receive nothing until they lead events again | CLARIFICATION | S |
| C42 | Root team = level 1; max 5 levels; creating/moving so any team is deeper -> 400 `team_too_deep` | NEW error code | C |
| C43 | Parent that is the team itself or a descendant -> 400 `team_cycle` | NEW error code | C |
| C44 | Deleting a team with child teams or events -> 409 `team_not_empty` | NEW error code | C |
| C45 | Code table: 400 `team_too_deep`, `team_cycle`; 409 `team_not_empty`, `already_member` | NEW error codes (3 new, 1 reused) | |
| C46 | "everything in the original spec still applies unless this addendum changes it" | CLARIFICATION (meta) | |

---

## 2. Contradictions with the base spec and DECISIONS

| # | Existing | Addendum | Resolution |
|---|---|---|---|
| X1 | SPEC permissions: refunds and ledger Owner only; `POST .../refunds` Who = Owner | Leads refund led events and view the ledger | Addendum wins (rule 5). Mark checklist RF/LG rows "changed by ADD-1". D64 order now: unknown or uncovered order 404, then owner-or-lead-of-event else 403. |
| X2 | SPEC: manage webhooks Owner; all four webhook routes Who = Owner | Leads create/list/delete own, "existing webhook routes" | Addendum wins. Deliveries route not named: A12 (allow for own). |
| X3 | SPEC: staff view org events (drafts too) and orders: Yes | Staff in a team: only covered events | Addendum wins; owners and no-team staff unchanged. |
| X4 | SPEC: "A member forbidden from an action in their own org gets 403" | Invisible event is 404 for staff on every event route, owner-only ones included (cancel) | Rule 8 is the specific exception: staff on an uncovered event + cancel/refund -> 404, not 403. |
| X5 | SPEC: "Owners and staff can see orders ... so paying or cancelling one that isn't theirs is a 403" | Rule 8: orders of invisible events are 404 | Restricted staff paying/cancelling someone else's order: uncovered event -> 404, covered event -> 403, own order always works (rule 9). Easy to miss: `pay`, `cancel`, `GET /orders/{id}` need the visibility predicate. |
| X6 | SPEC: ledger `summary` "always covers the whole org, whatever page" | Lead's summary covers only the entries the lead sees | Addendum wins for leads; owners keep the org-wide summary; still independent of page. |
| X7 | D66: summary read in the same snapshot as the page | filtered | Keep the snapshot, add the lead filter to both queries. |
| X8 | SPEC: public routes "unaffected" | `team_id` "returned on every event object" | Include `team_id` on public list/detail and webhook `data.event` (literal). Opaque id, no leak. |
| X9 | SPEC `already_member` = org membership | reused for team membership | Same code; role never changes on conflict (A19). |
| X10 | D49: member mutations serialise on the org row, last-owner recount | Org removal now also deletes team memberships | Cascade in the same transaction, under the same org lock; a `last_owner` 409 rolls the cascade back. |
| X11 | D63/D77: one delivery per subscribed webhook | per-webhook scope filter | Change `emit()`, filter at emit time (A13). |
| X12 | Rule 8: "ledger ... filtered by the same rule" (cover) | Leads: "only entries for events they lead" | Leads are a subset of covers; the stricter lead rule governs. Staff who are not leads still get 403 on the ledger. |
| X13 | Rule 8: "CSV exports" filtered | Only per-event CSV routes exist | Satisfied by per-event 404; there is no org-wide CSV. |
| X14 | SPEC: any edit of a cancelled event -> 409 `event_cancelled` | `team_not_empty` counts events with no status exception | A team holding a cancelled event can never be deleted (the owner's PATCH `team_id` on it is a 409). Literal reading, document in README limitations (A24). |
| X15 | Rule 3: no-team staff see everything | Deleting a team or removing a last membership widens that staff member's access | Spec says intended; owner-only action. Test it, it is the most surprising rule. |
| X16 | SPEC members list readable by any member | team list/members readable by any org member incl. restricted staff | Team structure is not an event; not filtered by coverage (rule 7 is about events). |
| X17 | `access.ts`: `org:owner` hook gives 403 before any resource 404 | 404 > 403 and "Teams of other orgs are 404" | New team routes use `org:member` plus in-handler checks (hazard above). |
| X18 | SPEC: cancel events = Owner | leads not granted cancel | Lead cancelling a led event -> 403, uncovered -> 404. |
| X19 | D10: unknown fields ignored | `depth`, `org_id`, `id` could be sent on team bodies | Ignored (mass assignment). `team_id` on events is a known field, wrong type -> 400. |
| X20 | SPEC org roles `owner`/`staff` | team roles `lead`/`member` | Separate namespaces; team `role:"owner"` -> 400 `validation_error`. |
| X21 | Rule 8 lists "attendee lists" | attendees exist per event only | Per-event 404, no org-wide attendee list. |

No locked decision in `docs/research/00-build-plan.md` is contradicted. Its lock order (idempotency row -> event -> order -> ticket types -> rest) is extended in D-A1.20.

---

## 3. Ambiguities, safest reading, proposed DECISIONS

Order of checks on every new route: 401 -> org membership 404 -> resource lookups 404 (team, parent, user, event, order) -> permission 403 -> body validation 400 (shape first, then `team_cycle`, then `team_too_deep`) -> state 409.

### A1. Does an owner count as "lead" for webhook scoping?
Safest: scope is decided from the **creator's current role at fire time**. Creator currently org owner -> receives everything (rule 2, "created by an org owner ... everything"). Creator staff -> only events the creator currently leads. A demoted owner's old webhooks narrow at once, a lead promoted to owner widens, and nothing ever leaks beyond current authority.
**D-A1.1** Webhook scope is derived in `emit()` from the creator's current membership: owner = all, staff = led events only, not a member = none. Rejected: scope frozen at creation (stale authority).

### A2. Staff in teams creates an event with no `team_id`
Allowed ("no team"); omitted = null. The event is then covered by every staff member, so the creator still sees it. Staff in teams may also name any team in the subtree of a team they belong to (member or lead). A team they do not cover -> 403 `forbidden` (the team is visible through the team list, so no 404). Team of another org or unknown -> 404 first.
**D-A1.2** Omitted, `null` -> no team, allowed for every role that can create events. Uncovered team -> 403. Rejected: 404 for an uncovered team.

### A3. Events with `team_id` NULL
Covered by everyone, led by nobody. Restricted staff can view, edit, publish, check in and import for them. Only an owner can set a team on a null-team event (nobody leads the current team); staff and leads get 403.
**D-A1.3** Null-team events are covered by all staff and led by none; only owners change their `team_id`.

### A4. PATCH/DELETE team by a lead
The table says org owner only. Lead -> 403 (team is visible). A lead can only create child teams and manage members.
**D-A1.4** PATCH/DELETE team: owner only; lead and staff 403; non-member and foreign team 404, resolved after the team lookup.

### A5. Can a lead add the `lead` role?
Yes: "add and remove members and leads in any team in their subtree". No role-change route exists, so changing a role means remove (not-last-team rule applies) then add. POST on an existing member is always 409 and never touches the stored role.
**D-A1.5** Leads add `lead` or `member`. A conflicting POST never alters the role.

### A6. Lead removing themselves from their last team
403: "last team" applies to every target including the caller. A plain member removing themselves is 403 too (members have no management right). Self-removal from a team in the lead's subtree that is not their last is allowed.
**D-A1.6** "Last team" = exactly one team membership for that user in the org, counted under the org lock.

### A7. Lead adds a user who is only in a team outside the subtree
403, as is a user in no team. Reading used: "that subtree" refers back to "their subtree". Authority roots = teams where the caller is lead that are the target team or one of its ancestors; the user must be in at least one team inside the subtree of one of those roots.
Example: lead of Toronto adds a user who is only in Toronto>Sports to Toronto>Music -> allowed. User only in Montreal -> 403. User in no team -> 403. User only in an *ancestor* of the lead's team -> 403. The narrower alternative (user must be in the target team's own subtree) would reject the Toronto>Sports case; the literal sentence does not.
**D-A1.7** Add precondition: user is in a team inside the subtree of a team the caller leads that is the target team or an ancestor of it. Rejected: target team's own subtree only.

### A8. Error precedence across 404/403/400/409
Fixed order: 404 (org, team, parent team, user not an org member, user not in team on DELETE) -> 403 (no right to manage, lead precondition, last-team) -> 400 (shape, then `team_cycle`, then `team_too_deep`) -> 409 (`already_member`, `team_not_empty`). "Removing someone not in the team -> 404" is a 404, so it comes before the 403 checks. `team_cycle` beats `team_too_deep` when both hold (a cycle has no depth).
**D-A1.8** Precedence as above.

### A9. Org member removal vs last-owner and last-team
Org removal skips the last-team rule (spec: "doesn't count") and deletes the user's team memberships in the same transaction under the org lock (D49). Last owner -> 409 `last_owner`, cascade rolled back, memberships intact. Role changes (PATCH member) never touch team rows: demoting an owner who is in teams makes them restricted, promoting makes them unrestricted. A removed user re-added as staff has no teams (unrestricted, rule 3).
**D-A1.9** Cascade inside the org-member transaction; role changes leave team rows alone.

### A10. Event PATCH `team_id` by staff in no team, not owner, not lead
403: they can see the event but hold neither the owner role nor lead rights. Same for plain members. Invisible event -> 404 first. Sending the **current** value (or null on a null-team event) is a no-op and needs no extra right.
**D-A1.10** `team_id` equal to current = no-op. A real change needs owner, or lead of both the current and the new team.

### A11. Lead moves an event between two teams they lead
Allowed: parent to child, child to sibling under a led ancestor, two unrelated led teams. To null: 403. To an unled team: 403. From an unled team (even if the new one is led): 403. Check order in PATCH: event visibility 404, `team_id` foreign/unknown 404, team-change right 403, body 400, `event_cancelled` 409. A `team_id` change on a cancelled event is 409 after the 403 check.
**D-A1.11** As above.

### A12. Ledger, deliveries and webhooks for leads
- Lead ledger: entries whose order's event is **currently** led by the caller; summary on the same set; empty set -> 200 with zero summary. Entries move with the event when it is re-teamed. Plain staff and no-team staff -> 403 (as before).
- Deliveries route: owner for any webhook; a lead for their **own**; another lead's or an owner's webhook -> 404 for a lead; non-lead staff 403.
- Owner list/delete: every webhook in the org, leads' included. Lead list: own only. Lead delete: own, otherwise 404.
- Ex-lead (membership removed): webhook routes 403 (power comes from being a lead now); the owner still sees the webhook; it is inert until they lead again. Webhooks of an org-removed user are kept and inert.
- Non-lead staff (member, or in no team) cannot create webhooks: 403 before body validation.
**D-A1.12** As above. Risk: an ex-lead listing their own webhooks gets 403, not their list.

### A13. Owner vs lead webhooks at emit time
`emit()` decides recipients inside the transaction of the state change: owner-scope creators always; lead-scope creators if they currently lead the event's team. The decision is final for that event: already-enqueued rows are retried even if the lead is removed afterwards; events firing after the removal produce nothing. Applies to `event.cancelled` and the per-order `order.refunded` cascade, `waitlist.promoted`, `ticket.checked_in`, `order.paid` (incl. free).
**D-A1.13** Filter at emit time only; no re-check at delivery time.

### A14. `GET /teams` pagination order
Oldest first (creation order, hidden `seq`), default 50, max 100, standard cursor errors (D4, scope = org). Not tree order. Team members: membership creation order.
**D-A1.14** Lists ordered by creation.

### A15. Team name rules
String of 1..200 code points (D28 rule reused). Non-string -> 400. Duplicate names allowed anywhere (no error code exists for it). Team object is exactly `{id, name, parent_team_id}`.
**D-A1.15** As above.

### A16. PATCH team bodies
No usable field (`{}`, only unknown fields) -> 400 `validation_error`. Both fields together are accepted. `parent_team_id: null` moves to root. Same parent as now -> 200 no-op. Invalid `name` plus a cycle -> `validation_error` (shape first).
**D-A1.16** As above.

### A17. Depth arithmetic
Depth of a team = number of ancestors + 1. `levels(S)` = number of levels in the subtree of S (a leaf is 1). A create or move is valid iff `depth(newParent) + levels(S) <= 5` (create: `levels = 1`). Checked under the org lock so concurrent moves and creates cannot jointly exceed the cap.
**D-A1.17** As above.

### A18. Delete team
`team_not_empty` counts child teams and events of **any** status. Memberships are deleted silently. Events cannot reference a deleted team (FK RESTRICT as backstop, mapped to 409 `team_not_empty`).
**D-A1.18** Events of any status block deletion.

### A19. `already_member` role
Same user, same team, any role -> 409; the existing role is unchanged.

### A20. `user_id` shape and existence
Missing or non-string -> 400. A string that is not an org member (unknown id, user of another org, malformed) -> 404 (rule 1), with an identical body so nothing is enumerable.
**D-A1.19** Non-member `user_id` is always 404 `not_found`.

### A21. Visibility of teams to restricted staff
Staff outside a team's coverage can still list teams and members (any org member). Not an event.

### A22. Concurrency design (one lock, one rule)
All team-structure and team-membership writes (create/patch/delete team, add/remove member, org-member removal) take `SELECT ... FROM orgs WHERE id=$1 FOR UPDATE` first (the D49 lock) and derive every check inside that transaction. Event create/PATCH with a `team_id` takes the team row `FOR SHARE` (or relies on the FK) so team deletion races are safe. Lock order extended: idempotency -> org -> teams (id asc) -> event -> order -> ticket types. Event routes never take the org lock while holding an event lock.
**D-A1.20** The org-row lock serialises team mutations; events share-lock their team.

### A23. Where teams touch the hot read paths
Owners (and staff in no team) short-circuit: no recursive CTE for coverage. Restricted staff and leads pay the CTE. Protects the p95 budget on the measured routes.

### A24. Known limitations to document
A team with a cancelled event can't be deleted (X14). An ex-lead gets 403 on webhook routes (A12).

---

## 4. Black-box test matrix

Personas and fixture (Org A unless stated; every row reuses them):
- Teams: `T` (Toronto, root), `TM` (T>Music), `TMJ` (T>Music>Jazz), `TS` (T>Sports), `M` (Montreal, root). Depth chain `Q1>Q2>Q3>Q4>Q5` (roots by owner). Org B: owner `OB`, team `TB`.
- Users: `OW`, `OW2` owners; `S0` staff in no team; `LT` lead of T; `LTM` lead of TM; `LTS` lead of TS; `LM` lead of M; `LMX` lead of TM and member of T; `MTM` member of TM only; `MTS` member of TS only; `MX2` member of TM and TS; `X` not in org A; `Bu` buyer.
- Events (published, one ticket type each, one paid order of 1 ticket by `Bu`): `E_T` 1000c, `E_TM` 2000, `E_TMJ` 4000, `E_TS` 8000, `E_M` 16000, `E_0` (no team) 32000. `MTM` covers `E_TM, E_TMJ, E_0`. `LT` leads `E_T, E_TM, E_TMJ, E_TS`, covers (does not lead) `E_0`.
- "Expect" = status + error code. "invis" = not covered, "cover" = covered.

| ID | Flag | Actor | Request | Expect | Spec quote |
|---|---|---|---|---|---|
| **Team CRUD and constraints** | | | | | |
| ADD-1.1 | | OW | POST /teams `{name:"Toronto"}` | 201 `{team:{id,name,parent_team_id:null}}`, exactly those 3 keys | "Only org owners can create root teams" |
| ADD-1.2 | | OW | POST /teams `{name, parent_team_id:T}` | 201, `parent_team_id=T` | "`201 {team}`" |
| ADD-1.3 | S | OW | POST /teams child body adds `depth:1, org_id:<B>, id:"x", created_at` | 201, extras ignored, real parent and org kept | D10 mass assignment |
| ADD-1.4 | | none | POST /teams | 401 `unauthenticated` | precedence |
| ADD-1.5 | | X, bad body | POST /teams | 404 `not_found` | "A non-member gets 404" |
| ADD-1.6 | | S0 | POST /teams root | 403 `forbidden` | "Only org owners can create root teams" |
| ADD-1.7 | | S0 | POST /teams child of T | 403 `forbidden` | "lead of a team, or of any of its ancestors" |
| ADD-1.8 | | MTM | POST /teams child of TM | 403 `forbidden` | members cannot manage |
| ADD-1.9 | S | LT | POST /teams without parent | 403 `forbidden` | root teams owners only |
| ADD-1.10 | | LT | POST /teams parent=T | 201 | "The lead of a team ... can create child teams" |
| ADD-1.11 | | LT | POST /teams parent=TMJ (grandchild of T) | 201 | "or of any of its ancestors" |
| ADD-1.12 | S | LTM | POST /teams parent=T (ancestor) | 403 `forbidden` | "Access never flows up" |
| ADD-1.13 | S | LTM | POST /teams parent=TS (sibling) | 403 `forbidden` | "or sideways" |
| ADD-1.14 | S | LT | POST /teams parent=M (other root) | 403 `forbidden` | subtree only |
| ADD-1.15 | S | OW | POST /teams parent=TB (org B team) | 404 `not_found` | "Teams of other orgs are 404" |
| ADD-1.16 | | OW | POST /teams parent=unknown id | 404 `not_found` | same |
| ADD-1.17 | | OW | POST /teams name `""`, 201 chars, number, missing | 400 `validation_error` each | "Any 400 ... `validation_error`" |
| ADD-1.18 | | OW | POST /teams name of 1 and of 200 code points (200 emoji) | 201 each | D28 boundary |
| ADD-1.19 | | OW | POST /teams `parent_team_id: 123` and `""` | 400 `validation_error` | wrong type |
| ADD-1.20 | | OW | POST /teams twice, same name, same parent | 201 and 201 | no duplicate code exists |
| ADD-1.21 | | OW | create chain down to level 5 (`Q5`) | 201 at every level | "Teams nest up to 5 levels deep" |
| ADD-1.22 | C | OW | POST /teams parent=Q5 | 400 `team_too_deep` | "deeper returns 400 `team_too_deep`" |
| ADD-1.23 | | S0 | POST /teams invalid body, parent=T | 403 `forbidden` (not 400) | 403 before 400 |
| ADD-1.24 | | LT | POST /teams `{name:""}` parent=TB | 404 (not 400) | 404 before 400 |
| ADD-1.25 | | OW, S0, MTM, LT | GET /teams | 200 `{items,next_cursor}`, each `id,name,parent_team_id`; all org A teams, none of org B | "Any org member" |
| ADD-1.26 | | X | GET /teams | 404 `not_found` | non-member |
| ADD-1.27 | | none | GET /teams | 401 | precedence |
| ADD-1.28 | | OW | create 55 teams, GET default, follow cursor | 50 items oldest first, then the rest; last `next_cursor:null` | pagination contract |
| ADD-1.29 | | OW | GET /teams `?limit=0`, `?limit=abc`, `?cursor=forged`, `?limit=500` | 400, 400, 400, 200 capped at 100 | pagination |
| ADD-1.30 | | OW | GET /teams/{id} (no such route) | 404 `not_found` envelope | route table |
| ADD-1.31 | | OW | PATCH team `{name:"New"}` | 200 `{team}` renamed | "`200 {team}`" |
| ADD-1.32 | | OW | PATCH team `{parent_team_id:M}` | 200 parent changed | "either, or both" |
| ADD-1.33 | | OW | PATCH team `{name, parent_team_id}` | 200 both applied | "either, or both" |
| ADD-1.34 | | OW | PATCH TM `{parent_team_id:null}` | 200 root | A16 |
| ADD-1.35 | | OW | PATCH team `{}` and `{foo:1}` | 400 `validation_error` | A16 |
| ADD-1.36 | | OW | PATCH team same parent | 200 no-op | A16 |
| ADD-1.37 | S | LT, MTM, S0 | PATCH team TM | 403 `forbidden` each | "Org owner" |
| ADD-1.38 | S | X | PATCH team | 404 | non-member |
| ADD-1.39 | S | S0 | PATCH unknown team id | 404 (not 403) | 404 before 403 |
| ADD-1.40 | S | OW | PATCH `TB` via org A path | 404 | "Teams of other orgs are 404" |
| ADD-1.41 | S | OW | PATCH `{parent_team_id: TB}` | 404 | same-org rule |
| ADD-1.42 | | OW | PATCH T `{parent_team_id:T}` | 400 `team_cycle` | "the team itself" |
| ADD-1.43 | C | OW | PATCH T `{parent_team_id:TM}` and `TMJ` | 400 `team_cycle` each | "one of its descendants" |
| ADD-1.44 | | OW | PATCH TM (2 levels) under `Q4`, then under `Q3` | 400 `team_too_deep`; 200 (depth exactly 5) | "moving a team so that any team would be deeper" |
| ADD-1.45 | | OW | PATCH with a cycle and a depth violation at once | 400 `team_cycle` | D-A1.8 |
| ADD-1.46 | | OW | PATCH `{name:"", parent_team_id:<self>}` | 400 `validation_error` | shape first |
| ADD-1.47 | | S0 | PATCH invalid body | 403 (not 400) | 403 before 400 |
| ADD-1.48 | | OW, MTM, MTS | PATCH TM under TS; then GET `E_TM`, `E_TMJ` | MTM 404, MTS 200 | "permissions inherit down the tree" |
| ADD-1.49 | | OW | DELETE leaf empty team | 204; gone from list; its member routes 404 | "Deleting a team removes its memberships" |
| ADD-1.50 | C | OW | DELETE team with a child team | 409 `team_not_empty` | "child teams" |
| ADD-1.51 | C | OW | DELETE team holding a draft, a published, a cancelled event | 409 `team_not_empty` each | "or events" |
| ADD-1.52 | | OW | DELETE after child deleted and events moved away | 204 | same |
| ADD-1.53 | S | LT, MTM, S0 | DELETE team | 403 `forbidden` | "Org owner" |
| ADD-1.54 | S | X; S0 with foreign id | DELETE team | 404; 404 | cross-org, 404 before 403 |
| ADD-1.55 | S | OW | DELETE the only team of `MTM`; then GET every event as `MTM` | 204; `MTM` sees all (rule 3) | "rule 3 applies again" |
| **Team membership management** | | | | | |
| ADD-1.56 | | OW | POST members `{user_id:MTM, role:"member"}` | 201 `{team_id,user,role}`; `user` has no hash or token | "`201 {team_id, user, role}`" |
| ADD-1.57 | | OW | POST members role `lead` | 201 role `lead` | "`lead` or `member`" |
| ADD-1.58 | S | OW | POST members user_id of an org B user; unknown id | 404 `not_found`, identical bodies | rule 1 |
| ADD-1.59 | | OW | POST members same user twice | 201 then 409 `already_member` | "whatever the role" |
| ADD-1.60 | | OW | POST members existing member with other role | 409 `already_member`; GET shows old role | A19 |
| ADD-1.61 | | OW | POST members role `owner`, `admin`, missing, number; `user_id` missing, number | 400 `validation_error` each | role enum |
| ADD-1.62 | | OW | one user into 3 teams with different roles | 201 x3; each team lists own role | "several teams, with one role in each" |
| ADD-1.63 | | LT | add user in `TS` only to `TM` | 201 | "already in a team of that subtree" |
| ADD-1.64 | S | LT | add `S0` (no team) to `TM` | 403 `forbidden` | "add a user to their first team" |
| ADD-1.65 | S | LT | add `LM` (only in M) to `TM` | 403 `forbidden` | "outside the subtree" |
| ADD-1.66 | S | LTM | add a user only in `T` (ancestor) to `TMJ` | 403 `forbidden` | A7 |
| ADD-1.67 | S | LT | add a user in the subtree to `M` | 403 `forbidden` | "in any team in their subtree" |
| ADD-1.68 | | LT | add `MTS` as `lead` of `TM` | 201 role `lead` | "members and leads" |
| ADD-1.69 | | LT | add self to `TS` as member | 201 | lead already in subtree, no escalation |
| ADD-1.70 | S | MTM, S0 | POST members | 403 `forbidden` | "Staff without the right ... 403" |
| ADD-1.71 | S | LTM | POST members into `T` (ancestor) | 403 `forbidden` | "never flows up" |
| ADD-1.72 | S | LT | POST members into `TB` via org A path | 404 | cross-org |
| ADD-1.73 | | S0 | POST members with non-member `user_id` | 404 (not 403) | 404 before 403 |
| ADD-1.74 | | S0 | POST members with bad role | 403 (not 400) | 403 before 400 |
| ADD-1.75 | | LT | POST members bad role, user already member | 400 (not 409) | 400 before 409 |
| ADD-1.76 | | S0 | POST members existing member | 403 (not 409) | 403 before 409 |
| ADD-1.77 | S | OW | POST members body adds `team_id:TB, org_id:B` | path team wins, extras ignored | mass assignment |
| ADD-1.78 | | MTM, S0, OW | GET members of `TS` | 200 `{items:[{user,role}],next_cursor}` | "Any org member" |
| ADD-1.79 | | X | GET members | 404 | non-member |
| ADD-1.80 | S | OW | GET members of `TB` via org A path | 404 | cross-org |
| ADD-1.81 | | OW | 55 members, default list, bad `limit`/`cursor` | oldest first, 50 then rest, 400s | pagination |
| ADD-1.82 | | OW | DELETE member from a non-last team | 204; absent from list | "`204`" |
| ADD-1.83 | S | OW | DELETE member from their last team; GET all events as that user | 204; user now sees all events | "Only an org owner can ..." |
| ADD-1.84 | | LT | DELETE member (in 2 teams) from `TM` | 204 | lead in subtree |
| ADD-1.85 | S | LT | DELETE a user from their last team | 403 `forbidden` | "remove a user from their last team" |
| ADD-1.86 | S | LT (only in T) | DELETE self from `T` | 403 `forbidden` | "applies to leads removing themselves too" |
| ADD-1.87 | | LT (also member of `TS`) | DELETE self from `TS` | 204 | not last team |
| ADD-1.88 | S | MTM | DELETE self from `TM` (last) and from a second team | 403 both | members have no management right |
| ADD-1.89 | S | LT | DELETE user from `M` | 403 | subtree only |
| ADD-1.90 | | OW | DELETE: org member not in the team; non-member; team of org B | 404; 404; 404 | "Removing someone who isn't in it returns 404" |
| ADD-1.91 | | S0 | DELETE user who is not in the team | 404 (not 403) | 404 before 403 |
| ADD-1.92 | S | OW, LT | OW removes LT from T; LT immediately POSTs a refund and a webhook | 403 for both (no cached authority) | rule 5 |
| ADD-1.93 | | OW (also member of `TS`) | GET all events | all 6, 200 | "Owners keep full access" |
| **Events: `team_id` on create and PATCH** | | | | | |
| ADD-1.94 | | OW | POST event without `team_id` | 201 `team_id:null` | "A null `team_id` means no team" |
| ADD-1.95 | | any | event create, list, detail, PATCH, publish, cancel, public list, public detail | `team_id` key present in each event object | "returned on every event object" |
| ADD-1.96 | | OW | POST event `team_id:TM`; `null` | 201 with `TM`; 201 null | "settable on create" |
| ADD-1.97 | S | OW | POST event `team_id:TB`; unknown | 404 `not_found` | "team of the same org, otherwise 404" |
| ADD-1.98 | | OW | POST event `team_id:123`, `[]` | 400 `validation_error` | known field type |
| ADD-1.99 | | S0 | POST event with team `T`, `M` | 201 each | "Staff in no team can set any team" |
| ADD-1.100 | | MTM | POST event team `TM`, `TMJ`, null, omitted | 201 each | "no team or any team whose events they would cover" |
| ADD-1.101 | S | MTM | POST event team `T`, `TS`, `M` | 403 `forbidden` | rule 7 |
| ADD-1.102 | | MTM, MTS, S0 | `MTM` creates a no-team event, then others GET it | 200 for all | null-team covered by all |
| ADD-1.103 | | MTM | POST event team `T` with invalid body | 403 (not 400) | 403 before 400 |
| ADD-1.104 | | MTM | POST event team `TB` | 404 (not 403) | 404 before 403 |
| ADD-1.105 | | OW | PATCH event team `TM` -> `TS`; -> null; null -> `T` | 200 each | "the org owner role" |
| ADD-1.106 | | LT | PATCH `E_TM` -> `TS`; `E_TMJ` -> `TM` | 200 each | "leading the event's current team and the new team" |
| ADD-1.107 | S | LTM | PATCH `E_TM` -> `TS` (leads current, not new) | 403 `forbidden` | "and the new team" |
| ADD-1.108 | S | LMX | PATCH `E_T` -> `TM` (leads new, not current) | 403 `forbidden` | must lead current |
| ADD-1.109 | S | LT | PATCH `E_TM` -> null | 403 `forbidden` | "Leads can't move an event to no team" |
| ADD-1.110 | S | MTM, S0 | PATCH `E_TM` -> `TMJ`; `E_0` -> `TM` | 403 `forbidden` | "Anyone else gets 403" |
| ADD-1.111 | S | LT | PATCH `E_0` -> `T` | 403 `forbidden` | nobody leads a null-team event |
| ADD-1.112 | S | MTM | PATCH `E_TS` (invis) `{team_id:TM}` | 404 (not 403) | "if they can see the event" |
| ADD-1.113 | S | OW | PATCH event `team_id:TB`; unknown | 404, event unchanged | same org |
| ADD-1.114 | | MTM | PATCH `E_TM` `{team_id:TM}` (same value) | 200 | D-A1.10 |
| ADD-1.115 | | MTM | PATCH `E_TM` `{title:"x"}` | 200, `team_id` unchanged | "changes only the fields sent" |
| ADD-1.116 | | MTM | PATCH `E_TM` `{team_id:TMJ, starts_at_local:"bad"}` | 403 (not 400) | 403 before 400 |
| ADD-1.117 | | OW | PATCH cancelled event `{team_id:TS}` | 409 `event_cancelled` | base rule |
| ADD-1.118 | | MTM | PATCH cancelled event `{team_id:TS}` | 403 (before 409) | precedence |
| ADD-1.119 | | OW, MTM, MTS | OW moves `E_TM` to `TS` | MTM next request 404; MTS 200 | coverage follows the team at once |
| **Rule 8: visibility on every event-scoped route (actor MTM unless stated)** | | | | | |
| ADD-1.120 | S | MTM | GET `/events/{id}` for `E_T, E_TS, E_M`; for `E_TM, E_TMJ, E_0` | 404 `not_found`; 200 `{event,ticket_types}` | "404 for them, not 403" |
| ADD-1.121 | S | MTM | GET invisible event vs random event id | identical status and body | secrecy |
| ADD-1.122 | | MTM | PATCH event: invis / cover | 404 / 200 | rule 8 |
| ADD-1.123 | | MTM | publish: invis / cover | 404 / 200 | rule 8 |
| ADD-1.124 | | MTM, OW | cancel: invis (MTM) / cover (MTM) / cover (OW) | 404 / 403 / 200 | owner-only route, 404 before 403 |
| ADD-1.125 | | MTM | ticket-types POST and PATCH: invis / cover | 404 / 201, 200 | "something inside it" |
| ADD-1.126 | | MTM | check-in with valid code: invis / cover | 404 / 200 | rule 8 |
| ADD-1.127 | S | MTM | check-in on covered path with a code of an invisible event | 404 | D71 plus rule 8 |
| ADD-1.128 | | MTM | attendees GET and `?q=`: invis / cover | 404 / 200 | "attendee lists" |
| ADD-1.129 | | MTM | attendees/import: invis / cover | 404 (file never read) / 200 | "CSV" |
| ADD-1.130 | | MTM | attendees.csv: invis / cover | 404 / 200 | "CSV exports" |
| ADD-1.131 | | MTM | cover PUT: invis / cover | 404 / 200 | "covers" |
| ADD-1.132 | | MTM | invis event with invalid body or oversized upload | 404 (not 400 or 413) | 404 first |
| ADD-1.133 | | MTM | `GET /orders/{o}`: order of invis event; of cover event; own order on invis event | 404; 200; 200 | rule 8, rule 9 |
| ADD-1.134 | | MTM | `POST /orders/{o}/pay` and `/cancel` on someone else's order: invis event / cover event | 404 / 403 `forbidden` | base 403 vs rule 8 (X5) |
| ADD-1.135 | | MTM | refund on order: invis / cover (not led) | 404 / 403 | rules 5 and 8 |
| ADD-1.136 | | LT | GET `E_T, E_TM, E_TMJ, E_TS, E_0`; `E_M` | 200 x5; 404 | subtree inherits down |
| ADD-1.137 | | MX2 | GET `E_TM, E_TS`; `E_T` | 200, 200; 404 | union of teams |
| ADD-1.138 | | S0 | GET all 6 events; GET ledger | 200 x6; 403 | rule 3 |
| ADD-1.139 | | Bu (also staff MTM) | buys a ticket for invis `E_M` publicly | 201; own order 200; pay and cancel own OK; in `/me/orders`, `/me/tickets` | rule 9 |
| ADD-1.140 | | MTM | public `GET /events`, `/events/{id}`, `/events/{id}/cover`, order create, waitlist on invis-team events | unchanged (200/201) | rule 9 |
| **List filtering** | | | | | |
| ADD-1.141 | | MTM, OW, S0 | GET `/orgs/A/events` | MTM: `E_TM, E_TMJ, E_0`; OW and S0: all 6 | "Event lists ... filtered" |
| ADD-1.142 | | MTM | events list `limit=1`, follow cursors | each visible event once, no empty page, last `next_cursor:null` | pagination under a filter |
| ADD-1.143 | | MTM | GET `/orgs/A/orders` | orders for `E_TM, E_TMJ, E_0` only | "order lists" |
| ADD-1.144 | | OW, S0 | GET `/orgs/A/orders` | all 6 | no change |
| ADD-1.145 | S | MTM | replay OW's cursor on events and orders lists | 400 or a page strictly inside coverage, never an uncovered row | cursor scope |
| ADD-1.146 | | LTM | GET `/orgs/A/orders` | orders for covered events (`TM`, `TMJ`, no team), not led-only | rule 4 |
| **Leads: refunds** | | | | | |
| ADD-1.147 | | LT | POST refunds order of `E_TMJ` | 201 `{refund,order}`; refund ledger row; `order.refunded` webhook | "A lead can refund orders for events they lead" |
| ADD-1.148 | | LTM | POST refunds orders of `E_TM`, `E_TMJ` | 201 each | subtree |
| ADD-1.149 | S | LTM | POST refunds orders of `E_T`, `E_TS`, `E_M` | 404 | uncovered |
| ADD-1.150 | S | LT | POST refunds order of `E_0` | 403 `forbidden` | "Nobody leads an event that has no team" |
| ADD-1.151 | S | MTM | POST refunds order of `E_TM` | 403 `forbidden` | members can't refund |
| ADD-1.152 | | S0 | POST refunds | 403 `forbidden` | unchanged |
| ADD-1.153 | | LT | refund with other-order ticket; void ticket; checked-in ticket | 400; 409 `already_refunded`; 409 `ticket_checked_in` | base rules after authorization |
| ADD-1.154 | | LT | refund invalid body on `E_0` order; on invisible order | 403; 404 | precedence |
| ADD-1.155 | | LT | same `Idempotency-Key` twice | 201 same body, one ledger row | base idempotency |
| ADD-1.156 | | LT | POST cancel on `E_TM` | 403 `forbidden` | cancel stays owner-only |
| **Leads: ledger** | | | | | |
| ADD-1.157 | | LT | GET ledger | items only for `E_T, E_TM, E_TMJ, E_TS`; summary gross 15000, refunded 0, net 15000 | "only contains entries for events they lead" |
| ADD-1.158 | | LTM; LM | GET ledger | gross 6000; gross 16000 | same |
| ADD-1.159 | | OW | GET ledger | all 6 events, gross 63000 | owner unchanged |
| ADD-1.160 | | LT | after refund of `E_TMJ` ticket | refunded 4000, net 11000; page and summary agree | "`summary` covers the same entries" |
| ADD-1.161 | | LT | ledger `limit=1`, iterate | every led entry once; identical summary on every page | "whatever page" |
| ADD-1.162 | | lead of a team with no events | GET ledger | 200 `{items:[],summary:{0,0,0}}` | empty set |
| ADD-1.163 | S | MTM, S0, MX2 | GET ledger | 403 `forbidden` | "A lead can view" |
| ADD-1.164 | S | X | GET ledger | 404 | non-member |
| ADD-1.165 | | OW, LT, LTM | OW moves `E_TS` (paid) to `TM`; read both ledgers | `LTM` gains its entries; `LT` keeps them | "events they lead" is current |
| ADD-1.166 | | OW, LT, LM | sum of disjoint lead summaries plus null-team events | equals owner gross | filter correctness |
| ADD-1.167 | S | LT | replay OW's ledger cursor | 400 or lead-only page | cursor scope |
| **Leads: webhooks** | | | | | |
| ADD-1.168 | | LT | POST webhooks `{url,events}` | 201 `{webhook,secret}` | "A lead can create" |
| ADD-1.169 | | LT, LTM | each creates one; each lists | each sees only their own | "only sees ... their own" |
| ADD-1.170 | | OW | GET webhooks | sees owner's and leads' | owner as before |
| ADD-1.171 | | LT | DELETE own; DELETE LTM's; unknown id | 204; 404; 404 | "deletes their own" |
| ADD-1.172 | | OW | DELETE a lead's webhook | 204 | owner full access |
| ADD-1.173 | S | MTM, S0 | POST, GET, DELETE webhooks | 403 `forbidden` | non-lead staff |
| ADD-1.174 | | S0 | POST webhooks invalid body | 403 (not 400) | precedence |
| ADD-1.175 | S | LT | POST webhook `http://127.0.0.1/` | 400 `validation_error` | URL rules still apply |
| ADD-1.176 | | LT | GET deliveries: own; LTM's; owner's | 200; 404; 404 | A12 |
| ADD-1.177 | | OW | GET deliveries of any webhook | 200 | owner |
| ADD-1.178 | | LT | event fires on `E_TM` (order.paid, check-in) | receiver gets it exactly once | "only receives events for events the lead leads" |
| ADD-1.179 | S | LT | event fires on `E_M`; on `E_0` | nothing received | not led |
| ADD-1.180 | | LTM | event fires on `E_T` | nothing | access never flows up |
| ADD-1.181 | | OW | event on any team and on none | receives all | "receive everything, as before" |
| ADD-1.182 | | LT | OW moves `E_TM` to `M`, then an event fires | nothing | "when the event fires" |
| ADD-1.183 | | LTM | event moved into `TM`, then fires | received | same |
| ADD-1.184 | | LT | OW removes LT from T; event on `E_TM` fires | webhook still in OW's list; no delivery | "keeps their webhooks, which receive nothing" |
| ADD-1.185 | | LT | then OW re-adds LT as lead of T; event fires | delivered again | "until they lead events again" |
| ADD-1.186 | | LT | GET webhooks after removal | 403 `forbidden` | D-A1.12 |
| ADD-1.187 | | OW | cancel `E_TM` with lead webhooks | LT and LTM receive `event.cancelled` and `order.refunded`; `event.team_id` present; no ticket codes | cascade via `emit()` |
| ADD-1.188 | | LT | webhook `events:["order.paid"]`; a check-in on a led event | not delivered | event-type filter |
| ADD-1.189 | | LT | receiver down (retries queued), then LT removed | queued retries run to completion | D-A1.13 |
| ADD-1.190 | | lead of two disjoint teams | one webhook | gets events of both | "events the lead leads" |
| **Org member removal and role changes** | | | | | |
| ADD-1.191 | | OW | DELETE `/members/{MX2}` | 204; absent from `TM` and `TS` member lists | "removes them from all its teams" |
| ADD-1.192 | | OW | DELETE `/members/{u}` where `u` is in exactly one team | 204 (last-team rule not applied) | "doesn't count" |
| ADD-1.193 | | OW | re-add the removed user as staff | no team memberships; sees all events | rule 3 |
| ADD-1.194 | | OW | DELETE the last owner (who is in a team) | 409 `last_owner`; team memberships intact | base rule |
| ADD-1.195 | | OW | DELETE one of two owners who belongs to teams | 204 | |
| ADD-1.196 | | OW | PATCH member `MTM` staff->owner->staff | sees all, then restricted again; team rows unchanged | A9 |
| ADD-1.197 | | OW | removed lead's webhooks | present in owner list, never delivered | A12 |
| **Concurrency [C]** | | | | | |
| ADD-1.198 | C | OW, OW2 | concurrent PATCH `A under B` and `B under A`, 20 rounds | exactly one 200 and one 400 `team_cycle`; final tree acyclic | "`team_cycle`" |
| ADD-1.199 | C | OW | concurrent 3-node cycle (A->B, B->C, C->A) | at most 2 succeed; graph stays acyclic | same |
| ADD-1.200 | C | OW, LT | PATCH TM under `Q3` while POST child under `TMJ` | not both succeed; final depth <= 5; loser `team_too_deep` | "any team would be deeper" |
| ADD-1.201 | C | OW | DELETE parent while POST child under it | (204 and 404) or (201 and 409 `team_not_empty`); no dangling parent | `team_not_empty` |
| ADD-1.202 | C | OW | DELETE team while POST event with that `team_id` | (204, 404) or (201, 409); no event references a missing team | same |
| ADD-1.203 | C | OW | DELETE team while PATCH event `team_id` to it | same | same |
| ADD-1.204 | C | OW | DELETE team while POST member to it | (204, 404) or add then membership gone; no orphan rows | "removes its memberships" |
| ADD-1.205 | C | LTM, LTS | user in `TM` and `TS`; both leads remove them at once | exactly one 204, one 403; user keeps 1 team | "remove a user from their last team" |
| ADD-1.206 | C | OW, LT | OW and LT remove the same user's last two memberships concurrently | the lead never leaves the user with 0 teams | same |
| ADD-1.207 | C | LT | LT removes self from both of their two teams concurrently | one 204, one 403 | same |
| ADD-1.208 | C | OW | 10 concurrent POST same user to same team | one 201, nine 409 `already_member`, one row | "`already_member`" |
| ADD-1.209 | C | OW | concurrent add and remove of the same user and team | no 500; final state matches one order | |
| ADD-1.210 | C | OW | org DELETE `/members/{u}` while POST team member for `u` | no team membership left for a non-member | "removes them from all its teams" |
| ADD-1.211 | C | OW, OW2 | concurrent PATCH rename of the same team | no 500; final name is one of the two | |
| ADD-1.212 | C | OW + buyers | 50 team mutations alongside 50 order creates and pays | no 500, no deadlock, orders correct | lock-order extension |
| ADD-1.213 | C | LT webhook, OW | event fires while LT is being removed | delivered exactly once or not at all, never twice | exactly one logical delivery |
| **Security [S]** | | | | | |
| ADD-1.214 | S | OB | every new route with org A path and org B team id | 404 `not_found` | cross-tenant is 404 |
| ADD-1.215 | S | OW (org A) | every new route with org B team id in org A path | 404, no state change | IDOR |
| ADD-1.216 | S | OW | org B team id vs random id on the same route | identical 404 body | no existence reveal |
| ADD-1.217 | S | OW | team member `user` objects on every route | only `id, email, name`; no hash or token | "never include password hashes" |
| ADD-1.218 | S | LT | root team, PATCH team, add outsider, move event up or to null, cancel, refund uncovered, other lead's ledger | 403 or 404 per rows; no escalation | rule 7 |
| ADD-1.219 | S | OW | team and member bodies: array, null, string, 1 MiB name, SQL quote characters, wrong content type | 400 or 413; name stored literally; no 500 | "survive malformed input" |
| ADD-1.220 | S | OW | bad percent-encoding or non-id for `{teamId}`, `{userId}` | 404 `not_found` | D52 |
| ADD-1.221 | S | X | any new route, with and without body | 404 | non-member 404 |
| ADD-1.222 | S | OW | mass assignment of `depth`, `org_id`, `seq`, `team_id` on member body | ignored | D10 |
| ADD-1.223 | S | MTM | probe event ids across teams via detail, patch, orders | uncovered indistinguishable from unknown | rule 8 |
