# Step 06: Waitlist and promote()

← [master](README.md) · [review protocol](review-protocol.md) · prev [step-05-refunds-ledger.md](step-05-refunds-ledger.md) · next [step-07-checkin-csv-covers.md](step-07-checkin-csv-covers.md)

## Goal

Turn the `promote()` stub from step 04 into the real thing and add the three waitlist routes. Every path that
frees inventory (order cancel, hold expiry, refund, quantity increase, and any change that reopens a closed
sales window) must hand the freed unit to the head of the line before any public buyer can see it. The
invariant the whole step defends: **a non-empty waitlist implies `remaining = 0` for every open ticket type**,
and each released unit promotes exactly one person, first come first served, without a race.

## Time box (from master)

15:10 to 15:40 ET (30 min). Tests first (8 min), `promote()` and routes (12 min), step 03 hook-ups (3 min),
chain test on the slow stack (4 min), commit and launch the three-reviewer gate (3 min). While reviews run,
start step 07 tests. Behind-schedule rule: keep the three concurrency rows (join positions, release race,
leave vs promote); cut `edge` rows first.

## Spec sections

`docs/SPEC.md`: "API: refunds, ledger and waitlist" (Waitlist bullets and the three route rows), "API: orders
and payments" ("Released inventory goes to the waitlist first", free orders, `ORDER_HOLD_SECONDS`), "API:
events and ticket types" (Cancelling an event clears the waitlist, sales windows, `remaining`), "Webhooks"
(`waitlist.promoted`; no ticket codes), "Runtime contract" (precedence). Checklist rows: WL1-WL16, OR15, OC11,
T9 (quantity increase half), T12, T13, W19 (`waitlist.promoted`), N10.

## Research to read (doc + section)

- `00-build-plan.md` locked decisions (lock order, porsager, expiry design).
- `01-concurrency-schema.md`: section 1 (`waitlist_entries` DDL, `seq` identity), section 3 (e) `promote()` and
  the "waitlist non-empty implies remaining 0" invariant, (j) join, leave, position, promotion, (l) quantity
  change calls `promote`, section 5 pitfalls 2, 12.
- `03-time-webhooks-jobs.md`: C1 (principles), C2 (`promoteWaitlist`, `afterRelease`, "event already started"
  and "public sale gating" notes), D1 (window predicate, `sales_closed` before `not_sold_out`), decision 8
  (a free promotion emits both `waitlist.promoted` and `order.paid`).
- `02-security.md`: 1.4 "Waitlist" row (scoped join, caller-only me/leave), 8.2 (waitlist IDOR probes).
- `04-harness/test-plan.md`: "Concurrency tests" 10 (waitlist promotion) and the WL checklist rows.

## Prerequisites

- Step 04: `insertOrderLines` (total 0 path issues tickets and emits `order.paid`), `issueTickets`,
  `releaseOrderLocked` (calls `promote` after the `held` decrement), `expireOrder`, `sweepEvent`, sweeper,
  `lockTypes`, `emit`, `check-invariants.sh`, and `promote()` as a documented no-op.
- Step 05: `waitlist_entries` table exists (migration 0051); refund path already calls `promote`; event cancel
  already clears the table. Step 03: ticket-type PATCH and event PATCH exist.
- Test helpers: `soldOutTt(qty)` (creates a published event with one ticket type of `qty` and buys it out with
  paid or pending orders, returning the order ids per buyer), `join`, `leave`, `me`, plus `psql()`. A psql helper
  `startEventInPast(eventId)` (`UPDATE events SET starts_at = now() - interval '1 hour', ends_at = now() +
  interval '1 hour', starts_local/ends_local untouched` for the "event started" rows).

## Files to create or change

```
src/waitlist/routes.ts        POST / DELETE /events/{eventId}/ticket-types/{ttId}/waitlist, GET .../waitlist/me
src/waitlist/queue.ts         joinTx, leaveTx, positionOf(sql, ttId, userId)
src/inventory/promote.ts      (change) the real promote(sql, ttId, ev): replaces the step 04 no-op
src/orders/guards.ts          (change) publishedTicketType (preValidation: published event and ticket type of that event, else 404)
src/events/routes.ts          (change, step 03 file) ticket-type PATCH calls promote() under the type lock after every
                              update; event PATCH re-promotes the types that have waiters (see step 5 below)
scripts/check-invariants.sql  (change) append the step 06 branches
tests/
  waitlist.test.ts            join, leave, me, positions, access (T06-01..15)
  waitlist-promotion.test.ts  promotion rules over HTTP (T06-17, 19..27, 29..32)
  slow/waitlist-chain.test.ts chains driven by hold expiry (needs ORDER_HOLD_SECONDS=3) (T06-16, 18, 28, 42, 44, 45)
  conc/waitlist.test.ts       T06-33..41, 46
  db.test.ts                  (extend) T06-43 promoted-order outbox rows, started-event no-promotion
```

