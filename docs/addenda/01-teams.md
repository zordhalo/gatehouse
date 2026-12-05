Received 12:59 ET (2026-12-05). Raw text below, verbatim.

# Addendum A: Teams

Dec 5, 2026 · @Pierre

Organizations can now be split into nested teams, and permissions inherit down the tree. This addendum is part of the scored spec, and everything in the original spec still applies unless this addendum changes it.

## New endpoints

| Method and path | Who | Body | Success |
| --- | --- | --- | --- |
| `POST /api/orgs/{orgId}/teams` | See "Managing teams" | `name`, `parent_team_id` (optional) | `201 {team}` |
| `GET /api/orgs/{orgId}/teams` | Any org member | (none) | `200` paginated list of teams, each with `id`, `name` and `parent_team_id` |
| `PATCH /api/orgs/{orgId}/teams/{teamId}` | Org owner | `name`, `parent_team_id` (either, or both) | `200 {team}` |
| `DELETE /api/orgs/{orgId}/teams/{teamId}` | Org owner | (none) | `204` |
| `GET /api/orgs/{orgId}/teams/{teamId}/members` | Any org member | (none) | `200` paginated list of `{user, role}` |
| `POST /api/orgs/{orgId}/teams/{teamId}/members` | See "Managing teams" | `user_id`, `role` (`lead` or `member`) | `201 {team_id, user, role}` |
| `DELETE /api/orgs/{orgId}/teams/{teamId}/members/{userId}` | See "Managing teams" | (none) | `204` |

Events gain an optional `team_id`, settable on create and update, and returned on every event object. A null `team_id` means the event belongs to no team.

## Words used below

- A team's **subtree** is the team itself plus all of its descendants.
- A user **covers** an event if the event has no team, or if its team is in the subtree of any team the user belongs to.
- A user **leads** an event if its team is in the subtree of a team where they are `lead`. Nobody leads an event that has no team.

## Permission rules

1. A user must already be an org member to join a team. Otherwise 404.
2. Org owners keep full access to everything, as before. Owners can also belong to teams, which changes nothing for them.
3. Org staff who belong to **no** team keep their current access to every event in the org.
4. Org staff who belong to **at least one** team can only see and manage events they cover.
5. A team `lead` can additionally issue refunds, view the ledger and manage webhooks, but only for events they lead (see "Leads" below).
6. A team `member` has the same event access as org staff, limited by rule 4.
7. Access never flows up or sideways. A member of `Toronto > Music` cannot see events owned by `Toronto` or `Toronto > Sports`.
8. Events a staff member can't see are 404 for them, not 403, on every route that takes an event or something inside it (orders, tickets, check-in, attendees, CSV, covers). Event lists, attendee lists, order lists, the ledger and CSV exports are all filtered by the same rule.
9. Public routes, and buyers' access to their own orders and tickets, are not affected by teams.

## Managing teams

- Only org owners can create root teams (no `parent_team_id`). The lead of a team, or of any of its ancestors, can create child teams under it.
- Org owners can add and remove team members anywhere. A lead can add and remove members and leads in any team in their subtree, with one limit: a lead can only add users who are already in a team of that subtree. Only an org owner can add a user to their first team, or remove a user from their last team. A lead who tries either gets 403. This applies to leads removing themselves too.
- A user can belong to several teams, with one role in each. Adding someone already in that team returns 409 `already_member`, whatever the role. Removing someone who isn't in it returns 404.
- Removing a user from the org removes them from all its teams. Deleting a team removes its memberships.
- When a staff member leaves their last team, rule 3 applies again and they can see every event in the org. This is intended, which is why only an org owner can make it happen. Removing a user from the org doesn't count, since they lose all access anyway.
- Staff without the right to manage a team get 403. Teams of other orgs are 404.

## Events and teams

- `team_id` must be a team of the same org, otherwise 404.
- On create, staff in teams can set `team_id` to no team or to any team whose events they would cover. Staff in no team can set any team of the org.
- Changing an existing event's `team_id` needs one of these:
  - the org owner role, or
  - leading the event's current team **and** the new team. Leads can't move an event to no team.
  Anyone else gets 403 if they can see the event.

## Leads

- A lead can refund orders for events they lead, using the existing refunds route.
- A lead can view the ledger. It only contains entries for events they lead, and `summary` covers the same entries.
- A lead can create, list and delete webhooks, using the existing webhook routes. A lead's webhook belongs to that lead: it only receives events for events the lead leads when the event fires, and the lead only sees and deletes their own webhooks. Webhooks created by an org owner receive everything, as before.
- A lead whose team membership is removed keeps their webhooks, which receive nothing until they lead events again.

