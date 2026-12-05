# DECISIONS

Judgment calls where `docs/SPEC.md` (or an addendum) is silent or ambiguous. Format: **ID. Decision.** Why. Alternative rejected. Newest at the bottom; superseded entries stay, marked.
Status: entries are written before or during the step that implements them. Each is marked **(proposed)** until a test proves the behaviour, then the marker is removed. Numbers quoted come from the research benchmarks in `docs/research/05-stack-performance.md` until re-measured in step 9.

## Data and identifiers
- **D1. IDs are `prefix_` + 32 lowercase hex (128-bit CSPRNG); a hidden `seq` identity column gives keyset order and is never returned. Ticket codes are at least 128 random bits (24 `randomBytes`, base64url).** (proposed) Spec requires unguessable ids. Rejected: serial ids (guessable), ULID (leaks time). (reconciled 11:40 with research/00-build-plan.md)
- **D2. Auth tokens are 32 random bytes, stored as SHA-256 hash with `expires_at` (24h) and `revoked_at`.** (proposed) Server-side revocation needed for logout. Rejected: JWT (logout needs a denylist anyway).
- **D3. scrypt via `node:crypto`, N=2^14 r=8 p=1, 16-byte salt, params encoded in the stored string.** (proposed) Below OWASP N=2^17 on purpose to protect p95 under 50 clients (24 ms per hash in the step-research benchmark, re-measured in step 9). bcrypt rejected (72-byte truncation vs 1,024-char passwords), argon2 rejected (native build risk). (reconciled 11:40 with research/00-build-plan.md)

## Validation
- **D4. Pagination: `limit` of 0, negative, or non-integer returns 400 `validation_error`. Cursor = base64url payload + HMAC-SHA256, bound to route and scope; key is 32 random bytes generated on first boot and persisted in the DB so cursors survive restart.** (proposed) Forged or foreign cursors give 400. (reconciled 11:40 with research/00-build-plan.md)
- **D5. Local time format: `YYYY-MM-DDTHH:mm` (optional `:ss`); anything with an offset or `Z` is 400.** (proposed) Spec says wall-clock, no offset.
- **D6. Timezone validated by shape regex plus `Intl.DateTimeFormat`; conversion uses `Temporal` (Node 26) with an Intl-offset fallback.** (proposed) Spec: IANA name. (reconciled 11:40 with research/00-build-plan.md)
- **D7. `PATCH` re-validates the merged event (ends after starts, DST rules); changing `timezone` alone keeps the local wall-clock times and recomputes UTC.** (proposed) Spec: PATCH changes only sent fields.
- **D8. `ends_at == starts_at` is 400.** (proposed) "Must be after".
- **D9. Ticket type `sales_end <= sales_start` is 400 `validation_error`; ticket type names are not required to be unique.** (proposed) Spec silent. CSV import matches the first ticket type with a case-sensitive exact name; no match is a row error.
- **D10. Unknown JSON fields are ignored (never applied); wrong types on known fields are 400.** (proposed) Avoids mass-assignment.
- **D11. JSON body limit 1 MiB: larger returns 413 `payload_too_large`.** (proposed) Spec only names upload limits; this bounds abuse.
- **D12. Non-JSON content-type on a JSON route with a body: 400 `validation_error`.** (proposed)
- **D13. `card_number` validation: must be a string equal to one of the two test numbers, else 400 `invalid_card`. Non-strings are 400 `invalid_card` as well.** (proposed) Spec: any other value.

## Orders and inventory
- **D14. Pending orders return an empty `tickets` array; tickets are issued on payment (or immediately for free orders).** (proposed) Check-in on unpaid tickets would be a hole.
- **D15. An order mixing free and paid lines with total > 0 is `pending`.** (proposed) Only total 0 is auto-paid.
- **D16. Expiry is enforced lazily (an order is expired when `expires_at <= clock_timestamp()` in every read/pay/cancel) and by a 500 ms sweeper that releases inventory and promotes the waitlist.** (proposed) Spec demands correctness before the status flips. (reconciled 11:40 with research/00-build-plan.md)
- **D17. `remaining = quantity - paid/issued tickets (incl. imported, non-void) - units in pending, unexpired orders.`** (proposed)
- **D18. Idempotency identity of an order request is `(user, key)`; body identity is the canonical form (event id + per-ticket-type summed quantities, sorted).** (proposed) Failures are never stored. Records kept 24h+ (we keep 7 days).
- **D19. Idempotent replay returns the stored original response body and status, not a live view.** (proposed)
- **D20. Lock order for inventory: ticket type rows by id ascending, within one transaction.** (proposed) Prevents deadlocks.