## Instructions

Carry-over rules: porsager `sql.begin` handle only; `lockTypes` before multi-row type updates; database clock
only; no second connection inside a transaction. Lock order stays idempotency, event, order, ticket types
(asc), rest. `waitlist_entries` rows are "rest": they are only touched while the ticket type row is locked.

### 1. `promote(sql, ttId, ev)` (the only place waitlist rows are consumed)

Precondition (assert in a comment and in a test): the caller holds `FOR UPDATE` on the `ticket_types` row.
All five release paths already do (cancel and expire through `releaseOrderLocked`, refund, quantity PATCH,
event PATCH reopen).

```ts
export async function promote(sql, ttId: string, ev: { id: string; org_id: string; status: string; started: boolean }) {
  if (ev.status !== 'published' || ev.started) return;                 // no promotions after start or cancel; entries just sit
  for (;;) {
    const [tt] = await sql`SELECT id, price_cents, quantity - sold - held AS rem,
          (sales_start IS NULL OR clock_timestamp() >= sales_start) AND (sales_end IS NULL OR clock_timestamp() < sales_end) AS open
          FROM ticket_types WHERE id = ${ttId}`;
    if (tt.rem <= 0 || !tt.open) return;                                // nothing to give, or the window is closed
    const [w] = await sql`DELETE FROM waitlist_entries
          WHERE id = (SELECT id FROM waitlist_entries WHERE ticket_type_id = ${ttId} ORDER BY seq LIMIT 1)
          RETURNING user_id`;                                           // safe: leave() also takes the type lock, so no concurrent DELETE
    if (!w) return;                                                     // nobody waiting: the unit goes back on public sale
    const order = await insertOrderLines(sql, { userId: w.user_id, event: ev,
          lines: [{ tt: ttId, n: 1, price: tt.price_cents }], source: 'waitlist', key: null });
    await emit(sql, ev.org_id, 'waitlist.promoted', { order: publicOrder(order), ticket_type_id: ttId });
  }
}
```

Behaviour that falls out (and must be tested):
- Price > 0: `insertOrderLines` makes a `pending` order for 1 ticket with `expires_at = clock_timestamp() +
  ORDER_HOLD_SECONDS` and `held + 1`; the promoted user pays or cancels it like any order. It appears in their
  `/me/orders` with `source` hidden (not exposed in the API).
- Price = 0: `insertOrderLines` creates the order `paid` with a ticket and emits `order.paid`; `promote` then
  emits `waitlist.promoted`. No ledger row. Two outbox events for one promotion is intended (03 decision 8).
- The loop is driven by `rem`, so releasing 3 units promotes 3 people (or fewer if the line is shorter), each
  with their own 1-ticket order, in `seq` order. Surplus units stay `remaining` and are public (waitlist empty).
- A promoted order that expires or is cancelled goes through `releaseOrderLocked`, which calls `promote` again:
  the chain continues with no extra code. Chain depth is bounded by the waitlist length.
- Nothing here depends on idempotency; the promoted order has `idempotency_key NULL` and no `idempotency_keys` row.

### 2. `POST /api/events/{eventId}/ticket-types/{ttId}/waitlist` (join)

`access: 'auth'`, `preValidation: publishedTicketType` (plain read; event not published, unknown, malformed
ids, or the ticket type belongs to another event: all 404 `not_found`, one body). No request body is read (an
empty or absent body, with or without a JSON content type, must work). Precedence: 401 > 404 > 409.

