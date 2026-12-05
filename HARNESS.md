# HARNESS

How Gatehouse was built with a coding agent in one day (Dec 5, 2026, from 10:45 ET, solo). This file lists every harness file, the loop the agents followed, what each review gate found, and what the harness got wrong. The chat logs are in `docs/chat-logs/`.

## Agent setup

- Tool: Claude Code, one lead session plus background subagents.
- Models, as recorded in the session transcripts: the lead session ran on `claude-opus-5-5`. Subagents ran on `claude-sonnet-5-5` (reviewers, researchers, test writers, builders of file-disjoint pieces), with a few short chores on `claude-haiku-5-5`. Reviewer agent files pin `model: sonnet`.
- Roles: the lead plans, builds the critical path (schema, locking, error handling) and triages findings. Subagents never share state in memory: they message the lead or a named teammate and write only the files they were given. Reviewers are read-only except for their report.
- Heavy commands (`npm`, `npx`, `node --test`) are run one at a time through a local wrapper at `~/.claude/gate/gated.mjs`, so several parallel agents cannot overload the machine. The wrapper lives outside this repo. At most one `docker compose build` runs at a time.
- Provenance: nothing in this repo predates the event. The first commit is the spec, at 10:50 ET (`be34799`). Research and plan documents were generated during the event by Claude Code subagents from the released spec (commits `bc23d50` 11:03 and `fa62627` to `239660b` 11:09 to 11:33). `CLAUDE.md` and the seven reviewer agents landed at 11:33 and 11:37. The author's user-level Claude Code configuration (settings, plugins, hooks such as the gate wrapper) existed before the event and is not part of this repo.

## Where the harness lives

| File | Purpose |
| --- | --- |
| `CLAUDE.md` | Stack, layout, commands, 20 hard rules (error envelope, precedence, tenant isolation, DB-level races, lock order, secrets), working agreements. Loaded every session. |
| `.claude/settings.json` | Tool permissions for the project and an empty commit/PR attribution (no co-author trailer). |
| `.claude/agents/spec-lawyer.md` | Reviewer: reads the spec like a contract, maps each rule to code, test and verdict. |
| `.claude/agents/adversary.md` | Reviewer: red-team probing of the live stack (IDOR, privilege, injection, SSRF, secrets, malformed input). |
| `.claude/agents/chaos-engineer.md` | Reviewer: lock order, race scripts, restart and failure injection, invariant queries. |
| `.claude/agents/grader.md` | Reviewer: writes black-box tests from the spec alone, before reading the code. |
| `.claude/agents/maintainer.md` | Reviewer: structure, duplication, file size, comments on locking, doc drift, "would a judge like this". |
| `.claude/agents/load-breaker.md` | Reviewer: `EXPLAIN ANALYZE` on hot queries, p95 at 50 connections. |
| `.claude/agents/cryptographer.md` | Reviewer: randomness, key handling, constant-time comparison, HMAC construction. |
| `.claude/skills/addendum/SKILL.md` | Skill that runs the addendum playbook. |
| `docs/SPEC.md`, `docs/addenda/*` | The spec as given, and each addendum verbatim with its receipt time. |
| `docs/spec-checklist.md` | Traceability matrix: every testable rule with `[C]` (concurrency) and `[S]` (security) flags and the tests that prove it. Addenda append `ADD-n` sections, rows are never renumbered. |
| `docs/test-plan.md` | Test strategy, helper design, concurrency and load plan. |
| `docs/addendum-playbook.md` | The procedure used to absorb a spec addendum. |
| `docs/plan/README.md`, `docs/plan/step-*.md` | Master build plan and one plan per step, each with a test matrix (ids like `T04-12`) and its review gate. |
| `docs/plan/review-protocol.md` | The seven reviewer personas, severity scale, spawn prompt template. |
| `README.md` | Run, architecture, tests, performance, security notes, known limitations. |
| `docs/plan/addenda.md`, `docs/plan/step-A1-teams.md`, `docs/plan/step-B1-promo-fees-seats-transfers.md` | How addenda are absorbed, and the plan for Addendum A. |
| `docs/research/*` | Pre-build research notes (schema and concurrency, security, time zones and webhooks, harness skeletons, stack performance), the locked-decisions file `00-build-plan.md`, and `addendum-01/` research for Addendum A. |
| `docs/STATUS.md` | Handoff file: current step, last green commit, resume prompt. Lets a fresh session or another account continue. |
| `docs/reviews/*` | One report per reviewer per gate, plus the Grader's kept test suites (`step-*-grader.test.ts`). |
| `docs/review-log.md` | Every finding that was not fixed on the spot, with its status. |
| `docs/chat-logs/` | Session transcripts, saved with `scripts/save-chat-log.sh` and scrubbed before commit. |
| `tests/helpers.ts`, `tests/webhook-receiver.ts`, `tests/*-helpers.ts` | Black-box helpers: API client with timeout and no redirects, strict `expectError`, tenant setup, `fanOut`, histograms, webhook receiver and signature check. |
| `tests/*.test.ts`, `tests/conc/`, `tests/slow/` | Black-box suite, race tests, short-hold tests. `tests/harness.test.ts` checks the harness itself (tooling, agent files, checklist ids, doc links, secret scan). |
| `src/**/*.test.ts` | Unit tests for pure logic. |
| `scripts/check-invariants.sql` | Data invariants as queries that return no rows when healthy. |
| `scripts/seed.ts`, `scripts/load.ts`, `scripts/storm.ts` | Load dataset, load generator, mixed concurrent storm. |
| `scripts/scan-secrets.sh`, `scripts/save-chat-log.sh` | Secret scan; chat-log export with a scan. |
| `docker-compose.yml`, `docker-compose.test.yml`, `Dockerfile` | The runtime, and the override for short holds and fast webhook retries. |
| `DECISIONS.md` | Judgment calls where the spec was silent. |

