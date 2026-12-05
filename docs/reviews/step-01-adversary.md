# Step 01 review: Adversary

Commit 680e72d. Step 01 has one business route (`GET /api/health`, public), so IDOR, privilege, mass assignment and injection probes have nothing to bite on yet; the review targets the parser, error paths, access registry hooks (via an in-process app with fake deps and org/auth routes), headers, container and database config, and logs. Checklist used: `docs/research/02-security.md` section 8 where it applies to this step.

## 1. Findings

| # | Severity | Review level | Title | Where | curl repro | Observed | Fix |
|---|---|---|---|---|---|---|---|
| AD-1 | medium (2) | **major** | Framework errors bypass the envelope, leak the framework and echo input, and skip security headers | `src/app.ts:23-34`; `onSend` hook `app.ts:70-74` never runs for these | `curl -si 'localhost:8080/api/%zz'`; `curl -si -H "x-big: $(head -c 20000 /dev/zero\|tr '\0' a)" localhost:8080/api/health`; `printf 'BREW /x HTTP/1.1\r\nHost: x\r\n\r\n' \| nc localhost 8080` | `400 {"error":"Bad Request","code":"FST_ERR_BAD_URL","message":"'/api/%zz' is not a valid url component","statusCode":400}`; `431 {"error":"Request Header Fields Too Large","message":"Exceeded maximum allowed HTTP header size","statusCode":431}`; `400 {"error":"Bad Request","message":"Client Error","statusCode":400}`. No `x-content-type-options`, no `cache-control`. Names Fastify internals (`FST_ERR_*`), reflects attacker-controlled path text, and breaks the spec envelope (also hidden-suite risk). | Same as spec-lawyer SL-1: `frameworkErrors` + `clientErrorHandler` returning the fixed envelope and the two headers. Never echo the path. |
| AD-2 | low (1) | minor | Hardcoded DB credential in the repo, and the app connects as a Postgres superuser | `docker-compose.yml:7,41` | `docker compose exec -T db psql -U gatehouse -tAc "select rolsuper from pg_roles where rolname='gatehouse'"` returns `t`; `git grep -n gatehouse:` shows `postgres://gatehouse:...gatehouse@db` in compose | Spec: "No hardcoded credentials in the repo". A secret scanner or reviewer agent will flag the `postgres://user:pass@` default. Superuser means any future SQL injection becomes `COPY ... PROGRAM` code execution. Today every query is parameterised (`grep -rn unsafe src` hits only `migrate.ts:19`), so there is no injection to chain. | Keep the default only if D37 states the trade-off; better, create a non-superuser `gatehouse_app` role from `docker-entrypoint-initdb.d/` (mounted from the repo) with `CONNECT` + schema privileges, and let the app use it. |
| AD-3 | low (1) | minor | Malformed-body safety depends on every handler calling `bodyObject()` | `src/app.ts:44-49`, `src/http/validate.ts:8-13` | in-process: any handler that reads `req.body?.x` on a route with all-optional fields | `BAD_BODY` is a Symbol; `BAD_BODY.x` is `undefined`, so a handler that does not call `bodyObject()` treats malformed JSON as an empty body and returns 2xx (state-changing no-op or default-filled create). The in-handler design is deliberate (needed so resource 404 precedes 400), but nothing enforces the convention. | Add a unit test that iterates `app.printRoutes()`/`onRoute` registrations for POST/PATCH/PUT and asserts `{` with a valid owner token yields 400, run on every step. Or an `onSend`/`onResponse` assertion in test mode that `req.bodyChecked` was set. |
| AD-4 | note | note | `uncaughtException` / `unhandledRejection` are logged and swallowed | `src/server.ts:35-36` | none found remotely triggerable | A swallowed exception from a socket or library callback leaves the process running in an unknown state. Documented ceiling in the plan. No remote trigger found in step 01. | Re-evaluate at step 8 (webhook worker): exit(1) on `uncaughtException` and let `restart: unless-stopped` recycle is the safer default. |

No critical or high findings.

## 2. Verified safe

Probed live on :8080 (or in the VM) unless marked "unit" (in-process `buildApp` with fake deps):

