# Step 4 review: Adversary

Probes ran against `http://localhost:8080` with two tenants (A, B), attendee, staff. Scripts were throwaway. No critical/high/medium finding.

## Findings
| # | Severity | Level | Title | Where | Repro | Observed | Fix |
|---|---|---|---|---|---|---|---|
| 1 | low | minor | Free-order ticket codes are stored in plaintext in `idempotency_keys.response_body` for 48 h | R:75-76 | `select response_body from idempotency_keys` after a free order | codes duplicated in a second table | store response without codes and re-render on replay, or accept |
| 2 | low | note | Pending orders hold inventory with no per-user cap or rate limit: one user with many keys can hold every unit for 600 s (10 per order, max 50 lines) | R:39 | 50 parallel creates, distinct keys, last 5 units: all taken by one user | inherent to the spec's hold model; mitigated by 600 s expiry | optional per-user pending cap |
| 3 | note | note | Duplicate Idempotency-Key headers merged | | | | none |

## Verified safe
- IDOR: other tenant's ticket type on my event -> 400 with the same message as unknown; other tenant's order on GET/pay/cancel -> 404 (byte-identical body to unknown id); non-buyer org member pay/cancel -> 403, staff same; org list of another org -> 404.
- Mass assignment on create (`total_cents`, `status`, `user_id`, `org_id`, `expires_at`, `paid_at`, `card_last4`, `id`, per-line `price_cents`): ignored, order total 1000 for qty 1 x 1000 (the order of qty 2 was priced by the DB).
- Card hygiene: both cards used; `orders` rows, `idempotency_keys`, `webhook_events` hold no PAN; `docker compose logs app` grep for 4242, 4000000000000002, bearer, authorization, password, scrypt, secret, card_number empty.
- Ticket codes: 25 sampled, all unique, 64 hex chars, no shared prefix; codes only in buyer/member/holder responses; webhook payload has none.
- Malformed input all 4xx envelope, `/health` OK afterwards: NUL, lone surrogate, 1e999, 2^64, 2^53+1, `__proto__`, `constructor`, 100k-deep array, 1 MiB+ and 2 MB bodies (413 payload_too_large), form/xml content types, array/object-typed items, SQL metacharacters in ids and key, 10k and 70k char key header (400/431), 0xff in key (400), DEL char (client refuses).
- Path abuse (`../`, `%00`, `%2e%2e%2f`, 500 chars, SQL, uppercase prefix, bad percent-encoding) on GET/pay/cancel: all 404.
- Replay across users: key scoped by user; replay cannot read another user's order.
- Container user id 1000; only 8080 published; no stack traces or SQL text in any error.

## Not covered
SSRF/webhook delivery (step 8), uploads (step 7), login throttling (step 2).
