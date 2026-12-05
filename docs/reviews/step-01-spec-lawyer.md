# Step 01 review: Spec Lawyer

Commit under review: 680e72d. Reviewer: spec-lawyer persona. Stack on :8080 probed with curl (host port forward broke part-way, see "Method notes"; later probes ran inside the VM via `colima ssh`). Unit suite: `node --test "src/**/*.test.ts"` 18/18 pass, `tsc --noEmit` clean. Black-box `tests/health.test.ts` could not be re-run (port forward down), the same rows were probed by hand.

Severity scale: docs/plan/review-protocol.md (blocker / major / minor / note).

## Findings

| # | Sev | Where | What | Repro | Fix |
|---|---|---|---|---|---|
| SL-1 | **blocker** | `src/app.ts:23-34` (no `frameworkErrors`, no `clientErrorHandler`) | Spec: "Every non-2xx response has this body `{"error":{"code","message"}}`". Three framework paths bypass our handler and answer in Fastify's shape (`error` is a string, extra `statusCode`, no `nosniff`/`no-store`): bad percent-encoding (400), oversized header or URL (431), malformed HTTP / bad Content-Length (400). Plan row T01-07 expects `400 validation_error` or `404 not_found` for `/api/%zz`. The black-box test only asserts `status < 500` (`tests/health.test.ts:34-38`), so it hides this. | `curl -si localhost:8080/api/%zz` gives `{"error":"Bad Request","code":"FST_ERR_BAD_URL","message":"'/api/%zz' is not a valid url component","statusCode":400}`. `curl -si -H "x-big: $(head -c 20000 /dev/zero\|tr '\0' a)" localhost:8080/api/health` gives `{"error":"Request Header Fields Too Large","message":"...","statusCode":431}`. `printf 'GET /api/health HTTP/1.1\r\nHost: x\r\nContent-Length: abc\r\n\r\n' \| nc localhost 8080` gives `{"error":"Bad Request","message":"Client Error","statusCode":400}`. Also `%E0%A4%A`, `%FF%FE`, a 100 KB path. | Pass `frameworkErrors: (e, req, reply) => reply.code(400).header('content-type','application/json').send(errorBody('validation_error','Invalid request'))` to `Fastify()` (covers `FST_ERR_BAD_URL`). Pass `clientErrorHandler: (err, socket) => { if (socket.writable) socket.end('HTTP/1.1 ' + (err.code==='HPE_HEADER_OVERFLOW' ? '431 Request Header Fields Too Large' : '400 Bad Request') + '\r\ncontent-type: application/json\r\ncontent-length: ' + n + '\r\nconnection: close\r\n\r\n' + body); else socket.destroy(err) }` with the envelope body. Tighten `tests/health.test.ts` T01-07/09 to `expectError`. |
| SL-2 | **major** | `src/http/access.ts:55-64` (org check in `preValidation`) | Spec precedence "401, 404, 403, 400, then 409". Body parsing runs before `preValidation`, so a malformed `Content-Type` (400) or an oversize body (413) on an org route beats 404 (non-member) and 403 (staff on owner route). T01-30 only varies the JSON body, never the content type or size. | Throwaway script (buildApp with fake deps, org route): non-member + `content-type: ;;;` returns 400 (expected 404); staff on `org:owner` + `content-type: ;;;` returns 400 (expected 403); non-member + 2 MiB JSON returns 413 (expected 404); staff on owner route + 2 MiB returns 413 (expected 403). 401 still wins because authentication is in `onRequest`. | Move the membership/role check from `preValidation` to `onRequest`, right after `authenticate` (params are already routed there). One hook, no semantic change, 401 > 404 > 403 > parse errors. Add the two content-type/size rows to T01-30. |
| SL-3 | **major** | repo: missing `scripts/verify-step01.sh`, `tests/errors.test.ts`, `tests/db.test.ts`, `src/http/access.test.ts`, `src/config.test.ts`, `src/logger.test.ts` | Spec rules "ready within 60 seconds of `docker compose up`" (G1), "Data persists across `docker compose restart`" (G2), "`down -v` then `up` gives clean state" (G3) have no automated proof. Brief says only T01-22 and T01-23 were cut, but T01-14..21 and T01-24 (cold boot time, restart persistence, db restart, SIGTERM exit 0, non-root, ports, log secrets) also have no test, and the plan's "never cut" list names restart persistence and SIGTERM. All checklist rows G1..G19, P1..P6, N2..N16 are still `[ ]` in `docs/spec-checklist.md`. T01-28, T01-39, T01-57 have no test at all. | `git ls-files scripts tests` shows only `save-chat-log.sh`, `scan-secrets.sh`, `health.test.ts`, harness files. `grep -nE '^- \[.\] (G|P|N)[0-9]+' docs/spec-checklist.md` shows every row as `[ ]`. | Add `scripts/verify-step01.sh` (T01-14..21, 24) and tick rows with a real test id. I verified by hand on an isolated copy: SIGTERM exit 0 in 0.08 s, DB stop/start recovers without app restart, two simultaneous boots on an empty DB leave one `schema_migrations` row, cold boot with DB down becomes healthy 20 s after the DB starts. I did not run `restart` on the real stack (forbidden). |
| SL-4 | minor | `src/app.ts` parser + Fastify content-type handling | G17: unknown route returns 404 envelope. An unknown route with an unparsable Content-Type returns 400 (parse error fires before the 404 handler). | `curl -s -X POST -H 'content-type: ;;;' -d x localhost:8080/api/health` gives 400 `validation_error`; expected 404. | `onRequest` hook: if `content-type` is unparsable, rewrite it to `application/octet-stream` so the `*` parser yields BAD_BODY (400 later, after 404/403). Fixes SL-2's content-type case too. |
| SL-5 | minor | `DECISIONS.md` (ends at D38) | Plan step 01 lists D37..D46 (unknown routes 404, `HEAD` not exposed, unknown fields ignored, malformed body 400 after auth, 413, 500 policy, 22xxx to 400, `limit` rules incl. empty `limit=`, logging, uncaught handlers, no pool error event). None present. The existing D37 (`synchronous_commit`) and D38 (runtime) collide with the plan's numbering. | `grep -n 'D3[7-9]\|D4[0-6]' DECISIONS.md` gives two lines. | Append the plan's decisions renumbered from D39, one line each with the rejected alternative. |
| SL-6 | minor | `src/app.ts:28` | `exposeHeadRoutes: false` means `HEAD /api/health` is 404. Spec says GET only, so spec-safe, but a readiness probe using `curl -I` would fail. | `curl -sI localhost:8080/api/health` gives 404. | Document in DECISIONS (plan D38) or expose HEAD for health only. |
| SL-7 | minor | `src/config.ts:30-31` | `WEBHOOK_RETRY_BASE_SECONDS` uses bare `Number()`, so `0x10`, `1e3`, `0b1` are accepted; `int()` rejects those for the other vars. Inconsistent, not spec-visible. | `loadConfig({DATABASE_URL:'x',WEBHOOK_RETRY_BASE_SECONDS:'0x10'})` returns 16. | Validate with `/^\d+(\.\d+)?$/`. |
| SL-8 | note | `docker-compose.yml:11-23` | Plan row T01-12 expects `jit=off`, `max_parallel_workers_per_gather=0`, `timezone=UTC` flags; live values are `jit=on`, `max_parallel_workers_per_gather=2` (timezone is UTC via image default). Not a spec rule; see chaos report CH-1. | `docker compose exec -T db psql -U gatehouse -tAc 'show jit'` gives `on`. | Add the flags. |

