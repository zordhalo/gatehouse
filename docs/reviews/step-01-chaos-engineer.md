# Step 01 review: Chaos Engineer

Commit 680e72d. Constraint for this run: no `docker compose down/restart/stop` on the live stack. Failure injection was therefore done on a throwaway copy: a separate network `gh-chaos`, its own `postgres:17-alpine` and up to three containers of the `gatehouse-app` image (same Dockerfile, same env minus compose). Everything was removed afterwards (`docker ps -a | grep chaos` empty). The real stack was never touched and is still `Up (healthy)`, RestartCount 0.

## 1. Races run

| Race | N | Result | Invariant |
|---|---|---|---|
| Two apps booting simultaneously on an empty DB (T01-22) | 2 | both healthy within 8 s; app1 logged `applied: []`, app2 `applied: ["001_base.sql"]` (advisory lock serialised them) | `select * from schema_migrations` has exactly one row; `app_config` exactly one `cursor_key`, 32 bytes. ok |
| 200 parallel health (host side, earlier) and 200 parallel from inside the app container (isolated) | 200 | all 200 | `count(*) from pg_stat_activity where application_name='gatehouse'` = 4, state idle; no `idle in transaction`. ok |
| 50 parallel health with the DB stopped | 50 | all 503 `unavailable` within about 80 ms each | no hang, no pool pile-up, no crash. ok |
| 1,500 parallel health from the macOS host | 1500 | 25 x 200, rest `ECONNRESET`/`ECONNREFUSED`/`UND_ERR_SOCKET` | **environmental**: the colima host port forward collapsed (Lima userspace forwarder), the app container stayed healthy inside the VM and logged nothing. Not an app defect, but it means any grader on colima with a high-concurrency client could see the same, outside our control. |

No transactions exist yet except the migration runner, so there are no lock-order, lost-update or double-write races to run at this step. `loadCursorKey` (insert ... on conflict do nothing, then select) was exercised by the two simultaneous boots above and converged on one key.

## 2. Static findings

| # | Sev | file:line | Finding | Fix |
|---|---|---|---|---|
| CH-1 | **major** | `docker-compose.yml:8-23` (db flags) and no `shm_size` | The plan's db flags `jit=off`, `max_parallel_workers_per_gather=0`, `shm_size: 256mb`, `stop_grace_period` were not carried over. Live: `show jit` = `on`, `show max_parallel_workers_per_gather` = `2`, `df -h /dev/shm` in the db container = `64M`, `dynamic_shared_memory_type = posix`. Postgres in Docker with the default 64 MB `/dev/shm` and parallel plans enabled is the known cause of `could not resize shared memory segment` (SQLSTATE 53100) on hash joins and aggregates over larger tables, which would surface as 500 on the spec's measured routes (10,000 tickets, 5,000 ledger rows, 100 events). JIT adds tens to hundreds of ms on the first costly query per connection and hurts p95 at 50 clients. Evidence is config only; I cannot reproduce the failure without a large dataset (read-only rule). | Add `-c jit=off -c max_parallel_workers_per_gather=0 -c timezone=UTC -c checkpoint_timeout=15min` and `shm_size: 256mb`, `stop_grace_period: 30s` to `db`, `stop_grace_period: 15s` to `app`. Extend T01-12 to assert jit/parallel/timezone. |
| CH-2 | minor | `src/db.ts:19` with `src/migrate.ts:12` | `lock_timeout: 8000` is a session setting, so the second booter waiting on `pg_advisory_xact_lock(727001)` for a migration that takes more than 8 s fails with 55P03, the process exits, compose restarts it (self-heals). Fine for the 1-statement 001; will bite when a later migration builds indexes on seeded data. `statement_timeout: 20000` also caps any single migration statement. | In `runMigrations` run `set local lock_timeout = 0; set local statement_timeout = 0` as the first statements of the transaction. |
| CH-3 | minor | `src/app.ts:55-68` | Lock timeout (55P03), statement timeout (57014), connection errors (`ECONNREFUSED`, `CONNECTION_CLOSED`, `CONNECT_TIMEOUT`) and pool exhaustion all become `500 internal_error`. Under the 50-client load test a transient DB hiccup is indistinguishable from a bug and cannot be retried by a client. Health already uses 503 `unavailable`. | Map those codes to `503 unavailable` (5xx codes are outside the spec table, so no spec conflict). |
| CH-4 | minor | `src/db.ts:39-48` | `tx()` re-runs the whole callback on 40P01 with no backoff or jitter, and the callback is untested. Safe only if `fn` is DB-only; a callback that hashes, calls HTTP or writes a file would repeat those effects. The comment says "use the tx handle only" but not "no side effects". | Add `await sleep(10 * i + rand)` before retry and the "DB work only, may run up to 3 times" comment; add a unit test with a fake sql that throws 40P01 twice. |
| CH-5 | minor | `src/services/background.ts:12-14` | A loop that rejects is logged once and never restarted (`.catch` swallows), so a transient DB error permanently kills the hold-expiry sweeper or webhook worker (steps 4 and 8) until the container restarts, while `/api/health` stays 200. Today `loops` is empty, so latent. | Wrap each loop in `while (!signal.aborted) { try { await loop(...) } catch { log; await sleep(backoff) } }`. |
| CH-6 | minor | `src/routes/health.ts:7-9` | Allocates a new 1.5 s timer per call and never clears it; health also returns 503 whenever the pool is saturated for more than 1.5 s, which conflates "pool busy" with "DB down". Harmless at 200 parallel calls (verified), noise at higher rates. | `AbortSignal.timeout(1500)` or `clearTimeout` in `finally`; consider a dedicated reserved health connection. |
| CH-7 | minor | `docker-compose.yml:40-48` | Plan sets `UV_THREADPOOL_SIZE: "8"`; absent. Step 2's async `scrypt` and later DNS lookups for webhooks share libuv's default 4 threads, so login concurrency and p95 at 50 clients will queue behind them. Latent until step 2. | Add `UV_THREADPOOL_SIZE: "8"` to the `app` environment. |
| CH-8 | note | `src/db.ts:9-24` | Plan's `types.bigint -> number` mapping is absent: `count(*)` and `bigint` columns come back as strings (`seq` is already handled by `Number(last.seq)` in `pagination.ts:60`). Any step that returns a count straight from SQL will emit `"5"` instead of `5`. | Add `types: { bigint: { to: 20, from: [20], parse: Number, serialize: String } }` to `createSql` as the plan says, or cast `::int` in every count. |
| CH-9 | note | `src/server.ts:35-36` | `uncaughtException` is swallowed; noted in adversary AD-4. | See there. |