## Refunds, ledger, events
- **D21. Zero-amount refunds (free tickets) change ticket status but write no ledger entry.** (proposed) Keeps summary in line with "payment/refund" money movements; `refunded_cents` still equals voided paid price.
- **D22. Event cancel: ledger `refund` entries written per order (one entry per order affected, amount = sum of its non-void paid tickets); `order.refunded` fired once per such order; `event.cancelled` fired last.** (proposed) Spec: one logical delivery per trigger.
- **D23. Cancelling an event does not promote waitlisters; waitlist rows deleted in the same transaction.** (proposed)
- **D24. Public lists and detail hide cancelled events.** (proposed)
- **D25. Cover upload on a cancelled event returns 409 `event_cancelled`; cover stored in Postgres (`bytea`) so it survives restarts and has no path-traversal surface.** (proposed)
- **D26. CSV import on a cancelled event returns 409 `event_cancelled`; duplicate email rows each get a ticket.** (proposed)

## Auth and rate limiting
- **D27. Failed-login counter is in Postgres (per lowercased email, sliding 60s window), counted for unknown emails too; a login attempt while locked returns 429 even with the right password and is itself not counted.** (proposed) Prevents account oracle and survives restart.
- **D28. Name length 1..200, event title 1..200, description <= 10,000, org name 1..200.** (proposed)

## Webhooks
- **D29. Delivery uses a DB outbox table (`unique(webhook_id, event_id)`), worker claims with `FOR UPDATE SKIP LOCKED`, persists `next_attempt_at`; survives restart.** (proposed)
- **D30. SSRF: resolve DNS at delivery, reject any resolved address in loopback/private/link-local/metadata/CGNAT/multicast/unspecified/IPv4-mapped ranges, then connect to the validated IP with the original `Host` header; hosts in `WEBHOOK_ALLOWED_HOSTS` skip the block.** (proposed) Defends DNS rebinding.
- **D31. `order.paid` also fires for free orders and promoted free orders.** (proposed) A paid order is a paid order.
- **D32. Webhook secrets are stored in plaintext in the DB (needed to sign), shown once.** (proposed)

## Operations
- **D33. Migrations run at boot from `migrations/*.sql`, tracked in `schema_migrations`, guarded by an advisory lock.** (proposed)
- **D34. API container waits for Postgres via compose healthcheck; `/api/health` returns 200 only after migrations finished and DB ping succeeds.** (proposed)
- **D35. Logging: pino with redaction of `authorization`, `password`, `card_number`, `secret`, `token`; request bodies are never logged.** (proposed)

- **D36. `GET /api/health` returns 200 only after migrations finish and a DB ping succeeds; while the DB is unreachable it returns 503 with code `unavailable`.** (proposed) Spec only defines the ready state.
- **D37. `synchronous_commit` stays ON.** (proposed) Ledger durability over a write-latency gain that was not measurable in the research benchmark.
- **D38. Runtime: Node 26 type stripping (no build step), Fastify 5, `postgres` (porsager) driver.** (proposed) See docs/research/05-stack-performance.md.

<!-- Template for new entries:
- **Dnn. <decision>.** Why: <reason>. Rejected: <alternative>. (checklist: <ids>; time: HH:MM)
-->

## Step 02 (auth, orgs, members)

