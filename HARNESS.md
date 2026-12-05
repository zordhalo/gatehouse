# HARNESS

How Gatehouse was built with a coding agent in one day (Dec 5, 2026, 10:45 to 19:00 ET, solo).

## Agent setup
- Coding agent: Claude Code (Opus 5.5 (lead), Sonnet subagents), one lead session, Sonnet subagents for parallel, file-disjoint work.
- Everything Gatehouse-specific was written during the event (first commit after 10:45). Pre-built, general-purpose harness pieces are marked "pre-existing" below; this repo's harness files were written in-event.

## Where the harness lives
| File | Purpose |
| --- | --- |
| `CLAUDE.md` | Stack, layout, commands, hard rules (error envelope, precedence, tenant isolation, DB-level races, secrets). Loaded every session. |
| `docs/SPEC.md`, `docs/addenda/*` | Spec as given plus each addendum verbatim with receipt time |
| `docs/spec-checklist.md` | Traceability matrix: every testable requirement, [C]/[S] flags, test reference |
| `docs/test-plan.md` | Test strategy, helpers, concurrency and load plan |
| `docs/addendum-playbook.md` | Procedure used to absorb each addendum |
| `.claude/agents/{spec-lawyer,adversary,chaos-engineer,grader,maintainer,load-breaker,cryptographer}.md` | Seven read-only reviewer personas (see `docs/plan/review-protocol.md`). Early drafts `spec-auditor`/`security-reviewer` were folded into `spec-lawyer`/`adversary`. |
| `docs/plan/*` | Master build plan + one plan per step, each with a test matrix and a review gate |
| `docs/research/*` | Pre-build research: schema/concurrency, security, time/webhooks, harness, stack performance |
| `docs/STATUS.md` | Handoff file: current step, last green commit; lets a fresh session or another account resume |
| `docs/reviews/`, `docs/review-log.md` | Reviewer reports per gate; deferred minor findings |
| `docs/chat-logs/` | Session transcripts (`scripts/save-chat-log.sh`) |
| `tests/helpers.ts` | Black-box helpers: api client, tenants, fanOut, webhook receiver, signature check |
| `.claude/skills/addendum/SKILL.md` | Skill: runs the addendum playbook |
| `tests/` | Black-box suite (node:test) incl. `tests/conc/` and `tests/load/` |
| `DECISIONS.md` | Judgment calls where the spec was silent |

## Review gates
Every step ends with at least three reviewer subagents (Sonnet, background, read-only) with different methods: literal spec audit, live attack, race scripts, spec-only black-box tests, maintainability, load profiling, crypto review. Blockers and majors are fixed before the next commit; minors go to `docs/review-log.md`.

## Workflow loop
1. Spec to checklist (rows with ids) before any code.
2. For each section: write the failing tests (all [C] and [S] rows first), implement, run suite, tick rows with `file:line`.
3. Concurrency invariants enforced in Postgres (row locks, unique constraints, conditional updates), then proven with `tests/conc`.
4. Periodic audits: `spec-lawyer` after each section; `adversary` mid-afternoon and before freeze; `npm run load` twice.
5. Commit small, push each green step. Gate: `npm run typecheck && npm test`.

## How skills and subagents were used
<fill in during the day: one line per use, with time and outcome. Judges read the chat logs; this table is the index.>
| Time | Skill/agent | Purpose | Outcome |
| --- | --- | --- | --- |
| | | | |

## Spec changes absorbed
| Addendum | Received | Merged | Minutes | Notes |
| --- | --- | --- | --- | --- |
| | | | | |

## Guardrails that mattered
- Hard rules in CLAUDE.md prevented repeat mistakes: precedence ordering, 404-not-403, cents, pagination contract.
- "Tests before code for [C]/[S] rows": caught `<fill in real examples>`.
- No agent-built shortcut was allowed to hold state in process memory.

## Known harness limits
<honest list: what the agent got wrong, what was fixed by hand, what was not verified>
