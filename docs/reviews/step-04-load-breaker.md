# Step 4 review: Load Breaker

Seed (own org, via API): 100 published events, 5,000 paid orders, 10,000 tickets, 5,000 ledger rows, plus ~280k other rows from earlier steps' tests in the same DB. `ANALYZE` run. Load: custom node fetch generator (autocannon is not installed), 50 connections, 15 s per route, rotating ids, valid tokens. Stack shared with another session running tests, so numbers are slightly pessimistic. LOG_LEVEL default.

## Routes
| Route | req/s | p50 ms | p95 ms | p99 ms | non-2xx | Result |
|---|---|---|---|---|---|---|
| GET /events (default limit) | 4254 | 10.8 | 20.3 | 30.2 | 0 | PASS |
| GET /events/{id} | 12038 | 3.8 | 7.2 | 10.6 | 0 | PASS |
| GET /orders/{id} buyer | 9200 | 5.0 | 9.3 | 13.0 | 0 | PASS |
| GET /orders/{id} org owner | 9238 | 4.9 | 9.5 | 14.1 | 0 | PASS |
| GET /orgs/{id}/orders | 3510 | 13.6 | 20.6 | 26.9 | 0 | PASS |
| GET /me/orders | 3911 | 12.2 | 18.8 | 23.3 | 0 | PASS |
| GET /me/tickets | 6653 | 6.8 | 12.8 | 17.5 | 0 | PASS |
| POST orders, 1 hot ticket type | 853 | 52.0 | 112.6 | 158.7 | 0 | PASS |
| POST orders, 20 events | 2016 | 22.2 | 47.6 | 63.5 | 0 | PASS |
| POST orders, replay same key | 1286 | 36.1 | 82.1 | 108.3 | 0 | PASS |
| POST orders, qty 3 (multi) | 658 | 70.6 | 148.4 | 206.2 | 0 | PASS |
| 50 conns all on ONE key per round (49 waiters/round) | n=79k | 8.8 | 17.1 | 23.8 | 0 | PASS; 1586 orders for 1586 rounds; `/health` p95 6 ms, `/me/orders` p95 12 ms during the storm (pool of 20 not starved) |

After load: `pg_stat_activity` 20 idle, none idle-in-transaction; `scripts/check-invariants.sql` clean apart from psql-poked fixtures (see chaos).

## Plans (`EXPLAIN (ANALYZE, BUFFERS)`, all < 1 ms except one)
Sweeper read, sweepEvent read (`orders_ev_expiry`), event published check, own-tt check, idempotency lookup (pkey), event FOR SHARE, tt FOR UPDATE, order access join, order items, order tickets (`tickets_order`), org order page (`orders_org_seq`), me orders (`orders_user_seq`), me tickets (`tickets_holder_seq` on `lower(holder_email)`): all index scans, 0.03-0.14 ms. Org page at seq offset 4900: 4.9 ms (index-only subquery for the cursor value; fine). No seq scans, no N+1 (`itemsFor` batches), no OFFSET.

## Findings
| # | Sev | Finding | file:line | Repro | Fix |
|---|---|---|---|---|---|
| M1 | **major** | `sweepEvent` expires every overdue hold of the event serially, one transaction each, before the buyer's own order. Latency of order creation grows ~1.9 ms per overdue hold, and all concurrent creators repeat the same work. | `src/orders/routes.ts:52`, `src/orders/core.ts:155-158` | 300 overdue holds on one event, then 50 concurrent creates: p50 609 ms, max 624 ms. 1,500 overdue: 2.9 s. | Only sweep when the sold_out check fails (inside the tx, expire due holds for the ticket types involved set-based in one statement), or bound the batch (e.g. 20) and let the sweeper do the rest. Make release set-based (`update orders ... returning`, one `held` update per tt). |
| m1 | minor | Sweeper drains one order per transaction (`for ... await expireOrder`), roughly 500/s at best. A burst of 50k abandoned holds takes minutes (and see chaos M1 for the wedge). | `src/services/sweeper.ts:17-18` | 55k overdue in the live DB | same set-based release |
| n1 | note | No cold-start run (app restarts were limited); first read run after seeding was effectively warm. | | | |
