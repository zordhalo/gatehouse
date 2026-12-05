# Step 01: Skeleton (compose, Dockerfile, migrations, health, errors, access registry, pagination)

← [master](README.md) · [review protocol](review-protocol.md) · prev: [step 00 harness](step-00-harness.md) · next: [step 02 auth and orgs](step-02-auth-orgs.md)

## Goal

Everything every route will stand on: `docker compose up` boots app + Postgres 17 to `GET /api/health` 200 in under 60 s and survives `restart`; migrations run once under an advisory lock; the app survives a DB restart and stops cleanly on SIGTERM; one error envelope for every failure; a non-throwing JSON parser; Ajv with `coerceTypes: false`; an access registry that refuses to boot a route without `config.access`; a signed-cursor pagination helper; id generator; redacted logger. No business routes yet except health.

## Time box

Start 11:30, **target end 12:10 (40 min)**.

| Slot | Work |
|---|---|
| 11:30 to 11:40 | Instruction 1 to 5: tests first (unit + script skeleton), deps, config, logger, errors, ids |
| 11:40 to 11:55 | Instruction 6 to 11: db, migrations, http layer, app, server |
| 11:55 to 12:05 | Instruction 12 to 14: Dockerfile, compose, `scripts/verify-step01.sh`, fix |
| 12:05 to 12:10 | Commit, push, launch gate, start step 02 tests |

Cut if late: drop the `/api/health` DB-ping timeout nuance and rows T01-13, T01-22, T01-24 (verified by hand at the gate). Never cut: error envelope, access registry, parser, pagination, restart persistence, SIGTERM.

## Spec sections

Quote from `docs/SPEC.md`, "Runtime contract":

- "The API listens on `http://localhost:8080`, and every route below is under `/api`."
- "`GET /api/health` returns `200 {"status":"ok"}` once the app is ready. It must be ready within 60 seconds of `docker compose up`."
- "Data persists across `docker compose restart`. Tests reset state by running `docker compose down -v` followed by `up`."
- "Requests and responses are JSON (`application/json`) unless a route says otherwise. All money is in integer cents. All timestamps in responses are UTC ISO 8601 with a `Z` suffix. IDs are opaque strings."
- "Environment variables your app must read (set these defaults in `docker-compose.yml`)": `ORDER_HOLD_SECONDS` 600, `WEBHOOK_RETRY_BASE_SECONDS` 2, `WEBHOOK_ALLOWED_HOSTS` (empty).
- "Error format. Every non-2xx response has this body", the status table (400 401 402 403 404 409 413 429), "Never reveal that another tenant's resource exists", "When a request has several problems, return the first that applies in this order: 401, 404, 403, 400, then 409", the error-code table, "Any 400 without a more specific code above is `validation_error`".
- "Pagination": "`?limit=` (default 50, max 100) and `?cursor=`, and returns `{"items": [...], "next_cursor": "..." | null}`. Items come back oldest first. A `limit` over 100 is treated as 100. A `limit` under 1, or a cursor the server didn't issue, returns 400."
- "Non-functional requirements": "No secrets ... appear in logs or API responses", "No hardcoded credentials in the repo", "The app must survive malformed input (bad JSON, wrong types, huge strings, unexpected fields) with a 4xx, never a 500 or a crash."

## Research to read

| Doc | Section |
|---|---|
| `docs/research/00-build-plan.md` | Locked decisions table (Node 26, Fastify 5, `postgres`, advisory lock, pool 20, flags) |
| `docs/research/05-stack-performance.md` | 1 "Node-specific choices", 2 "Driver" (rules 1 to 5), 3 "Postgres tuning" and "Readiness", 4 "IDs, ordering, cursors", 6 "Process model, logging", 7 "Dockerfile and docker-compose sketch" (drop `synchronous_commit=off` and `wal_writer_delay`) |
| `docs/research/02-security.md` | 1.1 to 1.3 (access registry and hook order), 6.1 to 6.4 (Fastify construction, parser, error handler, pagination), 7 (logger redaction) |
| `docs/research/01-concurrency-schema.md` | 0 "Ground rules", 1 intro (ids, `seq`, boot), 2 "Transaction helper" (translate to `sql.begin`), 5 pitfalls 4, 8, 14, 15 |
| `docs/research/04-harness/spec-checklist.md` | G1 to G19, P1 to P8, N2 to N16 |

## Prerequisites

- Step 00 green and pushed: `tests/helpers.ts`, `package.json`, tsconfig, `CLAUDE.md`, `docker-compose.test.yml` exist.
- Docker running, port 8080 free (`lsof -i :8080`), `docker compose version` works.
- Step 00 gate reports read; blockers and majors fixed.

## Files to create or change