```ts
await sweepEvent(eventId);                                              // outside any txn: release overdue holds first
const r = await withTx(async (sql) => {
  const [ev] = await sql`SELECT id, org_id, status, (clock_timestamp() >= starts_at) AS started
                          FROM events WHERE id = ${eventId} FOR SHARE`;
  if (!ev || ev.status !== 'published') throw notFound();               // cancelled/draft raced in: 404
  const [tt] = await sql`SELECT id, quantity - sold - held AS rem,
        (sales_start IS NULL OR clock_timestamp() >= sales_start) AND (sales_end IS NULL OR clock_timestamp() < sales_end) AS open
        FROM ticket_types WHERE id = ${ttId} AND event_id = ${eventId} FOR UPDATE`;   // the SAME lock buy/release/leave use
  if (!tt) throw notFound();
  if (ev.started || !tt.open) throw appErr(409, 'sales_closed');        // 03 D1: closed beats not_sold_out
  if (tt.rem > 0) throw appErr(409, 'not_sold_out');
  const [row] = await sql`INSERT INTO waitlist_entries(ticket_type_id, user_id) VALUES (${ttId}, ${user.id})
                           ON CONFLICT (ticket_type_id, user_id) DO NOTHING RETURNING seq`;
  if (!row) throw appErr(409, 'already_on_waitlist');
  const [{ position }] = await sql`SELECT count(*)::int AS position FROM waitlist_entries
                                    WHERE ticket_type_id = ${ttId} AND seq <= ${row.seq}`;
  return { position };                                                  // 201 { position }
});
```

Why the type lock: it makes "is it sold out?" atomic with release plus promotion (nobody joins a list that
should have been served), and it serialises joiners, so commit order equals lock order equals `seq` order and
the positions returned in responses are unique and contiguous even under 30 parallel joins.
Event `FOR SHARE` keeps cancel and PATCH out for the duration. A user may join while holding their own pending
or paid order for the same type (decision; spec silent).

### 3. `DELETE .../waitlist` (leave) and `GET .../waitlist/me`

Both: `access: 'auth'`, `preValidation: publishedTicketType` (404 otherwise), caller-scoped (no user id is ever
read from the request).

- Leave: `withTx`: `SELECT 1 FROM ticket_types WHERE id = ${ttId} FOR UPDATE` (mutual exclusion with `promote`,
  required for the `LIMIT 1` delete to be race-free), then `DELETE FROM waitlist_entries WHERE ticket_type_id =
  ${ttId} AND user_id = ${user.id}`; zero rows: 404 `not_found`; else `204`. Leaving then rejoining puts the
  user at the back of the line.
- Me: no lock. `SELECT count(*)::int AS position FROM waitlist_entries WHERE ticket_type_id = ${ttId} AND seq <=
  (SELECT seq FROM waitlist_entries WHERE ticket_type_id = ${ttId} AND user_id = ${user.id})`; no own row: 404;
  else `200 {position}`. Positions are derived, never stored, so everyone behind a leaver or a promoted user
  moves up automatically. After promotion `me` is 404.

### 4. Hooking every release path (do not skip, the invariant depends on it)

| Path | Where | Status |
|---|---|---|
| Buyer cancel, hold expiry (sweeper and lazy) | `releaseOrderLocked` | wired in step 04, live now |
| Refund | refund tx step "promote()" | wired in step 05, live now |
| Event cancel | clears waitlist, never calls promote | step 05 |
| Quantity increase and any other ticket-type PATCH | step 03 `PATCH .../ticket-types/{ttId}`: after the guarded UPDATE, still under the type lock, call `promote(sql, ttId, ev)` unconditionally (no-op when nothing to give); covers `quantity` up, `sales_start`/`sales_end` moved so the window reopens | change here |
| Event PATCH that moves `starts_at` later (reopens sales) | step 03 event PATCH (already `FOR UPDATE` on the event): after the update, `SELECT id FROM ticket_types WHERE event_id = ${id} AND id IN (SELECT ticket_type_id FROM waitlist_entries) ORDER BY id FOR UPDATE`, then `promote` each ascending | change here |
| Imported tickets, orders, pays | never release inventory | n/a |

### 5. `scripts/check-invariants.sql` additions