## Review gates

Every step ends with several reviewer subagents (Sonnet, background, read-only), each with a different method: literal spec audit, live attack, race scripts, spec-only black-box tests, maintainability, load profiling, crypto review. Blockers and majors are fixed before the next commit. Minors go to `docs/review-log.md` as fixed, accepted with a reason, or open.

Severity: blocker (fails a spec rule outright), major (will fail hidden tests or is a real defect), minor, note. Reviewers also map findings to the judges' critical/high/medium/low scale.

| Gate | Reviewers | Blockers | Majors | Minors | Reports |
| --- | --- | --- | --- | --- | --- |
| Step 0 harness | spec-lawyer, maintainer, grader | 0 | 7 | 2 | `step-00-*` |
| Step 1 skeleton | spec-lawyer, adversary, chaos-engineer, maintainer | 1 | 5 | 0 | `step-01-*` |
| Step 2 auth, orgs | adversary, chaos-engineer, grader, spec-lawyer | 0 | 0 | 3 | `step-02-*` |
| Step 3 events | adversary, grader, spec-lawyer | 0 | 0 | 3 | `step-03-*` |
| Step 4 orders | adversary, chaos-engineer, grader, load-breaker, spec-lawyer | 0 | 4 | 2 | `step-04-*` |
| Steps 5 to 7 (one combined gate) | adversary, chaos-engineer, grader, spec-lawyer | 1 | 1 | 3 | `step-05-07-*` |
| Step 8 webhooks | gate pending, to run together with the Addendum A gate | | | | |
| Step 9 load | not run yet | | | | |
| Step 10 sweep, docs | all seven reviewers, planned | | | | |

The counts are the rows in `docs/review-log.md`, after merging findings that several reviewers reported. The reports hold the full lists, including notes and the minors that were fixed immediately, so they are larger than this table. Every blocker was fixed. Majors were fixed except two that were deliberately deferred or cut (the `app.ts` split and the step 1 verify script, listed under Known harness limits). The README and DECISIONS drift majors were closed in the step 10 docs pass. Gates for steps 2 and 3 found no blocker or major.

## Workflow loop

1. Spec to checklist: rows with ids, flagged `[C]` and `[S]`, before any code.
2. A plan per step with a test matrix. For each section: write the failing tests first (all `[C]` and `[S]` rows), implement, run the suite, tick the rows with `file:line`.
3. Concurrency invariants are enforced in Postgres (row locks, unique constraints, conditional updates) and then proven with `tests/conc`, the storm script and the invariant queries.
4. Review gate after each step; findings triaged by precedence (spec lawyer on behaviour, adversary on security, chaos engineer on concurrency).
5. Commit small, push each green step, update `docs/STATUS.md` in the same commit. Gate: `npm run typecheck && npm test`.
6. Every judgment call goes into `DECISIONS.md` in the same commit as the code.

## How skills and subagents were used

