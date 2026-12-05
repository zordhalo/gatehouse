# Addendum 02, part A: ticket transfers (section 4)

Source: `docs/addenda/02-promo-fees-seats-transfers.md` (read twice), `docs/SPEC.md`, `docs/addenda/01-teams.md`, DECISIONS D1..D96.
Code read: `src/orders/{core,routes}.ts`, `src/attendees/routes.ts`, `src/refunds/routes.ts`, `src/events/cancel.ts`, `src/webhooks/routes.ts`, `migrations/004_orders.sql`.
Flags: **[C]** concurrency, **[S]** security. Decision ids `D-B1.n` are proposed; the full list is in `05-spec-lawyer.md`.

## 0. Facts from the code that drive the design

- `tickets.code` is `UNIQUE`, default `replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', '')` (244 bits). `tickets.holder_email` is `NOT NULL`; `tickets_holder_seq` is an index on `(lower(holder_email), seq)`, so `/me/tickets` stays indexed after a transfer.
- `webhooks.events` is a plain `text[]` and `webhook_events.type` is plain `text`: **no CHECK constraint exists**, so `ticket.transferred` needs no migration, only an entry in `EVENT_TYPES` (`src/webhooks/routes.ts:12`). The playbook warns about such a CHECK; grep of `migrations/*.sql` finds none (verified).
- Check-in is one guarded `UPDATE tickets ... WHERE code = $c AND event_id = $e AND status = 'valid'` followed, on a miss, by `SELECT status ... WHERE code = $c AND event_id = $e` (`src/attendees/routes.ts:53-62`). It takes no event lock.
- Refund lock order: idempotency row, event `FOR SHARE`, order `FOR UPDATE`, ticket types asc, tickets `ORDER BY id FOR UPDATE` (`src/refunds/routes.ts:54-69`).
- Cancel: event `FOR NO KEY UPDATE`, live orders asc, ticket types asc, then one `UPDATE tickets` (row locks in scan order) (`src/events/cancel.ts`).
- Order create and waitlist join take event `FOR SHARE` then ticket types `FOR UPDATE`. Event PATCH takes `FOR NO KEY UPDATE`.
- `emit()` reads webhook subscriber rows `FOR KEY SHARE` and filters lead-scoped hooks by the event's team at fire time (D89). A new event type goes through the same function, so team scoping of `ticket.transferred` is free.

## 1. Schema

New migration `migrations/010_addendum_2.sql` (the part for transfers; the others add their own statements to the same file or to siblings):

```sql
ALTER TABLE tickets ADD COLUMN IF NOT EXISTS transfer_count integer NOT NULL DEFAULT 0
  CONSTRAINT tickets_transfer_count_ck CHECK (transfer_count BETWEEN 0 AND 3);
```

- Constant default: metadata-only on Postgres 17, no table rewrite.
- The CHECK is the backstop for "at most 3"; the guarded UPDATE below is the primary mechanism.
- No column for "transferred_at" or history: nothing in the spec reads it.
- No webhook CHECK change (see section 0). Add `'ticket.transferred'` to `EVENT_TYPES`.
- The seat label must live on a `tickets` column (for example `tickets.seat text`) or be reachable by the same `select *` the DTO uses. Otherwise every `ticketDto` call site below needs a join. That decision belongs to the seats design; transfers only require that the transfer UPDATE does not touch it and that the DTO can read it from the locked row.

## 2. Routes (new module `src/tickets/routes.ts`, registered next to `orderRoutes`)

Both routes: `config.access = 'auth'`. No org, no team scope (D84/rule 9: holder access ignores teams).

### 2.1 `GET /api/tickets/:ticketId`

```
ID_RE fails                         -> 404 not_found
SELECT * FROM tickets WHERE id = $1 -> none                        -> 404
lower(holder_email) <> lower(user.email)                           -> 404   (buyer after transfer, owner, staff, anyone)
else 200 { ticket: ticketDto(t, true) }   // holder sees the code
```

Any status is returned (valid, void, checked_in), exactly like `/me/tickets`. One indexed read by primary key, no lock.

### 2.2 `POST /api/tickets/:ticketId/transfer`, body `{to_email}`

