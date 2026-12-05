# Step 4 review: Spec Lawyer

HEAD d6e02ba. Code refs are `src/orders/routes.ts` (R) and `src/orders/core.ts` (C). Tests are in `tests/` (T04-nn ids).

| Rule | Spec text (short) | Code | Test | Verdict | Note |
|---|---|---|---|---|---|
| R1 | POST orders: auth, items, Idempotency-Key -> 201 {order,tickets} | R:39-80 | orders T04-01 | ok | curl 201 verified |
| R2 | draft/cancelled/unknown event 404 | R:41-42,65-66 | T04-05/06 | ok | |
| R3 | foreign tt -> 400 validation_error | R:47-50 | T04-08 | ok | one message for all cases |
| R4 | same-type lines summed; > max_per_order -> 400 max_per_order_exceeded | R:30-31,70 | T04-09/10 | **wrong** at quantity > 1000 | M2 |
| R5 | outside sales window / started -> 409 sales_closed | R:65-71 | T04-12/14 | ok | |
| R6 | all-or-nothing sold_out | R:72,C:insertOrderLines | T04-16..18 | ok | |
| R7 | hold ORDER_HOLD_SECONDS, expires_at | C:insertOrderLines | T04-01 | ok | |
| R8 | total 0 -> paid, tickets, no ledger | C:insertOrderLines | T04-03 | ok | |
| R9 | key required, 1-255 printable ASCII | R:43-44 | T04-27 | ok | |
| R10 | same key+body -> original response, same status | R:57-63 | T04-29..31 | ok | byte-identical (free replay checked) |
| R11 | line order/split irrelevant | R:31,51 | T04-32 | ok | |
| R12 | different body -> 409 idempotency_conflict | R:62 | T04-33 | ok | |
| R13 | failed request keeps key free | R:57,76 (tx rollback) | T04-35/36 | ok | |
| R14 | concurrent same key -> one order | R:57 | T04-65/66 | ok | 50-way run: 1 order |
| R15 | keys remembered >= 24 h | sweeper.ts prunes at 48 h | T04-37 | ok | |
| R16 | card 4242 ok / 4000..0002 -> 402 stays pending / else 400 invalid_card | R:100-105 | T04-40/41 | ok | |
| R17 | pay non-pending 409 invalid_order_state | R:103 | T04-43 | ok | |
| R18 | double pay never charges twice | R:102 FOR UPDATE, unique ledger index | T04-68 | ok | |
| R19 | only card_last4 stored, never logged | R:111 | T04-48 | ok | logs grep clean |
| R20 | pay writes one payment ledger row, one ticket per unit | R:109-114 | T04-38/39 | ok | |
| R21 | past expires_at: pay/cancel 409 even if shown pending | R:104,129 | T04-76, slow | ok | |
| R22 | cancel pending releases at once; non-pending 409 | R:126-131 | T04-51/52 | ok | |
| R23 | unpaid past expiry -> expired, inventory released | sweeper.ts, C:expireOrder | slow T04-75 | ok for orders; **wrong for `remaining` on event detail** | M1 |
| R24 | ticket code >= 128 bits | DB default uuid x2 (migrations/004) | T04-25 | ok | 64 hex chars; `newTicketCode` in lib/ids.ts is unused |
| R25 | holder_email defaults to buyer | C:issueTickets | T04-26 | ok | |
| R26 | GET order: buyer or org member, else 404 | R:106-ish orderAccess | T04-56 | ok | |
| R27 | pay/cancel non-buyer: member 403, others 404 | orderAccess | T04-46/53 | ok | |
| R28 | /me/orders, /me/tickets, /orgs/{id}/orders paginated | R:152-175 | T04-57..59 | ok | |
| R29 | limit>100 -> 100; <1, junk cursor -> 400 | pagination.ts | pagination.test | ok | |
| R30 | order.paid webhook, no ticket codes | C:emit | T04-49 | ok | |

