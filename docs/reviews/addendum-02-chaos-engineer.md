# Addendum B (promo codes, fees/tax, seats, transfers): Chaos Engineer report (gate G4)

Live stack, no restarts by me (`RestartCount` 0, started 19:40:26Z, the one rebuild before my run was someone else's), at most 140 requests in flight, about 3,500 requests in total
(throwaway Node scripts outside the repo, helpers from `tests/helpers.ts`). `scripts/check-invariants.sql` (whole file, including I4/I4b/I4c/I7/I8/I17/I20-I24) was run after every group
and at the end: **0 rows** (no I1/I2 fixture rows were present). `docker compose logs app`: 5 lines, none at level 50, no `40P01`, `55P03`, deadlock or unhandled rejection;
no 5xx and no hang in any response of any race. Caveat: the app does not log requests, so "no `"level":50`" would only show a 500 if the error handler logs at 50; the stronger evidence is that every
response in every histogram below is a 2xx/4xx.

## Summary

| Severity | Count | Items |
|---|---|---|
| blocker | 0 | |
| major | 1 | C1: concurrent readers see overdue holds as still held (seat map is new; `remaining`, promo `redemptions` share the cause) |
| minor | 3 | C2, C3, C4 |

## Races (name, N, result, verdict)

| # | Race | N | Status histogram | Invariant / check | Verdict |
|---|---|---|---|---|---|
| 1 | 100 users, one code, `max_redemptions` 10 (qty 1-3 each) | 100 | `201` x10, `409 promo_code_exhausted` x90 (100 ms) | counter 10 = live orders 10 | ok |
| 1b | 100 users, `max_redemptions` 1 | 100 | `201` x1, `409 exhausted` x99 | counter 1 = live 1 | ok |
| 2 | one user, 20 parallel orders, 20 different keys, one code | 20 | `201` x1, `409 promo_code_already_used` x19 | counter 1 = live 1 | ok |
| 2b | one user, same key x20 with the code | 20 | `201` x20, 1 distinct order id | counter +1 only | ok (replay is not a second redemption) |
| 2c | 20 users x 2 parallel each, code in two cases (`mixed-case`/`MIXED-case`) | 40 | `201` x20, `409 already_used` x20 | counter 20 = live 20 | ok |
| 3 | redeem vs PATCH lowering max vs cancel vs forced expiry (`update orders set expires_at = clock_timestamp() - interval '1 second'`) vs GET-expiry vs PATCH active/ends_at: 5 holds on a cap-5 code, then 4 PATCHes + 2 cancels + 1 expiry + 1 GET + 15 new redeems at once | 20 rounds x 24 | `patch3`: `409 max_redemptions_below_used` x17, `200` x3 (after releases); `patch8/inactive/active` `200` x20 each; `cancel 200` x40; new: `201` x88, `409 exhausted` x106, `400 invalid_promo_code` x106 (while a PATCH had `active:false`) | after each round: counter = live orders and counter <= max (0 violations in 20) | ok |
| 3b | 10 promo orders per round: pay vs forced expiry vs cancel on the same order | 15 rounds x ~25 | `pay 200` x49, `pay 409 invalid_order_state` x101, `cancel 200` x26 / `409` x34 | I24 empty (paid keep the redemption, expired/cancelled give it back; refunds never) | ok |
| 3c | user cancels own order while re-ordering with the same code while a second user takes the single slot | 25 x 3 | `reorder 201 / other 409 exhausted` x12, `reorder 409 exhausted / other 201` x13, cancel `200` always | counter <= 1, counter = live | ok |
| 4 | 50 buyers, 30 seats, 3-seat overlapping sets (plus a second seated type on every 4th, line order reversed on every 7th) | 10 rounds x 50 | `201` x67, `409 seat_unavailable` x433 (44-75 ms per round) | held seats in DB = seats of the 201 orders each round; I20-I23 empty | ok, no 500, no timeout, no deadlock |
| 4b | 100 parallel multi-type orders (2 seated types + plain, promo on 80%), lines reversed on odd requests | 100 | `201` x12, `409 seat_unavailable` x88 | I20-I24 empty | ok |
| 4c | 100 buyers x 10 seats of a 5000-seat type (2 overlap with the neighbour), pay all, then event cancel | 100 + 43 + 1 | `201` x43, `409` x57 (198 ms); pay `200` x43 (123 ms); cancel `200` in 38 ms | I20-I23 empty | ok |
| 4d | 40 parallel creates of a 5000-seat ticket type + 20 health probes | 60 | `201` x40, `200` x20 (916 ms total) | health answers during the burst | ok, no pool starvation |
| 4e | same key x20 with the seat list in 3 orders/cases (`A1,A2,A3` / `a3,a1,a2` / `A2,A3,A1`) | 20 | `201` x20, 1 distinct order | | ok (hash ignores order and case) |
| 4f | same key x10 while the seat is held by someone else, then the seat is freed | 10 + 1 | `409 seat_unavailable` x10, then the same key `201` | failed attempt does not consume the key | ok |
| 5 | seat release racing 40 new buyers and a 4-person waitlist: refund of 3 of 6 sold seats | 5 rounds x 43 | `refund 201` x15, new buyers `409 seat_unavailable` x200 | waitlisted users get the freed seats in FIFO order every round (promoted orders `source = waitlist` in join order), no buyer stole a seat; I20-I24 empty | ok |
| 5b | same, with release by forced expiry of 3 holds + 1 buyer cancel | 5 rounds x 44 | `cancel 200` x5, new buyers `409` x200 | same check, 4 freed seats all to the 4 waiters | ok |
| 5c | waitlist chain on a 1-seat type: promoted order expires, next waiter promoted, 10 outside buyers hammer the seat at each step | 4 steps x 10 | outside buyers `409` x39, then `201` only after the last waiter's order expired | seat `held` throughout, 4 orders in the right sequence | ok |
| 6a | transfer vs check-in with the old code | 20 | `transfer 200 / checkin 404` x15, `transfer 409 ticket_checked_in / checkin 200` x5 | exactly one wins each round, as the spec says | ok |
| 6b | transfer vs refund (first run, no stagger) | 20 | `transfer 200 / refund 201` x20 | transferred then refunded | ok (only one order seen, see 6b') |
| 6b' | same with a 0-20 ms stagger | 30 | `transfer 409 ticket_void / refund 201` x29, `transfer 200 / refund 201` x1 | both outcomes of the spec seen; ticket void and `transfer_count` matches the outcome | ok |
| 6c | three parallel transfers of one ticket by the holder | 20 x 3 | `200,404,404` x20 | exactly one wins, the others 404, `transfer_count` = 1 | ok |
| 6d | transfer vs event cancel (stagger 0-20 ms) | 30 + 10 | `transfer 409 transfer_closed / cancel 200` x30; unstaggered: `transfer 200 / cancel 200` x10 | ticket void and refunded either way | ok |
| 6e | chain: three sequential transfers then the fourth | 4 | `200` x3, `409 transfer_limit_reached` | | ok |
| 6f | 100 parallel transfers of 25 tickets by the same holder (4 per ticket) | 100 | `200` x25, `404` x75 | one winner per ticket | ok |
| 7 | **mixed storm**: 3 events (tax 0/13/25%, fee 100/0/77, price 0/1999/333, plain + 25-seat type, capped promo), 8 rounds of ~100 concurrent ops (buys plain/seated with and without code, pays incl. declined, cancels, forced expiry + GET, refunds, transfers, waitlist joins), then an event cancel racing 40 buys | about 900 + 41 | `buy-plain 201` x93, `409 sold_out` x73, `409 exhausted` x24+29, `409 already_used` x10+11, `409 seat_unavailable` x107, `pay 200` x40, `402` x7, `refund 201` x10, `transfer 200` x13, `waitlist 201` x8, `event-cancel 200` | **whole `check-invariants.sql`: 0 rows**; 0 responses with 5xx | ok |
| 8 | 80 creates + 10 promo PATCHes + 10 seat-map reads right after forcing every pending order of the event to expire (overlapping expiry batches, three shared promos) | 100 | `201` x30, `409 seat_unavailable` x50, `200` x20 | no deadlock; I24 empty | ok |
| 8b | pay 30 pending, 40 refunds + 40 seat buys, then event cancel racing 30 buys + 10 refunds | 30 + 80 + 41 | `pay 200` x30; refunds `201` x40, buys `201` x12 / `409 seat_unavailable` x21 / `409 already_used` x7; cancel `200`, buys `404` x30, refunds `409 invalid_order_state` x10 | I4, I4c, I7, I8, I17 (money) and I20-I24 empty | ok |

## Static pass (every transaction of Addendum B against the global lock order)

Global order (D102): idempotency row -> event -> orders -> promo -> ticket types (id asc) -> seats -> tickets -> webhooks.

| Where | Locks in order | Verdict |
|---|---|---|
| order create `src/orders/routes.ts:83-119` | idempotency (first statement) -> event `FOR SHARE` (:93) -> promo `FOR NO KEY UPDATE` (`lockPromo`, `src/promo/core.ts:28`) -> ticket types `ORDER BY id FOR UPDATE` (:98-100) -> new order row, seats (`claimSeats`, `src/seats/core.ts:40`, `ORDER BY label_norm`) | ok. The new order row is inserted after the promo lock, so no other transaction can hold it; the promo's `KEY SHARE` from the FK is self-compatible |
| pay `src/orders/routes.ts:137-168` | order -> `lockTypes` -> seats (`sellSeats`) -> tickets, ledger | ok, no promo (the redemption already counted) |
| buyer cancel / lazy expiry `releaseOrderLocked` `src/orders/core.ts:137-148` | order -> promo (`releaseFor`, ids asc, `src/promo/core.ts:46-53`) -> ticket types -> seats -> promote | ok, promo before types as in create |
| sweeper / `sweepEvent` `expireDue` `src/orders/core.ts:198-219` | orders `ORDER BY id ... FOR UPDATE SKIP LOCKED` -> promos asc -> types asc -> seats -> promote | ok; two overlapping batches take disjoint orders and the same ascending order for promos and types (race 8 above, 100 requests, no 40P01) |
| refund `src/refunds/routes.ts:45-98` | idempotency -> event `SHARE` -> order -> types -> tickets `ORDER BY id FOR UPDATE` -> seats (`freeTicketSeats`) -> promote | ok; transfer takes event `SHARE` -> ticket, a subsequence |
| event cancel `src/events/cancel.ts:12-69` | event `NO KEY UPDATE` -> orders asc -> promos asc (`releaseFor` :19) -> types asc -> tickets, seats (`freeEventSeats`) | ok |
| transfer `src/tickets/routes.ts:32-57` | event `FOR SHARE` -> ticket `FOR UPDATE` (re-checks holder, status and count on the locked row) -> webhook `KEY SHARE` | ok; check-in is one guarded `UPDATE ... WHERE code AND status = 'valid'`, so a transfer that rotated the code first makes the check-in match 0 rows (6a) |
| promo PATCH `src/promo/routes.ts:78-95` | event `SHARE` -> promo `NO KEY UPDATE` | ok; compares against the fresh counter under the row lock |
| promo create `src/promo/routes.ts:36-47` | event `SHARE` -> insert; duplicate code is mapped from `23505` on `promo_event_code` | ok (race 9 of the promo table: not run as its own race, see Not covered) |
| waitlist `promote` `src/orders/core.ts:159-179` | caller holds the type lock; `nextFreeSeat` -> `insertOrderLines` -> `claimSeats` | ok; never takes a promo |

No second connection inside a transaction (`resolveSeats(sql, ...)` and the pre-reads in `src/tickets/routes.ts:28` run before `withTx`), no `now()` where `clock_timestamp()` is needed (the only `now()` is in the
migration table), no hashing or HTTP inside a transaction, no in-process state standing in for a DB guarantee (`holds.seconds` is config). Backstops exist and are not needed in the runs above:
`orders_promo_user_live` (`migrations/010_addendum_b.sql:95`), `promo_event_code` (:84), `seats_type_label` (:109), `tickets_one_live_per_seat` (:125), CHECKs `seats_order_iff_taken`, `tickets_seat_both`.

## Findings

| # | Severity | Review level | file:line | Rule broken | Repro | Fix |
|---|---|---|---|---|---|---|
| C1 | medium | **major** | `src/orders/core.ts:198-205,222-224` (`expireDue ... FOR UPDATE SKIP LOCKED`, `sweepEvent`), used by `src/seats/routes.ts:17`, `src/events/routes.ts:71,232`, `src/promo/routes.ts:64` | "an overdue hold is never shown as held" (comment at `src/seats/routes.ts:17`, seats research race 19, D16): when two requests sweep at once, the second skips the rows the first has locked, returns immediately and reads state before the first commits | Hold 20 seats, `update orders set expires_at = clock_timestamp() - interval '1 second' where event_id = '$E' and status = 'pending'`, then N parallel `GET /api/events/$E/ticket-types/$T/seats?limit=100`: N=1: 0 stale; N=2: 1 of 2 shows held; N=5: 4 of 5; N=20: 19 of 20 (all 20 seats `held`/`sold`-looking though all holds are past expiry; a sequential reader gets all `available`). Same for the public event: 10 parallel `GET /api/events/$E` after expiring 10 holds returned `remaining` `[10,0,0,0,0,0,0,0,0,0]`. Self-heals on the next read, no write is affected (no invariant row). | In `sweepEvent`, after the loop, wait out whoever holds the overdue rows before reading: `await sql\`select id from orders where event_id = ${eventId} and status = 'pending' and expires_at <= clock_timestamp() for share\`` (blocks until the other sweeper commits, returns nothing afterwards). Three lines, only on read paths; the buyer paths may keep skipping (a buyer ordered before the release is a valid linearisation). |
| C2 | low | minor | `src/seats/routes.ts:17` | Amplification: every anonymous seat-map request opens a write-capable transaction (`expireDue`) even with nothing overdue | 140 parallel public reads over 60 overdue holds: all 200 in 38-52 ms, no starvation, so it is only a design note | None needed; the empty case is one indexed read. Fixing C1 with a read-only probe first (`select 1 ... limit 1`, then sweep only when a row exists) would also remove it. |
| C3 | low | minor | `tests/` (no file:line) | The two outcomes of "transfer vs refund" and "transfer vs event cancel" are only reachable with a stagger: unstaggered, the transfer (shorter path) wins 20 of 20 | Race 6b vs 6b' | Add a staggered variant to the Addendum B race tests so both branches are exercised. |
| C4 | low | minor | `src/orders/routes.ts:64` vs `:96` | Promo-code format is validated (`normCode`, 400 `invalid_promo_code`) before ticket-type existence and `max_per_order`; harmless but means a malformed code is reported even when the items are also wrong | `POST /orders` with unknown ticket type and `promo_code:"a b"` -> `invalid_promo_code`, not `validation_error` | None (spec gives no precedence between 400s); note in DECISIONS D109. |

## Failure injection

Not run: the gate forbids `docker compose up/down/build/stop/restart/kill`. The app was already rebuilt once by someone else during my session (a new container with 0 restarts); across that and my 3,500 requests the stack
never needed a restart and `/api/health` stayed 200 during the 60-request burst of race 4d. Restart-mid-traffic, boot-with-DB-down and SIGTERM exit codes remain covered only by the earlier gates (step 9 report).

## Deadlocks and 500s seen

None. `docker compose logs app | grep -E '"level":50|40P01|55P03|deadlock|unhandled'` returned 0 lines after all groups; every histogram above contains only 2xx and 4xx.

## Not covered

- The promo-create duplicate race (20 parallel creates of one code in several cases): covered by the unit of `promo_event_code` and `tests/promo.test.ts`; not re-run here.
- Pay vs event cancel with seats and fees at N > 50 (I4/I8/I17 hold after races 7 and 8b, which include them at N <= 41).
- Process-level failure injection (see above).