```sql
UNION ALL
SELECT 'waitlist_with_stock', tt.id, (tt.quantity - tt.sold - tt.held)::text FROM ticket_types tt JOIN events e ON e.id = tt.event_id
 WHERE EXISTS (SELECT 1 FROM waitlist_entries w WHERE w.ticket_type_id = tt.id)
   AND tt.quantity - tt.sold - tt.held > 0 AND e.status = 'published' AND clock_timestamp() < e.starts_at
   AND (tt.sales_start IS NULL OR clock_timestamp() >= tt.sales_start) AND (tt.sales_end IS NULL OR clock_timestamp() < tt.sales_end)
UNION ALL
SELECT 'waitlist_on_closed_event', w.id, e.status FROM waitlist_entries w JOIN ticket_types tt ON tt.id = w.ticket_type_id
  JOIN events e ON e.id = tt.event_id WHERE e.status <> 'published'
UNION ALL
SELECT 'promoted_order_not_single', o.id, '' FROM orders o WHERE o.source = 'waitlist'
 AND coalesce((SELECT sum(quantity) FROM order_items WHERE order_id = o.id), 0) <> 1
UNION ALL
SELECT 'promoted_and_still_waiting', o.id, '' FROM orders o JOIN order_items oi ON oi.order_id = o.id
  JOIN waitlist_entries w ON w.ticket_type_id = oi.ticket_type_id AND w.user_id = o.user_id
 WHERE o.source = 'waitlist' AND o.created_at > w.created_at
```

The last branch catches a user who was promoted yet is still queued (a promote or leave race bug).

### 6. Wire-up

Register routes under `/api`; add them to the access registry test and the IDOR sweep. Event detail and
ticket-type GET already call `sweepEvent` (step 04), so `remaining` shown to a joiner is exact.

## Test matrix

Helper `soldOutTt(qty)` fills the type with distinct buyers so the waitlist tests control who holds what.
Concurrency rows state N and the invariant.

