# Step 05: Refunds, ledger, event cancellation

← [master](README.md) · [review protocol](review-protocol.md) · prev [step-04-orders.md](step-04-orders.md) · next [step-06-waitlist.md](step-06-waitlist.md)

## Goal

Make the books balance under concurrency. Deliver owner-only refunds (idempotent, per-ticket, all-or-nothing),
the append-only ledger with an org-wide `summary`, and the full event-cancellation cascade (void every
non-void ticket including checked-in ones, one refund and one ledger entry per paid order, cancel pending
orders, clear the waitlist, emit `order.refunded` and `event.cancelled` into the outbox). The invariants the
hidden concurrency tests check are `gross_cents == total of every order ever paid` and `refunded_cents ==
total price of every ticket voided by refund or cancellation`; this step makes both true by construction and
proves them with `scripts/check-invariants.sql`.

## Time box (from master)

14:30 to 15:10 ET (40 min). Tests first (10 min), refunds and ledger (15 min), event cancel (10 min), commit
and launch the three-reviewer gate (5 min). While reviews run, start step 06 tests. Behind-schedule rule: the
event-cancel storm and refund races are never cut; trim `edge` rows first.

## Spec sections

`docs/SPEC.md`: "API: refunds, ledger and waitlist" (Refunds, Ledger bullets, the three tables rows),
"API: events and ticket types" (Cancelling an event bullet, `event_cancelled` rules), "Domain model and roles"
(Permissions: refunds and ledger are owner-only, cancel is owner-only), "Runtime contract" (precedence,
idempotency semantics apply to refunds too), "Webhooks" (`order.refunded`, `event.cancelled` payload and "no
ticket codes"), "Non-functional requirements" (ledger p95 over 5,000 entries). Checklist rows: RF1-RF15, ID12,
LG1-LG10, E16-E25, W19 (refund and cancel events), P8, N10 (ledger balance).

## Research to read (doc + section)

- `00-build-plan.md` locked decisions (lock order, no SERIALIZABLE, porsager).
- `01-concurrency-schema.md`: section 1 (refunds, tickets, ledger and trigger DDL, idempotency_keys), section 2
  (`emit`), section 3 (b) idempotency, (f) refunds, (g) event cancellation, section 4 (ledger invariants and the
  audit queries), section 5 pitfalls 1, 3, 10, 12, 16.
- `02-security.md`: 1.4 (refund guard, org-scoped order lookup), 1.6 (ledger trigger), 8.3 (refund probes),
  6.1 (ticket_ids schema).
- `03-time-webhooks-jobs.md`: B3 (emit), C2 (release/promote contract the refund path must call), decision
  list items 7 and 8.
- `05-stack-performance.md`: section 4 "Ledger summary: aggregate, not running totals" (decision: aggregate,
  no `org_ledger_totals` row).
- `04-harness/test-plan.md`: "Concurrency tests" 7 and 8 (refund races, ledger balance).

## Prerequisites

- Step 04 green: `orders`, `order_items`, `tickets`, `refunds` (table), `ledger` (table) exist; `releaseOrderLocked`,
  `lockTypes`, `promote()` stub, `emit`, `idempotency.ts` (`canonicalHash`, `KEY_RE`, `idemStart/idemFinish`),
  `withTx`, `publicOrder`, `paginate()` exist; `scripts/check-invariants.*` runs.
- Step 03 owns the cancel route shell (owner-only, status flip, `event_cancelled` guards, public 404). This step
  replaces its handler body with the full cascade; the route, guard and tests of step 03 must stay green.
- Test helpers: `buy`, `pay`, `publishedEvent`, plus new `refund(token, orgId, orderId, ticketIds, idem?)`,
  `ledger(token, orgId, query?)`, `cancelEvent(token, orgId, eventId)`, and `psql()` from step 04.
- Check-in does not exist yet (step 07). Tests that need a `checked_in` ticket set it with psql
  (`UPDATE tickets SET status='checked_in', checked_in_at=now() WHERE id=...`) and are re-asserted over HTTP at
  step 07.

## Files to create or change

```
migrations/
  0050_ledger_triggers.sql   ledger_append_only() function; BEFORE UPDATE OR DELETE row trigger and BEFORE TRUNCATE
                             statement trigger (DDL in 01 section 1); no ON DELETE CASCADE into ledger
  0051_waitlist_table.sql    waitlist_entries table and indexes ONLY (01 section 1). DECISION: created here because event
                             cancel must clear it; step 06 owns the routes and promote()
src/refunds/routes.ts        POST /orgs/{orgId}/orders/{orderId}/refunds
src/refunds/refund.ts        refundTx(): the transaction below
src/ledger/routes.ts         GET /orgs/{orgId}/ledger
src/events/cancel.ts         cancelEventTx(): full cascade (replaces the step 03 handler body)
src/webhooks/outbox.ts       (change) add emitMany(sql, orgId, type, datas[])
src/orders/guards.ts         (change) add orgOrder (preValidation: order whose event belongs to req.org, else 404)
src/orders/serialize.ts      (change) publicRefund, publicLedgerEntry
scripts/check-invariants.sql (change) append the step 05 branches below
tests/
  refunds.test.ts            T05-01..21
  ledger.test.ts             T05-22..29
  event-cancel.test.ts       T05-30..40
  conc/refunds.test.ts       T05-41..44, 45
  conc/event-cancel.test.ts  T05-46, 47, 50, 51
  conc/ledger-storm.test.ts  T05-48..49
  db.test.ts                 (extend) trigger rejects UPDATE/DELETE/TRUNCATE, outbox rows, refund/ledger rows
```

## Instructions

Rules that carry over from step 04: `sql.begin` handle only, `lockTypes` before any multi-row
`UPDATE ticket_types`, database clock only, no `pool.query` inside a transaction, no card or secret in logs.
Global lock order stays: idempotency row, event, order, ticket types (id asc), then tickets and the rest.

### 1. Migrations

`0050_ledger_triggers.sql` (apply as in 01 section 1):

```sql
CREATE OR REPLACE FUNCTION ledger_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'ledger is append-only' USING ERRCODE = '23000'; END $$;
DROP TRIGGER IF EXISTS ledger_no_update_delete ON ledger;
CREATE TRIGGER ledger_no_update_delete BEFORE UPDATE OR DELETE ON ledger FOR EACH ROW EXECUTE FUNCTION ledger_append_only();
DROP TRIGGER IF EXISTS ledger_no_truncate ON ledger;
CREATE TRIGGER ledger_no_truncate BEFORE TRUNCATE ON ledger FOR EACH STATEMENT EXECUTE FUNCTION ledger_append_only();
```

`0051_waitlist_table.sql`: `waitlist_entries` DDL from 01 section 1 (`UNIQUE (ticket_type_id, user_id)`, index
`waitlist_tt_seq`). No app code touches it except event cancel in this step.

### 2. `POST /api/orgs/{orgId}/orders/{orderId}/refunds`

Route config `access: 'org:owner'`, `preValidation: [orgOrder]`. Precedence falls out of hook order:
401 (token) > 404 (non-member, unknown or foreign org, order not in this org) > 403 (staff) > 400 > 409. A
staff member hitting a nonexistent order id gets 403, not 404: the role check lives in the access guard that
runs before the resource guard (matches 02 section 1.3; DECISIONS entry 5).

Validation (Fastify, 400 `validation_error`): header `idempotency-key` matches `KEY_RE`; body
`{ticket_ids: string[] minItems 1 maxItems 1000, each maxLength 64}`, unknown fields stripped (so
`amount_cents` in the body is ignored). Duplicates in `ticket_ids` are de-duplicated (not an error); the hash
uses the sorted unique set, so `["a","b"]` and `["b","a","a"]` are the same request. Malformed or unknown ticket
id strings are NOT 404: they are 400 (body error), same message as "ticket belongs to another order".

```ts
const r = await withTx(async (sql) => {
  // 0. idemStart(user, 'refund', key, hash)  -- FIRST statement; hash = canonicalHash('refund', {orderId, ticketIds: sortedUnique})
  //    replay: stored 201 body verbatim; different hash: 409 idempotency_conflict; owner rollback frees the key
  // 1. order, org-scoped, lock
  const [o] = await sql`SELECT id, org_id, user_id, event_id, status, total_cents, paid_at
                          FROM orders WHERE id = ${orderId} AND org_id = ${orgId} FOR UPDATE`;
  if (!o) throw notFound();
  // 2. lock this order's ticket types ascending (keeps the global order and satisfies promote()'s precondition)
  const items = await sql`SELECT ticket_type_id FROM order_items WHERE order_id = ${orderId} ORDER BY ticket_type_id`;
  await lockTypes(sql, items.map(i => i.ticket_type_id));
  // 3. ticket membership (400) BEFORE any 409: plain read, then lock only this order's rows
  const found = await sql`SELECT id, order_id FROM tickets WHERE id = ANY(${ids})`;
  if (found.length !== ids.length || found.some(t => t.order_id !== orderId)) throw appErr(400, 'validation_error');
  const ts = await sql`SELECT id, status, price_cents, ticket_type_id FROM tickets
                        WHERE id = ANY(${ids}) AND order_id = ${orderId} ORDER BY id FOR UPDATE`;
  // 4. 409s, in this order
  if (!['paid', 'partially_refunded'].includes(o.status)) throw appErr(409, 'invalid_order_state');
  if (ts.some(t => t.status === 'void')) throw appErr(409, 'already_refunded');         // void wins when mixed
  if (ts.some(t => t.status === 'checked_in')) throw appErr(409, 'ticket_checked_in');
  // 5. write (everything below is one atomic unit; any throw above or below rolls back every change)
  const amount = ts.reduce((s, t) => s + t.price_cents, 0);                              // from the LOCKED rows, price snapshot
  const [refund] = await sql`INSERT INTO refunds(order_id, org_id, amount_cents) VALUES (${orderId}, ${orgId}, ${amount}) RETURNING *`;
  await sql`UPDATE tickets SET status = 'void', voided_at = clock_timestamp(), void_reason = 'refund', refund_id = ${refund.id}
             WHERE id = ANY(${ids}) AND status = 'valid'`;                               // guard: rowCount must equal ids.length
  if (o.paid_at && o.total_cents > 0)                                                    // free orders: no ledger row (invariant)
    await sql`INSERT INTO ledger(org_id, order_id, type, amount_cents, refund_id, reason)
              VALUES (${orgId}, ${orderId}, 'refund', ${amount}, ${refund.id}, 'refund')`;
  await sql`UPDATE ticket_types tt SET sold = tt.sold - v.n FROM unnest(${tts}::text[], ${ns}::int[]) AS v(id, n) WHERE tt.id = v.id`;
  const ev = await sql`SELECT id, org_id, status, (clock_timestamp() >= starts_at) AS started FROM events WHERE id = ${o.event_id}`;
  for (const id of tts /* ascending */) await promote(sql, id, ev[0]);                  // released units; step 06 gives it a body
  const [ord] = await sql`UPDATE orders SET updated_at = clock_timestamp(),
        status = CASE WHEN (SELECT count(*) FROM tickets WHERE order_id = ${orderId} AND status <> 'void') = 0
                      THEN 'refunded' ELSE 'partially_refunded' END
      WHERE id = ${orderId} RETURNING *`;
  await emit(sql, orgId, 'order.refunded', { order: publicOrder(ord), refund: publicRefund(refund) });
  const body = { refund: publicRefund(refund), order: publicOrder(ord) };
  await idemFinish(sql, user.id, 'refund', key, 201, body);                              // LAST statement before COMMIT
  return { status: 201, body };
});
```

Why this is correct:
- The order row lock serialises every refund of the same order. The loser of a same-ticket race re-reads
  `void` and gets `already_refunded` (multi-ticket order) or `invalid_order_state` (single-ticket order whose
  status is now `refunded`: the order-state check runs first, DECISIONS 4). It rolls back, so its key is free.
- A failure anywhere rolls back every statement: "if any ticket fails, nothing is refunded".
- Refund vs check-in: check-in only does a guarded `UPDATE tickets ... WHERE status='valid'`. Whichever gets the
  ticket row first wins; the other sees `checked_in` (refund: `ticket_checked_in`) or `void` (check-in:
  `ticket_void`). No cycle: check-in never holds anything else.
- Refund vs event cancel: cancel locks event, then ALL orders, then types. Refund holds one order lock; cancel
  queues behind it and never waits on a lock refund needs.
- `order_item` price snapshot (`tickets.price_cents`) makes the amount independent of later ticket-type PATCHes.
- Zero-price tickets inside a paid priced order refund for 0, still write a 0-amount `refund` row and ledger
  entry, so "each refund writes one entry" holds. Refund of free-order tickets (`total_cents = 0`) writes the
  `refunds` row, voids, releases inventory, emits `order.refunded`, but writes NO ledger row (free orders have
  none; invariant `free_order_has_ledger`).

### 3. `GET /api/orgs/{orgId}/ledger`

`access: 'org:owner'` (non-member 404, staff 403, attendee 404). Page and summary in ONE read-only snapshot so
they cannot disagree under concurrent writes (LG9):

```ts
const out = await sql.begin('isolation level repeatable read read only', async (sql) => {   // verify option string once in docs
  const [items, [s]] = await Promise.all([
    sql`SELECT id, org_id, order_id, type, amount_cents, refund_id, reason, created_at
          FROM ledger WHERE org_id = ${orgId} AND seq > ${cursor} ORDER BY seq LIMIT ${limit + 1}`,
    sql`SELECT coalesce(sum(amount_cents) FILTER (WHERE type = 'payment'), 0)::bigint AS gross_cents,
               coalesce(sum(amount_cents) FILTER (WHERE type = 'refund'),  0)::bigint AS refunded_cents
          FROM ledger WHERE org_id = ${orgId}`,                                          // index-only via ledger_org_sum
  ]);
  return { items, s };
});
// response: { items, next_cursor, summary: { gross_cents, refunded_cents, net_cents: gross - refunded } }
```

`summary` is always org-wide, never page-scoped, and an empty ledger returns zeros. Items are oldest first
(`seq`); cursor scope tag `ledger:{orgId}` (a cursor from another org or route is 400). No ledger write path
other than `pay` (step 04), `refund` and `cancelEvent` exists anywhere in `src/`; add a grep to the review
gate (`grep -rn "INTO ledger\|UPDATE ledger\|DELETE FROM ledger" src`).

### 4. Event cancellation (`POST /api/orgs/{orgId}/events/{eventId}/cancel`)

Owner only (staff 403, non-member 404; step 03 route and guards unchanged). Replace the handler body with
`cancelEventTx`. Allowed on drafts and on events that already started. Cancelling is permanent.

```ts
await withTx(async (sql) => {
  // 1. event, FOR UPDATE (waits for in-flight creators holding FOR SHARE; blocks new ones)
  const [ev] = await sql`SELECT id, org_id, status FROM events WHERE id = ${eventId} AND org_id = ${orgId} FOR UPDATE`;
  if (ev.status === 'cancelled') throw appErr(409, 'event_cancelled');
  await sql`UPDATE events SET status = 'cancelled', cancelled_at = clock_timestamp(), updated_at = clock_timestamp() WHERE id = ${eventId}`;
  // 2. ALL live orders first (in-flight pay/refund finish before us), THEN all types: no cycle with pay/refund
  await sql`SELECT id FROM orders WHERE event_id = ${eventId} AND status IN ('pending','paid','partially_refunded') ORDER BY id FOR UPDATE`;
  await sql`SELECT id FROM ticket_types WHERE event_id = ${eventId} ORDER BY id FOR UPDATE`;
  // 3. pending orders -> cancelled; waitlist cleared BEFORE voiding, and promote() is NOT called anywhere here
  await sql`UPDATE orders SET status = 'cancelled', updated_at = clock_timestamp() WHERE event_id = ${eventId} AND status = 'pending'`;
  await sql`DELETE FROM waitlist_entries WHERE ticket_type_id IN (SELECT id FROM ticket_types WHERE event_id = ${eventId})`;
  // 4. void every non-void ticket, checked-in included; import tickets (order_id NULL) too
  const voided = await sql`UPDATE tickets SET status = 'void', voided_at = clock_timestamp(), void_reason = 'event_cancelled'
                            WHERE event_id = ${eventId} AND status <> 'void' RETURNING order_id, price_cents`;
  // 5. one refund + one ledger entry per PAID, PRICED order that actually had tickets voided here (sum > 0)
  const perOrder = groupSum(voided.filter(v => v.order_id));                                // Map<orderId, cents> in JS, <= 10k rows
  const eligible = await sql`SELECT id FROM orders WHERE id = ANY(${[...perOrder.keys()]}) AND paid_at IS NOT NULL AND total_cents > 0`;
  const refunds = await sql`INSERT INTO refunds(order_id, org_id, amount_cents)
        SELECT v.o, ${orgId}, v.a FROM unnest(${oids}::text[], ${amts}::bigint[]) AS v(o, a) WHERE v.a > 0 RETURNING id, order_id, amount_cents, created_at`;
  await sql`INSERT INTO ledger(org_id, order_id, type, amount_cents, refund_id, reason)
        SELECT ${orgId}, r.order_id, 'refund', r.amount_cents, r.id, 'event_cancelled' FROM unnest(...) r`;   // from the RETURNING rows
  // 6. statuses and counters
  const orders = await sql`UPDATE orders SET status = 'refunded', updated_at = clock_timestamp()
                            WHERE event_id = ${eventId} AND status IN ('paid','partially_refunded') RETURNING *`;
  await sql`UPDATE ticket_types SET sold = 0, held = 0 WHERE event_id = ${eventId}`;
  // 7. outbox: bulk, one statement per type
  await emitMany(sql, orgId, 'order.refunded', refundedOrders.map(o => ({ order: publicOrder(o), refund: publicRefund(refundFor(o)) })));
  await emit(sql, orgId, 'event.cancelled', { event: publicEvent(evAfter) });
  return evAfter;
});
```

Notes:
- Free paid orders (total 0) and orders with only free tickets left become `refunded` with no ledger row, no
  refund row, and no `order.refunded` event (nothing was paid). Orders already `refunded` are untouched.
- `sum(price)` per order equals `total - earlier partial refunds`, so `refunded_cents` invariants hold by
  construction. A ticket flips to `void` at most once (row lock plus `status <> 'void'`).
- Statements 5 and 6 reference only rows returned by statement 4, so the checked-in tickets and the amounts
  can never drift apart. Sort arrays by order id before the unnest inserts to keep insert order stable.
- `emitMany` is one `webhook_events` insert (`unnest(jsonb[])`, only when a subscription exists) plus one fan-out
  insert into `webhook_deliveries`. Never loop per order with a round trip (an event can hold thousands).
- A concurrent order creator either committed before step 1 (its pending order is cancelled in step 3) or
  blocks on `FOR SHARE`, then sees `cancelled` and answers 404. A concurrent pay either commits first (its
  tickets are then voided and refunded here) or queues behind our order locks and then sees `cancelled` and
  answers 409 `invalid_order_state`.
- Response `200 {event}` with `status: 'cancelled'` and `cover_url` unchanged. Public routes now 404 (step 03).

### 5. `emitMany`

```sql
WITH subs AS (SELECT id FROM webhooks WHERE org_id = ${orgId} AND ${type} = ANY(events)),
     ins AS (INSERT INTO webhook_events(org_id, type, data)
             SELECT ${orgId}, ${type}, d FROM unnest(${sql.array(jsonStrings)}::jsonb[]) AS d
              WHERE EXISTS (SELECT 1 FROM subs) RETURNING id)
INSERT INTO webhook_deliveries(event_id, webhook_id) SELECT ins.id, subs.id FROM ins, subs
```

### 6. `scripts/check-invariants.sql` additions (append `UNION ALL` branches)

```sql
UNION ALL
SELECT 'refunded_vs_void_tickets', org_id, 'ledger ' || coalesce(l.r,0)::text || ' tickets ' || coalesce(t.r,0)::text
  FROM (SELECT org_id, sum(amount_cents) r FROM ledger WHERE type = 'refund' GROUP BY org_id) l
  FULL JOIN (SELECT o.org_id, sum(t.price_cents) r FROM tickets t JOIN orders o ON o.id = t.order_id
              WHERE t.status = 'void' AND o.paid_at IS NOT NULL AND o.total_cents > 0 GROUP BY o.org_id) t USING (org_id)
 WHERE coalesce(l.r,0) <> coalesce(t.r,0)
UNION ALL
SELECT 'refund_row_vs_ledger', r.id, r.amount_cents::text FROM refunds r JOIN orders o ON o.id = r.order_id
 WHERE o.total_cents > 0 AND NOT EXISTS (SELECT 1 FROM ledger l WHERE l.refund_id = r.id AND l.amount_cents = r.amount_cents)
UNION ALL
SELECT 'ledger_refund_without_payment', l.order_id, l.id FROM ledger l
 WHERE l.type = 'refund' AND NOT EXISTS (SELECT 1 FROM ledger p WHERE p.order_id = l.order_id AND p.type = 'payment')
UNION ALL
SELECT 'refunds_exceed_payment', order_id, sum(amount_cents)::text FROM ledger GROUP BY order_id
 HAVING sum(amount_cents) FILTER (WHERE type = 'refund') > coalesce(sum(amount_cents) FILTER (WHERE type = 'payment'), 0)
UNION ALL
SELECT 'order_status_vs_tickets', o.id, o.status FROM orders o
  LEFT JOIN LATERAL (SELECT count(*) FILTER (WHERE status = 'void') v, count(*) FILTER (WHERE status <> 'void') n FROM tickets WHERE order_id = o.id) c ON true
 WHERE (o.status = 'refunded' AND (c.n > 0 OR c.v = 0))
    OR (o.status = 'partially_refunded' AND (c.n = 0 OR c.v = 0))
    OR (o.status = 'paid' AND c.v > 0)
UNION ALL
SELECT 'cancelled_event_live_state', e.id, '' FROM events e
 WHERE e.status = 'cancelled' AND (
       EXISTS (SELECT 1 FROM tickets t WHERE t.event_id = e.id AND t.status <> 'void')
    OR EXISTS (SELECT 1 FROM orders o WHERE o.event_id = e.id AND o.status = 'pending')
    OR EXISTS (SELECT 1 FROM ticket_types tt WHERE tt.event_id = e.id AND (tt.sold <> 0 OR tt.held <> 0))
    OR EXISTS (SELECT 1 FROM waitlist_entries w JOIN ticket_types tt ON tt.id = w.ticket_type_id WHERE tt.event_id = e.id))
UNION ALL
SELECT 'ticket_double_void_effect', t.id, '' FROM tickets t WHERE t.status = 'void' AND t.void_reason = 'refund' AND t.refund_id IS NULL
```

The `paid_at_vs_status` branch from step 04 already tolerates `refunded` orders that keep `paid_at`.

### 7. Wire-up

Register the two routes under `/api`. Add `refund` and `ledger` entries to the access registry test (every route
declares `config.access`). Extend the IDOR sweep in `security.test.ts` with both routes.

## Test matrix

Concurrency rows state N and the invariant. `psql` = DB peek helper. Refund tests use multi-ticket orders
unless the row says otherwise (see T05-41).

| ID | What | Expected | Type | File |
|---|---|---|---|---|
| T05-01 | Owner refunds 1 of 3 tickets | 201 `{refund:{amount_cents = price}, order:{status:'partially_refunded'}}`; ticket `void`; `remaining` +1; one `refund` ledger entry [RF1, RF4-RF6] | spec | refunds |
| T05-02 | Refund the remaining tickets in a second call | order `refunded`; ledger refunded = order total [RF6] | spec | refunds |
| T05-03 | Refund all tickets in one call | order `refunded` directly [RF6] | spec | refunds |
| T05-04 | Two ticket types with different prices in one order; PATCH ticket-type price afterwards | amount = sum of the snapshot prices, unaffected by PATCH [RF4] | spec | refunds |
| T05-05 | Refund only the free-line tickets of a mixed paid order | 201 amount 0; 0-amount ledger entry written; order status updates correctly [RF13] | edge | refunds |
| T05-06 | Refund tickets of a free order (total 0) | 201 amount 0, tickets void, `remaining` up, order `refunded`, NO ledger row (psql) [RF13, LG10] | edge | refunds |
| T05-07 | Order `pending`, `cancelled`, `expired`, fully `refunded` | 409 `invalid_order_state` each (valid ticket ids of that order) [RF3] | spec | refunds |
| T05-08 | Ticket of another order in the same org; ticket of another org's order; unknown id; malformed id; mixed list with one bad id | 400 `validation_error` (same message), nothing refunded [RF7, RF9] | spec | refunds |
| T05-09 | 400 outranks 409: ticket from another order on a `pending` order | 400 not 409 [RF14] | spec | refunds |
| T05-10 | `ticket_ids` matrix: missing, null, `[]`, string, `[1]`, `[null]`, `[""]`, 1001 ids; duplicates `[a,a]` | 400 x8; duplicates succeed and refund once (de-duplicated) [RF7] | edge | refunds |
| T05-11 | Already void ticket; void + checked-in mixed; checked-in only (psql sets `checked_in`) | 409 `already_refunded`; 409 `already_refunded`; 409 `ticket_checked_in` [RF8] | spec | refunds |
| T05-12 | All-or-nothing: `[valid, void]` | 409; the valid ticket is still `valid`; order status, `remaining`, ledger unchanged [RF9] | spec | refunds |
| T05-13 | Access: staff; non-member; other org's owner; unknown order id as owner; order of org B via org A path; no token; staff + bad body; non-member + bad body; owner + bad body | 403; 404; 404; 404; 404; 401; 403; 404; 400 [RF2, RF14] | spec | refunds |
| T05-14 | Idempotency-Key missing, empty, 256 chars, 255 chars | 400 (after 404/403); 201 for 255 [RF15, ID1] | spec | refunds |
| T05-15 | Same key, same ids twice; ids reordered or duplicated | second is a replay: 201 same body and same `refund.id`; one ledger entry [RF10, ID12] | spec | refunds |
| T05-16 | Same key, different ticket set; same key, different order | 409 `idempotency_conflict` [ID12] | spec | refunds |
| T05-17 | Failed refund frees the key: key K gets 409 `already_refunded`; retry K with valid ids | 201 [ID7] | spec | refunds |
| T05-18 | Refund releases inventory and counters (psql: `sold` down, matches non-void tickets) | pass [RF5] | spec | refunds + db |
| T05-19 | `order.refunded` outbox (psql inserts a subscribed `webhooks` row first) | exactly one event per refund; payload `{order, refund}`, no `code`; none when unsubscribed [RF10, W19] | spec | db |
| T05-20 | Mass assignment: body `amount_cents: 1`, `order_id`, `org_id` | ignored; amount computed from tickets | security | refunds |
| T05-21 | Staff or attendee cannot refund a ticket they hold; refunded ticket's holder still sees it as `void` in `/me/tickets` | 403/404 as above; `void` | edge | refunds |
| T05-22 | Ledger access: owner 200; staff 403; non-member 404; attendee 404; no token 401 [LG1] | pass | spec | ledger |
| T05-23 | Entry shape and order: `{id, org_id, order_id, type, amount_cents, created_at}`; payment after pay, refund after refund; oldest first [LG2] | pass | spec | ledger |
| T05-24 | `summary` identical on pages `limit=1,2,3`; `net = gross - refunded`; matches independent sums computed from test responses [LG3, LG7] | pass | spec | ledger |
| T05-25 | `gross_cents` counts orders fully refunded or cancelled by event-cancel; free orders contribute 0 [LG5, LG10] | pass | spec | ledger |
| T05-26 | Pagination: 30 entries `limit=7` each exactly once; `limit` 0, -1, `abc`; 1000 clamps; garbage cursor; cursor from another org or from `/me/orders` [P1-P8] | 200; 400; clamp; 400; 400 | spec | ledger |
| T05-27 | DB append-only: psql `UPDATE`, `DELETE`, `TRUNCATE ledger` | each rejected with `ledger is append-only` [LG4] | security | db |
| T05-28 | Empty org ledger | `{items:[], next_cursor:null, summary:{0,0,0}}` | edge | ledger |
| T05-29 | Cross-tenant: org A's ledger contains none of org B's entries; `/orgs/B/ledger` with A's token | isolated; 404 [N7] | security | ledger |
| T05-30 | Cancel event with paid orders (one order fully refunded earlier, one partially, one untouched) | every non-void ticket void; one `event_cancelled` refund per affected paid order with amount = remaining prices; orders `refunded`; ledger refunded = gross for the event [E19, E20] | spec | event-cancel |
| T05-31 | Cancel voids a checked-in ticket (psql sets `checked_in`) and refunds its price [E19] | pass; re-asserted over HTTP in step 07 | spec | event-cancel |
| T05-32 | Pending orders on the event | status `cancelled`; `held` 0; none left `pending` [E21] | spec | event-cancel |
| T05-33 | Waitlist rows (psql inserts) | cleared; no new orders created for anyone (no promotion) [E21] | spec | event-cancel |
| T05-34 | Outbox: one `event.cancelled`; one `order.refunded` per refunded paid order; none for free, pending or comp tickets [E22, W19] | pass | spec | db |
| T05-35 | Cancel a draft event; cancel an event that already started | 200 both [E23] | spec | event-cancel |
| T05-36 | Cancel twice; staff cancels; non-member cancels; cancel after cancel with staff | 409 `event_cancelled`; 403; 404; 403 (403 outranks 409) [E16-E18] | spec | event-cancel |
| T05-37 | After cancel: public detail 404; list excludes it; order create 404; pay of an order that was pending 409 `invalid_order_state`; refund of its orders 409 `invalid_order_state`; ticket-type PATCH 409 `event_cancelled` [PAY11, E17] | pass | spec | event-cancel |
| T05-38 | Free orders and import-style tickets (psql inserts `order_id NULL` ticket) | void; no refund, no ledger; free order becomes `refunded` [E24] | edge | event-cancel |
| T05-39 | Cancel with a partially refunded order whose remaining tickets are all free | tickets void, order `refunded`, no 0-amount ledger row, no `order.refunded` | edge | event-cancel |
| T05-40 | `check-invariants.sh` after every event-cancel test | empty | spec | event-cancel |
| T05-41 | Same ticket, N=20 refunds with different keys on a 3-ticket order | exactly one 201, 19 x 409 `already_refunded`; one ledger refund; ticket void once [RF11]. On a 1-ticket order the 19 losers get `invalid_order_state` (documented) | concurrency | conc/refunds |
| T05-42 | Same key, same body, N=20 | one refund id across all 201s, identical bodies, exactly one ledger entry [RF10, ID12] | concurrency | conc/refunds |
| T05-43 | Refund 10 different tickets of one 10-ticket order, N=10 parallel | all 201; order `refunded`; refunded = 10 x price; 10 ledger entries; no deadlock, all < 10 s [RF9] | concurrency | conc/refunds |
| T05-44 | Refund vs check-in on the same ticket, 20 tickets x 2 requests (N=40); enabled in step 07 | each ticket ends void XOR checked_in; refund 201 iff void; ledger refund iff void; invariants empty [RF12] | concurrency | conc/refunds |
| T05-45 | Refunds on different orders of the same ticket type, N=30 (shared type lock) | no deadlock; `sold` equals non-void tickets afterwards | concurrency | conc/refunds |
| T05-46 | Refund vs event cancel, N=25 refunds + 1 cancel fired together | only 201 or 409; `refunded_vs_void_tickets` empty; every ticket voided exactly once; no 500 [E25] | concurrency | conc/event-cancel |
| T05-47 | Pay vs event cancel: 30 pending orders, N=30 pays + 1 cancel | each order ends `refunded` (pay won) or `cancelled` (cancel won); `gross` equals the totals of the pays that returned 200; invariants empty [PAY10] | concurrency | conc/event-cancel |
| T05-48 | Storm: 60 buyers buy and pay across 3 events while the owner refunds random tickets and cancels one event mid-run | after quiesce: `gross == sum(total_cents)` of orders that returned a pay 200; `refunded == sum(price)` of tickets void on paid orders (from order and attendee data); `net == gross - refunded`; summary identical across pages; invariants empty [LG5, LG6, N10] | concurrency | conc/ledger-storm |
| T05-49 | Ledger read during the storm: 100 reads | every response self-consistent (`net == gross - refunded`, `gross >= refunded`, items sum <= summary) [LG9] | concurrency | conc/ledger-storm |
| T05-50 | Create orders vs event cancel, N=40 creates + 1 cancel | each create is 201 (then its order is `cancelled`) or 404; no `pending` order, no `held` on the cancelled event [E25] | concurrency | conc/event-cancel |
| T05-51 | `docker compose restart api` while cancelling an event with 2,000 orders (seeded via psql) | after boot the event is fully cancelled or not at all; a retry succeeds or answers 409 `event_cancelled`; invariants empty | edge | conc/event-cancel |

## Documentation updates

README (extend "Orders, payments and inventory" with "Refunds, ledger and cancellation"): how a refund
transaction is ordered, why the ledger cannot drift (`gross` and `refunded` are only written beside the state
change they record), the trigger, the snapshot used by `summary`, and the event-cancel cascade diagram.

DECISIONS.md entries (proposed text):

1. "The ledger is append-only by DB triggers (row and TRUNCATE). `summary` is one aggregate over the whole org
   (no running-total row), read in the same REPEATABLE READ snapshot as the page."
2. "Refund amount is the sum of the tickets' price snapshots, not the current ticket-type price."
3. "`ticket_ids` duplicates are de-duplicated, not rejected. Unknown, malformed or foreign ticket ids are 400
   `validation_error` with one message."
4. "Refund error order: order lookup (404), role (403), body (400, including tickets of another order), then
   order state (`invalid_order_state`), then `already_refunded` before `ticket_checked_in`. A single-ticket
   order refunded twice therefore answers `invalid_order_state`."
5. "The role check runs before the order lookup, so staff on a nonexistent order id get 403."
6. "Refunds of free orders void the tickets and release inventory but write no ledger row; a 0-amount entry is
   written only for zero-price tickets inside a paid priced order."
7. "Event cancellation writes one `refunds` row and one `refund` ledger entry per paid priced order with a
   positive remaining amount, reason `event_cancelled`; free orders become `refunded` silently; checked-in
   tickets are voided and refunded; no waitlist promotion happens."
8. "Webhooks `order.refunded` carry `{order, refund}` and `event.cancelled` carries `{event}`; ticket codes are
   never included."
9. "The waitlist table is created in step 05 so cancellation can clear it; routes and promotion arrive in step 06."

Checklist rows to tick (only where proven): RF1-RF15, ID12, LG1-LG10, E16-E25, PAY11, W19 (refund and cancel
events), P8, L8, N10 (ledger balance), plus the refund and ledger halves of G13, G14, N7.

## Review gate

Three reviewers in parallel on Sonnet, `run_in_background: true` (master table: Chaos Engineer, Spec Lawyer,
Adversary). Builder fixes every `blocker` and `major` before the next commit.

### Chaos Engineer (`chaos-engineer`)

Probes:
- Race matrix: same ticket x20 distinct keys; same key x20; 10 tickets of one order in parallel; refund vs
  check-in (once step 07 exists); refund vs event cancel; pay vs event cancel; create vs event cancel; run
  `scripts/check-invariants.sh` after each.
- Lock order audit of refund and cancel: idempotency, order, types asc, tickets; cancel locks all orders before
  all types. Hunt any path that locks a ticket type then an order.
- Ledger sums under a 60-buyer storm with a mid-run cancel: independently recompute gross and refunded from the
  HTTP data and compare with `summary` on every page size.
- `docker compose restart api` during a large cancel; verify atomicity.
- Confirm no code path writes the ledger outside pay, refund and cancel, and that triggers reject mutation.

Spawn prompt:
```
You are the Chaos Engineer reviewer for Gatehouse step 5. Read .claude/agents/chaos-engineer.md for your
method, docs/plan/step-05-refunds-ledger.md for what was built, docs/SPEC.md sections "API: refunds, ledger
and waitlist" (Refunds, Ledger) and "API: events and ticket types" (Cancelling an event), and
docs/spec-checklist.md rows RF1-RF15, ID12, LG1-LG10, E19-E25, N10. The stack is running on
http://localhost:8080 (you may run `docker compose restart api` because your method says so; do not run
down -v). Do not edit files under src/, migrations/ or tests/. Write your report to
docs/reviews/step-05-chaos-engineer.md using the severity table in docs/plan/review-protocol.md. Every
finding needs a repro. Return a 5-line summary: counts per severity and the top 3 findings.
```

### Spec Lawyer (`spec-lawyer`)

Probes:
- Walk the Refunds and Ledger bullets and the Cancelling-an-event bullet: for each, code path and test ID.
- Exact codes: `invalid_order_state`, `already_refunded`, `ticket_checked_in`, `validation_error`,
  `idempotency_conflict`, `event_cancelled`, `forbidden`; statuses 201 for refund, 200 for ledger and cancel.
- Precedence matrix for refunds (401 > 404 > 403 > 400 > 409) and cancel (403 before 409).
- `summary` shape and org-wide semantics, `gross` and `refunded` definitions against concrete scenarios
  (partial refund then cancel, checked-in then cancel, free orders).
- Event cancel bullet: voids checked-in, refunds paid ones with ledger entries and `order.refunded`, cancels
  pending, clears waitlist, fires `event.cancelled`, allowed on drafts and started events.

Spawn prompt:
```
You are the Spec Lawyer reviewer for Gatehouse step 5. Read .claude/agents/spec-lawyer.md for your method,
docs/plan/step-05-refunds-ledger.md for what was built, docs/SPEC.md sections "API: refunds, ledger and
waitlist" (Refunds, Ledger), "API: events and ticket types" (Cancelling an event), "Domain model and roles"
(Permissions) and "Runtime contract", and docs/spec-checklist.md rows RF1-RF15, ID12, LG1-LG10, E16-E25,
P8, W19. The stack is running on http://localhost:8080 (do not restart it unless your method says so). Do not
edit files under src/, migrations/ or tests/. Write your report to docs/reviews/step-05-spec-lawyer.md using
the severity table in docs/plan/review-protocol.md. Every finding needs a repro. Return a 5-line summary:
counts per severity and the top 3 findings.
```

### Adversary (`adversary`)

Probes:
- Refund IDOR: tickets and orders from another org, refund by staff, by a buyer, by an attendee; forged
  `org_id`/`order_id` in body; path mismatch (order of org B under org A).
- Business logic: refund twice, refund checked-in, refund voided, duplicate ids, 1,001 ids, amount tampering,
  key replay across orders and users, concurrent refunds to drive the ledger negative.
- Ledger tamper attempts: any route that could write or edit entries; psql UPDATE/DELETE/TRUNCATE rejected.
- Ledger visibility: staff and attendees cannot read it; summary leaks nothing cross-tenant.
- Webhook payloads from refund and cancel contain no ticket codes or card data; no secrets in logs.
- Event cancel abuse: staff cancel, cancel foreign event, re-cancel, cancel then try every mutation.

Spawn prompt:
```
You are the Adversary reviewer for Gatehouse step 5. Read .claude/agents/adversary.md for your method,
docs/plan/step-05-refunds-ledger.md for what was built, docs/SPEC.md sections "API: refunds, ledger and
waitlist", "API: events and ticket types" (Cancelling an event), "Domain model and roles" (Permissions) and
"Runtime contract", and docs/spec-checklist.md rows RF1-RF15, LG1-LG10, E16-E25, N2, N6, N7, N9. The stack is
running on http://localhost:8080 (do not restart it unless your method says so). Do not edit files under
src/, migrations/ or tests/. Write your report to docs/reviews/step-05-adversary.md using the severity table
in docs/plan/review-protocol.md. Every finding needs a repro. Return a 5-line summary: counts per severity
and the top 3 findings.
```

## Exit criteria

- [ ] Migrations 0050 and 0051 applied on a fresh `down -v && up`; ledger triggers reject UPDATE, DELETE, TRUNCATE.
- [ ] `npm test` (steps 01 to 05) and `npm run test:conc` green; T05-44 skipped only until step 07 (tracked).
- [ ] `scripts/check-invariants.sh` empty after the whole suite and after the ledger storm.
- [ ] `grep -rn "INTO ledger\|UPDATE ledger\|DELETE FROM ledger" src` shows only pay, refund and cancel inserts.
- [ ] Event cancel handles 2,000 orders in one transaction well under 5 s.
- [ ] Three reviews filed; zero open blockers or majors; minors logged.
- [ ] README, DECISIONS entries 1-9 and checklist rows updated; committed and pushed
      (`feat(step5): refunds, ledger, event cancel`).

## Risks and fallbacks

- Big events: cancelling locks every live order and ticket type of the event in one transaction. If the 2,000
  order case exceeds a few seconds, batch the `INSERT ... unnest` calls by 1,000 and keep everything in the
  same transaction; never split it across transactions (that breaks atomicity and the storm invariants).
- A deadlock between cancel and refund or pay would mean a lock-order regression; the fix is order (orders all
  before types all), not retries.
- Single-ticket-order double refund returning `invalid_order_state` instead of `already_refunded` is a spec
  ambiguity. If a hidden test or the Spec Lawyer prefers `already_refunded` there, swap the two checks (ticket
  status before order status when the order is `refunded`) and update DECISIONS 4.
- Zero-amount ledger rows: if a reviewer argues "no ledger entry for 0", drop the entry for zero sums and keep
  the refund row; `refunded_cents` is unaffected either way.
- `sql.begin` option syntax for `REPEATABLE READ READ ONLY` is the one driver detail to confirm in docs; if it
  fails, fall back to `BEGIN ... ; SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY` as the first
  statement inside a plain `sql.begin`, or drop snapshotting (spec only requires summary covers the whole org).
- Dropping the REPEATABLE READ snapshot is the first perf lever if the ledger route exceeds p95 under load
  (load-breaker will tell); the aggregate itself measured ~8 ms at 5,000 rows.