## Constraints

- A root team is level 1. Teams nest up to 5 levels deep. Creating or moving a team so that any team would be deeper returns 400 `team_too_deep`.
- Setting a parent that is the team itself or one of its descendants returns 400 `team_cycle`.
- Deleting a team with child teams or events returns 409 `team_not_empty`.

## New error codes

| Status | Codes |
| --- | --- |
| 400 | `team_too_deep`, `team_cycle` |
| 409 | `team_not_empty`, `already_member` |

---

# Analysis (builder, 13:05 ET)

## What we have today (commit 4a0db46)
- Org roles are only `owner` / `staff` (`memberships`). Access kinds: `public`, `auth`, `org:member`, `org:owner` (`src/http/access.ts`), checked in `onRequest`.
- Every `org:member` route assumes "member of the org => sees every event of the org". No team concept anywhere; events have no `team_id`.
- Refunds: `org:member` + `requireOwner` after the order lookup. Ledger and all webhook routes: `org:owner`.
- Outbox `emit()` fans out to every webhook of the org subscribed to the type (no per-webhook owner).
- Shared choke points already exist, which is what makes this tractable: `loadEvent()` (events routes), `orgEvent()` (check-in, attendees, CSV, covers), `orderAccess()` (order detail), the refund lookup, three list queries (org events, org orders, attendees + CSV), ledger, and `emit()`/`emitMany()`.

## Gap table
| # | Addendum rule | Kind | Today | Needed | Code areas | Flags |
|---|---|---|---|---|---|---|
| 1 | 7 team routes (CRUD + members) | NEW route | none | new module `src/teams/` | routes, migration 009 | [S] |
| 2 | `team_id` on events (create/update, returned everywhere) | NEW field | none | column + DTO + create/PATCH rules | events routes, dto, migration | [S] |
| 3 | Depth <= 5, `team_too_deep`, `team_cycle`, `team_not_empty` | NEW error codes | none | `src/errors.ts` + tree checks | teams service | [C] |
| 4 | Rule 1: must be org member to join (else 404) | NEW rule | n/a | membership check | teams members route | [S] |
| 5 | Rules 3/4/6/7: staff in >= 1 team see only covered events | CHANGED rule | staff see all | per-request scope; filter every event-scoped route | access.ts + the shared loaders | [S] |
| 6 | Rule 8: hidden events are 404 on every event-scoped route; lists filtered | CHANGED rule | n/a | 404 in loaders; WHERE fragment in 4 lists + ledger | events, orders, attendees, covers, refunds | [S] |
| 7 | Rule 5 / Leads: refunds by leads of the event | CHANGED rule | owner only | owner OR leads(event) | refunds route | [S] |
| 8 | Leads view ledger filtered to led events, summary too | CHANGED rule | owner only | lead-filtered query in the same snapshot | ledger route | [S] |
| 9 | Leads manage own webhooks; delivery filtered "when the event fires" | CHANGED rule | owner only, fan-out to all | `webhooks.created_by`, emit() filters lead webhooks by event team at emit time | webhooks routes, emit/emitMany + all call sites | [C][S] |
| 10 | Managing teams: owner roots; leads create children; first/last-team rules (owner only) | NEW rule | n/a | permission logic + locking | teams service | [C][S] |
| 11 | Removing a user from the org removes their team memberships | CHANGED rule | member DELETE | cascade in the same tx | orgs routes | [C] |
| 12 | Changing `team_id`: owner, or lead of current AND new team; leads can't set null | NEW rule | n/a | PATCH event branch | events routes | [S] |
| 13 | Public routes and buyers unaffected | CLARIFICATION | n/a | must stay green (regression) | orders/me, public events, waitlist | |

## First read of the risk
- Biggest surface is #5/#6 (every org route). Mitigation: compute `req.scope` once per request after the membership check and enforce it ONLY in the shared loaders and one SQL fragment, never per route.
- Biggest correctness risk is #9 (exactly-once delivery must still hold, and "when the event fires" must be evaluated in the business transaction).
- Concurrency: tree mutations (cycle/depth races), last-team removal, event move vs team delete. Candidate protocol: every team-tree and team-membership mutation locks the org row (`FOR NO KEY UPDATE`), which member mutations already use.
- Perf: lists gain one extra predicate on `events.team_id`; scope is one query per org request.

Research notes: `docs/research/addendum-01/` (data model, access impact, spec lawyer + test matrix, leads/ledger/webhooks). Plan: `docs/plan/step-A1-teams.md`.
