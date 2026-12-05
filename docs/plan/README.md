# Gatehouse build plan (master)

**Resuming or switching accounts? Read [../STATUS.md](../STATUS.md) first.**

This is the entry point. Every step has its own plan file; every step ends in a review gate run by
at least three reviewer agents (see [review-protocol.md](review-protocol.md)). Research that fed this
plan lives in [`../research/`](../research/); [`../research/00-build-plan.md`](../research/00-build-plan.md)
holds the locked stack decisions and wins any conflict with older research.

Clock: spec released 10:45 ET, code freeze **19:00 ET**. Speed points go to the earliest final commit,
but only if ≥ 80% of hidden tests pass, so correctness first, then pace.

## Steps

| # | Plan | Target end (ET) | Gate reviewers | Hidden-test weight |
|---|---|---|---|---|
| 0 | [step-00-harness.md](step-00-harness.md): repo harness, CLAUDE.md, agents, test runner | 11:30 | Spec Lawyer, Maintainer, Grader | docs |
| 1 | [step-01-skeleton.md](step-01-skeleton.md): compose, Dockerfile, migrations, health, errors, access registry, pagination | 12:10 | Spec Lawyer, Adversary, Chaos Engineer, Maintainer | every route |
| 2 | [step-02-auth-orgs.md](step-02-auth-orgs.md): register/login/logout/me, orgs, members, login throttle, last_owner | 12:50 | Adversary, Spec Lawyer, Chaos Engineer, Grader | high |
| 3 | [step-03-events.md](step-03-events.md): events, ticket types, time zones, publish/cancel shell, public routes | 13:30 | Spec Lawyer, Grader, Adversary | high |
| 4 | [step-04-orders.md](step-04-orders.md): orders, idempotency, pay, cancel, expiry sweeper | 14:30 | Chaos Engineer, Load Breaker, Adversary, Spec Lawyer, Grader | very high + load |
| 5 | [step-05-refunds-ledger.md](step-05-refunds-ledger.md): refunds, ledger, event cancellation | 15:10 | Chaos Engineer, Spec Lawyer, Adversary | high + load |
| 6 | [step-06-waitlist.md](step-06-waitlist.md): waitlist, promote() | 15:40 | Chaos Engineer, Spec Lawyer, Grader | medium |
| 7 | [step-07-checkin-csv-covers.md](step-07-checkin-csv-covers.md): check-in, attendees, CSV import/export, covers | 16:20 | Adversary, Spec Lawyer, Grader | medium |
| 8 | [step-08-webhooks.md](step-08-webhooks.md): outbox, worker, SSRF guard, signing, deliveries | 17:00 | Adversary, Chaos Engineer, Spec Lawyer | medium + security |
| 9 | [step-09-load.md](step-09-load.md): seed, autocannon, p95 fixes, invariant audit | 17:40 | Load Breaker, Chaos Engineer, Maintainer | load (15 pts) |
| 10 | [step-10-hardening-docs.md](step-10-hardening-docs.md): full security sweep, README/HARNESS/DECISIONS, chat logs, final freeze | 18:30 | all seven | security + docs |
| 11 | [step-11-post-quantum.md](step-11-post-quantum.md): post-quantum upgrade (**after** the scored build is frozen and green) | after 18:30 | Adversary, Cryptographer, Spec Lawyer | bonus only |
| A | [addenda.md](addenda.md): how to absorb each spec addendum when it drops | on release | Spec Lawyer, Grader, + domain reviewer | scored |

Buffer: 30 min between step 10 and freeze for addenda overrun. If behind schedule at 16:00, apply the
cut list below.

## How a step runs

1. **Read** the step plan, the spec sections it names, and the research sections it names.
2. **Tests first:** write the step's test files from its test matrix; run them, watch them fail.
3. **Implement** in the order the step plan lists.
4. **Green:** `npm test` (all steps so far, not just this one) passes against a fresh `docker compose down -v && up`.
5. **Commit + push** (`feat(stepN): …`). Tick rows in `docs/spec-checklist.md` only for behaviour a test proves.
6. **Review gate:** launch the step's reviewers in parallel, in the background ([review-protocol.md](review-protocol.md)).
7. **Pipeline:** start the next step's tests while reviews run. When reviews land, fix every
   `blocker` and `major` before the next commit, log `minor` ones in `docs/review-log.md`.
8. **Docs:** update `DECISIONS.md` for every silent-spec call, and the step's section in `README.md`.

Gate exit = all tests green, zero open blockers/majors, docs updated, pushed.

## Test-suite standard (applies to every step)

- Black-box HTTP tests with `node:test` against the running compose stack on `:8080` (`tests/`).
- Pure-logic unit tests next to the code they cover (`src/**/*.test.ts`): time zone converter, SSRF
  classifier, CSV parser/escaper, cursor codec, idempotency canonicaliser.
- Every row of the step's test matrix is a test. Then add **edge cases beyond the spec**: boundary
  values (0, 1, max, max+1), wrong types, missing fields, unicode, very long strings, cross-tenant
  ids, other user's ids, expired tokens, logged-out tokens, concurrent duplicates.
- Concurrency tests fire N parallel requests with `Promise.all` and assert invariants, not timing.
- Test compose override `docker-compose.test.yml`: `ORDER_HOLD_SECONDS=3`,
  `WEBHOOK_RETRY_BASE_SECONDS=1`, `WEBHOOK_ALLOWED_HOSTS=host.docker.internal`, `extra_hosts`.
- Target by freeze: every checklist row covered, plus ≥ 1 extra edge test per route.

## Cut list (only if behind at 16:00, in this order)

1. Step 11 (post-quantum) waits for after freeze or is dropped.
2. Reduce step 9 to one load run + fixes.
3. Covers (step 7) ship magic-byte + size checks only, no extra edge tests.
4. Never cut: concurrency tests, tenant isolation, error envelope, ledger invariants, docs files.

## Files this plan produces

`docker-compose.yml`, `docker-compose.test.yml`, `Dockerfile`, `src/`, `migrations/`, `tests/`,
`scripts/` (seed, load, invariants), `CLAUDE.md`, `.claude/agents/*`, `.claude/skills/*`,
`README.md`, `HARNESS.md`, `DECISIONS.md`, `docs/spec-checklist.md`, `docs/review-log.md`,
`docs/chat-logs/`.
