# Step 5-7 gate: Chaos Engineer

Stack: live compose (`app`, `db`), `ORDER_HOLD_SECONDS=600`. Limits observed: no `down/stop/up/build/colima`, `db` never
restarted, one `docker compose restart app` (E10, health back in 10.9 s), every burst at most 150 in flight, no load run
over 15 s. Another session rebuilt and restarted `app` twice during the review (17:52 and 17:55 UTC); no run of mine
was in flight at either time.

Verdict: **no oversell, double charge, double check-in, ledger drift, lost or double promotion, deadlock, or 5xx under
concurrency was found.** One minor (PostgreSQL lock timeout surfaces as 500) and three notes. The only 500s of the whole
review are the multipart ones filed as B1 in the Adversary report (not a concurrency problem).

## Findings

| ID | Sev | file:line | Finding | Repro | Fix |
|---|---|---|---|---|---|
| C1 | minor | `src/app.ts:89-90`, `src/db.ts:21-22` | `lock_timeout` (8 s) and `statement_timeout` (20 s) are set on every connection, but their SQLSTATEs (`55P03`, `57014`) are not mapped, so a request that waits too long on a row lock answers `500 internal_error` after 8.0 s (the transaction rolls back cleanly, nothing is half written). Not reachable in any storm below (0 of ~3,000 requests), only when a lock is held for over 8 s. Spec: "never a 500". | E9: `docker compose exec -T db psql -U gatehouse -d gatehouse -c "begin; select id from orders where id='$ORD' for update; select pg_sleep(10); commit;" &` then `curl -s -w '%{http_code} %{time_total}\n' -XPOST localhost:8080/api/orgs/$ORG/events/$EV/cancel -H "authorization: Bearer $OWNER"` -> `500 8.018`; log line `{"errName":"PostgresError","errCode":"55P03","route":"/api/orgs/:orgId/events/:eventId/cancel","msg":"unhandled error"}`; event still `published` afterwards. | Map `55P03` and `57014` to `503 unavailable` (code already exists in `ERROR_CODES`) with `retry-after: 1`; the caller retries safely because the cancel is atomic and refund/order creation are idempotent. |
| C2 | note | `src/events/routes.ts:81,107,148,164`, `src/orders/core.ts:144,160` | Only `withTx` retries `40P01`. These paths use bare `sql.begin` (event PATCH, publish, ticket type create/PATCH which also call `promote`; `expireOrder`/`expireDue` used by the sweeper, GET order, buy and join). By the lock-order audit below they cannot deadlock with the rest, and 25 rounds of PATCH/quantity/start races plus 4 storms produced none, but PostgreSQL logged 11 `deadlock detected` at 17:24:07-17:24:22 UTC (a burst, before this gate; consistent with the pre-D68 `FOR UPDATE` event lock that T05-47 found). If one ever recurs on these paths it is a 500. | `docker compose logs db \| grep -c "deadlock detected"` = 11 before and after this review (no new ones from ~3,000 concurrent requests). | Cheap hedge: route those five `sql.begin` calls through `withTx`. |
| C3 | note | `scripts/check-invariants.sql` I1, I2, I12 | The shared database already holds 35 `I1 held drift`, 46 `I2 sold drift` and 23 `I12 waitlist with stock` rows. All I1/I2 rows are fixtures poked with psql (no order items, per the brief). The 23 I12 rows are ticket types that do have orders: 55,132 orders were set to `expired` within 15 s at 17:41:31-17:41:40 UTC (a bulk SQL expiry by another session, not the sweeper: the sweeper expires 500 per tick and promotes), so those waiters were stranded by the SQL, not by the code. I could not reproduce stranding through the API: E8 (join racing a release x20), E6, the release-path matrix and an 8-type single-batch expiry all promoted every waiter. Before/after diff of the invariant output across all my runs: identical (no new rows). | `comm -13 <(sort before) <(sort after)` empty. | Do not fix. Note for the step-9 load runs: clean up by letting the sweeper expire (set `expires_at` in the past), never `status = 'expired'` directly, or I1/I12 will report. |
| C4 | note | `src/events/cancel.ts:13-46` | Cancel is one transaction whatever the size: 600 paid orders, 1,200 tickets, a webhook subscribed: 136 ms, 600 `order.refunded` + 1 `event.cancelled` outbox rows. The plan's 2,000-order exit criterion is comfortably inside budget at this rate; I did not push past 600 orders to stay inside the load limits. | E-big below. | none |

## Static pass: lock order of every transaction of steps 5-7

Global order from `src/orders/core.ts:1-3`: idempotency row -> events -> orders -> ticket_types (id asc) -> tickets / waitlist.

