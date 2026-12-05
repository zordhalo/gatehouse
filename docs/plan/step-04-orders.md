# Step 04: Orders, idempotency, pay, cancel, expiry sweeper

← [master](README.md) · [review protocol](review-protocol.md) · prev [step-03-events.md](step-03-events.md) · next [step-05-refunds-ledger.md](step-05-refunds-ledger.md)

## Goal

Ship the money path: `POST /events/{id}/orders` (all-or-nothing reservation, per-user idempotency with a
canonicalised body hash, sales window, `max_per_order`, free orders created `paid`), mock payment, buyer
cancel, hold expiry (500 ms sweeper plus lazy expiry), order and ticket reads, `order.paid` into the
transactional outbox, and `scripts/check-invariants.sql`. Overselling once is the most expensive bug in the
scoring, so this step is concurrency-tested before anything else is built on it. It also lays the shared
inventory primitives (`insertOrderLines`, `issueTickets`, `releaseOrderLocked`, `expireOrder`, `promote()`
stub, `emit`) that steps 05 to 08 reuse unchanged.

## Time box (from master)

13:30 to 14:30 ET (60 min). Tests first (15 min), implement (30 min), concurrency suite plus invariants
(10 min), commit, launch the five-reviewer gate in the background (5 min). While reviews run, start step 05
tests. Behind-schedule rule: never cut the concurrency tests or `check-invariants.sql`; cut edge rows tagged
`edge` that are not tied to a spec rule first.

## Spec sections

`docs/SPEC.md`: "Runtime contract" (error format, precedence, pagination, env vars), "Domain model and
roles" (Permissions, order rows), "API: orders and payments" (all of it), "Webhooks" (`order.paid`
payload, no ticket codes), "Non-functional requirements" (p95 < 500 ms on order creation, order detail, org
order list; no card number in logs). Checklist rows: OR1-OR17, ID1-ID11 (ID12 is step 05), PAY1-PAY12,
OC1-OC14, T7, T12, T13, W19 (order.paid only), N10 (orders part), P1-P7 on L5-L7.

## Research to read (doc + section)

- `00-build-plan.md` locked decisions (porsager `sql.begin`, READ COMMITTED, `max_per_order` inside the lock,
  lock order idempotency, event, order, ticket_types by id asc, rest).
- `01-concurrency-schema.md`: section 0 (ground rules), section 1 DDL (orders, order_items, tickets,
  ledger, idempotency_keys, outbox tables), section 2 (`tx`, `emit`), section 3 (a) order creation, (b)
  idempotency, (c) double pay, (d) pay/cancel after expiry, (e) sweeper and `releaseOrderLocked`, (k) counters
  for import (so the schema fits), section 4 (ledger invariants and audit queries), section 5 pitfalls 1, 4, 5,
  6, 7, 8, 10, 11, 13, 16.
- `02-security.md`: 1.3 (access config and guards), 1.4 (order rows), 1.5 (precedence matrix), 6.1 to 6.3
  (ajv, JSON parser, error handler), 6.4 (pagination), 7 (secrets and logs), 8.2 and 8.3 (IDOR and business
  logic probes).
- `03-time-webhooks-jobs.md`: B3 (emit inside the transaction), C1 and C2 (sweeper, `afterRelease`), D1 (sales
  window predicate and check order).
- `05-stack-performance.md`: section 2 (porsager rules 1 to 5), section 4 (indexes, `remaining`), section 5
  (hot path statement order, contention estimate).
- `04-harness/test-plan.md`: helpers, "Concurrency tests" items 1 to 5, "Per-section functional tests".

## Prerequisites