| ID | What | Expected | Type | File |
|---|---|---|---|---|
| T06-01 | Join a sold-out type; second user joins | 201 `{position:1}`, then `{position:2}` [WL1, WL5] | spec | waitlist |
| T06-02 | Sold out via paid orders; via pending orders (held); via psql-inserted import tickets | join works in all three [WL3] | spec | waitlist |
| T06-03 | Join while `remaining > 0` | 409 `not_sold_out` [WL3] | spec | waitlist |
| T06-04 | Join twice | 409 `already_on_waitlist`; position unchanged [WL4] | spec | waitlist |
| T06-05 | Draft, cancelled, unknown event; ticket type of another event (same org); of another org's event; malformed ids | 404 `not_found`, identical body [WL2] | spec | waitlist |
| T06-06 | Event already started (`startEventInPast`); type `sales_end` in the past; type `sales_start` in the future | 409 `sales_closed`, also when sold out (wins over `not_sold_out`) [WL2] | spec | waitlist |
| T06-07 | No token, bad token, expired and logged-out tokens, with bad ids | 401 (401 outranks 404) | spec | waitlist |
| T06-08 | Positions shift: users A,B,C; A leaves | B 1, C 2 via `me`; leaver `me` 404 [WL6] | spec | waitlist |
| T06-09 | Leave: 204; leave again 404; never joined 404; leave then rejoin lands last [WL7] | pass | spec | waitlist |
| T06-10 | `me`: on list 200 `{position}`; not on list 404; after promotion 404 [WL8] | pass | spec | waitlist |
| T06-11 | Same user on two ticket types of one event | independent positions | edge | waitlist |
| T06-12 | User with their own pending/paid order of that type joins | allowed (decision) | edge | waitlist |
| T06-13 | Join with `Content-Type: application/json` and empty body; with a junk body; with no content type | 201 each (body ignored) | edge | waitlist |
| T06-14 | Caller scoping: `?user_id=other` on `me`/leave ignored; other user's token never sees the first user's position | pass | security | waitlist |
| T06-15 | IDOR sweep: tenant B's token on every waitlist route with tenant A's ids | 404 for unpublished/foreign; own-scope behaviour only | security | waitlist |
| T06-16 | Expired holds: type sold out by a 3 s pending order; join while held; join again after expiry + sweep | first join 201; once expired the waiter is promoted and `me` is 404 (not `not_sold_out` noise) [WL9] | edge | slow/waitlist-chain |
| T06-17 | Buyer cancels a pending order | first in line gets a `pending` order for 1 ticket, `expires_at` ~ now + hold, removed from list; others shift; `remaining` stays 0 [WL9] | spec | waitlist-promotion |
| T06-18 | Hold expiry (sweeper) releases | first in line promoted without any request from them [WL9] | spec | slow/waitlist-chain |
| T06-19 | Owner refunds a ticket | first in line promoted [WL9, RF5] | spec | waitlist-promotion |
| T06-20 | Quantity PATCH +3 with 5 waiting | exactly 3 promoted in order; `remaining` 0; 2 left, positions 1,2 [WL10, T9] | spec | waitlist-promotion |
| T06-21 | Cancel an order of qty 3 with 5 waiting | 3 distinct users promoted, one 1-ticket order each, FIFO [WL10] | spec | waitlist-promotion |
| T06-22 | Release 3 units with 1 waiting | 1 promoted; `remaining` 2; a public buyer can now buy 2 (201) [WL10, OR15] | spec | waitlist-promotion |
| T06-23 | Free ticket type (price 0), sold out, waiter | promoted order is `paid` with a ticket; `/me/tickets` shows it; no ledger row (psql); no `pending` order [WL11] | spec | waitlist-promotion |
| T06-24 | Pay a promoted order with the good card | 200 normal; ledger payment row [WL15] | spec | waitlist-promotion |
| T06-25 | Promoted user cancels their order | next in line promoted (chain) [WL12] | spec | waitlist-promotion |
| T06-26 | Promoted order appears in the user's `/me/orders` (`pending`, 1 item) and the order has no idempotency key row [WL15] | pass | spec | waitlist-promotion |
| T06-27 | Public buyer after a release while waiters exist | 409 `sold_out`, `remaining` 0; waiter promoted [WL13] | spec | waitlist-promotion |
| T06-28 | Chain by expiry: qty 1, waiters A,B,C, hold 3 s | A promoted, expires, B promoted, expires, C promoted; each within one sweeper tick; `/me/orders` shows the three promoted orders [WL12] | spec | slow/waitlist-chain |
| T06-29 | Last waiter promoted then cancels | unit returns to public sale: public buy 201 [WL13] | spec | waitlist-promotion |
| T06-30 | Event cancel with waiters (step 05 route) | all `me` 404; no promoted orders exist; `waitlist_entries` empty [WL16] | spec | waitlist-promotion |
| T06-31 | Event started (psql moves `starts_at` into the past) then a pending order is cancelled | no promotion; entries stay [WL2] | edge | waitlist-promotion + db |
| T06-32 | Type sales window closed at release time (psql sets `sales_end` past) | no promotion; entries stay; reopening via ticket-type PATCH promotes | edge | waitlist-promotion |
| T06-33 | 30 distinct users join a sold-out type in parallel (N=30) | all 201; positions are exactly the set 1..30, unique; `me` agrees; invariants empty [WL5] | concurrency | conc/waitlist |
| T06-34 | Same user joins in parallel, N=10 | exactly one 201, nine 409 `already_on_waitlist` [WL4] | concurrency | conc/waitlist |
| T06-35 | Qty 2 sold out, 5 waiting; cancel both orders concurrently while 20 public buyers race (N=22) | exactly 2 promoted (positions 1,2), all public buyers 409 `sold_out`, `remaining` 0, remaining waiters shifted to 1..3 [WL9, WL14] | concurrency | conc/waitlist |
| T06-36 | Head of line leaves while a release promotes, 20 rounds | each round: leaver gets 204 XOR was promoted (leave 404); never both; the next person is promoted when the head left first; invariants empty | concurrency | conc/waitlist |
| T06-37 | Join racing a release, 20 rounds (user joins at the instant a hold is cancelled) | result is 409 `not_sold_out` or 201 followed by promotion; never a waiter on a type with stock (`waitlist_with_stock` empty) | concurrency | conc/waitlist |
| T06-38 | 10 refunds on a 10-ticket order with 10 waiters in parallel (N=10) | exactly 10 promotions, one per unit, FIFO, none twice | concurrency | conc/waitlist |
| T06-39 | Parallel pay and cancel of promoted orders causing a chain (N=20) | no user promoted twice; invariants empty | concurrency | conc/waitlist |
| T06-40 | Quantity PATCH racing joiners (N=20 joins + 1 PATCH +5 on a full type) | no waiter left with stock after quiesce; promoted count = units added minus public buys | concurrency | conc/waitlist |
| T06-41 | Leave by 15 different users in parallel while one release occurs | every position afterwards contiguous from 1; promoted one person; no `position` gaps | concurrency | conc/waitlist |
| T06-42 | Promoted-order expiry boundary: promoted user pays at `expires_at` +-100 ms (slow stack) | no 200 after expiry; next in line promoted exactly once | concurrency | slow/waitlist-chain |
| T06-43 | `waitlist.promoted` outbox rows (psql inserts a subscribed webhook): one per promotion; payload `{order, ticket_type_id}`, no `code`; free tt also emits `order.paid` [W19] | pass | spec | db |
| T06-44 | `docker compose restart api` between two chained expiries | chain continues after boot; each waiter promoted once; invariants empty | concurrency | slow/waitlist-chain |
| T06-45 | Sweeper-created promotions: after A's hold expires, the new order for B has `expires_at` ~ expiry time + hold, not A's | pass | edge | slow/waitlist-chain |
| T06-46 | Whole-suite `check-invariants.sh` after every concurrency file | empty | concurrency | conc/waitlist |