```
package.json                    + dependencies fastify@5, postgres, secure-json-parse (exact versions locked by package-lock.json)
Dockerfile                      node:26-alpine, npm ci --omit=dev, USER node, HEALTHCHECK
.dockerignore                   node_modules .git docs tests *.md scripts .claude
docker-compose.yml              db (postgres:17-alpine, tuned flags, named volume, healthcheck, no ports) + app (8080, env, depends_on healthy)
migrations/001_base.sql         app_config table (cursor key); two statements on purpose (exercises multi-statement apply)
src/server.ts                   bootstrap: config -> sql -> connect retry -> migrate -> cursor key -> buildApp -> listen -> signals
src/app.ts                      buildApp(ctx): Fastify construction, parser, hooks, handlers, route registration
src/config.ts                   loadConfig(env): validated, typed, no secrets echoed on error
src/logger.ts                   logger options with redaction paths
src/db.ts                       createSql(cfg), connectWithRetry, tx(sql, fn) retrying 40P01 only
src/migrate.ts                  runMigrations(sql, dir): advisory-locked, transactional, records schema_migrations
src/errors.ts                   AppError, error code table by status, factories notFound/forbidden/unauthenticated/validation
src/http/types.ts               Fastify module augmentation (config.access, req.user, req.org, req.tokenHash)
src/http/jsonParser.ts          non-throwing parsers (application/json and catch-all) + BAD_BODY sentinel
src/http/errorHandler.ts        setErrorHandler, setNotFoundHandler, frameworkErrors mapping
src/http/access.ts              Access union, onRoute refusal, onRequest 401, preValidation org 404/403, parseBearer, AccessDeps
src/http/hooks.ts               preHandler rejectBadBody + rejectNul, onSend security headers, onResponse access log
src/http/pagination.ts          parsePage, toPage, encodeCursor/decodeCursor, loadCursorKey
src/lib/ids.ts                  newId(prefix), ID_RE, isId
src/routes/index.ts             registerRoutes(app, ctx): one line per route module
src/routes/health.ts            GET /api/health
src/**/*.test.ts                unit tests (in-process, app.inject, fake AccessDeps): app, access, pagination, ids, config, logger
tests/health.test.ts            black-box health and unknown-route tests
tests/errors.test.ts            black-box malformed-input tests that need no business route
tests/db.test.ts                psql peeks: migrations, settings, connections
scripts/verify-step01.sh        cold boot < 60 s, restart persistence, db restart, SIGTERM, non-root, ports, logs
scripts/boot-race.sh            two apps booting at once on an empty DB
```

## Instructions

1. **Tests first.** Create the unit test files and `tests/health.test.ts`, `tests/errors.test.ts`, `tests/db.test.ts` from the matrix; run them and watch them fail for the right reason (module not found, 404 on health). Write `scripts/verify-step01.sh` as a runnable skeleton that fails.
2. **Dependencies.** `npm i fastify@5 postgres secure-json-parse` (record versions in `DECISIONS.md`: each runtime dependency is justified there). No other runtime dependency.
3. **`src/config.ts`.** `loadConfig(env = process.env): Config`. Fields and defaults: `port` 8080, `databaseUrl` (required, throw `Missing DATABASE_URL` without echoing it), `dbPoolMax` 20 (`DB_POOL_MAX`), `logLevel` `info` (`LOG_LEVEL`), `orderHoldSeconds` 600 (integer >= 1), `webhookRetryBaseSeconds` 2 (number > 0, fractions allowed), `webhookAllowedHosts` (split on `,`, trim, lowercase, drop empty, unique), `scryptLog2N` 14 (integer 10..17). Any invalid numeric value throws `Invalid <NAME>` (name only, never the value of `DATABASE_URL`). Empty string for a numeric var means "use the default".
4. **`src/logger.ts`.** Export `loggerOptions(level)` for Fastify: `{ level, redact: { paths: ['req.headers.authorization','req.headers.cookie','res.headers["set-cookie"]','*.password','*.password_hash','*.card_number','*.secret','*.token','*.token_hash','*.code','body.password','body.card_number','body.secret','body.token','body.code'], censor: '[redacted]' } }`. Never log `req.body`, `req.headers`, SQL parameters, `err.message` of PG errors, `process.env` or the connection string. Fastify option `disableRequestLogging: true`; access log is written by `hooks.ts`.
5. **`src/errors.ts` and `src/lib/ids.ts`.**
   - `ERROR_CODES` constant mapping each status to its spec codes exactly (G15) plus the two extras `internal_error` (500) and `unavailable` (503). `class AppError extends Error` declares `status` and `code` fields and assigns them in the constructor (no parameter properties: erasable syntax only); the constructor throws `Error('bad error code for status')` if `code` is not listed for `status`, so a typo cannot ship.
   - Factories with fixed messages: `notFound()` is always `(404, 'not_found', 'Resource not found')`, `forbidden()` `(403, 'forbidden', 'Forbidden')`, `unauthenticated()` `(401, 'unauthenticated', 'Authentication required')`, `validation(msg)` `(400, 'validation_error', msg)`. One message for every 404 so there is no oracle.
   - `ids.ts`: `newId(prefix) = prefix + '_' + randomBytes(16).toString('hex')`, `ID_RE = /^[a-z]{2,4}_[0-9a-f]{32}$/`, `isId(s, prefix?)`. Prefixes: `usr org evt tt ord tkt wh whe`.
6. **`src/db.ts`.**
   ```ts
   import postgres from 'postgres';
   export type Sql = postgres.Sql<any>;           // type of the pool; tx handles are postgres.TransactionSql<any>
   export function createSql(cfg: Config): Sql;    // postgres(cfg.databaseUrl, {...})
   export async function connectWithRetry(sql: Sql, o?: { tries?: number; delayMs?: number }): Promise<void>; // 40 x 1000 ms of `select 1`
   export async function tx<T>(sql: Sql, fn: (t: postgres.TransactionSql<any>) => Promise<T>, tries = 3): Promise<T>; // sql.begin; retry ONLY on 40P01
   ```
   Pool options: `max: cfg.dbPoolMax`, `connect_timeout: 10`, `queue_timeout: 10`, `idle_timeout: 0`, `prepare: true`, `onnotice: () => {}`, never `debug`, `types: { bigint: { to: 20, from: [20], parse: Number, serialize: String } }` so `int8` and `count(*)` return numbers (verify against the installed `postgres` README; `postgres.BigInt` returns BigInt and breaks `JSON.stringify`), `connection: { application_name: 'gatehouse', timezone: 'UTC', lock_timeout: 8000, statement_timeout: 20000, idle_in_transaction_session_timeout: 20000 }`, `onclose: (id) => log.debug(...)`. postgres.js has no pool `error` event: idle-socket errors are absorbed and the connection is replaced with backoff, so the "pool error listener" requirement is met by (a) `onclose` logging, (b) process-level `unhandledRejection`/`uncaughtException` handlers in `server.ts`, and (c) the chaos rows T01-17/T01-18 that kill the DB. Inside `sql.begin(async tx => ...)` always use `tx`; never call the outer `sql` (silent run outside the transaction) and never nest `sql.begin`.