## Precedence matrix (observed on the live stack)
| Request | Status/code |
|---|---|
| POST orders: no token + bad body + no key | 401 unauthenticated |
| unknown event + bad key + bad body | 404 not_found |
| bad key + bad body | 400 validation_error |
| qty 3 > max 2 (and sold out) | 400 max_per_order_exceeded |
| pay: stranger + bad card | 404 |
| pay: owner (non-buyer) + bad card | 403 |
| pay: owner + good card, paid order | 403 |
| pay: buyer + bad card on paid order | 400 invalid_card |
| pay: buyer + decline card on paid order | 409 invalid_order_state |
| cancel: staff / stranger / no token | 403 / 404 / 401 |
| replay on cancelled event | 404 (event outranks replay) |
| pay order of cancelled event | 409 |
| unknown sub-route, unknown id | 404 envelope |

## Findings
| # | Sev | Finding | Repro | Fix |
|---|---|---|---|---|
| M1 | **major** | `remaining` on public and org event detail and ticket-type reads counts an overdue, unswept hold as held. `DECISIONS D17` says "units in pending, unexpired orders"; the plan asked for `sweepEvent` in event detail but `src/events/routes.ts` never calls it (grep: only `orders/routes.ts:52`). Stale until the next 500 ms tick (and indefinitely if the sweeper is wedged, see chaos M1). | Create order, `update orders set expires_at = clock_timestamp() - interval '1 second' where id=...`, then immediately `GET /api/events/{id}`: remaining is still qty-1 in 15 of 15 trials. | Call `sweepEvent(sql, id)` at top of `GET /events/:id`, org event detail and ticket-type reads (one indexed read when nothing is due), or compute `remaining` from unexpired pending orders. |
| M2 | **major** | `quantity` above 1000 (and a total over 50 lines) returns `validation_error`; spec says a total over `max_per_order` is 400 `max_per_order_exceeded`. A test with `max_per_order=1000, quantity=1001`, or qty 2000 vs max 10, expects the specific code. R:30 caps at 1000, R:24 caps at 50 lines. | `POST orders` items `[{tt, quantity: 2000}]` on a tt with max 2 -> `400 validation_error` (expected `max_per_order_exceeded`). | Accept any safe integer >= 1 in `parseItems`, let the `max_per_order` check (R:70) decide; drop or document the 50-line cap and sum merged quantities with a safe-integer guard. |
| m1 | minor | 50-line cap and 1..1000 quantity cap undocumented in DECISIONS. | 51 lines of one tt -> 400 validation_error | add D-entry (or remove with M2). |
| m2 | minor | `paid_at`/cancel `updated_at` can be up to ~7 ms after `expires_at`: overdue check (R:102) and `clock_timestamp()` stamp (R:111) are separate calls. Never a 200 for a request whose lock-time check was past expiry. | 120-order boundary race, 16 paid with paid_at > expires_at, max 7 ms. | stamp `paid_at = least(clock_timestamp(), expires_at)` or document. |
| m3 | minor | `GET /orders/:id` decides to try expiry using the JS clock (`Date.now()+1000`, R:139), not the DB clock. Outcome is still decided by the DB, so no wrong answer on one host. | read R:139 | compare in SQL or always call `expireOrder` when status is pending. |
| m4 | minor | Checklist drift: 1 of 290 rows ticked; OR*, ID*, PAY*, OC* all proven by tests but unticked. Exit criterion "checklist rows updated" not met. | `grep -c '\[x\]' docs/spec-checklist.md` -> 1 | tick rows in step 10 or now. |
| n1 | note | Duplicate `Idempotency-Key` headers are joined with ", " by Node and accepted as one key. | | none |
| n2 | note | No DECISIONS entry for: replay on cancelled event = 404 (documented in plan only), `/me/tickets` includes void tickets, free-order `expires_at` = creation time. | | add entries |

Missing DECISIONS: line/quantity caps (m1), free-order expires_at, /me/tickets void rows.
