# Step 11 review: Spec Lawyer (post-quantum upgrade, branch `pq-upgrade`)

Commit `d90dc37`. Spec read: `docs/SPEC.md` "Webhooks" (lines 315-340) and "Runtime contract" (lines 28-85). Live stack: flags on (`docker-compose.yml` + `.test.yml` + `.pq.yml`) on `http://localhost:8080`. Nothing edited.

## Verdict

**The scored contract is intact.** With flags on, the HMAC header is exactly `sha256=<hex>` over `timestamp + "." + raw_body`, the payload is `{id,type,created_at,data}`, no ticket code or proof reaches a webhook, the error envelope and routes are unchanged, and every existing suite I ran is green. With flags off, code reading says nothing spec-visible changes, but **the flags-off golden tests could not be run at this gate** (they skip on a flags-on stack and I may not start a second stack). One flags-off run before the branch is shown is the open item.

**0 blockers. 2 majors (both cross-references to Cryptographer findings that break a spec behaviour under a flag), 5 minors, 3 notes.**

## Rule table

| Rule | Spec text (short) | Code | Test | Verdict | Repro or note |
|---|---|---|---|---|---|
| R1 | Every route is under `/api` | `src/routes/wellknown.ts:8` (`/api/.well-known/gatehouse-webhook-keys`) | `tests/pq/keys.test.ts` T11-20 | ok | Live `GET` 200. New surface is not in the spec route table, so no hidden test touches it. |
| R2 | Health ready within 60 s | `src/server.ts:19-20` (`initPq`, `initSecretbox`) | `tests/health.test.ts` | ok | Both are no-ops with flags off; flags on, the stack was `healthy` and the boot work is one DB read plus one keygen. |
| R3 | Data persists across restart | `src/crypto/pq.ts:44-49` (seed in `app_config`), `secretbox.ts:49` | `tests/pq/keys.test.ts` T11-10 (read side only) | untested | Restart persistence of the seed and DEK is claimed (T11-10, T11-40) but not tested; see M2. |
| R4 | Timestamps UTC `Z`, money in cents | unchanged (`created_at` built with `toIso` in `worker.ts:45`) | `tests/pq/contract-unchanged.test.ts` T11-04 | ok | Live delivery: `"created_at":"2026-12-05T21:19:55.109Z"`. |
| R5 | Read `ORDER_HOLD_SECONDS`, `WEBHOOK_RETRY_BASE_SECONDS`, `WEBHOOK_ALLOWED_HOSTS`; defaults in `docker-compose.yml` | `src/config.ts:63-65`; `docker-compose.yml` untouched | n/a | ok | `git diff c89901f..HEAD --stat` lists no change to `docker-compose.yml`, `Dockerfile`, `package.json` or the lockfile. |
| R6 | Error envelope `{"error":{"code","message"}}` on every non-2xx | `src/routes/wellknown.ts:10` (`notFound()`); unchanged elsewhere | `tests/pq/keys.test.ts` T11-21, T11-23 | ok | Live: `POST`, `PUT`, `OPTIONS` on the key route and an unknown route all return 404 `not_found` with a string message. Flags-off 404 not observed live (see Not covered). |
| R7 | Precedence 401 > 404 > 403 > 400 > 409 | `src/webhooks/routes.ts:26-33` | `tests/webhooks.test.ts` T08-07 | ok | Live: no token + bad body 401 `unauthenticated`; non-member + bad body 404 `not_found`; owner + bad body 400 `validation_error`; owner + `http://127.0.0.1/x` 400 `validation_error`. |
| R8 | Pagination `{items,next_cursor}`, `limit` over 100 means 100, under 1 or forged cursor means 400 | `src/orders/routes.ts:212-219` (`/me/tickets`, now `{...page, items}`) | `tests/webhooks.test.ts` T08-22; `tests/order-reads.test.ts` | ok | Live: keys `items,next_cursor`; `limit=0` 400; `cursor=abc` 400; `limit=500` 200. Key order of the page object preserved. |
| R9 | `POST /orgs/{id}/webhooks` returns `201 {webhook, secret}`; secret shown only here | `src/webhooks/routes.ts:41` | T08-01, T08-02, T08-03 | ok | Live 201; webhook keys `id,org_id,url,events,created_at`; secret `whsec_` + 43 base64url chars; with encryption on, the `secret` column holds `enc:v1`. Client-supplied `secret` and `id` ignored (T08-03). |
| R10 | List is paginated, without secrets | `src/webhooks/routes.ts:47` (explicit column list) | T08-02 | ok | No `secret` in list text (live). |
| R11 | Body is `{"id","type","created_at","data"}` | `src/webhooks/worker.ts:45` | T11-02, T11-04 | ok | Live keys exactly `created_at,data,id,type` (T11-04 asserts it). |
| R12 | `id` identical on every retry | `src/webhooks/worker.ts:45` | T11-15 | ok | Passes with flags on. |
| R13 | Ticket codes never sent in webhooks | `src/orders/routes.ts:163` (`ticketDto(t, false)`), `withProofs` never applied to emit | T11-26, T11-04 | ok | Live payloads for `order.paid`, `ticket.transferred`, `ticket.checked_in`: neither `code` nor `proof`. |
| R14 | `X-Gatehouse-Signature: sha256=<hex>`, HMAC-SHA256 of `timestamp + "." + raw_body`, keyed by the webhook secret; `X-Gatehouse-Timestamp` is Unix seconds | `src/webhooks/worker.ts:18, 52` | T11-04, T11-17, `tests/webhooks-delivery.test.ts` | ok | Live capture: header equals the recomputed value; timestamp matches `^\d{10}$`; works for a sealed (`enc:v1`) secret. The new headers `X-Gatehouse-Signature-PQ` and `X-Gatehouse-Key-Id` are additive, which the spec does not forbid. |
| R15 | Delivery is asynchronous; never slows or fails the triggering request | `src/webhooks/worker.ts:54-62` (PQ signing in the worker, with `try/catch`) | T11-19 (200 deliveries, API stays responsive) | ok | Webhook side holds. **Ticket proofs are in the request path and can fail it: see M1.** |
| R16 | Non-2xx, redirect, or no answer in 5 s fails; never follow redirects; 5 attempts; backoff `base * 2^(n-1)` | `src/webhooks/worker.ts:13-37, 66-67` | T08 delivery suites | ok | Diff of `worker.ts` shows only the optional `ecdhCurve` spread added to `post()`. |
| R17 | Exactly one logical delivery per subscribed webhook, even under concurrency and across restart | `src/webhooks/worker.ts:81-109` | T11-46 | ok / see M2 | 100 parallel pays: 100 deliveries, no duplicates (flags on). Holds only while the secret stays readable; see M2. |
| R18 | Only `http`/`https`; blocked ranges rejected at register and delivery; allow-list exact, case-insensitive | `src/webhooks/ssrf.ts` (untouched), `worker.ts:26` | T08-11..17, T08-20; `src/webhooks/ssrf.test.ts` | ok | Suites re-run on the branch: 53 passed, 0 failed. |
| R19 | Flags off: no spec-visible change | `pq.ts:61` (`return tickets`), `worker.ts:54` (`pq.webhookSigning`), `routes.ts:36` (`box.encryptNew`) | `tests/pq/contract-unchanged.test.ts` T11-02, T11-03, T11-29; `tests/pq/keys.test.ts` T11-21 | untested here | Code reading: every new branch is gated on a flag that is false by default; `webhooks.id` is now generated in the app as `wh_` + 32 hex, identical to the DB default (`migrations/004_orders.sql:106`, `src/lib/ids.ts:5`). The golden tests skip on this stack. |
| R20 | New env vars optional with safe defaults | `src/config.ts:67-72` | n/a | ok | Unset gives all-off. An *invalid* flag value (`PQ_WEBHOOK_SIGNING=yes`) or invalid `WEBHOOK_TLS_GROUPS` stops boot; acceptable because only an operator sets them. |