7. **`migrations/001_base.sql` and `src/migrate.ts`.**
   ```sql
   -- 001_base.sql: statement 1
   CREATE TABLE IF NOT EXISTS app_config (
     key        text PRIMARY KEY,
     value      bytea NOT NULL,
     created_at timestamptz NOT NULL DEFAULT now()
   );
   -- statement 2 (keeps the file multi-statement)
   COMMENT ON TABLE app_config IS 'process-wide secrets generated at first boot (cursor HMAC key); never exposed';
   ```
   `runMigrations(sql, dir)`: list `NNN_name.sql` files sorted; one `sql.begin`; first statement `select pg_advisory_xact_lock(727001)` (transaction-level, so no session lock leaks); `create table if not exists schema_migrations (version text primary key, applied_at timestamptz not null default now())`; skip applied versions; apply each file with `tx.unsafe(contents)` (the one permitted `unsafe` use: file text from disk, no parameters, simple-query protocol allows several statements) then insert the version. Returns the applied list; logs it. Rules for later steps: a migration file is immutable once pushed (new file for any change); before the first push of a step edit it freely and run `docker compose down -v`; no `CREATE INDEX CONCURRENTLY` (transactional apply).
8. **`src/http/jsonParser.ts`.** Two non-throwing parsers, both `parseAs: 'string'`:
   ```ts
   export const BAD_BODY = Symbol('bad-body');   // a symbol: Ajv `type: object` rejects it, so a bad body can never validate as {}
   // application/json: empty string -> undefined; else secure-json-parse with protoAction/constructorAction 'error'; any throw -> BAD_BODY
   // '*' (everything else, incl. text/plain, form, xml): body.length === 0 -> undefined, otherwise BAD_BODY
   ```
   Do not let Fastify throw at parse time (that would beat 401/404/403). Content types that are registered later (multipart in step 07) keep their own parser: specific parsers win over `*`. `bodyLimit: 1_048_576` is the Fastify default; oversize raises `FST_ERR_CTP_BODY_TOO_LARGE` which the error handler maps to 413; because authentication runs in `onRequest` (before parsing) an unauthenticated oversize request is still 401.
9. **`src/http/errorHandler.ts`.**
   - `setNotFoundHandler`: `404 {error:{code:'not_found',message:'Resource not found'}}` (unknown path and unknown method alike; no 405).
   - `frameworkErrors`: map router-level errors (bad percent-encoding, `FST_ERR_BAD_URL`) to `400 validation_error`.
   - `setErrorHandler(err, req, reply)`: `AppError` -> its status and code. `statusCode === 413` or code `FST_ERR_CTP_BODY_TOO_LARGE` -> `413 payload_too_large`. `err.validation` or any other 4xx `statusCode` -> `400 validation_error` with message `Invalid request` (the Ajv message may name the field: acceptable, never the schema internals). PG error with `code` starting `22` -> `400 validation_error` (cast and range errors that slipped past validation). Everything else -> log `{errName, errCode, route}` only, reply `500 {error:{code:'internal_error',message:'Internal error'}}`. Never put `err.message`, `err.stack`, SQL, detail or hints in a body or a log line.
10. **`src/http/access.ts`, `hooks.ts`, `pagination.ts`.**
    - `src/http/types.ts`: `declare module 'fastify'` adding `FastifyContextConfig { access?: Access }` and request fields `user?`, `tokenHash?`, `org?: { id; role: 'owner'|'staff' }`, plus `event?`, `target?` for later steps.
    - `access.ts`:
      ```ts
      export type Access = 'public' | 'auth' | 'org:member' | 'org:owner';
      export interface AccessDeps {
        authenticate(tokenHash: Buffer): Promise<{ id: string; email: string; name: string } | null>;
        membership(orgId: string, userId: string): Promise<'owner' | 'staff' | null>;
      }
      export function parseBearer(header: unknown): string | null;   // /^bearer ([A-Za-z0-9_-]{43})$/i on a single string header, else null
      export function installAccess(app: FastifyInstance, deps: AccessDeps): void;
      ```
      Hooks, registered in this order on the root instance before any route: (1) `onRoute`: throw `route <METHOD> <url> has no config.access` if missing or not in the union; throw if the url contains `:orgId` and access is not `org:*`, or access is `org:*` and the url has no `:orgId`; throw if any `schema.querystring` or `schema.params` property declares `type: 'integer'|'number'|'boolean'` (Ajv does not coerce: parse by hand). (2) `onRequest`: for non-public routes `parseBearer` then `deps.authenticate(sha256(token))`, else `throw unauthenticated()`; set `req.user`, `req.tokenHash`; skip when `routeOptions.config.access` is undefined (the 404 handler). (3) `preValidation`: for `org:*` routes require `ID_RE.test(params.orgId)` else `notFound()`, `deps.membership`, null -> `notFound()`, `org:owner` and role staff -> `forbidden()`, set `req.org`. Route-level `preValidation` resource guards (event in org, ticket type in event, member target) are added by later steps and run after these, so a malformed body on a resource you cannot see is 404/403, never 400.
    - `hooks.ts`: `preHandler` (runs after validation, so after every 401/404/403): (a) `if (req.body === BAD_BODY) throw validation('Malformed request body')`; (b) recursive walk of `req.body` strings and keys plus `req.query` values rejecting `\u0000` with `validation('Invalid characters')`; `onSend`: set `x-content-type-options: nosniff` and, unless already set, `cache-control: no-store`; `onResponse`: one `info` line `{method, route: routeOptions.url, status, ms}` (health at `debug`).
    - `pagination.ts`:
      ```ts
      export function parsePage(query: unknown, p: { key: Buffer; tag: string; scope: string }): { limit: number; after: number };
      export function toPage<T extends { seq: number }>(rows: T[], limit: number, p: { key: Buffer; tag: string; scope: string }, map: (r: T) => unknown): { items: unknown[]; next_cursor: string | null };
      export function encodeCursor(key: Buffer, tag: string, scope: string, seq: number): string;
      export function decodeCursor(key: Buffer, token: string, tag: string, scope: string): number | null;  // null = invalid
      export async function loadCursorKey(sql: Sql): Promise<Buffer>;  // insert ... on conflict do nothing; select; persisted in app_config
      ```
      Rules: `limit` absent -> 50; present must be one string matching `/^-?\d{1,400}$/` (arrays, empty, `+5`, ` 5`, `1.5`, `1e2`, `0x10`, non-ASCII digits -> 400), `Number(raw) < 1` -> 400, `> 100` -> 100 (so a 20-digit number is 100). `cursor` present must be one non-empty string that decodes; absent -> `after = 0`. Cursor = `base64url(JSON {v:1, r:tag, s:base64url(sha256(scope)).slice(0,16), k:seq})` + `.` + `base64url(HMAC-SHA256(key, payloadB64))`; verify with `timingSafeEqual` after checking equal lengths (unequal lengths throw), require `v === 1`, matching `r` and `s`, `k` a positive safe integer. Query convention for all list routes: fetch `limit + 1` rows `WHERE <scope> AND seq > $after ORDER BY seq LIMIT $limit + 1`; `toPage` trims to `limit`, sets `next_cursor` only if the extra row existed, and never exposes `seq`. `scope` includes every filter that changes the result set (user id for per-user lists, org id, `?q`, `?org` slug) so a cursor cannot be replayed on another list, user, org or filter.
