# DECISIONS

Judgment calls where `docs/SPEC.md` (or an addendum) is silent or ambiguous. Format: **ID. Decision.** Why. Alternative rejected. Newest at the bottom; superseded entries stay, marked.
The entries below are pre-seeded proposals from reading the spec; confirm or change each when implementing, delete any that turn out unnecessary.

## Data and identifiers
- **D1. IDs are `prefix_` + 32 lowercase hex (128-bit CSPRNG); a hidden `seq` identity column gives keyset order and is never returned. Ticket codes are at least 128 random bits (24 `randomBytes`, base64url).** Spec requires unguessable ids. Rejected: serial ids (guessable), ULID (leaks time). (reconciled 11:40 with research/00-build-plan.md)
- **D2. Auth tokens are 32 random bytes, stored as SHA-256 hash with `expires_at` (24h) and `revoked_at`.** Server-side revocation needed for logout. Rejected: JWT (logout needs a denylist anyway).
- **D3. scrypt via `node:crypto`, N=2^14 r=8 p=1, 16-byte salt, params encoded in the stored string.** Below OWASP N=2^17 on purpose to protect p95 under 50 clients (24 ms per hash measured). bcrypt rejected (72-byte truncation vs 1,024-char passwords), argon2 rejected (native build risk). (reconciled 11:40 with research/00-build-plan.md)

## Validation
- **D4. Pagination: `limit` of 0, negative, or non-integer returns 400 `validation_error`. Cursor = base64url payload + HMAC-SHA256, bound to route and scope; key is 32 random bytes generated on first boot and persisted in the DB so cursors survive restart.** Forged or foreign cursors give 400. (reconciled 11:40 with research/00-build-plan.md)
- **D5. Local time format: `YYYY-MM-DDTHH:mm` (optional `:ss`); anything with an offset or `Z` is 400.** Spec says wall-clock, no offset.
- **D6. Timezone validated by shape regex plus `Intl.DateTimeFormat`; conversion uses `Temporal` (Node 26) with an Intl-offset fallback.** Spec: IANA name. (reconciled 11:40 with research/00-build-plan.md)
- **D7. `PATCH` re-validates the merged event (ends after starts, DST rules); changing `timezone` alone keeps the local wall-clock times and recomputes UTC.** Spec: PATCH changes only sent fields.
- **D8. `ends_at == starts_at` is 400.** "Must be after".
- **D9. Ticket type `sales_end <= sales_start` is 400 `validation_error`; ticket type names are not required to be unique.** Spec silent. CSV import matches the first ticket type with a case-sensitive exact name; no match is a row error.
- **D10. Unknown JSON fields are ignored (never applied); wrong types on known fields are 400.** Avoids mass-assignment.
- **D11. JSON body limit 1 MiB: larger returns 413 `payload_too_large`.** Spec only names upload limits; this bounds abuse.
- **D12. Non-JSON content-type on a JSON route with a body: 400 `validation_error`.**
- **D13. `card_number` validation: must be a string equal to one of the two test numbers, else 400 `invalid_card`. Non-strings are 400 `invalid_card` as well.** Spec: any other value.

## Orders and inventory
- **D14. Pending orders return an empty `tickets` array; tickets are issued on payment (or immediately for free orders).** Check-in on unpaid tickets would be a hole.
- **D15. An order mixing free and paid lines with total > 0 is `pending`.** Only total 0 is auto-paid.
- **D16. Expiry is enforced lazily (an order is expired when `expires_at <= clock_timestamp()` in every read/pay/cancel) and by a 500 ms sweeper that releases inventory and promotes the waitlist.** Spec demands correctness before the status flips. (reconciled 11:40 with research/00-build-plan.md)
- **D17. `remaining = quantity - paid/issued tickets (incl. imported, non-void) - units in pending, unexpired orders.`**
- **D18. Idempotency identity of an order request is `(user, key)`; body identity is the canonical form (event id + per-ticket-type summed quantities, sorted).** Failures are never stored. Records kept 24h+ (we keep 7 days).
- **D19. Idempotent replay returns the stored original response body and status, not a live view.**
- **D20. Lock order for inventory: ticket type rows by id ascending, within one transaction.** Prevents deadlocks.

## Refunds, ledger, events
- **D21. Zero-amount refunds (free tickets) change ticket status but write no ledger entry.** Keeps summary in line with "payment/refund" money movements; `refunded_cents` still equals voided paid price.
- **D22. Event cancel: ledger `refund` entries written per order (one entry per order affected, amount = sum of its non-void paid tickets); `order.refunded` fired once per such order; `event.cancelled` fired last.** Spec: one logical delivery per trigger.
- **D23. Cancelling an event does not promote waitlisters; waitlist rows deleted in the same transaction.**
- **D24. Public lists and detail hide cancelled events.**
- **D25. Cover upload on a cancelled event returns 409 `event_cancelled`; cover stored in Postgres (`bytea`) so it survives restarts and has no path-traversal surface.**
- **D26. CSV import on a cancelled event returns 409 `event_cancelled`; duplicate email rows each get a ticket.**

## Auth and rate limiting
- **D27. Failed-login counter is in Postgres (per lowercased email, sliding 60s window), counted for unknown emails too; a login attempt while locked returns 429 even with the right password and is itself not counted.** Prevents account oracle and survives restart.
- **D28. Name length 1..200, event title 1..200, description <= 10,000, org name 1..200.**

## Webhooks
- **D29. Delivery uses a DB outbox table (`unique(webhook_id, event_id)`), worker claims with `FOR UPDATE SKIP LOCKED`, persists `next_attempt_at`; survives restart.**
- **D30. SSRF: resolve DNS at delivery, reject any resolved address in loopback/private/link-local/metadata/CGNAT/multicast/unspecified/IPv4-mapped ranges, then connect to the validated IP with the original `Host` header; hosts in `WEBHOOK_ALLOWED_HOSTS` skip the block.** Defends DNS rebinding.
- **D31. `order.paid` also fires for free orders and promoted free orders.** A paid order is a paid order.
- **D32. Webhook secrets are stored in plaintext in the DB (needed to sign), shown once.**

## Operations
- **D33. Migrations run at boot from `migrations/*.sql`, tracked in `schema_migrations`, guarded by an advisory lock.**
- **D34. API container waits for Postgres via compose healthcheck; `/api/health` returns 200 only after migrations finished and DB ping succeeds.**
- **D35. Logging: pino with redaction of `authorization`, `password`, `card_number`, `secret`, `token`; request bodies are never logged.**

- **D36. `GET /api/health` returns 200 only after migrations finish and a DB ping succeeds; while the DB is unreachable it returns 503 with code `unavailable`.** Spec only defines the ready state.
- **D37. `synchronous_commit` stays ON.** Ledger durability over a write-latency gain that measured zero locally.
- **D38. Runtime: Node 26 type stripping (no build step), Fastify 5, `postgres` (porsager) driver.** See docs/research/05-stack-performance.md.

<!-- Template for new entries:
- **Dnn. <decision>.** Why: <reason>. Rejected: <alternative>. (checklist: <ids>; time: HH:MM)
-->