## Rule table (Runtime contract, errors, pagination)

| Rule | Spec text (short) | Code | Test | Verdict | Note |
|---|---|---|---|---|---|
| R1 | API on `:8080`, routes under `/api` | `src/config.ts:34`, `src/routes/health.ts:6`, compose ports `docker-compose.yml:38-39` | `tests/health.test.ts:8` | ok | |
| R2 | `GET /api/health` returns `200 {"status":"ok"}` | `health.ts:6-14` | `health.test.ts:8-18` | ok | live: 200, body exact, `application/json; charset=utf-8` |
| R3 | ready within 60 s of `docker compose up` | `server.ts:14-20` (port opens after DB + migrations) | none | untested | commit message says ~8 s; no script (SL-3) |
| R4 | data persists across `restart` | named volume `pgdata`, cursor key persisted `pagination.ts:65-69` | none | untested | SL-3 |
| R5 | JSON in and out | parsers `app.ts:39-50` | unit `app.test.ts:80` | ok | |
| R6 | timestamps UTC `Z`, money integer cents | `validate.ts:47` `isoZ`; no step-01 route emits either | none | untested | `isoZ` unused and untested at this step |
| R7 | IDs opaque, unguessable | `ids.ts:5` 128-bit random | `ids.test.ts:6` | ok | |
| R8 | env vars read, defaults in compose | `config.ts:34-41`, compose `:46-48` | `ids.test.ts:16` (misfiled) | ok | defaults 600 / 2 / empty match |
| R9 | error body `{"error":{"code","message"}}` on every non-2xx | `errors.ts:43`, `app.ts:52-68` | `app.test.ts:57-74`, `health.test.ts:20` | **wrong** | SL-1: bad URL, 431, malformed HTTP |
| R10 | status table 400/401/402/403/404/409/413/429 | `ERROR_CODES` `errors.ts:3-18` | `app.test.ts:57` | ok | code table matches spec character for character (checked all 5 + 17 + singles); `500 internal_error`, `503 unavailable` are extras outside the spec table |
| R11 | cross-tenant is 404 never 403 | `access.ts:60-62` | `app.test.ts:125,180` | ok | |
| R12 | precedence 401 > 404 > 403 > 400 > 409 | hooks `access.ts:42-64`, handlers | `app.test.ts:125` | **wrong** (edge) | SL-2 |
| R13 | any 400 without specific code is `validation_error` | `app.ts:60-65` | `app.test.ts:80`, `:74` | ok | |
| R14 | pagination default 50, max 100 (over 100 is 100) | `pagination.ts:35-43` | `pagination.test.ts:9` | ok | 400-digit value clamps to 100 |
| R15 | `limit` under 1 is 400 | `pagination.ts:40-41` | `pagination.test.ts:9` | ok | `0`, `-1`, `-0` all 400; non-integer 400 is a decision (D4) |
| R16 | forged cursor is 400 | `pagination.ts:19-32,45-48` | `pagination.test.ts:16` | ok | HMAC, length-checked `timingSafeEqual`, `v`/tag/scope/`k` checks |
| R17 | `{items, next_cursor}`, oldest first, null at end | `pagination.ts:54-62` | `pagination.test.ts:27` | ok | `seq` never exposed |
| R18 | survive malformed input with 4xx | parsers + handler | `app.test.ts:80-114`, `health.test.ts:30` | ok for body paths; **wrong** for SL-1 paths | no 5xx anywhere I probed |
| R19 | no secrets in logs or responses | `app.ts:14-20`, error handler logs name/code/route only | `app.test.ts:66` | ok | `docker compose logs app` grep for bearer/password/postgres:// is empty |
| R20 | no hardcoded credentials in the repo | `docker-compose.yml:7,41` default password `gatehouse` | none | unsure | dev-only default documented in a comment, not in DECISIONS (see adversary AD-3) |