| Transaction | Locks in order | Ordered `FOR UPDATE`? | Verdict |
|---|---|---|---|
| refund `refunds/routes.ts:42-86` | idempotency insert -> order (`:51`) -> types asc (`lockTypes :53`) -> tickets by id (`:57`) -> `promote` (same type, event read unlocked) | yes (`order by id`) | ok |
| event cancel `events/cancel.ts:10-57` after `lockEvent 'update'` (`FOR NO KEY UPDATE`) | event -> all live orders by id (`:13`) -> types by id (`:14`) -> bulk updates | yes | ok; waits behind any in-flight pay/refund (they hold an order) and then sees their commits (later statements take new snapshots) |
| pay `orders/routes.ts:102-122` | order -> types (`lockTypes :114`) -> tickets, ledger, outbox | yes | ok |
| order create `:56-81` | idempotency -> event `FOR SHARE` -> types asc | yes | ok; event `SHARE` conflicts with cancel's `NO KEY UPDATE`, so create and cancel serialize |
| buyer cancel / expiry `core.ts:104-113,143-177` | order(s) by id -> types asc -> `promote` | yes (`order by id ... skip locked`) | ok |
| `promote` `core.ts:124-140` | caller holds the type lock; reads event without lock; `insertOrderLines` inserts an order (FK `KEY SHARE` on event, compatible with `NO KEY UPDATE`) | n/a | ok (this is what D68 fixed) |
| waitlist join `waitlist/routes.ts:30-42` | event `SHARE` -> type `FOR UPDATE` (single row) | n/a | ok |
| waitlist leave `:48-52` | type `FOR UPDATE` only | n/a | ok; excludes `promote`'s head delete |
| check-in `attendees/routes.ts:54-65` | ticket row via guarded `UPDATE` only | n/a | ok; cannot deadlock with refund/cancel |
| import `:126-147` | event `SHARE` -> types asc `FOR UPDATE` -> insert tickets | yes | ok; serialises with cancel (`SHARE` vs `NO KEY UPDATE`) |
| cover PUT `covers/routes.ts:26-30` | `event_covers` upsert, `events.has_cover` update (no event lock before) | n/a | ok; reads event status before the tx (cover on a just-cancelled event is harmless) |
| ledger read `refunds/routes.ts:95` | none (REPEATABLE READ READ ONLY) | n/a | ok |
| event/ticket-type PATCH `events/routes.ts:81,164` | event (`NO KEY UPDATE` / `SHARE`) -> types asc -> `promote` | yes | ok |

Hunted and not found: any path that locks a ticket type then an order; a second connection used inside a transaction
(every handler uses the `tx` handle); in-process state standing in for a DB guarantee; `now()` where
`clock_timestamp()` is needed (all expiry and window checks use `clock_timestamp()`); parsing, hashing or HTTP inside a
transaction (CSV is parsed before `withTx`, `attendees/routes.ts:106-124`); an unordered multi-row `FOR UPDATE`.
Every ledger write: `grep -rn "into ledger" src` shows pay (`orders/routes.ts:118`), refund (`refunds/routes.ts:69`) and
cancel (`events/cancel.ts:40`) only; triggers reject UPDATE/DELETE/TRUNCATE (T05-27).

## Race matrix (all assert the invariant, not timing)

Each run ends with `orgInvariants()` = `scripts/check-invariants.sql` filtered to the run's own ids: **empty in every
case**.

| # | Race | N | Status histogram | Verdict |
|---|---|---|---|---|
| E0a | one ticket, 20 distinct keys (Grader G09) | 20 | `{201:1, 409 invalid_order_state:19}` | ok, ledger refunded once |
| E0b | same key x20 (G10) | 20 | `{201:20}`, one refund id | ok |
| E1 | one order, 10 tickets, 10 parallel refunds with own keys | 10 | `{201:10}`; order `refunded`; summary 7000/7000/0 | ok, no deadlock |
| E2 | refund of 1 ticket vs event cancel, 3-ticket paid order + pending order | 25 rounds | `{201/200:19, 409 invalid_order_state/200:6}`; every round: summary gross 1500 = refunded 1500, net 0 | ok |
| E3 | pay vs event cancel | 25 rounds | `{200/200:19, 409/200:6}`; pay won -> gross = refunded = 1800 and order `refunded`; pay lost -> gross 0, order `cancelled` | ok |
| E4 | 40 buyers vs cancel | 41 | cancel 200, 40x201; no pending left, `sold,held = 0,0` (cancel fired after the creates here; the strict ordering is covered by the 4 storms below and T05-50) | ok |
| E5 | CSV import of 12 vs 15 buyers on 20 units | 16 | import 200 (12), buyers `{201:8, 409 sold_out:7}`, live tickets 20 = quantity | ok, no oversell |
| E6 | head of line leaves while the holder cancels | 25 rounds | leave 204 and next promoted XOR leave 404 and head promoted; never both, never neither | ok |
| E7 | 10 refunds in parallel with 12 waiters | 10 | `{201:10}`; first 10 waiters hold a pending order, waiters 11 and 12 still queued (position 1 and 2) | ok FIFO, one unit one person |
| E8 | join racing a release | 20 rounds | 201 then promoted, or 409 `not_sold_out`; never a waiter with stock | ok |
| E-rel | every release path promotes: quantity +2 with 3 waiters, window reopened by `sales_start` PATCH, window extended by `sales_end` PATCH, event start moved later after a started-event cancel, cancel of a promoted order then pay | 5 scenarios | promoted `[1,1,0]`, `[1,0,0]`, `[1,0,0]`, `[1,0,0]`, chain ok then paid -> summary 400/0/400 | ok |
| E-batch | 8 ticket types each with 1 hold and 2 waiters, all 8 holds expired at once (single sweeper batch) | 8 | 8 of 8 first waiters promoted | ok |
| G22/G23 | expiry chain by `expires_at` poke, 3 waiters | 3 | promoted in order within 0.5-2 s | ok |
| E-big | cancel of an event with 600 paid orders (1,200 tickets) and a subscribed webhook | 1 | `200` in 136 ms; outbox `event.cancelled=1`, `order.refunded=600`; summary 360000/360000/0 | ok |

