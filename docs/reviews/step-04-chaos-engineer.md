# Step 4 review: Chaos Engineer

HEAD d6e02ba (step 6 `promote()` is live in release paths). App restarted by me once (limit 2); another session also rebuilt `app` several times during the review (connection resets at ~17:30-17:33 were not mine). Invariants via `scripts/check-invariants.sql`, ignoring psql-poked fixtures.

## Static pass
- Lock order idempotency -> event (SHARE) -> ticket types (id asc) in create (`R:57-72`); order (FOR UPDATE) -> types via `lockTypes` in pay, cancel, `releaseOrderLocked`; event cancel: event (NO KEY UPDATE) -> orders by id -> types. No cycle found. The earlier `FOR UPDATE` on event that deadlocked pay vs event cancel (three `40P01` 500s on `/cancel` at ~17:22 in the log) is already fixed in `lockEvent` (`src/events/routes.ts:29-32`); re-run of the race below shows none.
- No `pool.query`/nested `sql.begin` inside a transaction; every statement inside `withTx` uses the `tx` handle. Pre-tx statements (event check, ticket type check, `sweepEvent`) hold no locks across the tx.
- `clock_timestamp()` used for all expiry decisions. Hash computed before the tx.
- `withTx` retries only `40P01` (3x). `lock_timeout` 8 s / `statement_timeout` 20 s surface as 500 if hit (not reached in any run).
- 23514 `tt_no_oversell` mapped to 409 in `src/app.ts` (not reachable through the API; could not trigger).

## Races
| Race | N | Result | Invariants |
|---|---|---|---|
| last 5 units, 20 users, 3 rounds | 190 | `{201:5, 409 sold_out:185}` each round, counters 0,5 | clean |
| two-type orders in opposite line order, qty 1-3 vs 7 units | 180 | 3 x 201, 177 x 409, counters 6,6 | clean, no `40P01` |
| same key, same body | 50 | 50 x 201, 1 order id, 1 row | clean |
| same key, two bodies | 40 | 20 x 201 / 20 x 409 idempotency_conflict, 1 row | clean |
| pay | 50 | 1 x 200, 49 x 409; 3 tickets, 1 ledger | clean |
| pay + cancel pairs | 40 pairs | one winner each (21 paid / 19 cancelled), sold 24 held 0 | clean |
| expiry boundary (persistent psql, clock offset -3 ms measured, 24 pay/cancel + 8 GET per order within -45..+65 ms of expires_at) | 60 + 80 + 120 orders | no 200 after expiry on lock-time; no GET `pending` after `expires_at`; held never negative; paid/ledger/tickets consistent | clean |
| event cancel vs 40 pays + 40 cancels + 30 creates + 10 orders forced to expire | 12 rounds, ~100 reqs each | 370 x 200, 602 x 409, 360 x 404, **0 x 5xx**, no `40P01` | clean |
| restart app mid-traffic (30 workers) | 3,168 creates | healthy in 490 ms; 60 requests reset by the restart, 0 x 5xx; all 3,108 x 201 present in DB; all 60 retried keys produced exactly 1 order; held 1614 = pending units 1614, sold 1554 = paid units 1554; an order due during downtime shows `expired` after | clean |

## Findings
| # | Sev | Finding | file:line | Repro | Fix |
|---|---|---|---|---|---|
| M1 | **major** | One overdue pending order that cannot be released wedges the sweeper forever. The loop selects the 50 oldest due orders and `await`s them in order; the first failure throws out of the loop, the tick logs `sweep failed` and the next tick selects the same head, so nothing with a later `expires_at` is ever swept. Not reachable through the API; reachable via the builder's own fixtures: `tests/refunds.test.ts:129` forces paid orders to `pending` with `held=0`; releasing drives `held` to -2 and fails `tt_no_oversell` (23514). **Live now**: 442 `sweep failed` (23514) in 20 min, 4 poison orders at the head, 55k load-test orders stayed pending until I expired my own rows by SQL. Slow tests that assume the sweeper (and `I6 stale hold`) are affected on this stack. | `src/services/sweeper.ts:17-26` | `docker compose logs app | grep "sweep failed"`; `select o.id from orders o where status='pending' and expires_at < clock_timestamp()` | try/catch per order (continue to next), log id, optionally skip ids that failed last tick; process batches in parallel; fix the fixture (create the pending state with real held counters). |
| m1 | minor | Sweeper and lazy paths use one transaction per order (see load M1). | | | |
| n1 | note | `paid_at` up to 7 ms after `expires_at` (spec lawyer m2). | | | |

## Failure injection
One `docker compose restart app` under load (above), recovery 490 ms to health 200, no lost commits, no duplicate orders, `RestartCount 0`. Second restart not needed. DB restart not run (hard limit).

## Invariant output
Filtered `check-invariants.sql` is empty except I1 rows on 5 ticket types and I6 rows for 4 orders, all psql-poked fixtures from `tests/refunds.test.ts` (orders forced to `pending`). I expired my own overdue load orders in one set-based SQL transaction to keep the shared DB tidy.

## Deadlocks / 500s
Earlier `40P01` on `/api/orgs/:orgId/events/:eventId/cancel` (3 x, before the `lockEvent` fix). None since.