- Steps 01 to 03 green: skeleton (health, error envelope, `config.access` registry, `paginate()` helper,
  `withTx`), auth/orgs (sessions, `req.user`, memberships), events and ticket types. `ticket_types` has
  `sold`, `held` and the `tt_no_oversell` CHECK from 01 section 1 (if step 03 skipped them, add them in this
  step's migration with `ADD COLUMN IF NOT EXISTS`). `GET` ticket types and event detail return
  `remaining = quantity - sold - held`.
- Test helpers from `test-plan.md` exist (`tests/helpers/api.ts`: `http`, `register`, `org`, `publishedEvent`,
  `buy`, `pay`, `expectErr`, `all`). Add `tests/helpers/db.ts` (this step): `psql(sql)` via
  `docker compose exec -T db psql -U $POSTGRES_USER -d $POSTGRES_DB -At -c`, used only for DB peeks.
- `docker-compose.test.yml` override with `ORDER_HOLD_SECONDS=3` and an `npm run test:slow` script that runs
  `tests/slow/*.test.ts` against that stack.

## Files to create or change

```
migrations/
  0040_orders.sql            orders, order_items, tickets, refunds (table only), ledger (table, indexes,
                             ledger_one_payment_per_order; append-only triggers are step 05), idempotency_keys;
                             IF NOT EXISTS everywhere
  0041_outbox.sql            webhooks, webhook_events, webhook_deliveries, webhook_delivery_attempts (DDL from
                             01 section 1 verbatim). DECISION: the outbox tables are created HERE, not in step 08,
                             because order.paid must be emitted atomically now; step 08 adds routes, worker, SSRF
src/lib/idempotency.ts       KEY_RE, canonicalHash(kind, payload), idemStart(sql,...), idemFinish(sql,...) (reused by step 05)
src/lib/idempotency.test.ts  unit: canonicalisation (merge, sort, split-equivalence, event id included)
src/lib/card.ts              validateCard(v) -> 'ok' | 'declined' | throws invalid_card; last4(); never logs input
src/lib/card.test.ts         unit: accept 2 exact strings, reject everything else
src/lib/sales.ts             salesOpenSql fragment + pure salesOpen() for unit tests (03 section D1)
src/lib/sales.test.ts        unit: boundaries (start inclusive, end exclusive, event start exclusive, no sales_end)
src/inventory/locks.ts       lockTypes(sql, ids) = SELECT ... ORDER BY id FOR UPDATE; HOLD_SECONDS()
src/inventory/release.ts     releaseOrderLocked(sql, order, newStatus), expireOrder(sql, id, {wait}), sweepEvent(eventId)
src/inventory/promote.ts     promote(sql, ttId, ev): NO-OP STUB in this step (step 06 fills it); all call sites wired now
src/inventory/sweeper.ts     setTimeout-chain sweeper (500 ms), prune of idempotency_keys older than 48 h every 10 min
src/orders/insert.ts         insertOrderLines(sql, {userId, event, lines, source, key}) and issueTickets(sql, orderId)
                             (the ONE implementation used by POST orders and, in step 06, by promote())
src/orders/serialize.ts      publicOrder, publicTicket (no code), buyerTicket (with code); items shape
src/orders/guards.ts         publishedEvent (preValidation, 404), orderAccess (preValidation: loads order+caller role)
src/orders/routes.ts         the 7 routes
src/webhooks/outbox.ts       emit(sql, orgId, type, data); emitMany arrives in step 05
src/errors.ts                (change) map pg 23514 on tt_no_oversell to 409 sold_out as a last-resort safety net
src/server.ts                (change) start sweeper after migrations, stop on SIGTERM
src/events/routes.ts         (change, step 03 file) call sweepEvent(eventId) at the top of public + org event detail
                             and ticket-type GET so `remaining` is exact the instant a hold lapses
scripts/check-invariants.sql the audit query (UNION ALL of labelled violations; empty result = pass)
scripts/check-invariants.sh  runs the .sql through `docker compose exec -T db psql -v ON_ERROR_STOP=1 -At`; exit 1 if any row
tests/
  orders-create.test.ts      create, free, mixed, window, max_per_order, sold_out, validation
  idempotency.test.ts        key rules, replay, conflict, scope, failure semantics
  payments.test.ts           pay, decline, invalid card, double pay, access
  orders-access.test.ts      GET/pay/cancel visibility, lists, pagination, IDOR
  db.test.ts                 DB peeks: ledger row, outbox row, card never stored, counters, keys retained
  slow/expiry.test.ts        T04-71, 75..77: hold expiry, lazy expiry, expiry boundary, restart mid-hold (needs ORDER_HOLD_SECONDS=3)
  conc/orders-oversell.test.ts      T04-61..64
  conc/orders-idempotency.test.ts   T04-65..67
  conc/orders-pay-cancel.test.ts    T04-68..70 (pay x30, pay vs cancel, declines vs success)
  conc/orders-chaos.test.ts         T04-72..74 (lazy-expiry stampede, storm, restart mid-traffic)
```

## Instructions

Do these in order. Keep each file under 500 lines. Use the `tx` handle for everything inside `sql.begin`
(shadow the name `sql`, no second connection, no `sql.unsafe`). Wrap JS arrays passed as parameters with
`sql.array(arr)` and cast (`::text[]`, `::int[]`); confirm the porsager array and `begin` option syntax once
against Context7 (`/porsager/postgres`) rather than from memory.

### 1. Migrations

Copy the DDL for `orders`, `order_items`, `refunds`, `tickets`, `ledger` (table and indexes only, plus
`ledger_one_payment_per_order`), `idempotency_keys` and the four webhook tables from
`01-concurrency-schema.md` section 1 into `0040_orders.sql` and `0041_outbox.sql`. Do NOT add the ledger
triggers (step 05). Do NOT create `waitlist_entries` (step 05 creates the table, step 06 the logic). Verify
`docker compose down -v && up` boots and the runner is idempotent on restart.

### 2. Shared primitives (write and unit-test before routes)

- `HOLD_SECONDS()` reads `ORDER_HOLD_SECONDS` (default 600), validated finite and >= 1 at boot.
- `canonicalHash('order', {eventId, items})`: merge lines by `ticket_type_id` (sum quantities), sort by id,
  `sha256(JSON.stringify({v:1, e:eventId, i:[[id,n],...]}))`. The path event id is part of the hash.
  `canonicalHash('refund', {orderId, ticketIds})` (step 05) uses sorted unique ids.
- `KEY_RE = /^[\x20-\x7E]{1,255}$/`. Node trims header whitespace, so a key of spaces is empty and fails.
- `lockTypes(sql, ids)`: `SELECT id FROM ticket_types WHERE id = ANY(${ids}) ORDER BY id FOR UPDATE`. Every
  multi-row `UPDATE ticket_types ... FROM unnest(...)` is preceded by this call, because a join UPDATE does not
  promise to lock rows in id order. This is how the global lock order is enforced in code.
- `emit(sql, orgId, type, data)`: emit only when somebody listens, which also gives "a webhook created later
  gets no past events" (W20) and keeps the hot path write-free for orgs with no webhooks:

```sql
WITH subs AS (SELECT id FROM webhooks WHERE org_id = ${orgId} AND ${type} = ANY(events)),
     ev AS (INSERT INTO webhook_events(org_id, type, data)
            SELECT ${orgId}, ${type}, ${sql.json(data)} WHERE EXISTS (SELECT 1 FROM subs) RETURNING id)
INSERT INTO webhook_deliveries(event_id, webhook_id) SELECT ev.id, subs.id FROM ev, subs
```

  `data` for `order.paid` is `{order: publicOrder, tickets: tickets.map(publicTicket)}`; `publicTicket` omits
  `code`. Built at emit time, never re-rendered.
- `issueTickets(sql, orderId)`:

```sql
INSERT INTO tickets(event_id, ticket_type_id, order_id, order_item_id, unit_no, holder_email, holder_name, price_cents)
SELECT o.event_id, oi.ticket_type_id, o.id, oi.id, g, u.email, u.name, oi.unit_price_cents
  FROM orders o JOIN order_items oi ON oi.order_id = o.id JOIN users u ON u.id = o.user_id
  CROSS JOIN LATERAL generate_series(1, oi.quantity) g
 WHERE o.id = ${orderId} RETURNING *
```

- `promote(sql, ttId, ev)`: exported no-op with a header comment "step 06 replaces the body; precondition:
  caller holds the ticket_types row lock for ttId". Every release path already calls it.

### 3. `insertOrderLines` (the single order-writing function)

Inputs: `userId`, `event {id, org_id}`, `lines [{tt, n, price}]` already merged and sorted by tt id, `source`
('api' | 'waitlist'), `key` (nullable). Precondition: ticket type rows locked. `total = sum(n * price)` computed
in JS from the locked rows (bigint-safe: max 50 lines x 1000 x 1e8 = 5e12 < 2^53).

```sql
-- total > 0 (pending)
INSERT INTO orders(user_id, event_id, org_id, status, total_cents, expires_at, source, idempotency_key)
VALUES (${userId}, ${eventId}, ${orgId}, 'pending', ${total},
        clock_timestamp() + make_interval(secs => ${HOLD}::float8), ${source}, ${key}) RETURNING *;
INSERT INTO order_items(order_id, ticket_type_id, quantity, unit_price_cents)
SELECT ${orderId}, v.tt, v.n, v.p
  FROM unnest(${sql.array(tts)}::text[], ${sql.array(ns)}::int[], ${sql.array(ps)}::bigint[]) AS v(tt, n, p);
UPDATE ticket_types tt SET held = tt.held + v.n
  FROM unnest(${sql.array(tts)}::text[], ${sql.array(ns)}::int[]) AS v(id, n)
 WHERE tt.id = v.id AND tt.quantity - tt.sold - tt.held >= v.n RETURNING tt.id;   -- rowCount MUST equal lines.length else throw sold_out
-- total = 0 (free)
INSERT INTO orders(..., status, paid_at, expires_at, ...) VALUES (..., 'paid', clock_timestamp(), clock_timestamp(), ...);
INSERT INTO order_items ...;                -- same
UPDATE ticket_types tt SET sold = tt.sold + v.n ... (same guard);
-- then issueTickets(sql, orderId); NO ledger row; emit('order.paid', ...)
```

The `held` UPDATE after the explicit lock is belt-and-braces; `tt_no_oversell` is the braces (23514 maps to
409 `sold_out` in the error handler if it ever fires).

### 4. `POST /api/events/{eventId}/orders`

Route config `access: 'auth'`; error precedence 401 > 404 > 400 > 409 is built from hooks:

1. `onRequest`: Bearer auth (401).
2. `preValidation` `publishedEvent`: `ID_RE` mismatch, unknown, draft or cancelled event all give 404
   `not_found` (same body). A member of the org still gets 404 on a draft through this route.
3. Fastify validation (400 `validation_error`): header `idempotency-key` matches `KEY_RE`; body
   `{items: [{ticket_type_id: string<=64, quantity: integer 1..1000}] minItems 1 maxItems 50}`;
   `additionalProperties:false` with `removeAdditional:true` so `total_cents`, `status`, `user_id`, `price_cents`
   are stripped, never bound. No NUL bytes (global walk). `coerceTypes:false`.
4. Handler, pre-transaction (no locks): merge lines; one read
   `SELECT id FROM ticket_types WHERE event_id = ${eventId} AND id = ANY(${ids})`; count mismatch means a
   foreign, unknown or malformed ticket type: 400 `validation_error` with one message for all three (no
   existence oracle). `event_id` of a ticket type is immutable, so this read needs no lock. Compute the hash.
   Call `sweepEvent(eventId)` (releases overdue holds, outside any transaction).
5. Transaction. Lock order: idempotency row, event, ticket types ascending.

```ts
const r = await withTx(async (sql) => {            // withTx retries only on 40P01 (max 3)
  // 0. FIRST statement, so a waiter holds no other lock
  const [own] = await sql`INSERT INTO idempotency_keys(user_id, scope, key, request_hash)
        VALUES (${u.id}, 'order', ${key}, ${hash}) ON CONFLICT DO NOTHING RETURNING 1 AS ok`;
  if (!own) {                                       // committed row exists (a concurrent owner made us wait on the index)
    const [k] = await sql`SELECT request_hash, response_status, response_body FROM idempotency_keys
                           WHERE user_id = ${u.id} AND scope = 'order' AND key = ${key}`;
    if (!k) throw new Retry();                      // pruned between statements: re-run the whole txn once
    if (!k.request_hash.equals(hash)) return { err: [409, 'idempotency_conflict'] };
    return { status: k.response_status, body: k.response_body };       // stored snapshot, byte for byte
  }
  // 1. event share lock: blocks cancel/patch/publish, not other buyers
  const [ev] = await sql`SELECT id, org_id, status, (clock_timestamp() >= starts_at) AS started
                           FROM events WHERE id = ${eventId} FOR SHARE`;
  if (!ev || ev.status !== 'published') throw notFound();
  // 2. lock all types, fresh values, ids ascending
  const tts = await sql`SELECT id, price_cents, quantity, sold, held, max_per_order,
        (sales_start IS NULL OR clock_timestamp() >= sales_start) AND (sales_end IS NULL OR clock_timestamp() < sales_end) AS in_window
          FROM ticket_types WHERE id = ANY(${ids}) ORDER BY id FOR UPDATE`;
  // 3. validate, in precedence order: 400 first, then 409 (sales_closed before sold_out)
  for (const t of tts) if (merged[t.id] > t.max_per_order) throw appErr(400, 'max_per_order_exceeded');   // INSIDE the lock (locked decision)
  if (ev.started || tts.some(t => !t.in_window)) throw appErr(409, 'sales_closed');
  if (tts.some(t => t.quantity - t.sold - t.held < merged[t.id])) throw appErr(409, 'sold_out');          // all-or-nothing: throw rolls back
  // 4. write
  const order = await insertOrderLines(sql, { userId: u.id, event: ev, lines, source: 'api', key });
  const body = { order: publicOrderFull(order), tickets: order.tickets ?? [] };    // pending: tickets []
  // 5. LAST statement before COMMIT
  await sql`UPDATE idempotency_keys SET response_status = 201, response_body = ${sql.json(body)}
             WHERE user_id = ${u.id} AND scope = 'order' AND key = ${key}`;
  return { status: 201, body };
});
```

Any thrown error rolls back the key row, so a failed request never consumes its key (zero extra code, ID7).
Never store non-201 responses. Replays of a request whose event has since been cancelled return 404 (event
check outranks replay; DECISIONS entry).

Order JSON shape (all responses, lists too): `{id, user_id, event_id, status, total_cents, expires_at,
card_last4 (null until paid), items: [{ticket_type_id, quantity, unit_price_cents}], created_at, paid_at (null
until paid)}`. Ticket JSON: `{id, order_id, event_id, ticket_type_id, holder_email, holder_name, code, status,
checked_in_at}`; `code` appears only in responses to the buyer, the holder (`/me/tickets`) and org
owner/staff (OC14), never in webhooks.

### 5. `POST /api/orders/{orderId}/pay`

`access: 'auth'`, `preValidation: orderAccess`. `orderAccess` runs one query (02 section 1.4):

```sql
SELECT o.*, e.org_id AS ev_org, m.role AS caller_role FROM orders o JOIN events e ON e.id = o.event_id
  LEFT JOIN memberships m ON m.org_id = e.org_id AND m.user_id = ${caller} WHERE o.id = ${id}
```

Malformed id or no row: 404. `o.user_id === caller`: buyer. Not buyer and `caller_role` set: 403 `forbidden`.
Otherwise 404. Because this is `preValidation`, a bad card on someone else's order is 404 or 403, never 400.

Body: top-level body must be an object or absent (`null`, arrays, strings: 400 `validation_error`). Then
`validateCard(body?.card_number)`: only the exact strings `4242424242424242` (ok) and `4000000000000002`
(declined) are valid; anything else, including missing, non-string, spaces, 17 digits, unicode digits: 400
`invalid_card`. 400 is decided BEFORE state (400 outranks 409). Never log the body; never echo the value.

```ts
await withTx(async (sql) => {
  const [o] = await sql`SELECT id, user_id, event_id, org_id, status, total_cents,
        (status = 'pending' AND expires_at <= clock_timestamp()) AS overdue
          FROM orders WHERE id = ${id} FOR UPDATE`;          // serialises every payer
  if (o.status !== 'pending') return { err: [409, 'invalid_order_state'] };    // 2nd payer lands here
  if (o.overdue) { await releaseOrderLocked(sql, o, 'expired'); return { err: [409, 'invalid_order_state'] }; } // RETURN, so the expiry COMMITS
  if (verdict === 'declined') return { err: [402, 'payment_declined'] };       // nothing written, hold kept, order stays pending
  const items = await sql`SELECT ticket_type_id, quantity FROM order_items WHERE order_id = ${id} ORDER BY ticket_type_id`;
  await lockTypes(sql, items.map(i => i.ticket_type_id));
  await sql`UPDATE ticket_types tt SET held = tt.held - v.n, sold = tt.sold + v.n
              FROM unnest(${sql.array(tts)}::text[], ${sql.array(ns)}::int[]) AS v(id, n) WHERE tt.id = v.id`;
  await sql`UPDATE orders SET status = 'paid', paid_at = clock_timestamp(), card_last4 = ${last4},
                   updated_at = clock_timestamp() WHERE id = ${id} AND status = 'pending'`;
  const tickets = await issueTickets(sql, id);
  await sql`INSERT INTO ledger(org_id, order_id, type, amount_cents, reason) VALUES (${o.org_id}, ${id}, 'payment', ${o.total_cents}, 'purchase')`;
  await emit(sql, o.org_id, 'order.paid', { order, tickets: tickets.map(publicTicket) });
  return { ok: { order, tickets } };
});
```

Three independent barriers against double charge: the order row lock, the status check, and
`ledger_one_payment_per_order` plus `UNIQUE(order_item_id, unit_no)`. The decline path returns without writing
anything, so a declined card can be retried indefinitely (PAY8). Pay does NOT re-check the sales window: the
hold is the reservation (03 D1). Pay is not idempotency-keyed.

### 6. `POST /api/orders/{orderId}/cancel`

Same guard, no body (an empty body with `Content-Type: application/json` must work: the JSON parser from
02 section 6.2 returns `undefined` for an empty body). Transaction: lock the order `FOR UPDATE`; not `pending`:
409 `invalid_order_state`; `overdue`: `releaseOrderLocked(.., 'expired')`, return the 409 so the expiry commits;
else `releaseOrderLocked(sql, o, 'cancelled')`, return `{order}` (200). Cancel never touches the ledger.

### 7. Release, expiry, sweeper

```ts
// caller holds the ORDER row lock (FOR UPDATE) and has checked status = 'pending'
async function releaseOrderLocked(sql, o, newStatus /* 'expired' | 'cancelled' */) {
  await sql`UPDATE orders SET status = ${newStatus}, updated_at = clock_timestamp() WHERE id = ${o.id} AND status = 'pending'`;
  const items = await sql`SELECT ticket_type_id, quantity FROM order_items WHERE order_id = ${o.id} ORDER BY ticket_type_id`;
  await lockTypes(sql, ids);                                            // order lock -> type locks ascending
  await sql`UPDATE ticket_types tt SET held = tt.held - v.n FROM unnest(...) AS v(id, n) WHERE tt.id = v.id`;
  const [ev] = await sql`SELECT id, org_id, status, (clock_timestamp() >= starts_at) AS started FROM events WHERE id = ${o.event_id}`;
  for (const id of ids) await promote(sql, id, ev);                     // no-op until step 06
}
```

- `expireOrder(sql, id, {wait})`: `SELECT ... FROM orders WHERE id = ${id} AND status = 'pending' AND
  expires_at <= clock_timestamp() FOR UPDATE` plus `SKIP LOCKED` only when `wait` is false (sweeper). No row:
  return false. Else `releaseOrderLocked(.., 'expired')`.
- Sweeper: `setTimeout` chain (never `setInterval`), 500 ms (`SWEEP_INTERVAL_MS` overrides), awaits the whole
  tick, catches every error. Tick: `SELECT id FROM orders WHERE status = 'pending' AND expires_at <=
  clock_timestamp() ORDER BY expires_at LIMIT 50` (plain read, uses `orders_expiry`), then ONE transaction per
  order with `expireOrder(.., {wait:false})`. Loop while a tick returns 50. Every 10 minutes also
  `DELETE FROM idempotency_keys WHERE created_at < now() - interval '48 hours'` (never earlier than 48 h).
  Start after migrations; `stop()` awaited on SIGTERM.
- `sweepEvent(eventId)`: same read filtered by `event_id` via `orders_ev_expiry`, same per-order transaction
  but `{wait:true}` so that when it returns every overdue hold is fully processed. Called (outside any
  transaction) at the start of order creation and at the top of public and org event detail and ticket-type
  GET. Returns after one cheap indexed read when nothing is overdue.
- Lazy expiry on reads: `GET /orders/{id}` first runs the visibility query, then (authorised, `pending`,
  `expires_at <= clock_timestamp()`) `expireOrder(.., {wait:true})` in its own transaction, then re-reads. A
  `GET` therefore never shows `pending` after `expires_at`. List endpoints may show a stale `pending` for up
  to one sweeper tick (documented limit).

### 8. Reads

- `GET /api/orders/{orderId}`: `access: 'auth'`; run the `orderAccess` query; buyer or any `caller_role` is
  allowed (owner/staff of the event's org see all orders for their events), else 404. Response
  `{order, tickets}` (tickets fetched in parallel with `= ANY`/`WHERE order_id`; `[]` while pending). Tickets
  include `code` for these two audiences.
- `GET /api/me/orders`: `WHERE user_id = ${caller} AND seq > ${cursor} ORDER BY seq LIMIT ${limit+1}`, items for
  the page via ONE `order_items WHERE order_id = ANY(${ids})` (no N+1). No user-id parameter is read.
- `GET /api/me/tickets`: `WHERE lower(holder_email) = lower(${caller.email}) AND seq > ... ORDER BY seq`
  (index `tickets_holder_seq`). All statuses, includes imported tickets, includes `code` (the holder is the
  caller).
- `GET /api/orgs/{orgId}/orders`: `access: 'org:member'`, `WHERE org_id = ${req.org.id}`; non-member and
  attendee get 404 from the guard. Same item batching.
- Pagination: `paginate()` from step 01; cursor scope tags `me.orders:{uid}`, `me.tickets:{uid}`,
  `org.orders:{orgId}`; `limit` default 50, over 100 clamps, under 1 or non-integer is 400.

### 9. `scripts/check-invariants.sql` (written now, extended in steps 05 and 06)

One statement; every branch selects `(check, ref, detail)`; an empty result is a pass.

```sql
SELECT 'counter_sold' AS check, tt.id AS ref, tt.sold::text || ' vs ' ||
       (SELECT count(*) FROM tickets t WHERE t.ticket_type_id = tt.id AND t.status <> 'void')::text AS detail
  FROM ticket_types tt
 WHERE tt.sold <> (SELECT count(*) FROM tickets t WHERE t.ticket_type_id = tt.id AND t.status <> 'void')
UNION ALL
SELECT 'counter_held', tt.id, tt.held::text FROM ticket_types tt
 WHERE tt.held <> coalesce((SELECT sum(oi.quantity) FROM order_items oi JOIN orders o ON o.id = oi.order_id
                             WHERE oi.ticket_type_id = tt.id AND o.status = 'pending'), 0)
UNION ALL
SELECT 'oversell', id, (sold + held)::text || '>' || quantity::text FROM ticket_types
 WHERE sold < 0 OR held < 0 OR sold + held > quantity
UNION ALL
SELECT 'gross_vs_paid_orders', org_id, 'ledger ' || coalesce(l.g,0)::text || ' orders ' || coalesce(p.t,0)::text
  FROM (SELECT org_id, sum(amount_cents) g FROM ledger WHERE type = 'payment' GROUP BY org_id) l
  FULL JOIN (SELECT org_id, sum(total_cents) t FROM orders WHERE paid_at IS NOT NULL AND total_cents > 0 GROUP BY org_id) p USING (org_id)
 WHERE coalesce(l.g,0) <> coalesce(p.t,0)
UNION ALL
SELECT 'duplicate_payment', order_id, count(*)::text FROM ledger WHERE type = 'payment' GROUP BY order_id HAVING count(*) > 1
UNION ALL
SELECT 'free_order_has_ledger', o.id, '' FROM orders o JOIN ledger l ON l.order_id = o.id WHERE o.total_cents = 0
UNION ALL
SELECT 'ticket_count_vs_items', o.id, o.status FROM orders o
 WHERE (SELECT count(*) FROM tickets t WHERE t.order_id = o.id)
       <> CASE WHEN o.status IN ('paid','partially_refunded','refunded')
               THEN coalesce((SELECT sum(quantity) FROM order_items WHERE order_id = o.id), 0) ELSE 0 END
UNION ALL
SELECT 'total_vs_items', o.id, o.total_cents::text FROM orders o
 WHERE o.total_cents <> coalesce((SELECT sum(quantity * unit_price_cents) FROM order_items WHERE order_id = o.id), 0)
UNION ALL
SELECT 'paid_at_vs_status', id, status FROM orders
 WHERE (status IN ('paid','partially_refunded','refunded')) <> (paid_at IS NOT NULL)
   AND NOT (status IN ('cancelled','refunded') AND paid_at IS NOT NULL)      -- event-cancel turns paid into refunded, keeps paid_at
UNION ALL
SELECT 'overdue_pending', id, expires_at::text FROM orders
 WHERE status = 'pending' AND expires_at < clock_timestamp() - interval '5 seconds';   -- sweeper liveness
```

`check-invariants.sh` fails the build (exit 1) when any row prints. Run it at the end of every concurrency test
file (via a helper `assertInvariants()` that shells out) and from the review gate.

### 10. Wire-up and logging hygiene

Register routes under `/api`. Start the sweeper after migrations and `app.listen`. Fastify logger must not
serialise request bodies or the `authorization` header (redact `req.headers.authorization`,
`req.body`); the error handler logs only `{errName, errCode}`. Add `X-Content-Type-Options: nosniff` globally
if step 01 has not.

## Test matrix

Types: spec (a stated rule), edge (beyond the spec), concurrency, security. `expectErr` is used for every
negative assertion. Row IDs map to files; checklist IDs are in brackets.

| ID | What | Expected | Type | File |
|---|---|---|---|---|
| T04-01 | Paid ticket type, qty 2, valid key | 201 `{order:{status:'pending', total_cents = 2*price, items, user_id = buyer}, tickets: []}`; event `remaining` down by 2 [OR1, OR8, OR14] | spec | orders-create |
| T04-02 | `expires_at` format and value | UTC `Z`; within +-2 s of creation + `ORDER_HOLD_SECONDS` (compare with GET) [OR8] | spec | orders-create |
| T04-03 | Free ticket type (price 0) | 201 order `paid`, tickets issued = qty, `card_last4` null, no hold (remaining down via sold); DB: zero ledger rows [OR9, LG10] | spec | orders-create + db |
| T04-04 | Mixed free + paid lines | 201 `pending`, `total_cents` = paid line only, free line also held [OR10] | spec | orders-create |
| T04-05 | Draft, cancelled, unknown event; malformed id (`x`, 200 chars) | 404 `not_found`, identical body for all [OR2] | spec | orders-create |
| T04-06 | Org owner orders on own draft event | 404 (members get no draft access here) [OR2] | spec | orders-create |
| T04-07 | No token, bad token, `Basic x`, empty Bearer, expired token, logged-out token, with bad JSON or bad key | 401 `unauthenticated` always (401 outranks 404/400) | spec | orders-create |
| T04-08 | Ticket type of another event (same org), another org's event, nonexistent id, malformed id | 400 `validation_error`, one message for all four [OR4] | spec | orders-create |
| T04-09 | Same ticket type split over lines `[{A,2},{A,3}]`, `max_per_order` 4 | 400 `max_per_order_exceeded` [OR5] | spec | orders-create |
| T04-10 | Boundaries: qty = `max_per_order`; `max_per_order`+1; default (10) tt with 10 and 11 | 201; 400; 201; 400 [OR5] | edge | orders-create |
| T04-11 | `max_per_order_exceeded` on a sold-out tt and on a sales-closed tt | 400 (400 outranks 409) [OR16] | spec | orders-create |
| T04-12 | Before `sales_start`; after `sales_end`; event already started (create event with past local start) | 409 `sales_closed` [OR7] | spec | orders-create |
| T04-13 | Sales closed and sold out at once | 409 `sales_closed` wins (03 D1) | edge | orders-create |
| T04-14 | `sales_end` later than event start | still closed once the event has started | edge | orders-create |
| T04-15 | `salesOpen()` boundaries: now = `sales_start` open; now = `sales_end` closed; now = `starts_at` closed; no `sales_end` | per 03 D1 | edge | sales.test (unit) |
| T04-16 | qty > remaining on one line | 409 `sold_out`; nothing held [OR6] | spec | orders-create |
| T04-17 | Two lines, one fillable and one not | 409 `sold_out`; fillable line's `remaining` unchanged (all-or-nothing) [OR6] | spec | orders-create |
| T04-18 | qty = remaining, then 1 more | 201 then 409 `sold_out`; `remaining` 0 | edge | orders-create |
| T04-19 | Body validation matrix: `items` missing, null, `[]`, object, string, 51 lines; line missing/non-string/null/NUL `ticket_type_id`; `quantity` 0, -1, 1.5, "2", null, true, 1e309, 1001; body `null`, `[]`, string | 400 `validation_error` each [OR3] | edge | orders-create |
| T04-20 | Bad JSON with valid token; unsupported content type; 2 MB body; 40-level nested JSON | 400 / 400 / 413 `payload_too_large` / 400; never 500 | security | orders-create |
| T04-21 | Extra body fields `total_cents:1`, `status:'paid'`, `user_id`, `price_cents:0`, `expires_at` | ignored: total from DB prices, status `pending`, user = caller | security | orders-create |
| T04-22 | Max total: price 100,000,000, qty 1000 | 201 `total_cents` 100,000,000,000 exact integer [OR17] | edge | orders-create |
| T04-23 | PATCH ticket-type price after ordering | order `total_cents` and item `unit_price_cents` unchanged (snapshot) | edge | orders-create |
| T04-24 | Unicode (emoji, CJK, RTL) in `ticket_type_id` | 400 not 500 | edge | orders-create |
| T04-25 | Ticket codes after pay: >= 128 bits (hex length >= 32), unique across 200 tickets, no shared prefix pattern | pass [OC12] | security | payments |
| T04-26 | `holder_email` defaults to buyer's email; pending order has no tickets (no codes leak before payment) [OC13, CI8] | pass | spec | orders-create |
| T04-27 | Idempotency-Key matrix: missing, empty, 256 chars, tab inside, `é`, DEL char; 255 printable incl. spaces and symbols; `'; DROP TABLE orders;--` | 400 x6; 201; 201 (and `orders` table intact) [ID1] | spec | idempotency |
| T04-28 | Order and ticket ids look like `ord_` + 32 hex; two orders' ids share no sequential pattern [G8] | pass | security | orders-create |
| T04-29 | Same key, same body, twice | second returns 201 with byte-identical body (same order id and `expires_at`); `remaining` dropped once [ID4] | spec | idempotency |
| T04-30 | Replay after the order was paid | still the ORIGINAL pending snapshot with 201 [ID9] | spec | idempotency |
| T04-31 | Replay of a free (paid) order; replay after order expired or was cancelled | 201 original snapshot [ID10] | spec | idempotency |
| T04-32 | Line order and splitting: `[{A,1},{B,2}]` vs `[{B,2},{A,1}]` vs `[{A,1},{B,1},{B,1}]`, same key | all return the same order [ID5] | spec | idempotency |
| T04-33 | Same key, different quantity / ticket type / other event with the same items | 409 `idempotency_conflict`; original order untouched [ID6, ID11] | spec | idempotency |
| T04-34 | Same key used by two users | independent: two distinct orders [ID2] | spec | idempotency |
| T04-35 | Failed request keeps the key reusable: key K gets 409 `sold_out`; free capacity; retry K with same body | 201 [ID7] | spec | idempotency |
| T04-36 | Key K gets 400 `max_per_order_exceeded`; retry K with corrected body | 201 (no `idempotency_conflict`) [ID7] | spec | idempotency |
| T04-37 | Key row retained: `created_at` kept; no prune before 48 h (unit-test the prune predicate); idempotency table has `(user_id, scope, key)` PK [ID3] | pass | edge | db |
| T04-38 | Pay success with `4242424242424242` | 200 `{order:{status:'paid', card_last4:'4242'}, tickets: qty}`; tickets `valid`; `remaining` unchanged by pay [PAY1, PAY2, PAY6] | spec | payments |
| T04-39 | Pay success DB effects | exactly one `payment` ledger row = total; `sold` up, `held` down [PAY6] | spec | db |
| T04-40 | Decline `4000000000000002` | 402 `payment_declined`; order still `pending`; `card_last4` null; no ledger row; hold kept; second decline same; then good card 200 [PAY2, PAY8] | spec | payments |
| T04-41 | Invalid card matrix: `"1234"`, `""`, missing, `null`, number `4242424242424242`, `"4242 4242 4242 4242"`, trailing space, 17 digits, unicode digits | 400 `invalid_card` each; order unchanged [PAY2] | edge | payments |
| T04-42 | Body `null`, `[]`, `"x"` on pay | 400 `validation_error` | edge | payments |
| T04-43 | Pay twice sequentially | 200 then 409 `invalid_order_state`; one ticket set [PAY3] | spec | payments |
| T04-44 | Pay a cancelled, expired, free (already `paid`) order | 409 `invalid_order_state` [PAY3, PAY11] | spec | payments |
| T04-45 | Invalid card on a non-pending order; decline card on a non-pending order | 400 `invalid_card`; 409 `invalid_order_state` (400 outranks 409) [PAY12] | spec | payments |
| T04-46 | Pay as non-buyer: org owner, org staff; outsider; no token; malformed order id | 403; 403; 404; 401; 404 [PAY9] | spec | payments |
| T04-47 | Precedence on pay: outsider + bad card; org member + bad card | 404; 403 (404/403 outrank 400) [PAY12] | spec | payments |
| T04-48 | Card hygiene: no 16-digit PAN in any response, in `orders` row dump, or in `docker compose logs api` after the whole suite (grep both card numbers, a bearer token, a password) [PAY7] | none found | security | payments + db |
| T04-49 | `order.paid` outbox (insert a `webhooks` row subscribed to `order.paid` via psql, then pay) | exactly one `webhook_events` + one `webhook_deliveries`; payload has `order`, no `code`; no row when nobody subscribes [W19, W20] | spec | db |
| T04-50 | Free order emits `order.paid` too | one outbox row [W19] | spec | db |
| T04-51 | Cancel pending | 200 `{order:{status:'cancelled'}}`; `remaining` restored immediately; `held` decremented [OC1] | spec | payments |
| T04-52 | Cancel paid / cancelled / expired / twice | 409 `invalid_order_state` [OC2] | spec | payments |
| T04-53 | Cancel as org member / outsider / no token; empty body with JSON content type | 403 / 404 / 401; the empty-body cancel by the buyer is 200 [OC3] | spec | payments |
| T04-54 | Cancel then pay; pay then cancel | 409 `invalid_order_state` each | edge | payments |
| T04-55 | GET order as buyer: pending (tickets `[]`), paid (tickets with codes) | 200 `{order, tickets}` [OC5] | spec | orders-access |
| T04-56 | GET order as org owner and staff of the event's org | 200 with codes; another org's owner, attendee, no token: 404, 404, 401; malformed id 404 [OC5, OC14] | spec | orders-access |
| T04-57 | `/me/orders`: only caller's, oldest first, `?user_id=other` ignored; walk with `limit=1` yields each exactly once; `limit` 0, -1, `abc`, `1.5` | 200; 400; `limit=1000` clamps to 100; garbage cursor and a cursor from `/me/tickets` 400 [OC7, P1-P6] | spec | orders-access |
| T04-58 | `/me/tickets`: holder email match is case-insensitive (register `MiXed@Test.example`); only appears after pay; other user empty; `?email=` ignored [OC8] | pass | spec | orders-access |
| T04-59 | `/orgs/{id}/orders`: owner and staff see only that org's orders (two orgs isolated); attendee, non-member 404; no token 401; 25 orders paged `limit=7` exactly once [OC9, L7] | pass | spec | orders-access |
| T04-60 | IDOR sweep on order routes (GET/pay/cancel) with tenant B's token on tenant A's order | 404 every time, never 403/200 [N7] | security | orders-access |
| T04-61 | Oversell: tt qty 5, 40 distinct buyers, qty 1, parallel, 3 rounds with random qty | exactly 5 units succeed, rest 409 `sold_out`; `remaining` 0; Sum of held = 5; invariants empty [OR11] | concurrency | conc/orders-oversell |
| T04-62 | Variant: tt qty 10, 10 buyers qty 2 each with own key (N=10) | exactly 5 succeed, 5 `sold_out`; `sold+held = 10` | concurrency | conc/orders-oversell |
| T04-63 | Multi-line deadlock: ttA qty 3, ttB qty 3; 60 orders alternating `[A1,B1]` and `[B1,A1]` (N=60) | all return within 10 s, no 500/40P01 leaked; exactly 3 succeed; `sold+held <= 3` per tt; failed orders hold nothing [OR12] | concurrency | conc/orders-oversell |
| T04-64 | Same user, 50 parallel creates, distinct keys, last 5 units | exactly 5 units total; no oversell | concurrency | conc/orders-oversell |
| T04-65 | Same key + same body, N=30 | exactly one distinct order id across all 201s; bodies identical; `remaining` down by one order only [ID8] | concurrency | conc/orders-idempotency |
| T04-66 | Same key, two different bodies, N=15 each | one winner body; every other-body request 409 `idempotency_conflict`; winner-body requests all 201 same id | concurrency | conc/orders-idempotency |
| T04-67 | Same key, body unfillable (`sold_out`), N=20; then free capacity and retry | all 409 `sold_out` (none stored); retry 201; key never consumed [ID7] | concurrency | conc/orders-idempotency |
| T04-68 | Parallel pay: one pending order, N=30 | exactly one 200; 29 x 409 `invalid_order_state`; one ticket set; one ledger row; one `order.paid` outbox row [PAY5] | concurrency | conc/orders-pay-cancel |
| T04-69 | Pay vs cancel: 40 orders, each with one pay and one cancel fired together (N=80) | each order ends `paid` xor `cancelled`; paid has ledger row and tickets, cancelled has neither; counters match [PAY10] | concurrency | conc/orders-pay-cancel |
| T04-70 | Declines vs success on one order: 10 declines + 10 good cards (N=20) | at most one 200; declines are 402 or 409 only; order ends `paid` once | concurrency | conc/orders-pay-cancel |
| T04-71 | Pay and cancel polling across the expiry boundary (slow stack, hold 3 s, 30 orders, one request every 50 ms from t=2.5 s to 4 s) | no 200 after `expires_at`: DB `paid_at < expires_at` for every paid order; late calls 409; invariants empty [PAY4, OC4] | concurrency | slow/expiry |
| T04-72 | Pay vs sweeper vs lazy GET stampede on one expired-pending order (50 parallel `GET /orders/{id}` while the sweeper ticks) | exactly one release (`held` never negative, CHECK never fires); GET never returns `pending` after `expires_at` [OC10] | concurrency | conc/orders-chaos |
| T04-73 | Storm: 100 mixed creates, pays, cancels across 3 events and 2 ticket types each | `check-invariants.sh` empty; `gross == sum(total_cents)` of orders that returned a pay 200 | concurrency | conc/orders-chaos |
| T04-74 | `docker compose restart api` during 100 in-flight creates | only connection errors; after boot invariants empty; keys of failed requests reusable; pending orders still expire on schedule | concurrency | conc/orders-chaos |
| T04-75 | Hold expiry (hold 3 s): `/me/orders` shows `expired` within hold + 1.5 s; event `remaining` restored; `GET /orders/{id}` right at `expires_at` shows `expired`, never `pending` [OC4, OC10, T12, T13] | pass | spec | slow/expiry |
| T04-76 | Pay or cancel after `expires_at` | 409 `invalid_order_state`; order `expired`; inventory restored [PAY4, OC2] | spec | slow/expiry |
| T04-77 | `docker compose restart api` with a pending order mid-hold | after boot and `expires_at` the order is `expired`, hold released; no startup code needed | edge | slow/expiry |
| T04-78 | Auth variants on all 7 routes: `Basic`, `Bearer` empty, malformed token, token of logged-out session, token with `expires_at` set to the past via psql | 401 each | security | orders-access |

## Documentation updates

README (section "Orders, payments and inventory"): lifecycle diagram of order statuses, the lock order and
why (one paragraph), idempotency design (insert-first, failure frees the key), expiry design (DB clock,
sweeper plus lazy), how `remaining` is derived, how to run `scripts/check-invariants.sh`, known limits (list
endpoints can show a stale `pending` for up to 500 ms).

DECISIONS.md entries (proposed text):

1. "Outbox tables are created in step 04 and `order.paid` is emitted from the first day. Events are written
   only when at least one webhook subscribes, so a webhook created later never receives past events."
2. "Isolation is READ COMMITTED with explicit locks. Order creation locks idempotency key, event (SHARE), then
   ticket types in id order; pay/cancel/expire lock the order then ticket types in id order."
3. "`max_per_order` is checked inside the locked transaction, after the tickets-belong-to-event check and
   before `sales_closed` and `sold_out` (400 outranks 409)."
4. "`sales_closed` is reported before `sold_out` when both apply. Window: `sales_start` inclusive, `sales_end`
   and event start exclusive. Pay does not re-check the window (the hold is the reservation)."
5. "A request with an unknown, foreign or malformed ticket type id returns one 400 `validation_error` message."
6. "Idempotency: scope is (user, route kind, key). The hash covers the path event id and the merged, sorted
   items. Only 201 responses are stored; failures roll back and free the key. A replay returns the stored body,
   so it can show `pending` after the order was paid. Rows are kept 48 h. A replay for an event that has since
   been cancelled returns 404 (the event check outranks replay)."
7. "Pay: any `card_number` other than the two mock numbers, including missing, non-string, spaces or wrong
   length, is 400 `invalid_card`; this is decided before order state (400 before 409). A decline writes nothing
   and can be retried."
8. "Free orders (total 0) are created `paid` with tickets, no ledger row, `expires_at` = creation time, and emit
   `order.paid`. A mixed free and paid order is `pending` and holds every line."
9. "Expiry uses the database clock only. Sweeper tick is 500 ms (`SWEEP_INTERVAL_MS`). Pay, cancel, order
   create, `GET /orders/{id}` and event/ticket-type detail expire overdue holds lazily and commit the expiry
   before answering 409. List endpoints may show a stale `pending` for up to one tick."
10. "Order objects carry `user_id`, `event_id`, `items[{ticket_type_id, quantity, unit_price_cents}]`,
    `card_last4`, `paid_at`. Tickets carry `code` only for the buyer, holder and org members, never in webhooks."
11. "`GET /api/orders/{id}` is visible to the buyer and to any member of the event's org; everyone else gets 404.
    Pay and cancel by an org member who is not the buyer is 403, by anyone else 404."
12. "pg error 23514 on `tt_no_oversell` is mapped to 409 `sold_out` as a last-resort safety net."

Checklist rows to tick (only where a test proves them): OR1-OR17, ID1-ID11, PAY1-PAY12, OC1-OC14, T7, T12,
T13, W19 (`order.paid`), N10 (orders part), P1-P6 for L5-L7, and the order halves of G8, G13, G14.

## Review gate

Five reviewers in parallel, each on Sonnet with `run_in_background: true` (master table: Chaos Engineer,
Load Breaker, Adversary, Spec Lawyer, Grader). Builder fixes every `blocker` and `major` before the next
commit; `minor` goes to `docs/review-log.md`.

### Chaos Engineer (`chaos-engineer`)

Probes:
- Re-read every transaction for lock order (idempotency, event, order, types asc); confirm each multi-row
  `UPDATE ticket_types ... FROM unnest` is preceded by `lockTypes`.
- 200 parallel buys of the last 5 units; 50 parallel same-key; 50 parallel pays; pay+cancel pairs; run
  `scripts/check-invariants.sh` after each.
- Expiry boundary: hammer pay/cancel/GET at `expires_at` +-100 ms on the slow stack; look for a 200 after
  expiry and for negative `held`.
- `docker compose restart api` mid-traffic and mid-hold; check keys, sweeper resume, no orphaned `pending`.
- Grep for `pool.query`/nested `sql.begin` inside transactions, and for any statement before `idemStart`.
- Look for 500s or leaked `40P01`, and for a 23514 that reaches the client as 500.

Spawn prompt:
```
You are the Chaos Engineer reviewer for Gatehouse step 4. Read .claude/agents/chaos-engineer.md for your
method, docs/plan/step-04-orders.md for what was built, docs/SPEC.md sections "API: orders and payments",
"Domain model and roles" (Permissions) and "Non-functional requirements and scoring", and
docs/spec-checklist.md rows OR1-OR17, ID1-ID11, PAY1-PAY12, OC1-OC14, N10. The stack is running on
http://localhost:8080 (you may run `docker compose restart api` because your method says so; do not run
down -v). Do not edit files under src/, migrations/ or tests/. Write your report to
docs/reviews/step-04-chaos-engineer.md using the severity table in docs/plan/review-protocol.md. Every
finding needs a repro. Return a 5-line summary: counts per severity and the top 3 findings.
```

### Load Breaker (`load-breaker`)

Probes:
- `EXPLAIN (ANALYZE, BUFFERS)` for: order create (every statement), `GET /orders/{id}` visibility query,
  `/orgs/{id}/orders` page, `/me/orders`, sweeper read, `sweepEvent` read. Look for seq scans, missing
  `orders_expiry`/`orders_ev_expiry` use, N+1 on order items.
- Seed 5,000 paid orders (or run `tests/load/seed.ts` if present); autocannon 50 connections, 15 s, on order
  creation (fresh key per request, huge-quantity tt), order detail, org order list. Report p50/p95/p99.
- Confirm no connection is held across hashing or HTTP, and the pool (20) is not starved by 50 same-key
  requests blocked on the idempotency index.
- Check `sweepEvent` cost on event detail with nothing overdue (should be one indexed read).

Spawn prompt:
```
You are the Load Breaker reviewer for Gatehouse step 4. Read .claude/agents/load-breaker.md for your method,
docs/plan/step-04-orders.md for what was built, docs/SPEC.md sections "API: orders and payments" and
"Non-functional requirements and scoring", and docs/spec-checklist.md rows OR1-OR17, N1, N11. The stack is
running on http://localhost:8080 (do not restart it unless your method says so). Do not edit files under
src/, migrations/ or tests/. Write your report to docs/reviews/step-04-load-breaker.md using the severity
table in docs/plan/review-protocol.md. Every finding needs a repro. Return a 5-line summary: counts per
severity and the top 3 findings.
```

### Adversary (`adversary`)

Probes:
- IDOR on every order route with another tenant's tokens and ids; org member who is not the buyer on pay and
  cancel (must be 403, outsider 404); staff trying owner-only things next to orders.
- Mass assignment on order create (`total_cents`, `status`, `user_id`, `price_cents`, `expires_at`).
- Card hygiene: pay with both cards, grep `docker compose logs api` and every response for the number, tokens
  and passwords; check `orders` row for any PAN.
- Business logic: negative/zero/float/string quantities, duplicate lines to dodge `max_per_order`, price edit
  after order, replaying a key across users and events, ticket code predictability and visibility (buyer and
  org only).
- Malformed everything: bad JSON, NUL bytes, 2 MB bodies, deep nesting, huge key header; confirm 4xx and the
  error envelope, no SQL text in any error.

Spawn prompt:
```
You are the Adversary reviewer for Gatehouse step 4. Read .claude/agents/adversary.md for your method,
docs/plan/step-04-orders.md for what was built, docs/SPEC.md sections "API: orders and payments", "Domain
model and roles" (Permissions) and "Runtime contract", and docs/spec-checklist.md rows OR1-OR17, ID1-ID11,
PAY1-PAY12, OC1-OC14, N2, N4, N6, N7, N9, N14. The stack is running on http://localhost:8080 (do not restart
it unless your method says so). Do not edit files under src/, migrations/ or tests/. Write your report to
docs/reviews/step-04-adversary.md using the severity table in docs/plan/review-protocol.md. Every finding
needs a repro. Return a 5-line summary: counts per severity and the top 3 findings.
```

### Spec Lawyer (`spec-lawyer`)

Probes:
- Walk "API: orders and payments" bullet by bullet; for each find the code path and the test ID.
- Exact codes and statuses: `sold_out`, `sales_closed`, `max_per_order_exceeded`, `validation_error`,
  `idempotency_conflict`, `invalid_order_state`, `invalid_card`, `payment_declined` (402), `forbidden`.
- Precedence: 401 > 404 > 403 > 400 > 409 on each route (pay by member with bad card: 403; sold-out + oversize
  qty: 400).
- Same-status replay (201), line-order independence, 24 h retention, `expires_at` shape, `card_last4` only,
  free order has no ledger row, mixed order pending.
- Pay/cancel permissions table (their own only; org member 403; others 404) and order view rules.

Spawn prompt:
```
You are the Spec Lawyer reviewer for Gatehouse step 4. Read .claude/agents/spec-lawyer.md for your method,
docs/plan/step-04-orders.md for what was built, docs/SPEC.md sections "API: orders and payments", "Domain
model and roles" (Permissions), "Runtime contract" (errors, precedence, pagination) and "Webhooks"
(order.paid), and docs/spec-checklist.md rows OR1-OR17, ID1-ID11, PAY1-PAY12, OC1-OC14, P1-P8, G11-G16. The
stack is running on http://localhost:8080 (do not restart it unless your method says so). Do not edit files
under src/, migrations/ or tests/. Write your report to docs/reviews/step-04-spec-lawyer.md using the
severity table in docs/plan/review-protocol.md. Every finding needs a repro. Return a 5-line summary: counts
per severity and the top 3 findings.
```

### Grader (`grader`)

Probes (does not read code first): from the spec alone write 15 to 30 black-box tests: happy create, free
order, idempotent replay and conflict, line-split equivalence, max-per-order boundary, sold-out atomicity,
sales window, pay ok/decline/invalid, double pay, pay and cancel after expiry (using the short hold stack),
cancel, order visibility matrix, `/me/orders`, `/me/tickets`, `/orgs/{id}/orders`, 50-way oversell. Report
failures; propose keepers for `tests/`.

Spawn prompt:
```
You are the Grader reviewer for Gatehouse step 4. Read .claude/agents/grader.md for your method,
docs/plan/step-04-orders.md for what was built (read it AFTER drafting your tests from the spec), docs/SPEC.md
sections "API: orders and payments", "Domain model and roles" and "Runtime contract", and
docs/spec-checklist.md rows OR1-OR17, ID1-ID11, PAY1-PAY12, OC1-OC14. The stack is running on
http://localhost:8080 (do not restart it unless your method says so). Do not edit files under src/,
migrations/ or tests/. Write your report to docs/reviews/step-04-grader.md using the severity table in
docs/plan/review-protocol.md, plus any ready-to-commit test file at docs/reviews/step-04-grader-tests.ts.
Every finding needs a repro. Return a 5-line summary: counts per severity and the top 3 findings.
```

## Exit criteria

- [ ] `docker compose down -v && up` boots, health 200 within 60 s, migrations 0040 and 0041 applied.
- [ ] `npm test` (steps 01 to 04) green; `npm run test:conc` green; `npm run test:slow` green on the test stack.
- [ ] `scripts/check-invariants.sh` prints nothing after the whole suite and after the storm test.
- [ ] No oversell in 3 consecutive runs of T04-61..64; exactly one order for 30 same-key requests.
- [ ] No full card number in any response, row or `docker compose logs api`.
- [ ] Five reviews filed; zero open blockers or majors; minors logged.
- [ ] README section, DECISIONS entries 1-12 and checklist rows updated; committed and pushed
      (`feat(step4): orders, idempotency, pay, cancel, expiry`).

## Risks and fallbacks

- Hot-row contention on one ticket type: measured ~0.5 ms serialised per txn (05 section 5), so 50 buyers sit
  far under 500 ms. Do not shard the counter. If p95 is red: confirm no extra statement crept into the locked
  section (no `count(*)`, no JSON canonicalisation, no emit work beyond one CTE).
- 40P01 appears despite the lock order: `withTx` retries 3 times; find the offender with
  `log_lock_waits` and the statement list, fix the order, never raise `lock_timeout` to hide it.
- Pool starvation from 50 same-key requests: each holds one connection while blocked on the unique index; pool
  is 20 and the owner always progresses, so they queue, not deadlock. If it times out, raise the pool to 40 and
  add `queue_timeout`, never nest transactions.
- Replay ordering is ambiguous (event 404 vs stored 201 after a cancel). If a reviewer or test insists on
  replay-first, move the idempotency lookup before the event check (one extra read) and update DECISIONS 6.
- `invalid_card` for a missing field is a judgment call (spec: "any other value"). If the Grader or a hidden
  test expects `validation_error` for a missing `card_number`, change the one branch in `validateCard`.
- Sweeper lag makes list reads show a stale `pending`: acceptable and documented; if a test polls lists,
  `SWEEP_INTERVAL_MS=250` is a one-line change.
- Step 06 is the first user of `promote()`; until then waitlist-first behaviour is untested here by design.
