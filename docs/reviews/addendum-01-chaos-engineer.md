# Addendum A (Teams) + step 8 (webhooks): Chaos Engineer report (gate G2)

Live stack, no restarts by me (app `RestartCount` 0 throughout), bursts at most 70 in flight (140 mixed in one burst, all 2xx). Scripts were throwaway Node from stdin-style files outside the repo.
`scripts/check-invariants.sql` rerun after every group: **I14, I15, I16 and I3 to I13 empty**; I1/I2 show the same 9 rows (5 + 4) before and after my runs, all on fixture ticket types without `order_items` (ignored as instructed).
`docker compose logs app`: no `40P01`, `55P03`, `23503`, no unhandled rejection; the only 500s are finding C1 below (26 `UNDEFINED_VALUE`, all from my malformed-body fuzz).

## Races (name, N, result, verdict)

| # | Race (data-model note letter) | N | Status histogram | Invariant / check | Verdict |
|---|---|---|---|---|---|
| 1 | move A under B vs B under A (a) | 25 rounds x 2 | `200/400 team_cycle` 25 of 25 | I14 empty, no cycle | ok |
| 2 | move subtree vs child create past depth 5 (b) | 25 rounds x 2 | `201/400 team_too_deep` 21, `200/400 team_too_deep` 4 | max `cardinality(path)` = 5, `teams_path_depth` never hit | ok |
| 2b | 30 parallel leaf creates under a depth-4 team; 30 under a depth-5 team | 60 | 30 x 201; 30 x `400 team_too_deep` | depth <= 5 | ok |
| 3 | team DELETE vs event create into it (c) | 30 (order flipped on odd rounds) | `del 409 / ev 201` 30 | never "204 and 201"; no event on a deleted team (I16) | ok (delete-first order never won in 30 tries; the FK path is covered by 4) |
| 4 | team DELETE vs event move into it (c) | 30 | `del 204 / mv 404` 15, `del 409 / mv 200` 15 | exactly one side wins every round | ok, both orders seen |
| 5 | two leads remove the same user's last two teams (d, e) | 20 | `204/403` 20 of 20 | users left with 0 teams: 0 | ok |
| 6 | lead adds user into subtree vs owner removes user's only subtree team (e) | 25 | `lead 403 / owner 204` 24, `lead 201 / owner 204` 1 | the 201 was ordered before the removal | ok |
| 7 | lead removes user's team vs owner removes the user's other team | 25 | `lead 403 / owner 204`, 1 team left | lead alone can never zero a user | ok |
| 8 | org member DELETE vs team add (f) | 25 | `rm 204 / add 404` 20, `rm 204 / add 201` 5 | orphan team memberships: 0 (I15) | ok |
| 9 | 30 parallel adds of one user with alternating roles (g) | 30 | `201` x1, `409 already_member` x29 | one row | ok |
| 10 | 30 parallel deletes of one team (h) | 30 | `204` x1, `404` x29 | | ok |
| 11 | 140 mixed burst: 70 team creates (one org lock) + 40 team lists + 30 event creates | 140 | 100 x 201, 40 x 200, 76 ms total | health 200 afterwards, events list 2 ms | ok, no pool starvation |
| 12 | **exactly-once**: 50 concurrent pays, hooks: 2 owner + 3 lead hooks leading the event (two on one lead) + 1 lead hook of another branch | 50 | `200` x50 | 50 `order.paid` events; 50 deliveries per subscribed hook (5 hooks), 0 for the foreign-branch hook; 0 duplicate `(event, webhook)` | ok |
| 13 | pays (60) racing webhook DELETEs (a lead hook, an owner hook), a lead removed from the team, the lead re-added elsewhere, the event moved to another team | 60 + 5 | pays `200` x60; mutations `204,204,204,201,200` | +60 events; 0 orphan deliveries, 0 duplicates, 0 events with no delivery | ok; webhook DELETE waits on `FOR KEY SHARE`, no FK 500 |
| 14 | refunds by a lead (40) racing 8 event moves A<->B | 48 | refunds `201` x40, moves `200` x8 | refunds = ledger refund rows = `order.refunded` events = 40 | ok (all refunds happened to precede the first move; see #15 for the deterministic check) |
| 15 | refund while an uncommitted move out of the lead's reach holds the event row (deterministic TOCTOU via `begin; update events ...; pg_sleep(1.5)` in a second session) | 1 | `403 forbidden` | the in-transaction `FOR SHARE` re-read sees the committed move | ok (D91 holds) |
| 16 | storm: 20 refunds (lead) + 10 check-ins + 15 pays of pending orders + event cancel at +30 ms + 10 more refunds, hooks owner + lead of the event + lead of another branch | 56 | refunds `201` x20, check-ins `200` x10, late pays `200` x15, cancel `200`, refunds `201` x10 | 60 `order.paid`, 60 `order.refunded`, 10 `ticket.checked_in`, 1 `event.cancelled`: each exactly once per subscribed hook (owner, lead of the event) and 0 for the other branch's lead; refund rows = ledger refund rows = events = 60; ledger net 0; lead ledger summary equals the whole event, other lead's is 0; 0 duplicates | ok |

Orders and ticket types of every script were created through the API; I1/I2 stayed clean for them.

## Static findings

Every `withTx` in `src/teams/routes.ts` takes the org row `FOR NO KEY UPDATE` first (`:17`, used at `:50`, `:83`, `:111`, `:143`, `:178`), re-reads the team under the lock and re-derives the caller's lead rights through `scopeIn(t, ...)`
on the same tx handle (no second connection inside a transaction). Event writes do not take the org lock; the composite FKs are the backstop (verified by races 3 and 4). Refund lock order is idempotency row -> event `FOR SHARE` -> order -> ticket types (id asc),
matching the global order. `subscribers()` (`src/orders/core.ts:46-55`) is evaluated inside the business transaction and locks webhook rows `FOR KEY SHARE`, so the lock chain is business tx (event, order, types, webhook key-share) vs webhook DELETE (webhook row, then cascaded deliveries): no cycle.
The delivery worker claims `FOR UPDATE SKIP LOCKED` and joins `webhooks` without locking it.

| # | Severity | Review level | file:line | Rule broken | Fix |
|---|---|---|---|---|---|
| C1 | medium | **blocker** (500 under malformed input) | `src/teams/routes.ts:151-153` | not a lock-order issue: `undefined` bound as a SQL parameter when a lead POSTs a member without `user_id`; 500 `UNDEFINED_VALUE`. Repro: `curl -X POST -H "Authorization: Bearer $LEAD" -H 'content-type: application/json' -d '{}' $B/orgs/$ORG/teams/$TEAM/members` (a team the caller leads). Same finding as adversary #1. | validate/guard `uid` before the lead-branch query |
| C2 | medium | major | `src/orders/core.ts:48` | "snapshot authority": owner-created hooks bypass the creator check, so a demoted or removed owner's hook keeps receiving org events (membership change vs emit has no effect on `lead_scoped=false` hooks). Repro in adversary #2 (psql count of deliveries after demotion and after removal = 1 each). | require the creator to be an owner now or lead the event's team, for every hook |
| C3 | low | minor | `src/events/routes.ts:154-166`, `:115-127`, `:169-190` | rule 8 not re-checked under the event lock on ticket-type create/patch and publish (event PATCH does at `:91`). Repro: hold a move out of the caller's reach uncommitted (see race 15's SQL), send `POST .../ticket-types` as the lead: `201`; `publish`: `200`. Linearizable before the move; no data corruption. | `canSeeEvent(req.scope, ev.team_id)` after `lockEvent` |
| C4 | low | minor | `src/events/routes.ts:91-92`, `src/teams/routes.ts:46,141,176` | the request-start `req.scope` is used for fast-path checks and the event PATCH re-check; a staff member removed from a team during the request still passes the PATCH visibility check (the team routes do re-derive scope under the lock). Window is one request. | re-read scope with `scopeIn(tx, ...)` in the event PATCH if strictness is wanted |

## Failure injection

Not run: the lead's brief says restart behaviour was verified and forbids `compose up/down/build/stop/restart/kill`. The stack stayed healthy for the whole run (`/api/health` 200 after each group, restart count 0).
Boot recovery for deliveries is covered by `worker.ts:38` (reviewed, not exercised).

## Deadlocks and 500s seen

- Deadlocks (`40P01`), lock timeouts (`55P03`), FK errors (`23503`) in the log: none.
- 500s: only C1, e.g. `{"level":50,...,"errCode":"UNDEFINED_VALUE","route":"/api/orgs/:orgId/teams/:teamId/members","msg":"unhandled error"}` (26 lines, all from the malformed-body fuzz by a lead).