11. **`src/app.ts`, `routes/`, `server.ts`.**
    ```ts
    export interface AppCtx { cfg: Config; sql: Sql; cursorKey: Buffer; access: AccessDeps }
    export async function buildApp(ctx: AppCtx, o?: { logger?: boolean | object }): Promise<FastifyInstance>;
    ```
    Fastify options: `logger: loggerOptions(cfg.logLevel)`, `disableRequestLogging: true`, `bodyLimit: 1_048_576`, `routerOptions: { ignoreTrailingSlash: true, maxParamLength: 100 }` (Fastify >= 5.5 moves router options there; the top-level form logs a deprecation), `exposeHeadRoutes: false`, `trustProxy: false`, `requestTimeout: 30_000`, `keepAliveTimeout: 65_000`, `forceCloseConnections: 'idle'`, `genReqId: () => randomUUID()`, `ajv: { customOptions: { coerceTypes: false, useDefaults: false, removeAdditional: true, allErrors: false } }`. No CORS plugin, no Swagger, no debug routes. Registration order: parsers, error/not-found handlers, `installAccess`, `hooks`, `registerRoutes`. Schemas use `additionalProperties: false` so unknown fields are stripped, never bound. `routes/health.ts`: `GET /api/health`, `config: { access: 'public' }`, runs `select 1` raced against 1,500 ms, returns `{status:'ok'}`; failure -> `AppError(503,'unavailable','Database unavailable')`.
    `server.ts`: `loadConfig` -> `createSql` -> `connectWithRetry` -> `runMigrations` -> `loadCursorKey` -> `buildApp` (with `access` deps that authenticate nobody until step 02) -> `app.listen({host:'0.0.0.0', port})` (the port is not open until DB and migrations are ready) -> install `SIGTERM`/`SIGINT`: `await app.close()` (registered `onClose` hooks stop sweepers and workers in later steps), `await sql.end({ timeout: 5 })`, `process.exit(0)`, plus an `unref`'d 10 s timer that `exit(1)`. `process.on('unhandledRejection'|'uncaughtException', e => log {name, code})` and continue (documented ceiling: every handler is wrapped, transactions make a swallowed error harmless).
12. **`Dockerfile`** (from `docs/research/05-stack-performance.md` section 7): stage `deps` runs `npm ci --omit=dev` with an npm cache mount; runtime stage `FROM node:26-alpine`, `NODE_ENV=production`, copies `node_modules`, `package.json`, `migrations`, `src`; `USER node`; `EXPOSE 8080`; `HEALTHCHECK --interval=5s --timeout=3s --start-period=5s --retries=12 CMD wget -qO- http://127.0.0.1:8080/api/health || exit 1`; `CMD ["node","src/server.ts"]`. `.dockerignore` as in Files.
13. **`docker-compose.yml`**: `db` = `postgres:17-alpine`, `restart: unless-stopped`, user/db `gatehouse`, `POSTGRES_PASSWORD: ${DB_PASSWORD:-gatehouse}` (dev-only default, db unpublished), `command` flags exactly: `shared_buffers=256MB effective_cache_size=1GB work_mem=8MB max_connections=100 jit=off max_parallel_workers_per_gather=0 random_page_cost=1.1 checkpoint_timeout=15min max_wal_size=1GB log_min_messages=warning timezone=UTC` (**no** `synchronous_commit=off`, no `wal_writer_delay`: durability stays ON), `shm_size: 256mb`, `stop_grace_period: 30s`, named volume `pgdata`, healthcheck `pg_isready -U gatehouse -d gatehouse` every 2 s (30 retries, `start_period: 5s`), **no `ports`**. `app` = `build: .`, `restart: unless-stopped`, `depends_on: db: condition: service_healthy`, `ports: ["8080:8080"]`, `stop_grace_period: 15s`, env `DATABASE_URL` (`postgres://gatehouse:${DB_PASSWORD:-gatehouse}@db:5432/gatehouse`), `DB_POOL_MAX: "20"`, `PORT: "8080"`, `LOG_LEVEL: info`, `UV_THREADPOOL_SIZE: "8"`, `SCRYPT_LOG2_N: "14"`, `ORDER_HOLD_SECONDS: "600"`, `WEBHOOK_RETRY_BASE_SECONDS: "2"`, `WEBHOOK_ALLOWED_HOSTS: ""`.
14. **`scripts/verify-step01.sh`** (bash, `set -euo pipefail`, prints PASS/FAIL per line): rows T01-14 to T01-24. Time `down -v && up -d --build` until health 200; `restart` both services; `restart app`; `restart db` while polling health every 500 ms and compare `docker inspect -f '{{.RestartCount}}'`; stop db, `up -d app`, wait 10 s, start db; `docker compose stop app` and read `ExitCode`; `id -u`; `docker compose ps --format json` publishers; grep `docker compose logs`; `scripts/boot-race.sh` (empty DB via `docker compose exec -T db psql -c 'drop schema public cascade; create schema public;'`, then `docker compose run -d --no-deps -e PORT=8081 --name race1 app` and `race2`, both reach `/api/health` through `docker compose exec`, `select count(*) from schema_migrations` equals 1). Leave the stack up and healthy at the end.
15. **Green run and ship**: `npm run typecheck && npm run test:unit && bash scripts/verify-step01.sh && npm test`. Tick checklist rows, update docs, commit `feat(step1): skeleton`, push, launch the gate.