- **D47. Login throttle keyed by lowercased email in Postgres.** Failed attempts only are recorded, under a per-email advisory lock, so exactly 10 failures are admitted in 60 s and the 11th attempt (even with the right password) is 429. Successes and 429s record nothing, so spamming can't extend a lock-out. Alternative rejected: in-process counter (lost on restart, wrong with >1 process).
- **D48. Unknown emails verify against a dummy scrypt hash** so login timing doesn't reveal which emails exist; the 401 body is byte-identical for every failure.
- **D49. Member mutations serialise on the org row (`SELECT ... FOR UPDATE`)** and recount owners under that lock, so two owners demoting or removing each other at once leave exactly one owner (one 200/204, one 409 `last_owner`). The caller's role is a snapshot at request arrival; if B arrives only after A's change committed, B is already staff/removed and gets 403/404, which is the correct sequential answer.
- **D50. Trailing whitespace on `Authorization` is accepted**: RFC 9110 strips optional whitespace from field values before the server sees them.
- **D51. ASCII-only emails**, compared case-insensitively via a generated `email_norm` column with a unique constraint (closes the duplicate-register race).
- **D52. A path that can't be decoded (bad percent-encoding) is 404 `not_found`**, the same as any malformed id.

## Step 03 (events, ticket types, time zones)

- **D53. Time zones via Temporal** (built into Node 26): `PlainDateTime.from(local, {overflow:'reject'})` then `toZonedDateTime(tz, {disambiguation:'earlier'})`; if the zoned result doesn't round-trip to the same wall clock the time is in a DST gap (400 `invalid_local_time`); an overlap resolves to the earlier instant. Seconds `:60` are rejected by hand because Temporal maps leap seconds to `:59`. Zone names are checked with a shape regex plus `Intl.DateTimeFormat`, then stored and echoed exactly as sent.
- **D54. Local times are stored as text** so they're echoed byte for byte; `starts_at`/`ends_at` are computed once in the app and stored as `timestamptz`.
- **D55. Ticket type edits lock event (share) then the ticket type row (update)**, the same order buyers use; lowering `quantity` is a guarded `UPDATE ... WHERE sold + held <= qty` (409 `quantity_below_sold`), with `CHECK (sold + held <= quantity)` as the backstop.
- **D56. Public `?org=`**: any string that names no org (unknown, malformed, NUL) gives an empty 200 list; only a repeated `org` param is 400. Cursors are scoped to the filter, so an unfiltered cursor can't be replayed with `?org=`.
- **D57. Instants past 9999-12-31Z are 400**: JS dates past year 9999 serialize as `+010000-...`, which isn't the ISO 8601 shape the API promises. An unknown `?org=` still validates `limit` and `cursor` (step 3 gate).

## Step 04 (orders, payment, idempotency, holds)

- **D58. Inventory is two counters on the ticket type (`sold`, `held`)** behind `CHECK (sold + held <= quantity)`. Every path that moves inventory locks ticket type rows in id order, after the event (share) and order rows. A belt-and-braces guarded `UPDATE` and the CHECK (mapped to 409 `sold_out`) back up the pre-check.
- **D59. Idempotency key row first, response stored as text.** The key `INSERT ... ON CONFLICT DO NOTHING` is the first statement, so a concurrent duplicate waits on that row and holds nothing else. Only a 201 is stored, as the exact response text (jsonb would reorder keys), so replays are byte-identical. A failed request never uses up its key. Same key with a different body (items merged and sorted) is 409 `idempotency_conflict`. Keys are scoped per user and pruned after 48 h.
- **D60. Holds expire three ways and all are safe to race**: a 500 ms sweeper (`SKIP LOCKED`), a sweep of the event before every new order, and a lazy expiry on `GET` / pay / cancel. Each one locks the order row and re-checks `status = 'pending'`, so a hold is released exactly once and a pay that loses the race to `expires_at` gets 409 `invalid_order_state`.
- **D61. Free orders are paid at creation**, with tickets issued and `order.paid` emitted, but no ledger row (nothing was charged). Paying one is 409 `invalid_order_state`.
- **D62. Decline is 402 and leaves the order pending**; only `4242424242424242` and `4000000000000002` are valid card values, everything else (including non-strings and padded strings) is 400 `invalid_card`. Only the last 4 digits are stored. A JSON body of literal `null` is treated as malformed (400 `validation_error`).
- **D63. Webhook outbox**: `emit()` writes an event plus one delivery row per subscribed webhook in the same transaction as the state change, and nothing at all when nobody listens. Webhook payloads omit ticket `code`.

## Step 05 (refunds, ledger, event cancellation)