Precedence (base rule 401 > 404 > 403 > 400 > 409; there is no 403 here): **401 (hook) > 404 > 400 > 409**.

1. `ID_RE` fails, ticket missing, or caller is not the holder (case-insensitive email match): 404. This read is a plain `SELECT` used only to get `event_id` and to decide 404 early; it is re-checked under lock.
2. Body: `bodyObject`, `to_email` must be a string, `EMAIL` regex, at most 254 chars, no surrounding whitespace (do not trim: ` a@b.co` is 400). Same address as the current holder, compared with `lower()`: 400 `validation_error`. Everything 400 here uses `validation_error` (no new 400 code).
3. Transaction (`withTx`, the deadlock-retrying wrapper):

```sql
-- a. event: share lock, same as order create / refund (excludes cancel and event PATCH, not other transfers)
SELECT id, org_id, status, clock_timestamp() >= starts_at AS started FROM events WHERE id = $event FOR SHARE;
-- b. ticket: row lock, then re-read everything under the lock
SELECT * FROM tickets WHERE id = $ticket FOR NO KEY UPDATE;
```

   Checks, in this order, all on the locked rows:
   - `lower(t.holder_email) <> lower($caller_email)`: **404** (the loser of a two-transfer race, or a holder removed since step 1).
   - `ev.status <> 'published' OR ev.started`: **409 `transfer_closed`**. Cancelled, draft and started events all land here. This beats the ticket-state errors on purpose (D-B1.19): cancelling an event voids its tickets, and the cause (event closed) is the better answer than the symptom (ticket void).
   - `t.status = 'void'`: **409 `ticket_void`**.
   - `t.status = 'checked_in'`: **409 `ticket_checked_in`**.
   - `t.transfer_count >= 3`: **409 `transfer_limit_reached`**.

   Then the write, guarded again so the row can never exceed the limit even if the checks above are edited out later:

```sql
UPDATE tickets SET
  holder_email   = $to_email,                       -- as sent (D-B1.20), no lowercasing
  holder_name    = coalesce((SELECT name FROM users WHERE email_norm = lower($to_email)), ''),
  code           = replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', ''),
  transfer_count = transfer_count + 1
WHERE id = $ticket AND status = 'valid' AND transfer_count < 3
RETURNING *;
```

   - `holder_name`: the previous holder's name must not stay attached to the new holder's email in attendee lists and CSV ("show the current holder"). If the recipient has an account, use its name; otherwise empty string (the column is `NOT NULL DEFAULT ''`). Attendee search by name then follows the holder.
   - Zero rows returned is unreachable (rows are locked and re-checked); throw a plain `Error` like the refund path does, which rolls back.
   - `code` collision: probability about 2^-122 per pair; a `23505` would surface as 500. Acceptable; not worth a retry loop (note it, do not add code).
   - Emit in the same transaction: `emit(tx, ev.org_id, 'ticket.transferred', { ticket: ticketDto(t, false), from_email: <old holder_email as stored>, to_email: <new holder_email> }, ev.id)`. No `code` anywhere in `data` (D63/D80).
   - Return `{ ticket: ticketDto(t, false) }`.

**The response must not contain the new `code`.** The caller is by definition the previous holder after the commit, and the addendum says only the new holder and the org's owners and staff may see the new code. The new holder reads it from `GET /api/tickets/:id` or `/me/tickets`. A hidden test that asserts `response.ticket.code !== oldCode` passes either way (`undefined !== old`); a test asserting the response carries a code would contradict the secrecy rule, so the safest reading is to omit it (D-B1.21).

No idempotency key: a replay by the old holder is 404, which is the specified behaviour ("Two transfers of the same ticket: exactly one succeeds. The other gets 404").

## 3. The three races, proven [C]

Postgres READ COMMITTED. A statement that blocks on a row lock re-evaluates its WHERE clause against the newest committed version of that row when the lock is released (EvalPlanQual). Every claim below uses only that rule and the locks above.

### 3.1 Transfer vs check-in with the old code

Check-in is `UPDATE ... WHERE code = old AND status = 'valid'`; transfer holds `FOR NO KEY UPDATE` on the same row and changes `code` and keeps `status = 'valid'`.