## Test matrix

Files: `tests/health.test.ts` (HT), `tests/errors.test.ts` (ET), `tests/db.test.ts` (DB), `scripts/verify-step01.sh` (SH), `src/app.test.ts` (AP), `src/http/access.test.ts` (AC), `src/http/pagination.test.ts` (PG), `src/lib/ids.test.ts` (ID), `src/config.test.ts` (CF), `src/logger.test.ts` (LG). Unit files use `buildApp` with a fake `sql` and fake `AccessDeps` and `app.inject`; they run with no stack.

| ID | What | Expected status / code | Type | File |
|---|---|---|---|---|
| T01-01 | `GET /api/health` | 200, body exactly `{"status":"ok"}`, `content-type` starts `application/json` | spec | HT |
| T01-02 | health with trailing slash, `?x=1`, and a garbage `Authorization` header | all 200 (public route never parses auth) | edge | HT |
| T01-03 | health response headers | `x-content-type-options: nosniff`, no `x-powered-by`, no `server` version string, no `access-control-*` | security | HT |
| T01-04 | `GET /api/nope`, `/nope`, `/`, `/api`, `/api/orgs/` (no such route yet) | 404 `{error:{code:'not_found',message:string}}` JSON, never HTML | spec | HT |
| T01-05 | `POST/PUT/PATCH/DELETE/OPTIONS` (and `TRACE` if the client allows) on `/api/health` | 404 `not_found` envelope (no 405, no 500, no CORS headers) | edge | HT |
| T01-06 | `POST /api/health` with malformed JSON, then with a 2 MiB body | 404 `not_found` (or 413 `payload_too_large` for the 2 MiB body); always an envelope, never 5xx | edge | ET |
| T01-07 | paths `/api/%zz`, `/api/health%00`, `/api/%2e%2e/health`, `/api/health;x` | 400 `validation_error` or 404 `not_found` envelope, never 5xx | security | ET |
| T01-08 | 5,000-character path and a 200-character segment | 404 `not_found` envelope | edge | ET |
| T01-09 | request with a 20 KB header value, then `GET /api/health` | first 4xx (431/400) without crash, second 200 | edge | ET |
| T01-10 | 200 parallel `GET /api/health` | all 200; `select count(*) from pg_stat_activity where application_name='gatehouse'` <= 20 | concurrency | DB |
| T01-11 | `schema_migrations` and `app_config` after boot | `001_base.sql` exactly once; `cursor_key` row with 32 bytes | spec | DB |
| T01-12 | `show` of `timezone`, `synchronous_commit`, `jit`, `max_connections`, `shared_buffers`, `max_parallel_workers_per_gather` | `UTC`, `on`, `off`, `100`, `256MB`, `0` | spec | DB |
| T01-13 | `idle in transaction` sessions after the T01-10 burst | 0 | edge | DB |
| T01-14 | cold `down -v && up -d --build` | health 200 in < 60 s (target < 25 s); seconds printed | spec | SH |
| T01-15 | `docker compose restart` (both) | health 200 in < 30 s; `app_config` value md5 and `schema_migrations` rows identical before and after | spec | SH |
| T01-16 | `docker compose restart app` only | health 200 in < 15 s | spec | SH |
| T01-17 | `docker compose restart db` with the app running | health 200 again within 30 s and app `RestartCount` unchanged | concurrency | SH |
| T01-18 | db stopped before the app boots, started 10 s later | app healthy within 60 s of db start (connect retry) | edge | SH |
| T01-19 | `docker compose stop app` | exit code 0 in < 5 s (graceful SIGTERM) | spec | SH |
| T01-20 | `docker compose exec app id -u`; published ports | uid != 0; only `8080/tcp` published by `app`, nothing by `db` | security | SH |
| T01-21 | `docker compose logs` after the run | no `DATABASE_URL`, db password, `Bearer ` token, stack trace | security | SH |
| T01-22 | two apps booting simultaneously on an empty DB | both healthy; `schema_migrations` has one row per file (advisory lock) | concurrency | SH |
| T01-23 | `docker compose -f docker-compose.yml -f docker-compose.test.yml config` | valid; `ORDER_HOLD_SECONDS=3`, `WEBHOOK_RETRY_BASE_SECONDS=1`, `WEBHOOK_ALLOWED_HOSTS=host.docker.internal`, `extra_hosts` merged | spec | SH |
| T01-24 | `docker compose exec app node -p "typeof Temporal"` and `node -v` | `object`, v26.x | spec | SH |
| T01-25 | `new AppError(409,'sold_out','x')` through the handler; `new AppError(409,'not_found','x')`; `new AppError(418,...)` | 409 `{error:{code:'sold_out',message:'x'}}`; the other two throw at construction | spec | AP |
| T01-26 | handler throws `Error('boom password=hunter2')` | 500 `{code:'internal_error',message:'Internal error'}`; response and captured log lines contain neither `hunter2` nor a stack | security | AP |
| T01-27 | handler throws a fake PostgresError with `code` `22021`, `22003`, `22P02`; and one with `23505` | first three 400 `validation_error`; `23505` unmapped -> 500, log has code only | security | AP |
| T01-28 | Ajv failure on a public route with a body schema | 400 `validation_error`, `message` is a string | spec | AP |
| T01-29 | malformed JSON (`{`, `{"a":}`, trailing garbage) on a public body route | 400 `validation_error` | spec | AP |
| T01-30 | precedence matrix with fake deps, body malformed unless noted: no token; token + non-member org; token + staff on `org:owner`; token + owner; token + owner + valid body + handler throws `AppError(409,'sold_out')` | 401; 404; 403; 400; 409 | spec | AP |
| T01-31 | `content-type: application/json` with an empty body on a body-less route | handler runs, 200 | edge | AP |
| T01-32 | `text/plain`, `application/xml`, `application/x-www-form-urlencoded` body on a JSON route; same without a token | 400 `validation_error`; 401 without token | edge | AP |
| T01-33 | bodies `null`, `[]`, `"s"`, `1`, `true`, `{}` against an object schema with a required field | 400 `validation_error` each | edge | AP |
| T01-34 | body with `__proto__` and `constructor.prototype` keys (top-level and nested) | 400; `({}).polluted` stays `undefined` | security | AP |
| T01-35 | 100,000-deep `[[[...`; body of exactly 1,048,576 bytes; body of 1,048,577 bytes | 400 and process alive; accepted by the parser (200 on a lenient route); 413 `payload_too_large` | edge | AP |
| T01-36 | NUL (`\u0000`) in a body string value, in a nested key, and in a query value | 400 `validation_error` each | security | AP |
| T01-37 | wrong types with `coerceTypes:false`: `"5"` for integer, `5` for string, `["a"]` for string, `true` for number, `1.5` for integer | 400 each (never coerced) | security | AP |
| T01-38 | schema with `additionalProperties:false`; body `{ok:1, role:'owner', org_id:'x'}` | handler sees only `ok` | security | AP |
| T01-39 | route whose schema declares `querystring.limit.type='integer'` | `buildApp` throws at boot (use `string` and parse by hand) | edge | AC |
| T01-40 | any JSON response | no `x-powered-by`; `x-content-type-options: nosniff`; `cache-control: no-store` | security | AP |
| T01-41 | route without `config.access`; with `access: 'Public'`, `''`, `'owner'` | `buildApp`/`ready()` throws naming method and url | spec | AC |
| T01-42 | `:orgId` route with access `public` or `auth`; `org:*` route without `:orgId` | throws at boot | spec | AC |
| T01-43 | public route with no header and with `Authorization: garbage`; `auth` route with no header | 200, 200; 401 `unauthenticated` | spec | AC |
| T01-44 | `parseBearer` table: valid 43-char; `bearer <43>` (ok); `Bearer`, `Bearer `, `Basic x`, `Bearer a b`, 42 and 44 chars, `+ / =` in token, NUL, tab, double space, array header | token or `null`; every `null` yields 401 | security | AC |
| T01-45 | `authenticate` spy argument | receives `sha256(token)` Buffer, never the raw token | security | AC |
| T01-46 | org routes with fake membership: non-member, staff on owner route, owner; `orgId` = `../`, uppercase, 500 chars, `%00`, `org_zzz`, SQL fragment | 404; 403; 200; malformed ids 404 (never 400/500, `membership` not called) | security | AC |
| T01-47 | 404 body for non-member vs nonexistent org vs unknown route | byte-identical bodies | security | AC |
| T01-48 | 401 body for missing, malformed, and unknown token | byte-identical bodies | security | AC |
| T01-49 | `limit` table: absent; `1`; `100`; `101`; `99999999999999999999`; `007`; `0`; `-1`; `-0`; `abc`; `1.5`; `1e2`; `+5`; ` 5`; empty; `0x10`; Arabic-Indic digits; `limit=1&limit=2` | 50; 1; 100; 100; 100; 7; then 400 for the rest from `0` on | spec | PG |
| T01-50 | cursor validation: round trip; one character flipped; truncated; no dot; empty; 10 KB junk; non-ASCII; wrong-length signature; wrong tag; wrong scope; other key; `v:2`; `k` of `-1`, `0`, `1.5`, `2^53`, string | round trip ok; every other case `null` and 400, never an exception or 500 | security | PG |
| T01-51 | `toPage`: rows = limit+1; rows <= limit; rows = limit exactly; empty; row with `seq` | trimmed + cursor; null; null; `{items:[],next_cursor:null}`; `seq` never present in items | spec | PG |
| T01-52 | in-memory keyset walk of 250 rows at limit 1, 7, 50, 100, with 20 rows inserted mid-walk | every row exactly once, oldest first, later inserts seen | concurrency | PG |
| T01-53 | cursor issued for scope `orgs:usr_a` replayed for `orgs:usr_b`, for another tag, and after the key changed | 400 each | security | PG |
| T01-54 | `newId('usr')` x 10,000; `ID_RE` on valid, uppercase, 31/33 hex, trailing newline, NUL, Unicode digits, `usr_' or 1=1` | format `usr_[0-9a-f]{32}`, all unique; only valid accepted | security | ID |
| T01-55 | config defaults and parsing | hold 600, base 2, hosts `[]`, pool 20, port 8080, level `info`; `" A.com, b.COM ,,"` -> `['a.com','b.com']` | spec | CF |
| T01-56 | config with `ORDER_HOLD_SECONDS` of `0`, `-1`, `abc`, `1.5`; `SCRYPT_LOG2_N=30`; missing `DATABASE_URL` | throws, message names the variable and never echoes `DATABASE_URL` | edge | CF |
| T01-57 | logger redaction for `authorization`, `password`, `card_number`, `secret`, `token`, `code`, nested `req.headers.authorization` | output has `[redacted]`, never the value | security | LG |