- **D64. Refunds lock in the global order** (idempotency row, order, ticket types asc, tickets) and check in this order: unknown order 404, staff 403, bad key/body 400, an order that is not `paid`/`partially_refunded` 409 `invalid_order_state` (amended after the steps 5-7 gate: such orders own no tickets, so a membership 400 would make this code unreachable), a ticket outside this order 400, then a void ticket 409 `already_refunded` (wins when mixed), a checked-in ticket 409 `ticket_checked_in`. Any failure rolls back the whole request, so nothing is partly refunded and the key is not used up. Duplicate ticket ids are de-duplicated; the idempotency hash uses the sorted set.
- **D65. One ledger entry per refund of a priced order, even at 0 cents**, so "each refund writes one entry" holds when only free tickets of a mixed order are refunded. Refunds of free orders (total 0) write the refund row and release inventory but never a ledger entry, matching free orders having no payment entry.
- **D66. The ledger is append-only in the database**: a row trigger rejects UPDATE/DELETE and a statement trigger rejects TRUNCATE. The summary is an aggregate (indexed), read in the same repeatable-read snapshot as the page so the two never disagree.
- **D67. Event cancel cascade in one transaction**: event (update), every live order (id asc), every ticket type (id asc), then pending orders cancelled, waitlist cleared, every non-void ticket voided (checked-in and imported too), one refund + ledger entry per paid priced order for the sum it lost here, orders `refunded`, counters zeroed, `order.refunded` per refund (bulk insert) and `event.cancelled`. Released inventory is never promoted from a cancelled event.
- **D68. Event writes lock with `FOR NO KEY UPDATE`, not `FOR UPDATE`.** Inserting a ticket or order takes a foreign-key `KEY SHARE` lock on the event row; `FOR UPDATE` conflicts with it, so a pay (holding its order) and an event cancel (holding the event, waiting for that order) deadlocked (T05-47, 40P01). `NO KEY UPDATE` still excludes order creators (`FOR SHARE`), and no event key ever changes. Cancel also runs under the deadlock-retrying `withTx`.

## Step 06 (waitlist)

