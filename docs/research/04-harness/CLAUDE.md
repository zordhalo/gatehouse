# Gatehouse: agent rules

Multi-tenant event ticketing API. Spec: `docs/SPEC.md` (plus addenda under `docs/addenda/`). Traceability: `docs/spec-checklist.md`.
Hidden tests hit `http://localhost:8080/api/*` only. Anything the spec does not define goes in `DECISIONS.md`.

## Stack
TypeScript (ESM, strict) + Fastify + Postgres 17 via `pg` (plain SQL, no ORM). `docker compose up` runs api + db. No other setup.

## Layout
```
src/server.ts            entry: read env, run migrations, listen :8080
src/app.ts               buildApp(): plugins, error handler, routes
src/config.ts            env parsing (ORDER_HOLD_SECONDS, WEBHOOK_*), no secrets in code
src/db.ts                pg Pool, tx() helper, advisory-lock helper
src/errors.ts            AppError(status, code, msg) + the exact code table
src/auth.ts              token hashing, requireAuth, requireMember(role)
src/routes/*.ts          one file per spec section (auth, orgs, events, orders, refunds, waitlist, checkin, webhooks)
src/services/*.ts        inventory, ledger, waitlist, webhooks (outbox + worker), csv
migrations/NNN_*.sql     plain SQL, applied at boot in order, idempotent
tests/*.test.ts          black-box HTTP tests (see docs/test-plan.md)
docs/                    SPEC, checklist, test-plan, addendum-playbook, DECISIONS source
```

## Commands
- `docker compose up -d --build` start stack; `docker compose down -v` reset state
- `npm run typecheck` / `npm run lint`
- `npm test` black-box suite against :8080 (stack must be up); `npm run test:conc` concurrency only
- `npm run load` seed + autocannon p95 report
- Run `npm run typecheck && npm test` before EVERY commit. Never commit red.

## Hard rules (spec-derived; violating any costs hidden tests)
1. Error body always `{"error":{"code","message"}}`. Codes only from the spec table, spelled exactly. Unmapped 400 = `validation_error`. Never 500 on bad input: malformed JSON, wrong types, huge strings, extra fields, bad UUID-ish ids all give 4xx.
2. Check precedence: 401 > 404 > 403 > 400 > 409. Auth, then resource existence/visibility, then role, then body validation, then state. Write checks in that order in every handler.
3. Cross-tenant = 404, never 403. Non-member of an org gets 404 for everything in it. Member lacking role gets 403 `forbidden`. Orders: owner/staff of the event's org who are not the buyer get 403 on pay/cancel; everyone else 404.
4. Money is integer cents everywhere. No floats. Timestamps in responses are UTC ISO-8601 ending `Z` (`toISOString()`). Event responses carry local fields AND `starts_at`/`ends_at` UTC.
5. IDs are opaque random strings (UUIDv4 or nanoid >= 128 bit). Ticket `code` = 32 random bytes hex/base64url from `crypto.randomBytes`. Never sequential.
6. Pagination on EVERY list: `?limit` (default 50, >100 clamps to 100, <1 or non-integer = 400), `?cursor` (opaque, server-issued; forged = 400). Returns `{items, next_cursor|null}`, oldest first, stable tiebreak on id. Keyset, not OFFSET.
7. Every race is solved in the DB, never in process memory (the app may run >1 worker, restarts). Use `SELECT ... FOR UPDATE`, conditional `UPDATE ... WHERE status=... RETURNING`, unique constraints, `INSERT ... ON CONFLICT`. Inventory: lock the ticket_type row, compute remaining inside the tx.
8. Ledger is append-only (no UPDATE/DELETE, enforce with a trigger). Payment and refund entries are written in the SAME tx as the state change.
9. Never log or return secrets: passwords, hashes, tokens, webhook secrets (only at creation), full card numbers (store `card_last4` only), ticket codes in webhooks. Pino `redact` for authorization, card_number, password, secret.
10. Hash passwords with scrypt/argon2/bcrypt. Store token hashes, not raw tokens. Same 401 `unauthenticated` message for unknown email and bad password.
11. All SQL parameterised. No string-built SQL, ever. Escape `%` `_` `\` for ILIKE (`?q=`). CSV export neutralises formula injection (prefix `'` to cells starting `= + - @ \t \r`).
12. Webhooks: async via DB outbox + worker; never block the request. SSRF check on register AND at delivery (resolve DNS, reject loopback/private/link-local/metadata unless host is in `WEBHOOK_ALLOWED_HOSTS`, exact case-insensitive). No redirects. 5s timeout. 5 attempts, delay `BASE * 2^(attempt-1)`. Same `id` on every retry.
13. File uploads: sniff magic bytes (PNG/JPEG), enforce size limits while streaming (413), CSV <= 1 MiB and <= 1000 rows.
14. Rate limit: >10 failed logins per email in 60s = 429 `rate_limited`, even with right password. Counted in the DB.
15. Env only from `docker-compose.yml`. No hardcoded credentials in repo. `.env` not committed.

## Working agreements
- Spec silent? Pick the safest reasonable behaviour, append a dated entry to `DECISIONS.md` (what, why, alternative) in the same commit.
- New requirement or addendum: follow `docs/addendum-playbook.md` (checklist row first, test second, code third).
- Write the failing test first for any rule marked [C] or [S] in `docs/spec-checklist.md`.
- Small commits, message `area: what` (e.g. `orders: hold inventory under row lock`). Push often; earlier final commit scores higher. Freeze 19:00 ET.
- Do not add dependencies casually; each one must justify itself in DECISIONS.md. Prefer node stdlib (`crypto`, `dns`, `fetch`).
- Keep files < 400 lines; one route file per spec section. No dead code, no TODOs left in shipped paths.
- Subagents: use Sonnet by default. Do not run two `docker compose build`s at once.

## Done = 
checklist row ticked with the test file:line that proves it, suite green, `docker compose down -v && up` boots to `/api/health` 200 in < 60s.