- **Transfer locks first.** Check-in's UPDATE blocks on the row. When transfer commits, the row version has `code = new`; EPQ re-checks `code = old` against it, fails, the UPDATE matches 0 rows. Check-in then runs `SELECT status ... WHERE code = old AND event_id = e` in a new statement snapshot; no row has `old`, so 404. Outcome: ticket transferred, check-in 404. Matches the spec.
- **Check-in locks first.** It sets `status = 'checked_in'` and commits (its transaction also emits `ticket.checked_in`). Transfer's `SELECT ... FOR NO KEY UPDATE` blocks, then returns the new row version with `status = 'checked_in'`; the re-check under lock gives 409 `ticket_checked_in`. Outcome: checked in, transfer 409. Matches.
- Requirement on the implementation: the status check must run on the row returned by the locking SELECT, not on the pre-lock read from step 1. The check order above does that.
- Neither can both win: transfer's UPDATE needs `status = 'valid'` and `code` is only changed by it; check-in's UPDATE needs `code = old`. After either commits the other's predicate is false.
- Check-in with the new code only becomes possible after the transfer commits (nobody knows the code before), at which point it is an ordinary check-in.
- Check-in takes no event lock and no second row lock, so there is no cycle with transfer: check-in holds {ticket} and then reads webhook rows `FOR KEY SHARE` in `emit`; transfer holds {event share, ticket} and reads the same webhook rows `FOR KEY SHARE` after taking the ticket lock. Same relative order (ticket before webhooks), and `FOR KEY SHARE` locks do not conflict with each other.

### 3.2 Transfer vs refund

Refund: event share, order, types, then `SELECT ... FROM tickets WHERE id = any($ids) ORDER BY id FOR UPDATE` and statuses checked on those rows.

- **Transfer locks the ticket first.** Refund's locking SELECT blocks, then sees the new row version: `status` is still `valid`, so the refund proceeds, voids the ticket (void reason `refund`) and releases its seat. Outcome: ticket transferred, then refunded; it is `void` for its new holder, `holder_email = to_email`, `transfer_count = 1`. Webhooks: `ticket.transferred` then `order.refunded`.
- **Refund locks first and commits void.** Transfer's locking SELECT then sees `status = 'void'`: 409 `ticket_void`. No `ticket.transferred` event, nothing emitted.
- The refund route's early membership read (`found.some(t => t.order_id !== orderId)`) is a plain SELECT; a transfer does not change `order_id`, so it cannot make that read wrong.
- Refund amounts are unaffected by the holder: they come from the ticket's stored price fields. Refunds still go to the order's buyer (the spec says so; nothing in the refund code reads `holder_email`).

### 3.3 Two transfers of the same ticket

Both read the holder (step 1) before either commits, both pass the 400 checks, both reach step 3b. One acquires the ticket lock first and commits with `holder_email = to_email_1`. The other's locking SELECT returns the new version: `lower(holder_email) <> lower(caller)` (the caller is the old holder, `to_email` differs from the caller by the 400 rule), so it gets 404. Exactly one 200. Holds also when both transfers name the same recipient. A transfer cannot be undone by the loser because its UPDATE never runs.
Edge: the recipient of the winning transfer cannot be the loser's caller, because `to_email <> caller email` was validated.

### 3.4 Extra: transfer vs event cancel, vs event start, vs PATCH

- Cancel takes event `FOR NO KEY UPDATE`, which conflicts with transfer's event `FOR SHARE`. Either cancel commits first (transfer then sees `status = 'cancelled'`: 409 `transfer_closed`) or the transfer commits first and cancel then voids the transferred ticket and refunds the order's buyer. Never a half state.
- The "started" check uses `clock_timestamp()` inside the transaction after the event lock, like order create, so an event PATCH moving `starts_at` earlier (which takes `FOR NO KEY UPDATE`) cannot interleave with the check.

## 4. Global lock order and deadlock check

Order everywhere: `idempotency row -> event -> orders -> ticket_types (id asc) -> [promo codes, seats] -> tickets -> webhook rows (KEY SHARE)`.
Transfer takes `event(share) -> ticket -> webhook (key share)`: a strict subsequence, never going backwards.