## Documentation updates

- **README.md**: fill "Run" (compose commands, ready in < 25 s, env vars and defaults), "Architecture" (request path: Fastify -> hooks -> routes -> `postgres` -> Postgres; startup sequence; where races are resolved), "Project layout" (the tree from this step).
- **HARNESS.md**: usage-log rows for the step 00 and step 01 gates (time, agent, outcome); note the "tests first" evidence (the failing run before implementation).
- **DECISIONS.md** (append, proposed text):
  - D37. "Compose gives the database a dev-only default password (`gatehouse`), the DB has no published port, and the container runs as non-root. Alternative rejected: `trust` auth (looks like a misconfiguration to a reviewer)."
  - D38. "Unknown routes and unsupported methods return 404 `not_found` (no 405 and no `Allow` header); HEAD routes are not exposed; a trailing slash is ignored."
  - D39. "Unknown JSON fields are stripped (Ajv `removeAdditional`), never bound; `coerceTypes` is off so wrong types are 400; query and path parameters are validated by hand (Ajv would not coerce them)."
  - D40. "A malformed body (bad JSON, unsupported content type with a body, NUL byte) is rejected with 400 `validation_error` in `preHandler`, after authentication and authorization, so 401/404/403 outrank 400. The JSON parser never throws."
  - D41. "JSON bodies over 1 MiB return 413 `payload_too_large`; authentication is in `onRequest`, so an unauthenticated oversize request still gets 401."
  - D42. "Any unexpected error returns 500 `internal_error` with a fixed message; PG error class 22 (bad value) maps to 400; nothing from the error object reaches a response or a log."
  - D43. "`limit` accepts any digit string (a 20-digit value clamps to 100); empty `limit=` or `cursor=` is 400; cursors are signed with a key persisted in `app_config`, so they survive restarts and die only on `down -v`."
  - D44. "Logging: `pino` at `info`, one line per request (method, route template, status, ms), request bodies, headers and SQL parameters are never logged; redaction paths as defence in depth."
  - D45. "Single Node process; `unhandledRejection` and `uncaughtException` are logged and the process continues (every handler is wrapped and transactions make a swallowed error harmless); SIGTERM closes the server, the pool, and exits 0 within a 10 s hard cap."
  - D46. "`postgres.js` has no pool `error` event; resilience is tested by killing the database (rows T01-17, T01-18) instead."