| When (ET) | Skill or agent | Purpose | Outcome |
| --- | --- | --- | --- |
| 10:45 to 11:33 | Research and planning subagents | Read the spec, write research notes, the master plan, per-step plans with test matrices, the review protocol and the seven reviewer definitions. | `docs/research/`, `docs/plan/`, `.claude/agents/`, locked decisions in `docs/research/00-build-plan.md`. |
| 11:37 to 11:40 | spec-lawyer, maintainer, grader on step 0 | Review the harness before any behaviour exists. | 7 majors: README placeholders, draft-looking DECISIONS, private chat-log glob, weak secret scan, unrecorded manual rows, helper client with no timeout that followed redirects, loose `expectError`. Six fixed in `6819273`; the README placeholders were closed in the step 10 docs pass. |
| 11:47 to 12:00 | spec-lawyer, adversary, chaos-engineer, maintainer on step 1 | Review the skeleton. | 1 blocker and 5 majors. The blocker (framework errors outside the envelope), the precedence major and the Postgres tuning flags were fixed in `10f2cf0` (see Guardrails). The verify script was cut, the `app.ts` split was deferred as cosmetic, and the README and DECISIONS drift went to the step 10 docs pass. |
| 12:06 to 12:18 | adversary, chaos-engineer, grader, spec-lawyer on step 2; adversary, grader, spec-lawyer on step 3 | Review auth, orgs, events. | No blocker or major. 14 races run with no invariant failure. 32 and 33 spec-only tests passed. Minors fixed in `ff48305` and the step 4 commit. |
| 12:17 to 12:50 | adversary, chaos-engineer, grader, load-breaker, spec-lawyer on step 4 | Review orders and holds. | 4 majors, fixed in `1376286`. The Grader's 33 tests were kept (`ce837dc`). |
| 12:29 to 13:18 | adversary, chaos-engineer, grader, spec-lawyer on steps 5 to 7 | One combined gate for refunds, ledger, waitlist, check-in, CSV, covers. | 1 blocker and 1 major, fixed in `721eb25`. 48 spec-only tests passed, 4 storms, ledger recompute clean. |
| 12:59 to 13:10 | `addendum` skill, four research subagents | Absorb Addendum A: raw text committed alone at 12:59, then data-model, access-impact, spec-lawyer and leads/ledger/webhooks notes and a step plan. | `docs/addenda/01-teams.md`, `docs/research/addendum-01/01` to `04`, `docs/plan/step-A1-teams.md` (`2460345`). |
| after 13:10 | Builder and test-writer subagents for Addendum A | Implement teams in file-disjoint pieces while two test writers cover team CRUD and event visibility. | In progress. |
| after 13:26 | docs writer subagent | README, this file, checklist rows for steps 1 to 8 and the `ADD-1` section. | Written after 13:26, committed with the docs pass. |

Times are commit times where a gate has none of its own. Gate reports carry the details.

## Spec changes absorbed

| Addendum | Received | Merged | Minutes | Notes |
| --- | --- | --- | --- | --- |
| A: Teams (nested teams, team-scoped event access, leads) | 12:59 ET (raw text committed alone as `c754d87`) | Merged ~14:15 ET (see git log `feat(addendum-01)`) | ~76 min | Built in parallel lanes: builder (schema, scope, visibility, leads, webhook fan-out), B1 (team routes), T1/T2 (test suites, 145 tests), D1 (docs); 703-test suite green on a fresh boot. Gap analysis and plan at 13:10 (`2460345`). Adds routes, `team_id` on events, three error codes (`team_too_deep`, `team_cycle`, `team_not_empty`) and changes the access rule on every event-scoped route, refunds, the ledger and webhooks. 46 rules classified into checklist section `ADD-1`. Changed base rules are listed in `docs/research/addendum-01/03-spec-lawyer.md` section 2. |
| B: Promo codes, fees and tax, reserved seats, transfers | 14:00 ET (raw text committed alone as `c378bdb`) | Merged ~14:40 ET (`4d23794`, `8ff1f00`) | ~40 min | Four research agents (pricing, promo, seats, transfers + spec lawyer) then parallel lanes: builder (migration 010, pricing, core wiring), three module agents (`src/promo`, `src/seats`, `src/tickets`), two test writers (128 tests). Full suite 866 pass + 41 test-stack tests; fresh boot 3 s. |

## After the freeze: post-quantum branch