## Precedence matrix (probed)

| Case | Expected | Observed |
|---|---|---|
| no token + malformed JSON, `auth` route | 401 | 401 |
| no token + invalid Content-Type, `auth` route | 401 | 401 |
| token + non-member org + malformed JSON | 404 | 404 |
| token + non-member org + `Content-Type: ;;;` | 404 | **400** |
| token + non-member org + 2 MiB body | 404 | **413** |
| staff on `org:owner` + malformed JSON | 403 | 403 |
| staff on `org:owner` + `Content-Type: ;;;` | 403 | **400** |
| staff on `org:owner` + 2 MiB body | 403 | **413** |
| owner + malformed JSON | 400 | 400 |
| owner + valid body + handler `conflict` | 409 | 409 |
| unknown route, no token | 404 | 404 |
| unknown route, `Content-Type: ;;;` | 404 | **400** |

## Missing DECISIONS entries

Unknown route / method is 404 (no 405); `HEAD` not exposed; trailing slash ignored; unknown JSON fields ignored (never bound); malformed body is 400 after auth/resource checks; 413 above 1 MiB (D11 exists); 500 policy and PG class 22 to 400; empty `limit=`/`cursor=` is 400; `uncaughtException` is logged and swallowed; dev DB password default; `postgres.js` has no pool error event. All are in the plan's D37..D46 text and absent from `DECISIONS.md`.

## Checklist drift

Every G/P/N row for this step is still `[ ]`. Rows proven by the unit tests and ready to tick once SL-1 is fixed: G4, G5, G10, G12 (hook level), G13, G14 (hook level), G15, G16, G19, P1..P6 (unit), N4, N5, N8, N9, N13 (body paths). G1, G2, G3, G17 (after SL-4), N15, N16 need `verify-step01.sh`.

## Method notes

The host-side port forward of colima died after a 1,500-connection burst from the host (see adversary report, "Not covered"). The containers stayed up and healthy inside the VM (`Up`, health `ok`, RestartCount 0); remaining curl probes ran via `colima ssh`. Host `docker` and `localhost:8080` are unreachable until colima's forwarding is re-established.
