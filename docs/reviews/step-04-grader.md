# Step 4 review: Grader

Reviewed at HEAD d6e02ba (steps 5-6 landed during the review; step-4 files in `src/orders/*` changed only by `emitMany` and `promote`). Stack: live, `ORDER_HOLD_SECONDS=600`.
Tests were drafted from `docs/SPEC.md` alone before reading `src/` or `tests/`. File: `docs/reviews/step-04-grader.test.ts` (33 tests).
Run: `node --test --test-concurrency=1 docs/reviews/step-04-grader.test.ts` -> **33 pass, 0 fail, 0 ambiguous** (10.8 s).

| # | Test (group) | Spec sentence | Result | Keep in tests/? |
|---|---|---|---|---|
| 1 | create happy path, hold ttl, remaining drops | "A successful order holds its inventory ... returns expires_at" | pass | no (covered T04-01) |
| 2 | no token beats bad body and missing key | 401 first | pass | no |
| 3 | unknown/draft/cancelled event 404 beats 400 | "draft, cancelled or unknown event returns 404" | pass | no |
| 4 | key missing/empty/256/tab -> 400; 255 ok | "1 to 255 printable ASCII" | pass | no |
| 5 | 13 bad item shapes + malformed JSON -> 400 | validation | pass | no |
| 6 | foreign/unknown tt -> 400 | "doesn't belong to this event" | pass | no |
| 7 | max_per_order boundary, split lines, custom max=1, 400 beats sold_out | "Lines ... added together" | pass | no |
| 8 | all-or-nothing, exact fill | "nothing is held ... sold_out" | pass | no |
| 9 | sales window both sides | sales_closed | pass | no |
| 10 | event already started | sales_closed | pass | no |
| 11 | replay same key | same status, nothing new | pass | no |
| 12 | line order/split equivalence | "Line order and how lines are split don't make a body different" | pass | no |
| 13 | different body -> idempotency_conflict | | pass | no |
| 14 | failed request frees key; per-user keys | | pass | no |
| 15 | 30 concurrent same key -> one order | | pass | no |
| 16 | pay success: tickets, 192+ bit codes, last4, no PAN | | pass | no |
| 17 | decline 402, retry, invalid card matrix (11 values) | | pass | no |
| 18 | double pay 409; 400 beats 409 | | pass | no |
| 19 | 15 concurrent pays | | pass | no |
| 20 | free order paid; mixed order pending | | pass | no |
| 21 | cancel releases at once; then 409s | | pass | no |
| 22 | cancel paid -> 409 | | pass | no |
| 23 | pay vs cancel x10 | | pass | no |
| 24 | permission matrix + 401>404>403>400>409 | | pass | no |
| 25 | member buys/pays own order | | pass | **yes** (not explicit in tests/) |
| 26 | /me/orders pagination contract | | pass | no |
| 27 | /me/tickets | | pass | no |
| 28 | /orgs/{id}/orders | | pass | no |
| 29 | 50-way race for 5 units | | pass | no |
| 30 | mixed pay/cancel/buy storm counters | | pass | **yes** |
| 31 | overdue order via psql: pay/cancel 409, GET expired, inventory released | | pass | **yes** (no 3 s stack needed) |
| 32 | 300 ms-hold boundary on the 600 s stack | | pass | **yes** (runs in default suite) |
| 33 | malformed pay/create bodies never 5xx | | pass | no |

## Failures
None. Test 31/32 depend on `psql` against the `orders` table (fixture dependency, not a defect).

## Gaps the black-box suite could not test (see other reports)
- Event/ticket-type detail `remaining` is stale until the sweeper ticks (Spec Lawyer M1).
- `quantity` above 1000 gives `validation_error`, not `max_per_order_exceeded` (Spec Lawyer M2).

Missing helper capability (minor): no `expireNow(orderId)` helper; tests 31/32 inline the psql update.