| Pair | Why no deadlock |
|---|---|
| transfer / refund | refund takes event share (compatible with transfer's share), order, types, tickets. Transfer never asks for order or types. The only shared waited-on resource is the ticket row, where transfer holds it and waits for nothing else but webhook rows (`KEY SHARE`, compatible with any other `KEY SHARE`; only a webhook DELETE conflicts and it waits for neither). |
| transfer / cancel | cancel's event `NO KEY UPDATE` vs transfer's event `SHARE` conflict at the first lock for both. Whoever gets the event first runs to completion before the other proceeds; nobody holds a ticket row while waiting for the event. |
| transfer / check-in | check-in needs only the ticket row. |
| transfer / transfer | one lock (ticket row) after the shared event lock; the waiter holds only a share lock. |
| transfer / order create, waitlist join, event PATCH | order create and join take event share, then types; event PATCH takes `NO KEY UPDATE` which serialises with the share. Transfer takes no type lock. |
| transfer / webhook DELETE | DELETE waits for the `KEY SHARE` taken by `emit` (D80b) then cascades; transfer holds nothing that DELETE needs. |

Also: the ticket lock mode is `FOR NO KEY UPDATE`, not `FOR UPDATE`, so it does not conflict with a foreign-key `KEY SHARE` on the ticket row (if the seats design adds a `seat -> ticket` FK, an insert referencing the ticket would otherwise block on the transfer; that is the same trap as D68).

## 5. Code visibility [S]

Rule: a ticket's `code` is shown to the **current holder** (caller email equals `holder_email`, case-insensitive) and to **org owners and staff who can see the event** (Addendum A rule 8 still decides who "staff" can see). Nobody else, including the buyer after a transfer.

New helper in `src/orders/core.ts`:

```ts
export const codeVisible = (t: { holder_email: string }, viewerEmail: string, orgView: boolean) =>
  orgView || t.holder_email.toLowerCase() === viewerEmail.toLowerCase();
```

### 5.1 Every `ticketDto` call site (grep result) and what changes

| Site | Today | Change |
|---|---|---|
| `src/orders/core.ts` `ticketDto` | `withCode` flag | add `seat`, `transfer_count`, price fields (`price_paid_cents`, `fee_cents`, `tax_cents`, `refunded_cents`; the pricing design owns the exact set) to the DTO; keep the flag |
| `src/orders/core.ts` `insertOrderLines`, free path `emit('order.paid')` | `ticketDto(t, false)` | none (webhooks never carry code); new fields appear automatically |
| `src/orders/routes.ts:77` create order 201 (stored in `idempotency_keys.response_body`) | `ticketDto(t)` | none: tickets here are always held by the buyer (just issued) |
| `src/orders/routes.ts:123` pay `emit('order.paid')` | `ticketDto(t, false)` | none |
| `src/orders/routes.ts:124` pay 200 | `ticketDto(t)` | none: just issued, holder is the buyer |
| `src/orders/routes.ts:151` `GET /api/orders/:orderId` | always with code | **change**: `withCode = codeVisible(t, req.user.email, orgView)`. `orgView` = caller is owner, or staff who passed `canSeeEvent` in `orderAccess`. Today `orderAccess` returns `who:'buyer'` before it looks at the role, so a buyer who is also an owner would lose code visibility. Fix: make `orderAccess` also return `orgView` (role present and event visible) independent of `who`. |
| `src/orders/routes.ts:171` `GET /api/me/tickets` | with code | none: the query selects only tickets the caller holds, so `withCode = true` is correct |
| `GET /api/me/orders` (`orderPage`) | **no tickets at all** | see 5.2 |
| `src/attendees/routes.ts:58` check-in `emit` | `ticketDto(t, false)` | none |
| `src/attendees/routes.ts:66` check-in 200 | with code | none: the caller is owner/staff of the event (org view); `seat` appears via the DTO |
| `src/attendees/routes.ts` `attendeeDto` (list) | separate DTO, includes `code`, `holder_*` | add `seat`, `transfer_count`; code stays (org view). `holder_email`/`holder_name` already come from the row, so they show the current holder |
| `src/attendees/routes.ts` CSV | header `ticket_id,email,name,ticket_type,status,checked_in_at` | header becomes `ticket_id,email,name,ticket_type,seat,status,checked_in_at`; add `t.seat` to the select and a cell after `tt_name`. `email` and `name` are the current holder's |
| new `src/tickets/routes.ts` GET | n/a | with code (holder) |
| new transfer route response and webhook | n/a | without code |
| `src/refunds/routes.ts`, `src/events/cancel.ts`, `src/waitlist/routes.ts` | no ticket DTO | none (refund body is `{refund, order}`) |

Idempotent order replay returns the stored response text (D19/D59), which holds the **original** `code` and `holder_email` of tickets issued at creation (free orders). After a transfer that code is dead and the response is stale but does not leak the new code. Accepted; note it in DECISIONS (D-B1.25).

### 5.2 `GET /api/me/orders` and "show the buyer every ticket of their order"

The addendum says both `GET /api/orders/{orderId}` and `GET /api/me/orders` "still show the buyer every ticket of their order". Today `/me/orders` items are `orderDto` only, with no `tickets`. Safest reading: add a `tickets` array to each `/me/orders` item (additive; an extra field cannot fail a test, a missing one can), fetched for the page in one query (`ticketsFor(sql, orderIds)`, same pattern as `itemsFor`), each ticket through `codeVisible(t, user.email, false)`. Pending orders have `tickets: []`. Cost is one indexed query on `tickets_order` per page of at most 100 orders; the p95 budget in the spec lists order detail and the org order list, not `/me/orders`.

### 5.3 Other visibility consequences

- A previous holder who is a plain buyer keeps `GET /api/orders/:id` (and `pay`/`cancel`/refund-visible data) but sees `holder_email = to_email` and no `code` on that ticket. They get 404 on `GET /api/tickets/:id` and on transfer.
- An org owner/staff who is not the holder: 404 on both ticket routes (no org route is involved; rule 9 says teams do not matter for holder routes). They see the code through the org routes (attendee list, order detail) only.
- Webhook payloads: `ticket.transferred.data = { ticket, from_email, to_email }`; `ticket` has no `code`. Lead-scoped hooks receive it only for events they lead (via `emit`). The three emails are PII but the hook owner is the organizer; no change.

## 6. Other behaviours that must be re-checked after the transfer lands

- `GET /api/me/tickets` for the old holder: the transferred ticket disappears (the predicate is on `holder_email`). For the new holder it appears, with the new code, in `seq` order (seq never changes, so the cursor position for the new holder is the ticket's original position; a ticket created long ago can appear on an early page, which is fine for keyset pagination).
- `?q=` attendee search sees the new email and name immediately.
- A transferred ticket that is later checked in is checked in with the new code only. The old code returns 404 (D71: unknown code). `ticket.checked_in` webhook `data.ticket.holder_email` is the new holder.
- Seat: untouched by the transfer UPDATE; the DTO shows the same seat. Refund after transfer releases the seat as usual.
- Imported (complimentary, no order) tickets are transferable by their holder (the spec does not exclude them). `order_id` stays null.
- Event dto / ticket type dto unaffected.

## 7. Implementation checklist for the builder

1. Migration: `tickets.transfer_count` (section 1). Optional: nothing else for transfers.
2. `EVENT_TYPES` += `'ticket.transferred'`.
3. `src/tickets/routes.ts` with GET and POST (sections 2.1, 2.2); register in `src/routes/index.ts`.
4. `ticketDto`: add `seat`, `transfer_count`, price fields; `codeVisible` helper; `orderAccess` returns `orgView`; `GET /orders/:id` and `/me/orders` apply it (section 5).
5. Attendee DTO and CSV: `seat` column after `ticket_type`.
6. Tests: see `05-spec-lawyer.md` rows ADD-2.T01..T24 (routes, rules, races, visibility) and ADD-2.W01..W03 (webhook).
7. README: transfer rules and the "response omits code" note; DECISIONS D-B1.19 to D-B1.25.