Step 11 of the plan ([docs/plan/step-11-post-quantum.md](docs/plan/step-11-post-quantum.md)) ran after the scored build
was finished, with the same harness: an API probe on the runtime image first, a test-writer subagent and a docs
subagent in parallel with the build, flags-off and flags-on regression runs, and a three-persona review gate
(cryptographer, adversary, spec lawyer) whose six majors were all fixed before the push. The work lives only on the
[`pq-upgrade`](https://github.com/zordhalo/gatehouse/tree/pq-upgrade) branch and is not merged into `main`; the
README's "Post-quantum upgrade" section summarises it.

## Guardrails that mattered

Each of these was caught by a rule in `CLAUDE.md`, a test written first, or a reviewer, and not by luck:

- Error envelope rule (hard rule 1): the step 1 spec-lawyer found that router and socket errors (bad percent-encoding, 431, malformed HTTP) bypassed the envelope and leaked Fastify's shape. Fixed with `frameworkErrors` and `clientErrorHandler`, and the tests now assert the envelope instead of a status range.
- Precedence rule (hard rule 2): org membership was checked after body parsing, so a 400 or 413 beat a 404 or 403. Moved to `onRequest`.
- "No race in process memory" and the lock-order rule: test `T05-47` found a deadlock between a pay and an event cancel, caused by `FOR UPDATE` on the event row conflicting with the foreign-key lock of an insert. Fixed with `FOR NO KEY UPDATE` (D68), and the chaos engineer found no deadlock afterwards.
- Chaos engineer, step 4: one overdue order that could not be released wedged the sweeper forever. Replaced by a set-based, `SKIP LOCKED` batch with a clamped counter (D76).
- Tests before code for `[C]` and `[S]` rows: the step 0 grader showed that the shared API helper followed redirects and that `expectError` accepted extra keys, so a leaked `stack` field or a `301` would have passed every later test. Both were fixed before step 1.
- Never a 500 on bad input (hard rule 1): the steps 5 to 7 adversary found four malformed multipart bodies that returned 500 on import and cover upload. Now 400, or 413 for size.
- Spec-only black-box tests (Grader): 32 tests at step 2, 33 at step 3, 33 at step 4 and 48 at steps 5 to 7, written from the spec alone, all passed, so the suite was not just mirroring the author's assumptions.
- Webhook delete versus emit: test `T08-42` found that deleting a webhook while a business transaction emitted to it could fail the API request with a foreign-key error. Subscribers are now read `FOR KEY SHARE` in the outbox statement (D81-pre).
- Secret hygiene: the secret scan was widened after the step 0 maintainer showed it missed `PASSWORD: "..."` style lines, and the chat-log script was restricted so it cannot copy the private planning session.
- No agent-built shortcut holds state in process memory: login throttle, cursor key, idempotency, outbox and rate-limit counters are all in Postgres.

## Known harness limits

- Review coverage is uneven. Steps 5, 6 and 7 got one combined gate after step 7, not three separate ones. The step 8 gate and the load step (9) had not run when this was written, and the step 10 sweep by all seven reviewers is still ahead.
- The step 0 grader had no running stack: its trial tests were syntax-checked, never run.
- Some reviewers ran against the live stack while the builder rebuilt it. One step 2 first run failed for that reason (503, then socket reset) and passed on rerun.
- Deferred or cut for time: the `app.ts` split that the step 1 maintainer asked for (parser, error handler and logger options still live in `src/app.ts`), `scripts/verify-step01.sh` (boot, restart and SIGTERM rows were checked by hand at 12:10), the login timing-statistics test (checklist A9 is untested), the restart-during-event-cancel test (T05-51) and webhook delivery surviving an app restart (T08-55 and T08-56). Rules verified only by hand are left unticked in `docs/spec-checklist.md`.
- Webhook delivery tests need the test stack and are skipped on the default stack. Run them as described in the README.
- `DECISIONS.md` entries are written before or while a step is built and were reconciled against the code at step 10. Where an early entry and the code disagree, the code and its tests are authoritative.
- Research notes contradicted each other in places (for example scrypt cost: one note said 2^15, the locked decision says 2^14). The locked-decisions file `docs/research/00-build-plan.md` was the tie-breaker.
- Test counts are in `docs/STATUS.md`. A green suite on the default stack does not include the webhook delivery and slow tests, which run on the test stack.
- Performance numbers (step 9) and Addendum A (teams) were not finished when this file was last edited. See the README sections for their current state.