- **Checklist rows to tick** (only with a passing test): G1, G2, G3, G4, G5, G10, G11, G12, G13 (hook level), G14 (hook level), G15 (code table), G16, G17, G18, G19, P1 to P6 (unit), N2, N4, N5, N8, N9, N11, N12, N13, N14, N15, N16. P7 and P8 wait for step 02 and step 05.

## Review gate

Reviewers (master table): **Spec Lawyer, Adversary, Chaos Engineer, Maintainer.** Stack is up on :8080 after `verify-step01.sh`.

**Spec Lawyer, step-specific checks**
- Envelope on every non-2xx path including unknown route, wrong method, bad percent-encoding, oversize body, framework errors; code table in `src/errors.ts` equals the spec table character for character.
- Health contract: exact body, public, < 60 s from `down -v && up`; env vars read with the spec defaults and set in `docker-compose.yml`.
- Pagination helper semantics against the spec sentence: default 50, `> 100` -> 100, `< 1` or non-integer -> 400, forged cursor -> 400, oldest first, `next_cursor` null at the end.
- Precedence implemented by hook order (401 `onRequest`, 404/403 `preValidation`, 400 `preHandler`), proven by T01-30; DECISIONS D37 to D46 present and accurate.

**Adversary, step-specific checks**
- Probe the parser and handler with: bad JSON, 1 MiB boundary, `[[[[` depth, `__proto__`, NUL in body/query/path, wrong content types, 20 KB headers, 5 KB paths, `%00`, `%2e%2e`, double Authorization headers, `Authorization` with 10 KB value. Never 500, health stays 200 afterwards.
- Information leaks: `x-powered-by`, `server`, stack traces, SQL in errors, CORS headers, `OPTIONS` behaviour, HEAD.
- Config: only 8080 published, non-root, no DB port, no secrets in `docker compose logs`, `git grep` for credentials, `.dockerignore` excludes `.git` and `.env`.
- Try to boot a route without `config.access` (a throwaway local edit reverted after) to confirm refusal.

**Chaos Engineer, step-specific checks**
- Boot and restart behaviour: migrations under the advisory lock with two simultaneous boots (T01-22), DB connect retry (T01-18), `docker compose restart db` mid-traffic (T01-17: recovery time, 5xx window, no process crash), SIGTERM exit 0 and no abandoned connections (`pg_stat_activity` after stop).
- Static: no second connection inside a transaction, `tx` retries only `40P01`, no unhandled rejection path in `server.ts`, pool settings (`max` 20, `queue_timeout`, `statement_timeout`, `idle_in_transaction_session_timeout`) present.
- 200 parallel health calls stay under the pool size; kill `app` with SIGKILL and confirm compose restarts it and data persists.

