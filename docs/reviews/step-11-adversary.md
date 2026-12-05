# Step 11 review: Adversary (post-quantum upgrade, branch `pq-upgrade`)

Target: `http://localhost:8080`, `docker-compose.yml` + `docker-compose.test.yml` + `docker-compose.pq.yml`, all flags on, commit `d90dc37`. Read-only on code; I created my own users, orgs, events and webhooks (and left them in the DB). No restarts, no table edits, request bursts under 100 (the repo's own T11-19/T11-46 suites run 100 parallel deliveries).

Outcome: **0 critical, 0 high, 2 medium (both review level major), 2 low (minor), 3 notes.** No cross-tenant access, no auth bypass, no SSRF regression, no secret in logs, responses or the `webhooks` table. The two majors are availability and resource issues that exist only with flags on.

## Findings

| # | Severity | Review level | Title | Where | Repro | Observed | Fix |
|---|---|---|---|---|---|---|---|
| A1 | medium | **major** | A receiver with a small header limit never receives a delivery; there is no HMAC-only fallback or per-webhook opt-out | `src/webhooks/worker.ts:54-63`, `docs/POST-QUANTUM.md` §7 | Start a receiver with `http.createServer({maxHeaderSize: 4096}, ...)` on the host; `POST /api/orgs/$ORG/webhooks {"url":"http://host.docker.internal:$PORT/h","events":["order.paid"]}`; buy and pay one ticket; `GET /api/orgs/$ORG/webhooks/$WH/deliveries` | Receiver logs `HPE_HEADER_OVERFLOW` on every attempt (4 seen within 12 s; the fifth is due about 15 s in); the deliveries list shows `status_code: 431` on each. A second webhook with an 8 KB cap and a third with the 16 KB default received the delivery normally. The same receiver would have accepted the HMAC-only request. | On 431 (or a 4xx before the app handler) retry the same attempt number once without the two PQ headers; and/or a per-webhook flag. Keep the doc warning. |
| A2 | medium | **major** | Proof cache and 4.9 MB responses give any registered user a memory and storage amplifier | `src/crypto/pq.ts:57-70`, `src/orders/routes.ts:115` | Own org, free event, ticket type `max_per_order: 1000`, then repeat `POST /api/events/$EV/orders` with `quantity: 1000` and a fresh `Idempotency-Key`. Script: `scratchpad/t8.mjs`. | One 1000-ticket order: 201 in 341 ms, **4,898,504 bytes** (T11-31 only covers 50 tickets and the matrix asks for "under 1 MB class"). 11 such orders: app RSS 43 MiB to 159 MiB (about 11k cached proofs; each is a 4,412-char string kept per ticket id and code), and `idempotency_keys.response_body` grew by **70 MB** (the stored order-create body now carries every proof; flags-off body is about 0.4 MB). The cache cap is 50,000 entries, then `clear()` drops all, so the ceiling is several hundred MB with periodic rebuild spikes. `GET /api/orders/$ID` of the same order is 4.9 MB each time. | Drop the cache (ML-DSA signatures are randomised; no verifier may compare them, so stability buys nothing) or cap near 2k with real LRU; do not embed proofs in the idempotency-stored body (add them on replay); cap proofs per response or paginate. |
| A3 | low | minor | HEAD on the key endpoint answers 404 while GET answers 200 | `src/routes/wellknown.ts:8` | `curl -sI http://localhost:8080/api/.well-known/gatehouse-webhook-keys` | `404 {"error":{"code":"not_found",...}}`. The same happens for `HEAD /api/health` and `HEAD /api/events`, so this is the app-wide convention, and T11-23 expects it. RFC 9110 §9.3.2 would want HEAD to mirror GET. Low value. | Leave, or enable HEAD routes app-wide. |
| A4 | low | minor | Stale-key window after a key change | `src/routes/wellknown.ts:11`, `docs/POST-QUANTUM.md` §6 | `curl -si .../gatehouse-webhook-keys \| grep -i cache-control` | `public, max-age=300`, no `ETag`, only the current key is published. After a seed change a receiver can hold the old key for 5 minutes and every retried delivery carries an unknown `kid`. Documented; listed so it is not lost. | Publish previous keys during an overlap (already "future work" in D-Q4). |
| A5 | note | n/a | PQ signing failure inside order create or pay returns 500 and rolls back the transaction | `src/orders/routes.ts:115, 165`, `src/crypto/pq.ts:60` | see the Cryptographer repro (C4) | Counted once, as C4 (major) in `step-11-cryptographer.md`. Adversary view: it is only reachable if the signer throws, which I could not induce without a restart. | See C4. |
| A6 | note | n/a | A PQ signature replays across receivers (no audience in the signed bytes) | `src/webhooks/worker.ts:56` | Capture a delivery and verify it with only the public key | Counted once, as C1 (major) in the Cryptographer report. Medium severity from an attacker's seat: a legitimate receiver of one webhook can present a genuine, valid-signed event to a verifier that trusts only the PQ signature. HMAC is not affected. | See C1. |
| A7 | note | n/a | Rollback leaves sealed webhooks dead with only a `warn` log | `src/crypto/secretbox.ts:35-37` | see C3 | Counted once, as C3 (major) in the Cryptographer report. | See C3. |

## Probes run and results

### 1. Public key endpoint

| Probe | Result |
|---|---|
| `GET` | 200, `cache-control: public, max-age=300`, `content-type: application/json`, `x-content-type-options: nosniff`, body 2,697 bytes, no `set-cookie`, no CORS headers, no `x-powered-by` |
| Body content | only `kid`, `kty`, `alg`, `use`, `pub`; the DB-held seed derives the published key, but nothing private is in the body (T11-22 also greps it) |
| `POST`, `PUT`, `OPTIONS` | 404 standard envelope `{"error":{"code":"not_found","message":"Resource not found"}}` |
| `HEAD` | 404 (A3) |
| `/keys/`, `?x=1` | 200 (tolerant), same body |
| `%00` suffix, upper-cased path, `/../health` | 404 envelope, no 500 |
| `Authorization: Bearer x` | ignored, still 200 (public route) |
| `If-None-Match` | 200 (no ETag support) |
| 100 rapid `GET` (T11-23) | all 200, fast; no rate limit on this route, same as other public routes; the answer is static so amplification is nil |

### 2. Header injection and size

- The PQ header value is `ml-dsa-65=` + base64url (alphabet `A-Za-z0-9_-`), `kid` is base64url, so CR, LF and NUL cannot appear. No attacker-controlled data reaches a header value except `x-gatehouse-event`, which is the closed set of event types.
- Header length: observed 4,422 characters for the PQ header (matches the doc). Receivers with 16 KB and 8 KB caps accepted; a 4 KB cap failed on every attempt (A1).
- The HMAC header was byte-correct in every captured delivery (`sha256=` + HMAC-SHA256 over `ts.raw_body`), and the ML-DSA signature verified with the published key and context `gatehouse-webhook-v1`.

### 3. Ticket proof misuse

| Probe | Result |
|---|---|
| Proof forged, wrong context | `false` under `gatehouse-webhook-v1`; tamper tests T11-27 pass (other code, id or event id) |
| Enumerate | ticket ids are `tkt_` + 128 random bits; other user's `GET /api/tickets/$ID` is 404; other user's `GET /api/orders/$ID` is 404 |
| Check-in with proof | proof field is ignored; check-in only takes `code` (T11-28); check-in response contains no `proof` |
| Shown to non-holders | owner view of an order: no `proof`; attendees list, CSV export, check-in response: no `proof` |
| After transfer | transfer response has no code and no proof; former buyer's order view shows `code: false, proof: false` for the transferred ticket; new holder sees a new code and a proof; former holder's `/me/tickets` is empty |
| Webhook payloads | `order.paid`, `ticket.transferred`, `ticket.checked_in` payloads contain neither `code` nor `proof` (this includes `ticket.transferred`, which T11-26's "all five types" does not name) |
| Offline replay (documented) | a retired code plus its old proof still verifies offline; online check-in refuses it (409). Not a bug, but a door scanner that checks only the proof would admit the old holder. Covered by §7 of the doc and T11-30 |

### 4. Secrets

- `docker compose logs app` after all probes: zero matches for `whsec`, `enc:v1`, `seed`, `ml-dsa`; no `bearer`, `authorization`, `password`, `scrypt$`, `4242` or `card_number`. The only `warn` is the pre-existing Fastify deprecation notice.
- `webhooks` table for webhooks created with the flag on: `secret = 'enc:v1'`, `secret_enc` 77 bytes, `secret_key_version = 1`. Older plaintext rows coexist and still deliver (T08 and T11 suites).
- API: create returns the secret once; list, deliveries and DELETE never contain it (T08-02 passes).
- `app_config` holds `cursor_key`, `pq_signing_seed`, `pq_dek_v1` (1,148 bytes: KEM ciphertext + IV + tag + wrapped DEK). The plaintext seed row is a Cryptographer finding (C2).
- Container: uid 1000, only 8080 published, DB has no published port. `GATEHOUSE_PQ_KEM_SEED` is present in the container environment (expected, see C10).
- Repo: no seed values in tree or history (`git grep`, `git log -S`).

### 5. SSRF and allow-list regressions

`src/webhooks/ssrf.test.ts` and `tests/webhooks.test.ts` (T08-01 to T08-59, including IPv4 spellings, IPv6 mapped addresses, range boundaries, localhost spellings, allow-list case and userinfo) all pass on the branch: 53 passed, 0 failed, 10 skipped (the skips are the flags-off rows and T11-16, 24, 32 to 35). `git diff c89901f..HEAD -- src/webhooks/worker.ts` shows the only transport change is the optional `ecdhCurve` spread for `https:`; `lookup`, redirect handling (never followed) and the literal-IP block are untouched.

### 6. Flags and mixed rows

Not flippable here (no restarts allowed). Static reading plus data: encrypted and plaintext rows coexist (`secretOf` falls back to `secret` when `secret_enc` is null); HMAC-only receivers pass (T11-17, and 76 tests across `order-reads`, `transfers`, `webhooks-delivery`, `orders`, `payments`, all green with flags on); 100 parallel pays deliver exactly once (T11-46). The unsafe direction is turning the flag or seed off after rows were sealed (A7 / C3).

## Verified safe (do not recheck)

Key endpoint headers, methods and path variants (table above); no private bytes in the key set; PQ header charset; HMAC header unchanged on every captured delivery; ML-DSA signature verifies and fails under the ticket context; proof absent from attendees, CSV, check-in, owner order view, transfer response and all three webhook payload types I exercised; proof present only for the holder or buyer, with a code; 404 for non-holder reads of tickets and orders; former holder loses code and proof after transfer; secrets absent from logs, API responses and the `webhooks` table; SSRF and allow-list suites unchanged and green; only port 8080 published, non-root container.

## Not covered

- Flipping flags mid-run, a bad-seed crash, and a live signer failure (T11-16): all need a restart or an unreadable key inside the container, which the hard limits forbid. Code paths were read instead (messages name the variable, never the value).
- Load and p95 with flags on (T11-47).
- Receivers behind real proxies (nginx, ALB). The 4 KB-cap result generalises only as far as the Node HTTP parser.
- Request-rate abuse beyond the repo's 100-request tests (bursts kept under 100 by instruction).