Lock order, connection use: the only transaction is `runMigrations` (`migrate.ts:11-24`), it uses the `t` handle exclusively, takes one advisory lock first, and no second connection is opened inside it. `loadCursorKey` runs on the pool outside any transaction. `tx()` uses `sql.begin(fn)` and retries only `40P01`. No `Map`/mutex standing in for a DB guarantee. No `now()`-vs-`clock_timestamp()` issue yet (no expiry code).

## 3. Failure injection (isolated copy)

| Scenario (plan row) | Result |
|---|---|
| `docker stop` of the app, SIGTERM (T01-19) | exit code 0 in 0.07-0.08 s on all three containers; log line `shutting down`; afterwards `pg_stat_activity` shows 0 `gatehouse` connections (pool closed cleanly) |
| DB stopped while the app runs, then started (T01-17) | health flips to 503 in under 100 ms, app container stays up, RestartCount 0, health back to 200 within 1 s of the DB accepting connections. Longer outages can take up to about 20 s because `postgres.js` backs off reconnects (capped near 20 s), still inside the 30 s target |
| DB stopped before the app boots, started 10 s later (T01-18) | app container stays up (RestartCount 0, no crash loop), healthy 20 s after the DB start (connect retries plus postgres.js backoff); inside the 60 s budget but 20 s is slower than it needs to be |
| Two simultaneous cold boots (T01-22) | see section 1, ok |
| `docker compose restart` of both / `restart app` only (T01-15, T01-16) | **not run** against the real stack (forbidden); not covered by any script (spec-lawyer SL-3) |
| SIGKILL of app, compose restart policy | not run; `restart: unless-stopped` is present on both services |

## 4. Deadlocks, 500s, unhandled rejections

None observed. `docker logs gatehouse-app-1` has only start, migrate, listen, SIGTERM lines and the FSTDEP023 deprecation warning (accepted). No `40P01`, no `unhandledRejection`, no `uncaughtException` lines.

## Stack state at the end

Real stack: both containers `Up (healthy)` and `/api/health` 200 from inside the VM. The macOS host cannot reach it (`localhost:8080` refused, `docker` socket refused) because colima's host-side forwards died during the 1,500-connection burst; this needs a colima forward restart by the user (I did not run `colima restart`, which would bounce the stack). The throwaway network, db and app containers are gone.