**Maintainer, step-specific checks**
- File layout matches this plan; every file under 500 lines; `app.ts` only wires, logic lives in `src/http/*`; no `utils.ts` dump; no dead exports.
- `sql.unsafe` appears only in `src/migrate.ts`; no `pg` import; comments on every hook explaining the precedence it enforces and on the advisory lock.
- README run/test commands work verbatim; DECISIONS entries have why and rejected alternative; `package.json` has only the three justified runtime dependencies.
- Test files read well: names start with the checklist id, `expectError` used for every negative assertion.

**Spawn prompts** (template from `docs/plan/review-protocol.md`, filled in; Sonnet, `run_in_background: true`)

```
You are the Spec Lawyer reviewer for Gatehouse step 1. Read .claude/agents/spec-lawyer.md for your
method, docs/plan/step-01-skeleton.md for what was built, docs/SPEC.md sections "Runtime contract" (health, persistence, env vars, error format, error codes, precedence, pagination) and "Non-functional requirements and scoring" (malformed input, secrets), and
docs/spec-checklist.md rows G1-G19, P1-P8, N2, N4, N5, N8, N9, N11-N16. The stack is running on http://localhost:8080 (do not restart it
unless your method says so). Do not edit files under src/, migrations/ or tests/. Write your report to
docs/reviews/step-01-spec-lawyer.md using the severity table in docs/plan/review-protocol.md. Every
finding needs a repro. Return a 5-line summary: counts per severity and the top 3 findings.
```
```
You are the Adversary reviewer for Gatehouse step 1. Read .claude/agents/adversary.md for your
method, docs/plan/step-01-skeleton.md for what was built, docs/SPEC.md sections "Runtime contract" and "Non-functional requirements and scoring", and
docs/spec-checklist.md rows G11-G19, N2-N9, N13-N15. The stack is running on http://localhost:8080 (do not restart it
unless your method says so). Do not edit files under src/, migrations/ or tests/. Write your report to
docs/reviews/step-01-adversary.md using the severity table in docs/plan/review-protocol.md. Every
finding needs a repro. Return a 5-line summary: counts per severity and the top 3 findings.
```
```
You are the Chaos Engineer reviewer for Gatehouse step 1. Read .claude/agents/chaos-engineer.md for your
method, docs/plan/step-01-skeleton.md for what was built, docs/SPEC.md sections "Runtime contract" (health in 60 s, persistence across restart) and "Non-functional requirements and scoring", and
docs/spec-checklist.md rows G1-G3, N11, N15, N16. The stack is running on http://localhost:8080 (this step's method allows docker compose restart of app and db, and boot with the db stopped; leave the stack healthy when done). Do not edit files under src/, migrations/ or
tests/. Write your report to docs/reviews/step-01-chaos-engineer.md using the severity table in docs/plan/review-protocol.md. Every
finding needs a repro. Return a 5-line summary: counts per severity and the top 3 findings.
```
```
You are the Maintainer reviewer for Gatehouse step 1. Read .claude/agents/maintainer.md for your
method, docs/plan/step-01-skeleton.md for what was built, docs/SPEC.md sections "Overview" (Submission) and "Non-functional requirements and scoring" (Architecture and documentation), and
docs/spec-checklist.md rows S2-S6. The stack is running on http://localhost:8080 (do not restart it
unless your method says so). Do not edit files under src/, migrations/ or tests/. Write your report to
docs/reviews/step-01-maintainer.md using the severity table in docs/plan/review-protocol.md. Every
finding needs a repro. Return a 5-line summary: counts per severity and the top 3 findings, plus your 1-10 score.
```

## Exit criteria

- [ ] `docker compose down -v && docker compose up -d --build`: `/api/health` 200 in < 60 s (measured and recorded in README)
- [ ] Data persists across `docker compose restart` (T01-15); DB restart and SIGTERM behave (T01-17, T01-19)
- [ ] `npm run typecheck`, `npm run test:unit`, `npm test`, `bash scripts/verify-step01.sh` green
- [ ] Error envelope on every non-2xx path; precedence matrix (T01-30) green
- [ ] Access registry refuses a route without `config.access`; Ajv `coerceTypes:false`; parser non-throwing
- [ ] Only 8080 published, non-root, no secrets in logs
- [ ] Checklist rows ticked with test references; DECISIONS D37 to D46 and README updated
- [ ] Pushed; four gate reports in `docs/reviews/step-01-*.md`; zero open blockers/majors; minors in `docs/review-log.md`

## Risks and fallbacks

- **`node:26-alpine` tag unavailable or `docker build` slow:** pin the exact tag that exists (`docker pull node:26-alpine`); fallback `node:26-slim`. If type stripping prints an `ExperimentalWarning`, add `--disable-warning=ExperimentalWarning` to `CMD`.
- **`tx.unsafe()` refuses multiple statements:** use `tx.file(path)` or split the file on a `-- split` marker; keep one transaction.
- **`postgres` bigint type config shape differs from the plan:** read the installed README section "Custom Types", or cast `::int` in SQL for counts and keep ids as text; row T01-11 catches it.
- **Router options deprecation or a changed Fastify option name:** follow the installed Fastify version's `Server.md`; behaviour (trailing slash ignored, 404 envelope) is what the tests assert.
- **DB restart leaves the app wedged:** add a health-failure counter in `routes/health.ts` that calls `process.exit(1)` after 30 consecutive failed pings so `restart: unless-stopped` restarts the app; record it in DECISIONS.
- **Hook order bug breaks precedence:** T01-30 fails; fix by registering `installAccess` before `hooks` and moving the BAD_BODY check into `preHandler`. Do not "fix" it in individual handlers.
- **Time overrun:** ship health, envelope, parser, access registry, pagination; defer `boot-race.sh` and the logger redaction test to the gate fix-up.