- **Headers on normal responses**: `x-content-type-options: nosniff`, `cache-control: no-store`; no `x-powered-by`, no `server`, no `access-control-*` (also on OPTIONS, which is 404).
- **Methods**: POST/PUT/PATCH/DELETE/OPTIONS/TRACE/HEAD on `/api/health` all return the 404 envelope; no 405, no `Allow`, no 500.
- **Unknown paths**: `/api/nope`, `/`, `//api/health`, `/api//health`, `/api/Health`, 5,000-char path, 200-char segment, `%00`, `%2e%2e`, `;x` all return the 404 envelope or are routed to health with no 5xx.
- **Body size**: 2 MiB and 1 MiB + 1 bodies return `413 payload_too_large` envelope with `connection: close`; 100-Continue handled.
- **Parser** (unit + direct `secure-json-parse`): 1 MB deep `{"a":` and `[` nesting parse in under 30 ms with no stack overflow; 60k-key objects fast; `__proto__` and `constructor.prototype` bodies are 400 and `({}).polluted` stays undefined; `1e999` is rejected by `int()`; NUL in body strings 400; wrong types never coerced; unknown fields ignored.
- **Content types**: `text/plain`, `application/xml`, form bodies become BAD_BODY then 400; charset variants accepted.
- **Auth hooks** (unit): `Bearer`, `Bearer `, `Basic x`, `bearer <43>` (accepted, case-insensitive scheme), 42/44 chars, `+ / =` in token, NUL, tab, double space, array header: all 401 with byte-identical bodies for missing, malformed and unknown tokens. `authenticate` receives `sha256(token)` only. `fail-closed` when `sessions`/`users` tables are absent (42P01 returns null).
- **Org ids** (unit): `..`, uppercase, 190 chars, `%00`, `org_zzz`, `org_1'or'1'='1`, lower-case-hex percent-encoded prefix all 404, `membership` never called for malformed ids. Non-member and unknown route 404 bodies byte-identical.
- **Cursor** (unit): flipped char, truncated, no dot, empty, junk, wrong tag/scope/key, `v:2`, bad `k` values all rejected; a cursor for one scope cannot be replayed on another.
- **Registry** (unit): route without `config.access`, `Public`, `''`, `owner`, `:orgId` with non-org access, `org:*` without `:orgId` all refuse to boot.
- **Logs**: `docker logs gatehouse-app-1` after all probes has no `bearer`, `authorization`, `password`, `postgres://`, stack frames. Error handler logs only `{errName, errCode, route}`. (Side effect: there are also no per-request lines, see maintainer M-5.)
- **Container**: app runs uid 1000, `CapPrm 0` (image layers not inspected); only `8080/tcp` published by `app`; `db` shows `5432/tcp` unpublished; `postgres` `listen_addresses=*` but unreachable from the host; `password_encryption=scram-sha-256`, `log_statement=none`.
- **Health under DB failure** (isolated copy of the stack): 503 `unavailable` in 30-80 ms, 50 parallel calls all 503, no crash, recovers on DB return, RestartCount 0.
- **IDs and cursor key**: 128-bit random ids; HMAC key persisted in `app_config` (32 bytes), never returned; `app_config` has no route.
- **No unsafe SQL**: `grep -rn 'unsafe' src` only `src/migrate.ts:19` (file text, no params). All queries use tagged templates.

## 3. Not covered

- **Host port forward broke**: a 1,500-connection parallel burst from the host (plus 300 half-open sockets) took out colima's host-side port forward and docker socket forward. The containers stayed up and healthy in the VM (`Up 4 minutes (healthy)`, health `ok`, RestartCount 0, OOMKilled false), so this is the Lima/colima forwarder under connection flood, not an app crash. Recovery needs the user to restore colima forwarding (for example `colima restart`, which I did not run because it restarts the whole stack). Slowloris effect on the app itself (300 half-open sockets) was not observed because the forward died first.
- Authenticated probes, IDOR, privilege, mass assignment, rate limit, uploads, SSRF, CSV: no such routes at step 01.
- Double `Authorization` headers: Node merges duplicates before Fastify, so the probe is meaningless here.
- Booting a route without `config.access` against the live stack: covered by the unit test instead of editing source.
- Black-box `tests/health.test.ts` not re-run (forward down).
