# Build plan (synthesis of research 01–05)

Read this first. Where research docs disagree, this file wins.

## Locked decisions

| Topic | Decision | Overrides |
|---|---|---|
| Runtime | `node:26-alpine` (v26.14, Temporal present), run `.ts` directly via type stripping, no build step | 03 assumed Node 24 |
| Framework | Fastify 5, ajv `coerceTypes: false`, non-throwing JSON parser (02 §7) | |
| DB driver | `postgres` (porsager) with `sql.begin` | 01/02/03 snippets use `pg`: translate them |
| Isolation | READ COMMITTED + explicit row locks + guarded UPDATEs + CHECK constraints (01) | |
| Lock order | idempotency row → event → order → ticket_types (id asc) → rest (01 §3) | |
| Passwords | `node:crypto` scrypt N=2^14 r=8 p=1 (~24 ms) | |
| Tokens | 256-bit opaque, sha256 stored, 24h, revoked on logout | |
| IDs | random opaque ids + hidden `seq` identity column for keyset pagination | |
| Cursors | HMAC-signed, bound to route/scope; unknown → 400 | |
| Webhooks | transactional outbox, SKIP LOCKED + lease, 250 ms poll + in-process wake, SSRF check inside connect lookup **and** explicit IP-literal check (03 §6) | |
| Expiry | 500 ms sweeper + lazy expiry on pay/cancel/order-create/waitlist (01, 03) | |
| `synchronous_commit` | **leave ON** (default). Ledger durability > a gain that measured zero locally | 05 recommended off |
| Process | single Node process, worker in-process, graceful SIGTERM, pool error listener, DB-connect retry, migrations under advisory lock | |
| Postgres flags | `shared_buffers=256MB jit=off max_parallel_workers_per_gather=0 max_connections=100`, pool 20 | |
| `max_per_order` | check **inside** the locked transaction (fixes race noted in 01) | 01 |

## Build order (commit + push after each step)

1. Skeleton: compose (app + db, healthcheck, no published db port), Dockerfile, migrations runner, `/api/health`, error envelope + handler, auth guard registry (`config.access` required, 02 §1). Verify `docker compose up` → health < 60 s.
2. Auth + orgs + members (incl. login throttle, last_owner lock).
3. Events + ticket types + time zones + public routes + pagination helper.
4. Orders + idempotency + pay + cancel + expiry sweeper. **Concurrency tests here** before moving on.
5. Refunds + ledger (append-only triggers) + event cancel.
6. Waitlist + `promote()`.
7. Check-in, attendees `?q=`, CSV export/import, covers.
8. Webhooks outbox + worker + SSRF guard + deliveries list.
9. Load test (autocannon, seed per 04 test-plan) → fix any p95 > 500 ms.
10. Security sweep with `security-reviewer` agent against 02 §9 checklist; docs (README, HARNESS, DECISIONS); chat logs into repo.

Addenda: when one drops, stop and run the `addendum` skill (04-harness/addendum-playbook.md).

## Harness install

Copy `04-harness/CLAUDE.md` → repo root, `04-harness/.claude/` → repo root, `HARNESS.md` / `DECISIONS.md` / `README.md` → repo root, checklist + test plan + playbook → `docs/`. Merge DECISIONS candidates from 01 §end, 02 §10, 03 §0, 05.
