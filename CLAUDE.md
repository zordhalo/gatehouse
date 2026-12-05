# Gatehouse: agent rules

Multi-tenant event ticketing API. Spec: `docs/SPEC.md` (addenda in `docs/addenda/`). Traceability:
`docs/spec-checklist.md`. **Resuming? Read `docs/STATUS.md` first.** Build plan: `docs/plan/README.md`
(one file per step). Locked decisions: `docs/research/00-build-plan.md` beats every other research doc.
Hidden tests hit `http://localhost:8080/api/*` only. Anything the spec does not define goes in `DECISIONS.md`.

## Stack
TypeScript (ESM, erasable syntax only, run directly by Node 26 type stripping, no build step) +
Fastify 5 + Postgres 17 via the `postgres` (porsager) driver, plain SQL, no ORM.
`docker compose up` runs app + db. No other setup.

## Layout
Grows per step, see `docs/plan/`. Target shape: `src/server.ts` (entry), `src/app.ts` (buildApp),
`src/config.ts` (env), `src/db.ts` (sql + migrate), `src/errors.ts` (AppError + code table),
`src/access.ts` (route access registry), `src/routes/*.ts` (one per spec section), `src/services/*.ts`
(inventory, ledger, waitlist, webhooks, csv), `src/lib/*.ts` (ids, cursor, time, ssrf), `migrations/NNNN_*.sql`,
`tests/*.test.ts` (black-box), `tests/conc/` (races), `tests/slow/` (short-hold stack), `scripts/`.

## Commands
- `npm run stack:up` (= `docker compose up -d --build`), `npm run stack:reset` (`down -v` + up),
  `npm run stack:test` (with `docker-compose.test.yml`: hold 3 s, webhook base 1 s, host.docker.internal allowed)
- `npm run typecheck`, `npm test` (fast suite vs :8080 + `src/**/*.test.ts`), `npm run test:conc`,
  `npm run test:slow` (needs `stack:test`), `npm run check` (typecheck + test), `npm run load`
- Run `npm run check` before EVERY commit. Never commit red.

## Hard rules (spec-derived; violating any costs hidden tests or security points)
1. Error body always `{"error":{"code","message"}}`. Codes only from the spec table, spelled exactly. Unmapped 400 = `validation_error`. Never 500 on bad input (malformed JSON, wrong types, huge strings, NUL bytes, extra fields, bad ids all give 4xx).
2. Precedence **401 > 404 > 403 > 400 > 409**: auth (onRequest), existence/visibility, role (preValidation), body validation, then state (handler).
3. Cross-tenant = 404, never 403. Non-member gets 404 for everything in an org. Member lacking role gets 403 `forbidden`. Orders: owner/staff of the event's org who are not the buyer get 403 on pay/cancel; everyone else 404.
4. Every route declares `config.access`; the app refuses to boot otherwise (`src/access.ts`).
5. Money integer cents. Response timestamps UTC ISO-8601 ending `Z`. Events carry local fields AND UTC `starts_at`/`ends_at`.
6. IDs opaque (128-bit CSPRNG), hidden `seq` column gives keyset order and is never returned. Ticket codes >= 128 random bits.
7. Pagination on every list: `limit` default 50, >100 clamps, <1 or non-integer = 400; `cursor` HMAC-signed and bound to route + scope, forged = 400; `{items, next_cursor|null}` oldest first.
8. SQL via `postgres`: inside `sql.begin(async tx => ...)` always use `tx`, never the outer `sql`. Never open a second connection while holding a transaction. No `sql.unsafe` except in `src/migrate.ts`. All values parameterised.
9. Every race is solved in Postgres (row locks, guarded `UPDATE ... WHERE ... RETURNING`, unique constraints, CHECKs). Never in process memory. READ COMMITTED + explicit locks.
10. Lock order: `idempotency row -> events -> orders -> ticket_types (id asc) -> tickets/waitlist/rest`.
11. DB clock only (`clock_timestamp()`) for expiry and windows, never JS `Date`.
12. `max_per_order` is checked inside the locked transaction. `CHECK (sold + held <= quantity)` backstops oversell.
13. No slow work inside a transaction: scrypt, DNS, HTTP, multipart parsing happen before `sql.begin`.
14. Ledger append-only (trigger blocks UPDATE/DELETE/TRUNCATE); written in the same tx as the state change.
15. Ajv `coerceTypes: false`. Never declare `type: integer` on querystring or params; parse them by hand.
16. Never log or return secrets: passwords, hashes, tokens, webhook secrets (only at creation), full card numbers (`card_last4` only), ticket codes in webhooks. Pino redaction on.
17. scrypt for passwords, sha256-hashed opaque tokens, same 401 message for unknown email and bad password.
18. Webhooks: transactional outbox + in-process worker; SSRF check at register AND at connect time (inside lookup, plus explicit IP-literal check); no redirects; 5 s timeout; 5 attempts, `BASE * 2^(n-1)`.
19. Uploads: magic bytes only (PNG/JPEG), size limits enforced while streaming (413). CSV export neutralises formulas.
20. `synchronous_commit` stays ON. Env only from `docker-compose.yml`; no hardcoded credentials.

## Working agreements
- Spec silent? Pick the safest reasonable behaviour and add a `DECISIONS.md` entry in the same commit.
- Addendum: follow `docs/addendum-playbook.md` (`/addendum` skill): checklist row, test, then code.
- Tests first for every `[C]` or `[S]` checklist row. Name tests `<checklist-id or T-id> description`.
- Commits: `feat(stepN): ...` / `fix(stepN): ...`. Never add a `Co-Authored-By` trailer. Push every green step. Update `docs/STATUS.md` in the same commit.
- Prefer Node stdlib; every dependency justified in DECISIONS.md. Files < 500 lines.
- Subagents run on Sonnet. Never run two `docker compose build`s at once.

## Review gates
After each step: spawn the step's reviewers (`docs/plan/review-protocol.md` template, Sonnet,
`run_in_background: true`); reports land in `docs/reviews/step-NN-<name>.md`. Fix every blocker and
major before the next commit; log minors in `docs/review-log.md`. Start the next step's tests while
reviews run.

## Done =
Checklist row ticked with the test that proves it, suite green, `docker compose down -v && up` boots
to `/api/health` 200 in < 60 s.