### Mixed storm with independent ledger recompute (4 runs)

140 buyers each running buy (random type, 1-3 tickets, three ticket types over two events incl. a free type) then
randomly: pay, abandon, cancel the pending order, refund a random prefix of tickets, check in, replay a refund key; plus 3
CSV imports of 5 rows and, mid-run, an owner cancel of event A (fired at 60, 150, 250 and 350 ms). At most 142 requests in
flight. After each run the ledger was recomputed from HTTP data only (all orders from `/orgs/{id}/orders`, all tickets
from `/orders/{id}`: gross = sum of `total_cents` of every order with `paid_at` and total > 0; refunded = sum of unit
price of every void ticket of those orders) and compared with `summary` at `limit` 1, 7 and 100, and with the sum of all
entries read in pages of 7.

| Cancel at | Ops (selected) | gross / refunded / net (recomputed) | summary @1/@7/@100 | pages summed | invariants |
|---|---|---|---|---|---|
| 350 ms | 68 buys, 42 pays, 16 refunds, 10 check-ins, 1 cancel | 52250 / 44500 / 7750 | identical | identical (74 entries) | empty |
| 60 ms | 66 buys, 43 pays, 14 refunds, 6x409 `ticket_void`, 9x409 refund after cancel, 30 joins | 54000 / 50500 / 3500 | identical | identical | empty |
| 150 ms | 67 buys, 45 pays, 19 refunds | 57750 / 52500 / 5250 | identical | identical | empty |
| 250 ms | 63 buys, 41 pays, 24 refunds | 51000 / 44500 / 6500 | identical | identical | empty |

Across the four: 0 responses with status >= 500 and empty invariants. In run 1 (350 ms) I also checked: no duplicate payment
ledger row, no refund row without `refund_id`, waitlists empty, counters `sold + held <= quantity` (`A-paid 60/0/0` after
cancel, `B-paid 40/31/0`, `B-free 25/22/0`).

## Failure injection

| # | Injection | Result |
|---|---|---|
| E9 | an order row of the event locked for 10 s by a stuck psql transaction, then event cancel | cancel waited 8.0 s and answered 500 (finding C1); event stayed `published`, no refund, no ledger row (atomic) |
| E10 | the same lock held 7 s, cancel in flight, then `docker compose restart app` (the single allowed restart) | restart returned in 10.3 s, `/api/health` ok at 10.9 s; SIGTERM drains: the in-flight cancel finished and the client received **200**; afterwards event `cancelled`, 40 refunds, 80 void tickets, no pending orders, invariants empty |
| E10b | the blocked cancel's PostgreSQL backend killed with `pg_terminate_backend` while it waited for the lock (equivalent to an app crash mid-cancel) | client got 500; database after: event `published`, 0 refunds, 0 ledger refund rows, 0 void tickets, 0 cancelled orders, 0 outbox rows (full rollback); retry of the cancel: 200; final: 40 refunds, 40 ledger refund rows, 80 void tickets, outbox 40 `order.refunded` + 1 `event.cancelled` = 41, summary 40000/40000/0, invariants empty |

Stack was healthy at the end (`curl -sf localhost:8080/api/health` -> `{"status":"ok"}`); `db` was never restarted.

## Cleanup

Pending orders from the storm ticket types (16) were expired through `expires_at` so the sweeper released them. Every
other pending order of mine carries the normal 10-minute hold and self-expires. Leftover data of mine: a few thousand free
imported tickets in a handful of test events and a handful of covers (the shared `event_covers` table is 45 MB for 81 covers,
mostly the 5 MB boundary tests of the builder and the Grader).