## Documentation updates

README (extend the inventory section with "Waitlist"): the invariant, who calls `promote`, why join, leave and
release all take the ticket type lock, how positions are derived.

DECISIONS.md entries (proposed text):

1. "`promote()` runs under the ticket type row lock inside the transaction that frees the unit (cancel, expiry,
   refund, quantity or window change). While the waitlist is non-empty, `remaining` is 0, so a public buyer can
   never take a released unit."
2. "Joining requires a published, not started event and an open sales window on the type: otherwise 404 or
   `sales_closed` (which wins over `not_sold_out`). Duplicate join is `already_on_waitlist`."
3. "Position is derived from `seq` (identity order), never stored. Joins serialise on the ticket type lock, so
   positions in responses are unique and contiguous."
4. "A user may join while holding their own order for the same type. Leaving and rejoining goes to the back."
5. "A promoted order is a normal 1-ticket order (`pending` for priced types, `paid` for free ones), holding for
   `ORDER_HOLD_SECONDS`, with no idempotency key."
6. "No promotion happens once the event has started, is cancelled, or the type's sales window is closed;
   entries stay and are served if a later PATCH reopens sales."
7. "`waitlist.promoted` carries `{order, ticket_type_id}`; a free promotion also emits `order.paid`."
8. "`GET .../waitlist/me` and leave 404 when the event is not published; both work after the event started."

Checklist rows to tick: WL1-WL16, OR15, OC11, T9 (increase half), T12, T13, W19 (`waitlist.promoted`), N10
(waitlist half).

## Review gate

Three reviewers in parallel on Sonnet, `run_in_background: true` (master table: Chaos Engineer, Spec Lawyer,
Grader). Builder fixes every `blocker` and `major` before the next commit.

### Chaos Engineer (`chaos-engineer`)

Probes:
- Verify `promote()` is only reachable with the type lock held; find any caller that releases inventory
  without it (cancel, expire, refund, quantity PATCH, window PATCH, event PATCH).
- 30 parallel joins; same user x10; cancel x2 plus 20 public buyers; head leaves during release; join racing
  release; 10 refunds with 10 waiters; chain of expiries with a restart in the middle; run
  `check-invariants.sh` after each and report `waitlist_with_stock` and `promoted_and_still_waiting` output.
- Look for the LIMIT 1 plus concurrent DELETE hazard (a leave that does not take the type lock).
- Look for a lost promotion: a released unit with a waiter where no path calls `promote` (event PATCH, window
  reopen, `sales_start` edits).
- Deadlock hunt: promote runs inside refund and expiry transactions that already hold type locks; confirm no
  new lock is taken out of order (promote touches only the same type, event read is unlocked).

Spawn prompt:
```
You are the Chaos Engineer reviewer for Gatehouse step 6. Read .claude/agents/chaos-engineer.md for your
method, docs/plan/step-06-waitlist.md for what was built, docs/SPEC.md sections "API: refunds, ledger and
waitlist" (Waitlist) and "API: orders and payments" (Expiry and cancellation), and docs/spec-checklist.md
rows WL1-WL16, OR15, OC11, N10. The stack is running on http://localhost:8080 (you may run `docker compose
restart api` because your method says so; do not run down -v). Do not edit files under src/, migrations/ or
tests/. Write your report to docs/reviews/step-06-chaos-engineer.md using the severity table in
docs/plan/review-protocol.md. Every finding needs a repro. Return a 5-line summary: counts per severity and
the top 3 findings.
```

### Spec Lawyer (`spec-lawyer`)

Probes:
- Walk each Waitlist bullet: join rules (published, not started, `remaining` 0), codes `not_sold_out`,
  `already_on_waitlist`, `sales_closed`, 404s; positions start at 1 and shift; leave 404 when absent; `me` 404.