- **D69. `promote()` is the only consumer of waitlist rows** and runs under the ticket type row lock that every release path already holds (buyer cancel, hold expiry, refund, quantity or sales-window PATCH, event PATCH that moves the start later). It loops while units are free: each unit goes to the head of the line as a new 1-ticket order (pending with a fresh hold, or paid at once if free), so released stock reaches public sale only when the line is empty. A promoted order that expires or is cancelled releases through the same path and promotes the next person. No promotions on a started or cancelled event.
- **D70. Join, leave and promote all take the ticket type row lock**, so "is it sold out?" is atomic with release, joiners commit in lock order, and positions (derived as `count(*)` up to the caller's `seq`, never stored) are unique and contiguous under parallel joins. Closed sales beat `not_sold_out`. A user may join while holding their own order for the same type (spec is silent).

## Step 07 (check-in, attendees, CSV, covers)

- **D71. Check-in is one guarded `UPDATE ... WHERE code = ? AND event_id = ? AND status = 'valid'`.** Concurrent scanners serialise on the ticket row and exactly one matches; the rest fall through to a read that answers `already_checked_in` or `ticket_void`. A code from another event (even in the same org) is a plain 404, the same as an unknown code. Codes are matched exactly (no trim or case folding). Check-in holds no other lock, so it can't deadlock with refunds or cancels.
- **D72. Attendee search uses `strpos(lower(...))`, not `LIKE`**, so `%`, `_` and `\` are literal with no escaping to get wrong. The search term is part of the cursor scope.
- **D73. CSV import is all-or-nothing on stock only**: invalid rows are skipped and reported (`row` counts data rows from 1, blank lines not counted; reasons are generic, never echoing input), while a stock shortfall on any type rejects the whole file with 409 `sold_out`. Imported tickets count in `sold` under the same ticket type locks buyers take. Cells are trimmed of surrounding whitespace (spreadsheet padding); otherwise names are stored raw and the export neutralises them.
- **D74. CSV export cells holding user data are neutralised for spreadsheets**: a leading `=`, `+`, `-`, `@`, tab or CR (or whitespace then one of `=+-@`) gets a `'` prefix; cells are RFC 4180 quoted only when needed, `\n` line endings, no BOM. Streamed in keyset chunks of 1,000 so no connection is held while the client reads.
- **D75. Covers are typed by magic bytes only** (PNG `89 50 4E 47 0D 0A 1A 0A`, JPEG `FF D8 FF`) and stored as `bytea`, so there is no file path or traversal surface. Served with the sniffed type, `nosniff`, and a sandboxing CSP. Multipart is streamed with per-route file limits, read only after auth and the event lookup, so an outsider's oversized upload is 404, not 413.
- **D76. Hold expiry is set-based and can't wedge** (step 4 gate): `expireDue` releases up to 500 overdue orders (one event, or all) in one transaction with `SKIP LOCKED` (an order an in-flight pay/cancel/GET holds is expired by that request), orders then ticket types in id order, then `promote()` per type. `held` is clamped at 0 so one corrupted counter can't roll back a batch forever; `check-invariants.sql` I1 still reports the drift. Order creation, waitlist join, and event detail reads all run it first, so `remaining` never counts a hold past `expires_at` (one indexed read when nothing is overdue). Any positive integer quantity is accepted; above the type's `max_per_order` is 400 `max_per_order_exceeded`, not `validation_error`. Orders still cap at 50 lines (a body-size guard, the spec sets no line limit).

## Step 08 (webhooks)

- **D77. Transactional outbox, exactly-once logically.** `emit()` writes one `webhook_events` row plus one `webhook_deliveries` row per subscribed webhook in the SAME transaction as the state change (nothing when nobody subscribes), so a rolled-back request never notifies and a committed one always will, across restarts. `UNIQUE (event_id, webhook_id)` and `UNIQUE (delivery_id, attempt_no)` make a re-claimed or re-recorded delivery impossible to duplicate. Idempotent replays return the stored response before reaching any emit.
- **D78. Delivery worker**: claims up to 20 due deliveries with `FOR UPDATE SKIP LOCKED` and a 30 s lease (longer than the 5 s request timeout), POSTs outside any transaction with at most 50 in flight (a hanging receiver can't hold up others or any API request), then records the attempt and the next state in one transaction. A lease that expires without a record (crash) is retried as the SAME attempt number; at boot, interrupted attempts retry immediately. Retry after failed attempt n waits `WEBHOOK_RETRY_BASE_SECONDS × 2^(n−1)`; 5 attempts total. Non-2xx, any 3xx (never followed), no response or 5 s timeout = failure. The response body is never read or stored, and no error text is stored (a port-scan oracle).
- **D79. SSRF guard at registration and delivery.** Classification uses the WHATWG-canonical hostname (so `2130706433`, `0x7f000001`, `127.1`, `[::ffff:127.0.0.1]` are loopback), Node's `net.BlockList` for IPv4 special-purpose ranges, and an allow-only rule for IPv6 (global unicast `2000::/3` minus Teredo, documentation and 6to4; IPv4-mapped addresses are unwrapped first). Registration rejects a host if ANY resolved address is blocked; an unresolvable host is accepted (the spec rejects hosts that resolve to blocked addresses) and re-checked at delivery. Delivery passes a guarded `lookup` to `http.request`, so the address actually connected to is the one that was checked (no DNS-rebinding window); IP literals, which skip `lookup`, are checked before connecting. `WEBHOOK_ALLOWED_HOSTS` matches the hostname exactly, ignoring case. Container DNS that sinkholes a name to 127.0.0.1 correctly makes it unregistrable.
- **D80. Signatures** are `sha256=` + hex HMAC-SHA256 over `timestamp + "." + raw_body` with the per-webhook secret (`whsec_` + 32 random bytes, base64url), computed over the exact bytes sent. The secret is stored in plaintext (it must be, to sign) and returned only by the create call. Payload `{id, type, created_at, data}`: `id` is the event id, identical on every retry; ticket codes are never in `data`.
- **D81-pre. Outbox subscriber rows are read `FOR KEY SHARE`**, so a webhook DELETE racing a business transaction waits for it to commit and then cascades, instead of failing the API request with a foreign-key error (T08-42). The worker delivers in parallel across webhooks but in emit order within one webhook, so a receiver sees an event's `order.refunded` deliveries before its `event.cancelled` (T08-38); ordering after a failed attempt is not guaranteed (retries are rescheduled).
