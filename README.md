# Gatehouse

Multi-tenant event ticketing backend: organisations publish events and sell tickets, attendees buy, staff check people in. REST/JSON API on `:8080` under `/api`. Built solo for the Harness Hackathon (Dec 5, 2026) with Claude Code; see `HARNESS.md`.

## Run
```bash
docker compose up --build        # api + postgres 17; ready when GET http://localhost:8080/api/health -> {"status":"ok"}
docker compose down -v           # wipe state
```
Config is environment-only, defaults in `docker-compose.yml`: `ORDER_HOLD_SECONDS=600`, `WEBHOOK_RETRY_BASE_SECONDS=2`, `WEBHOOK_ALLOWED_HOSTS=` (empty), plus `DATABASE_URL` and `PORT`.

## Architecture
Node 26 (TypeScript run directly via type stripping) + Fastify 5 + Postgres 17.
```
client -> Fastify (src/app.ts)
            |- error envelope + validation (src/errors.ts)
            |- auth hook: bearer token hash lookup (src/auth.ts)
            |- routes/*  (auth, orgs, events, orders, refunds, waitlist, checkin, webhooks)
            |- services/* (inventory, ledger, waitlist, webhooks, csv)
            v
          Postgres 17 (`postgres` driver, plain SQL, migrations/*.sql)
          webhook worker (same process) <- outbox table
```
Key design points:
- **All races are resolved in Postgres.** Inventory under ticket-type row locks (ordered, deadlock free); payment, cancel and expiry are conditional updates; check-in is a single `UPDATE ... WHERE status='valid' RETURNING`; idempotency by a unique `(user, key)` row; ledger append-only (trigger) and written in the same transaction as the state change.
- **Tenant isolation**: every org-scoped query joins on membership; non-members and cross-tenant ids are indistinguishable from missing (404).
- **Error handling**: one `AppError(status, code)`; check order is 401, 404, 403, 400, 409.
- **Webhooks**: transactional outbox, worker with `SKIP LOCKED`, persisted retry schedule, SSRF-checked at registration and delivery, HMAC signatures.
- **Pagination**: opaque keyset cursors (HMAC protected), oldest first.
- **Performance**: indexes for every list route; ledger summary from an indexed aggregate; load report below.

## Project layout
`src/` (server, app, config, db, errors, access, routes/, services/, lib/), `migrations/` (SQL), `tests/` (black-box, conc/, slow/), `scripts/`, `docs/` (spec, plan, research, reviews, checklist). Grows per step; see `CLAUDE.md`.

## Tests
Black-box HTTP suite using `node:test`, run against the compose stack.
```bash
docker compose up -d --build
npm ci
npm test            # functional suite
npm run test:conc   # concurrency: oversell, double pay, double check-in, ledger balance
npm run stack:test && npm run test:slow   # expiry, waitlist, webhook retries: ORDER_HOLD_SECONDS=3 via docker-compose.test.yml
npm run load        # seeds 100 events / 10k tickets / 5k ledger entries, prints p95 per route
```
Traceability: `docs/spec-checklist.md` maps each spec rule to its test (`tests/*.test.ts`, test names start with the checklist id).

## Performance (50 concurrent clients, seeded org)
<paste table from `npm run load`: route, p50, p95, p99, result>

## Security notes
<scrypt/argon2, hashed tokens, SSRF defence, CSV formula neutralisation, magic-byte upload sniffing, redacted logs, parameterised SQL, rate limit in DB>

## Known limitations
<be honest; examples to confirm or replace>
- Webhook worker runs in the API process; horizontal scaling is safe (SKIP LOCKED) but untested beyond one instance.
- Expiry sweeper granularity is 1 s; reads are correct to the millisecond because they compare `expires_at` with `now()`.
- Mock payments only; no real PSP, no currency other than integer cents.
- Cover images are stored in Postgres (`bytea`, max 5 MiB); no CDN or resizing.
- No email delivery, no password reset, no refresh tokens.
- Ledger is not partitioned; summary is an indexed aggregate and fine to ~10^6 entries.
- <anything that failed or was cut at the freeze>

## Docs
`DECISIONS.md` (judgment calls), `HARNESS.md` (agent setup), `docs/` (spec, checklist, test plan, addenda).
