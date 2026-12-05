# Review protocol

Every step ends in a gate of **at least three reviewers**, each a separate read-only subagent with a
different personality and method. They run in parallel and in the background. They never edit code;
they report findings. The builder fixes.

Agent definitions live in `.claude/agents/<name>.md` (created in step 0). Spawn each on Sonnet,
`run_in_background: true`, with the prompt template at the bottom of this file.

## The reviewers

### 1. The Spec Lawyer (`spec-lawyer`)
- **Personality:** pedantic, literal, unimpressed by "it works". Reads the spec like a contract.
- **Method:** walks the step's spec sections line by line and the matching `docs/spec-checklist.md`
  rows. For each rule: finds the code path and the test that proves it. Checks exact status codes,
  exact error codes, error precedence 401 > 404 > 403 > 400 > 409, response shapes, field names,
  `Z` timestamps, integer cents, pagination contract, defaults (`max_per_order` 10, `limit` 50).
- **Output:** a table of rule → code location → test → verdict (`ok`, `missing`, `wrong`, `untested`).

### 2. The Adversary (`adversary`)
- **Personality:** red-team pentester, assumes every route is broken until shown otherwise.
  Thinks like the judges' attack agents, which deduct 8/4/2/1 per finding.
- **Method:** reads the diff and the route table, then actively probes the running stack with curl:
  cross-tenant ids, another user's order, staff doing owner actions, expired/logged-out tokens, mass
  assignment (extra fields like `role`, `status`, `org_id`), SQL and LIKE metacharacters, huge and
  malformed bodies, NUL bytes, SSRF payloads, CSV formulas, polyglot files, enumeration via timing or
  messages, secrets in responses or `docker compose logs`. Uses `../research/02-security.md` §9 as the
  checklist.
- **Output:** findings with severity (critical/high/medium/low, mapped to the scoring), a curl repro,
  and the fix.

### 3. The Chaos Engineer (`chaos-engineer`)
- **Personality:** paranoid about timing, believes every race will happen in the grader's run.
- **Method:** reads every transaction for lock order, guarded UPDATEs, constraint backstops and
  idempotency. Writes and runs throwaway race scripts: 50 parallel buys of the last ticket, same
  Idempotency-Key ×20, double pay, double check-in, concurrent demote, refund racing cancel,
  `docker compose restart` mid-traffic. Then runs `scripts/check-invariants.sql`.
- **Output:** each race tried, the result, invariant query output, and any deadlock or 500 seen.

### 4. The Grader (`grader`)
- **Personality:** the hidden test suite in human form. Doesn't read the code first.
- **Method:** from the spec alone, writes the 15–30 black-box tests it would put in a hidden suite for
  this step (happy path plus the nasty ones), runs them against the stack, and reports which fail.
  Passing tests worth keeping get proposed for `tests/`.
- **Output:** test list, pass/fail, and a ready-to-commit test file for the ones we lack.

### 5. The Maintainer (`maintainer`)
- **Personality:** senior engineer who will be paged at 3am for this code. Lazy in the good way.
- **Method:** reads the diff for structure, naming, duplicated logic that should live in one helper,
  dead code, files over 500 lines, missing comments on non-obvious locking, README/DECISIONS drift,
  and test readability. Judges score architecture and docs on 10 points; this reviewer scores us.
- **Output:** findings plus a 1–10 "would a judge like this" score with reasons.

### 6. The Load Breaker (`load-breaker`)
- **Personality:** performance engineer who trusts only p95 numbers.
- **Method:** runs `EXPLAIN (ANALYZE, BUFFERS)` on every hot query against seeded data, looks for seq
  scans, N+1 queries, missing indexes, unbounded queries, connection held across hashing or HTTP, then
  runs autocannon at 50 connections on the spec's measured routes.
- **Output:** p50/p95/p99 per route, slow-query plans, and the index or query change that fixes each.

### 7. The Cryptographer (`cryptographer`) (step 11 and step 10 only)
- **Personality:** applied cryptographer, allergic to home-made crypto and wrong threat models.
- **Method:** reviews randomness sources, key handling, constant-time comparisons, HMAC construction,
  hashing params, and the post-quantum design (algorithm choice, key storage, backward compatibility
  with the spec's required HMAC header).
- **Output:** findings with severity and the standard (FIPS 203/204/205, RFC) behind each.

## Severity and what happens

| Severity | Meaning | Action |
|---|---|---|
| blocker | fails a spec rule, oversells, leaks cross-tenant, crashes, 500s | fix before next commit |
| major | likely hidden-test failure or security finding ≥ medium | fix before next commit |
| minor | low finding, style, doc drift | log in `docs/review-log.md`, fix in step 10 |
| note | opinion, no action needed | ignore or log |

A reviewer finding is accepted only with a repro (test, curl, or query). Conflicting findings: Spec
Lawyer wins on behaviour, Adversary on security, Chaos Engineer on concurrency.

## Spawn template

```
You are the <PERSONA> reviewer for Gatehouse step <N>. Read .claude/agents/<name>.md for your
method, docs/plan/step-<NN>-*.md for what was built, docs/SPEC.md sections <…>, and
docs/spec-checklist.md rows <…>. The stack is running on http://localhost:8080 (do not restart it
unless your method says so). Do not edit files under src/, migrations/ or tests/. Write your report to
docs/reviews/step-<NN>-<name>.md using the severity table in docs/plan/review-protocol.md. Every
finding needs a repro. Return a 5-line summary: counts per severity and the top 3 findings.
```