## Precedence matrix (probed live, flags on)

| Pair | Route | Status and code |
|---|---|---|
| no token + bad body | `POST /api/orgs/{id}/webhooks` | 401 `unauthenticated` |
| non-member + bad body | same | 404 `not_found` |
| owner + bad body (`events: []`) | same | 400 `validation_error` |
| owner + blocked URL | same | 400 `validation_error` |
| no token | `GET /api/me/tickets` | 401 `unauthenticated` |
| authenticated + `limit=0` | `GET /api/me/tickets` | 400 `validation_error` |
| authenticated + forged cursor | `GET /api/me/tickets` | 400 `validation_error` |
| other user's id | `GET /api/tickets/{id}`, `GET /api/orders/{id}` | 404 `not_found` |
| unknown route | `GET /api/.well-known/nope` | 404 `not_found` envelope |

## Findings

| # | Severity | Level | What | Repro | Fix |
|---|---|---|---|---|---|
| M1 | high | **major** | With `PQ_TICKET_PROOF` on, a signer error makes `POST /api/events/{id}/orders` and `POST /api/orders/{id}/pay` fail (500, transaction rolled back) where the spec requires 201 and 200. Violates the plan's hard rule 3 and D-Q5. Counted as C4 in the Cryptographer report. | Cryptographer C4 repro; call sites `src/orders/routes.ts:115`, `:165` | `try/catch` in `withProofs` and return the ticket without `proof`. |
| M2 | high | **major** | Turning encryption off, or losing the KEM seed, after webhooks were sealed boots cleanly and then silently stops all deliveries for those webhooks, contradicting R17. Counted as C3 in the Cryptographer report. | Cryptographer C3 repro (`secretbox.ts:35-37`) | Boot check for sealed rows with no DEK. |
| M3 | low | minor | The "existing suite green **unmodified**" exit criterion (T11-05) is not literally true: two existing tests were edited. `tests/order-reads.test.ts:37` now filters `proof` before `deepEqual` on ticket keys; `tests/transfers.test.ts:10` strips `proof` in `strip()`. Behaviour with flags off is identical, but a strict hidden test on ticket keys would fail with flags **on** because the ticket object gains a `proof` key. | `git diff c89901f..HEAD -- tests/order-reads.test.ts tests/transfers.test.ts` | Say so in `docs/POST-QUANTUM.md` §1 ("What did not change" should read "with flags off") and in the exit criteria. |
| M4 | low | minor | Test coverage gaps against the plan's own matrix. Absent: `tests/pq/secretbox.test.ts` (T11-37..42, 44), `scripts/freeze-check.sh` row T11-45 (the repo has `scripts/scan-secrets.sh`, not the named file), T11-47 load run. Skipped: T11-16, T11-24, T11-32..35. Feature (d) is covered only by three unit tests plus the fact that the whole flags-on stack runs with sealing enabled (so T11-04 and the delivery suites exercise a sealed secret end to end). | `ls tests/pq`; skipped rows in the run output | Add the file or mark the rows "not built" in the matrix and doc §9. |
| M5 | low | minor | Doc drift. `docs/POST-QUANTUM.md:94` says the PQ override "sets nothing else" and the flag table omits `WEBHOOK_SECRET_ENCRYPTION` and `GATEHOUSE_PQ_KEM_SEED`; `:351` says `secretbox.test.ts` "the builder is adding". Counted as C7 and C8 in the Cryptographer report. | read the lines | Update both. |
| M6 | low | minor | Responses are far larger with proofs on: a 1000-ticket order (the spec's `max_per_order` ceiling) returns 4,898,504 bytes and stores the same in `idempotency_keys`. The spec sets no response limit, so no rule is broken, but T11-31 tests only 50 tickets and expects "under 1 MB class". Counted as A2 in the Adversary report. | Adversary A2 repro | See A2. |
| M7 | low | minor | A receiver with a header cap near 4 KB fails every delivery with flags on (HMAC-only would pass). Spec says any non-2xx is a failure, so this is correct behaviour for the header set sent, but the hard rule "HMAC never delayed because of PQ" is not met in spirit. Counted as A1 in the Adversary report. | Adversary A1 repro | See A1. |

## Notes

- **Key endpoint versus the pagination sentence.** The spec's "Every list endpoint ... returns `{items, next_cursor}`" does not reach `GET /api/.well-known/gatehouse-webhook-keys`: it is not in the spec's route tables, and it returns a key-set document (`{keys:[...]}`) by design, as D-Q4 explains. I find D-Q4 convincing. If a reviewer wants zero ambiguity, add one sentence to D-Q4: "not a list endpoint in the spec's sense; no hidden test calls it".
- **Header superset.** The spec names two headers; the branch adds `X-Gatehouse-Signature-PQ` and `X-Gatehouse-Key-Id` only with `PQ_WEBHOOK_SIGNING` on. Additive headers are allowed; with flags off the set is exactly the seven in T11-02.
- **Sixth event type.** `EVENT_TYPES` has `ticket.transferred` (Addendum B), beyond the five in the base spec; unrelated to step 11 and unchanged by it.

## Missing DECISIONS entries (verdict `unsure`)

1. Failure policy for ticket proofs (D-Q5 covers webhook signing only; the proof path currently fails the request, see M1).
2. Proof cache policy: per-ticket memoisation, 50,000 entries, clear-all on overflow (`pq.ts:57`), and why stable proofs are wanted at all.
3. One signing key for two protocols and the `gatehouse-webhook-keys` name serving ticket verification; what a key change does to outstanding proofs (D-Q2 covers contexts, D-Q4 covers rotation of webhooks only).
4. Behaviour when sealed webhooks exist and the flag or seed is later absent (D-Q8 says an unreadable secret fails the attempt; it does not say boot continues).
5. Policy for receivers that cannot accept a 4.4 KB header (doc §7 only).

## Checklist drift

`docs/spec-checklist.md` has no step-11 rows and none are required (branch-only, no spec rule added). No tick without a test was introduced. The plan's own T11 matrix is the effective checklist: 15 of its 47 rows have no passing test at this commit: nine absent (T11-37..42, 44, 45, 47) and six skipped (T11-16, 24, 32..35); see M4.

## Not covered

- **Flags-off golden tests** (T11-02, T11-03, T11-21, T11-29): they skip when `PQ_STACK=1` and fail on a flags-on stack by design. Static analysis only (R19). Run once on the default compose before the branch is shown.
- Full `npm test`, `test:conc`, `test:slow` (T11-05): I ran `src/crypto/*.test.ts`, `src/webhooks/ssrf.test.ts`, `tests/webhooks.test.ts`, `tests/pq/*.test.ts`, plus `tests/order-reads`, `transfers`, `webhooks-delivery`, `orders`, `payments`: 139 tests, 129 passed, 0 failed, 10 skipped. The remaining suites were not run.
- Restart persistence of the seed and DEK (no restart allowed).