- Promotion bullets: first in line gets a `pending` order for exactly 1 ticket holding `ORDER_HOLD_SECONDS`,
  removed from the list, `waitlist.promoted` fired; free type gives `paid`; one unit one person; chain after
  expiry or cancel; public sale only when the waitlist is empty.
- Triggers of release: cancel, expiry, refund (and quantity increase) all promote; event cancel clears and
  never promotes.
- Precedence 401 > 404 > 409 on each route; response shapes (`{position}`, 204 no body).

Spawn prompt:
```
You are the Spec Lawyer reviewer for Gatehouse step 6. Read .claude/agents/spec-lawyer.md for your method,
docs/plan/step-06-waitlist.md for what was built, docs/SPEC.md sections "API: refunds, ledger and waitlist"
(Waitlist), "API: orders and payments" (Expiry and cancellation, Creating an order) and "API: events and
ticket types" (Cancelling an event), and docs/spec-checklist.md rows WL1-WL16, OR15, OC11, W19. The stack is
running on http://localhost:8080 (do not restart it unless your method says so). Do not edit files under
src/, migrations/ or tests/. Write your report to docs/reviews/step-06-spec-lawyer.md using the severity
table in docs/plan/review-protocol.md. Every finding needs a repro. Return a 5-line summary: counts per
severity and the top 3 findings.
```

### Grader (`grader`)

Probes (does not read code first): from the spec alone, write 15 to 30 black-box tests: join/leave/me
happy path and every error code, positions shifting, sold-out-then-cancel promotion, refund promotion, free
type promotion, chain on expiry (use the short-hold stack), public buyer blocked while waiters exist,
event-cancel clears the list, 20-way parallel joins, double join race, release vs public buyers race. Report
failures; propose keepers for `tests/`.

Spawn prompt:
```
You are the Grader reviewer for Gatehouse step 6. Read .claude/agents/grader.md for your method,
docs/plan/step-06-waitlist.md for what was built (read it AFTER drafting your tests from the spec),
docs/SPEC.md sections "API: refunds, ledger and waitlist" (Waitlist) and "API: orders and payments", and
docs/spec-checklist.md rows WL1-WL16, OR15, OC11. The stack is running on http://localhost:8080 (do not
restart it unless your method says so). Do not edit files under src/, migrations/ or tests/. Write your
report to docs/reviews/step-06-grader.md using the severity table in docs/plan/review-protocol.md, plus any
ready-to-commit test file at docs/reviews/step-06-grader-tests.ts. Every finding needs a repro. Return a
5-line summary: counts per severity and the top 3 findings.
```

## Exit criteria

- [ ] `promote()` replaces the stub; every release path in Instructions section 4 calls it under the type lock.
- [ ] `npm test`, `npm run test:conc` and `npm run test:slow` green (steps 01 to 06).
- [ ] `check-invariants.sh` empty after the whole suite, including `waitlist_with_stock` and
      `promoted_and_still_waiting`.
- [ ] 30 parallel joins return the positions 1..30 exactly once, 3 runs in a row.
- [ ] Chain-by-expiry test passes with the 3 s hold stack.
- [ ] Three reviews filed; zero open blockers or majors; minors logged.
- [ ] README, DECISIONS entries 1-8 and checklist rows updated; committed and pushed
      (`feat(step6): waitlist and promote`).

## Risks and fallbacks

- The invariant breaks silently when a new inventory-releasing path forgets `promote`. Mitigation: the
  `waitlist_with_stock` invariant runs after every concurrency file, and the reviewer probe lists the paths.
- Event PATCH re-promotion (moving `starts_at` later) is an extra lock sequence (event, then waiting types
  ascending). If it proves risky or slow, drop it: the effect is only that waiters on a reopened event are
  served at the next release; record it in DECISIONS and keep the rest.
- Positions under parallel joins rely on joins serialising on the type lock. If someone "optimises" the join
  by removing the lock, duplicates appear; the 30-join test is the tripwire.
- Hold-expiry chains depend on the sweeper tick (500 ms). Slow-stack tests allow hold + 2 s per link; if flaky,
  raise the per-link wait, never the production tick.
- A leave that skips the type lock can make `LIMIT 1` in `promote` return zero rows while others still wait;
  the fallback is the self-healing `rem`-driven loop plus the next release, but treat it as a bug.
- If promotion of free types feels double-counted (two outbox events), keep it: hidden webhook tests count per
  event type, and `order.paid` for a free promotion is consistent with the free-order rule.
