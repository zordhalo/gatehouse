# Step 10: Hardening sweep, documentation, chat logs, freeze and submission

← [master](README.md) · [review protocol](review-protocol.md) · prev: [step 09](step-09-load.md) · next: [step 11 (post-quantum, after freeze)](step-11-post-quantum.md)

## Goal

Close the scored build: a full security sweep by **all seven reviewers**, every blocker and major fixed, the three required documents finished (README, HARNESS.md, DECISIONS.md), the Claude Code chat logs copied into the repo with secrets and private context scrubbed, and a freeze checklist run from a **fresh public clone** (`docker compose up`, health under 60 s, full suite green) before 19:00 ET. The submission email is prepared as text for Lucas to send by hand; no agent sends it.

## Time box

- 18:00 to 18:12 reviewer wave 1 (parallel) + docs drafted by file-disjoint subagents.
- 18:12 to 18:22 wave 2 (Load Breaker, then Chaos Engineer: they touch the running stack, so sequential).
- 18:22 to 18:30 triage and fixes, final code+docs commit **A**, feature freeze.
- 18:30 to 18:35 chat logs exported, scrubbed, committed as **B** (the final commit), pushed.
- 18:35 to 18:45 fresh-clone verification on B; email text finalised; Lucas sends by 18:45. Hard stop 18:55. The buffer to 19:00 belongs to addenda overrun, not to polish. Speed points go to the earliest final commit, so after B nothing is committed unless verification fails.

## Spec sections

- "Submission" (public repo, email before 7:00 PM with name in subject, `docker compose up` from root, README, HARNESS.md, DECISIONS.md) and the "Rules" block (harness files allowed and must be included, first commit after 10:45, silent spec decisions go in DECISIONS.md).
- "Runtime contract" (health within 60 s, persistence across restart, error format), "Non-functional requirements" (no secrets in logs or responses, no hardcoded credentials, 4xx never 500).
- "Scoring": Security 25 (critical 8, high 4, medium 2, low 1 per distinct finding), Architecture and documentation 10, Hidden tests 40 (the sweep must not break behaviour), Speed 10.

## Research to read

- [02-security.md](../research/02-security.md) §8 (attack checklist, 8.1 to 8.6) and §8.7 (pre-freeze verification, 8 items), §8.8 (DECISIONS entries it creates), §7 (secrets hygiene). The review protocol's "§9" means this §8.
- [04-harness/](../research/04-harness/): `HARNESS.md`, `README.md`, `DECISIONS.md` skeletons, `CLAUDE.md`, `.claude/agents/security-reviewer.md`, `spec-checklist.md`.
- [00-build-plan.md](../research/00-build-plan.md) "Harness install" and the DECISIONS merge sources (01 candidates at its end, 02 §8.8, 03 §0, 05).
- [review-protocol.md](review-protocol.md) all seven personas and the severity table.
- Every `docs/reviews/step-*` report and `docs/review-log.md` (open minors are fixed or accepted here).

## Prerequisites

- Steps 1 to 9 pushed and gated; `npm run typecheck && npm test && npm run test:conc && npm run test:slow` green on a fresh stack; `docs/load-report.md` final.
- All seven agent files exist in `.claude/agents/` (step 0): `spec-lawyer`, `adversary`, `chaos-engineer`, `grader`, `maintainer`, `load-breaker`, `cryptographer`.
- Any addendum that dropped is absorbed (see [addenda.md](addenda.md)); this step never starts with an addendum half done.
- GitHub repo exists and is **public**; `gh auth status` works; the owner login is known (below as `<owner>`).
- Local-only file `~/.gatehouse-deny.txt`: one term per line of private context that must never appear in the public repo (company and client names, family and personal finance terms, private addresses, phone numbers, account names, internal tool names). **Keep it outside the repo**: writing the terms into a public repo defeats the purpose.

## Files to create or change

```
README.md                          architecture, run, tests, performance, security notes, known limitations (finish)
HARNESS.md                         agent setup, EVERY harness file, subagent/skill log, addenda log, guardrails, limits (finish)
DECISIONS.md                       consolidated, deduplicated, reconciled with locked decisions and with the code (finish)
docs/review-log.md                 every minor: fixed, accepted (with reason), or deferred
docs/reviews/step-10-*.md          the seven final-sweep reports
docs/spec-checklist.md             every row ticked with a test ref, or open with a DECISIONS note
docs/chat-logs/INDEX.md            session table: id, start/end ET, duration, models, turns, tool calls, title
docs/chat-logs/NN-<date>-<slug>.md scrubbed, readable transcripts (one file per session)
docs/submission-email.txt          the email text (also copied to ~/Desktop/gatehouse-submission-email.txt)
scripts/export-chat-logs.ts        jsonl transcripts -> scrubbed markdown (written in-event, general purpose)
scripts/scrub-check.sh             secrets + deny-list + system-reminder scan over docs/chat-logs and the repo
scripts/harness-check.sh           every tracked harness file is named in HARNESS.md
scripts/freeze-check.sh            fresh clone, boot timing, suites, hygiene greps, git-time checks
tests/security.test.ts             consolidated sweep generated from the route and access registry (extend, not rewrite)
```

## Instructions

### A. Security sweep with all seven reviewers (18:00 to 18:22)

1. **Builder first (3 min, before spawning): run the 02 §8.7 pre-freeze verification yourself.** It is the cheapest source of criticals.
   1. Boot with a route missing `config.access`: the app refuses to start.
   2. Run the precedence matrix (02 §1.5) with curl across two tenants.
   3. SSRF unit list (02 §3.5) then a real delivery to an allowed host and to a blocked host.
   4. `docker compose logs app | grep -Ei "bearer|whsec_|4242|password|authorization"` is empty.
   5. `git grep -n "select \*" src` and fix any that feed a response (users, webhooks).
   6. 50 parallel wrong logins for one email: exactly 10 x 401, the rest 429.
   7. `docker compose ps`: only 8080 published; `docker compose exec app id -u` is not 0.
   8. `npm audit --omit=dev`.
2. **Wave 1, parallel, read-only or curl-only, no restarts, no load:** Spec Lawyer, Adversary, Grader, Cryptographer. Spawn each on Sonnet with `run_in_background: true` using the filled prompt below. Concurrently two file-disjoint Sonnet subagents draft docs: one writes README + HARNESS drafts, one writes `scripts/export-chat-logs.ts` + `scrub-check.sh` + `harness-check.sh` (neither touches `src/`).
3. **Wave 2, sequential:** Load Breaker (reruns `npm run load` on a fresh seed, may re-seed) then Chaos Engineer (may restart and kill containers, reruns the storm and invariants). Never both at once: chaos restarts would corrupt the load numbers. Maintainer runs after the doc drafts land (about 18:15) so it scores real docs.
4. **Triage at 18:22:** merge duplicates; apply precedence (Spec Lawyer on behaviour, Adversary on security, Chaos Engineer on concurrency). Fix every blocker and major, each with a regression test in the relevant test file (or `tests/security.test.ts`). Minors go to `docs/review-log.md` as fixed or accepted-with-reason; do not let a minor delay the freeze. After fixes: `npm run typecheck && npm test && npm run test:conc`, then one targeted re-check by the reviewer who filed the finding only if it was critical or high.
5. **Mapping to the score:** a distinct vulnerability deducts once; fix the root cause (shared guard, shared serializer) not each route. If two findings share a cause, fix once and note it.

### B. Documentation completion (drafted 18:00 to 18:15, finalised by 18:28)

6. **README.md** follows `research/04-harness/README.md`. Required, in order: one-paragraph description; **Run** (`docker compose up --build`, health URL, `down -v`, env vars table with defaults); **Architecture** (diagram, request path, module layout, the five design points: races in Postgres, tenant isolation guard, error precedence, outbox + worker, keyset cursors); **Project layout** (paste `tree -L 3 -I node_modules`); **Tests** (`npm test`, `test:conc`, `test:slow` with `docker-compose.test.yml`, `npm run seed|load|storm|invariants`, how test names map to checklist ids); **Performance** (the table from `docs/load-report.md`, dataset, hardware, date); **Security notes** (scrypt N=2^14 and why, hashed tokens, SSRF defence, CSV neutralisation, magic-byte uploads, redacted logs, DB-backed login limiter, append-only ledger trigger); **Known limitations** (below); **Docs** index. Honesty rule: every limitation is verified true against code or a test before it stays, and every claim of a feature has a test name next to it. Candidate limitations (keep only the true ones): single app process and in-process worker (boot recovery assumes one instance); no global rate limiting, only login (02 §8.6); emails unverified so `/me/tickets` reflects `holder_email` claims (spec-mandated); webhook secrets stored plaintext (HMAC needs them); no webhook ordering guarantee across retries; unresolvable webhook hostnames accepted at register; no per-org webhook cap; mock payments only; covers stored in Postgres; expiry sweeper granularity 250 ms (reads exact via `now()`); ledger unpartitioned; scrypt cost below OWASP's top tier by design (24 ms budget); numbers measured on one laptop VM; Node 26 type stripping means no TS enums or parameter properties; post-quantum work lives on a separate branch and is not part of the scored build. Acceptance: a fresh reader runs the README commands literally (a Sonnet subagent does it in the fresh clone in section D) and reaches a healthy API plus a green test run without asking anything.
7. **HARNESS.md** follows `research/04-harness/HARNESS.md`, with no placeholder text left:
   - Record the real model names and versions: `jq -r 'select(.type=="assistant") | .message.model' <session>.jsonl | sort | uniq -c`.
   - **File table must list every harness file.** Generate the ground truth: `git ls-files CLAUDE.md '.claude/**' 'docs/**' 'scripts/**' 'tests/**' HARNESS.md DECISIONS.md README.md Dockerfile 'docker-compose*.yml'` and run `scripts/harness-check.sh`, which exits non-zero for any tracked harness path that is neither named in HARNESS.md nor covered by a directory-glob row. Rows to include: `CLAUDE.md`, `.claude/agents/*` (seven reviewers, each with its one-line purpose), `.claude/skills/addendum/SKILL.md`, `docs/SPEC.md`, `docs/addenda/*`, `docs/spec-checklist.md`, `docs/test-plan.md`, `docs/addendum-playbook.md`, `docs/plan/*` (build plan and review protocol), `docs/research/*`, `docs/reviews/*`, `docs/review-log.md`, `docs/load-report.md`, `docs/chat-logs/*`, `docs/POST-QUANTUM.md` (only if merged), `tests/` (helpers, conc, slow, security), `scripts/*`, compose files.
   - **Provenance, stated exactly:** which files existed as general-purpose harness pieces and which were written during the event, with commit times from `git log --format='%h %cI' -- <path>`. The spec allows pre-built harnesses and requires everything Gatehouse-specific to be written in-event; do not claim either direction beyond what git and the chat logs show. Research and plan documents were generated in-event by Claude Code subagents from the released spec: say so and point to the chat logs.
   - Fill "How skills and subagents were used" from `docs/reviews/*` and `git log` (time, agent, purpose, outcome with counts per severity); "Spec changes absorbed" from the addenda log (received, merged, minutes); "Guardrails that mattered" with real catches from review reports (not generic claims); "Known harness limits" with what the agent got wrong (for example research snippets written for `pg` that had to be translated to `postgres`, contradictory research that the locked-decisions file resolved) and what was never verified.
8. **DECISIONS.md consolidation.** Sources: the skeleton `research/04-harness/DECISIONS.md` (D1 to D35), the candidate lists at the end of research 01, 02 §8.8, 03 §0, 05, plus every entry added during steps 1 to 9 (including D-W1..D-W14, D-L1..D-L8) and every silent-spec call found in `docs/review-log.md`.
   1. Keep IDs stable (code comments and tests reference them); do not renumber. Add an index table at the top: ID, area, one-line decision.
   2. **Reconcile against the locked decisions** (`00-build-plan.md` wins): D3 scrypt is N=2^14 r=8 p=1 (the skeleton says 2^15; env `SCRYPT_LOG2_N` default 14); D30 is connect-time `lookup` pinning plus an explicit IP-literal check (the skeleton says connect to the IP with a Host header); driver is `postgres` (porsager), not `pg`; Node 26, not 24; `synchronous_commit` stays ON (05 recommended off); `max_per_order` checked inside the locked transaction; IPv6 allow-only `2000::/3`; cursor secret persisted in `app_config` (D-L2).
   3. **Verify each entry against the code or a test** (`git grep`, one line per entry in a scratch checklist). An entry the code does not implement is deleted or corrected; a behaviour with no entry gets one. Mark replaced entries `SUPERSEDED by <ID>` rather than deleting if code comments cite them.
   4. Every entry has Why, Rejected alternative, and checklist ids. Group by area (data and ids, validation, orders and inventory, refunds and ledger, auth and rate limiting, webhooks, operations, load). No prose that contradicts the README.
9. **docs/spec-checklist.md**: every row ticked with `file:test name`, or left open with a DECISIONS pointer. Report the count (ticked / total) in HARNESS.md "Known limits" if not 100%.
10. **Hygiene:** `git grep -nE "TODO|FIXME|XXX|<fill" -- README.md HARNESS.md DECISIONS.md src tests scripts` is empty; no file over 500 lines (`find src tests scripts -name '*.ts' | xargs wc -l | awk '$1>500 && $2!="total"'`); `npm run typecheck && npm run lint` clean.

### C. Chat logs (18:30 to 18:35)

11. **Locate sources.** Gatehouse sessions run from the repo directory: `ls -d ~/.claude/projects/*gatehouse*`. The planning and research sessions ran from a different working directory, so also find them by content: `grep -l -i gatehouse ~/.claude/projects/*/*.jsonl`. Keep only sessions whose first timestamp is on or after `2026-12-05T15:45:00Z` (10:45 ET) and whose last timestamp is before `2026-12-06T00:00:00Z` (19:00 ET). Include subagent transcripts (`<session>/subagents/*.jsonl`) belonging to those sessions. Never copy raw `.jsonl` files into the repo.
12. **`scripts/export-chat-logs.ts <out-dir> <jsonl...>`** (Node 26, no dependencies). Transcripts contain much more than the conversation: account and organisation ids, full API request blobs including system prompts, injected global instructions and memory files (private business context), hook output. The exporter is an **allow-list**, not a filter:
    - Emit only lines with `type` of `user` or `assistant`; skip `isMeta`, attachments, `system`, `api-request*`, `queue-operation`, `file-history-*`, `permission-mode`, `session-owner` and anything else.
    - Content blocks: keep `text` after deleting `<system-reminder>...</system-reminder>`, `<command-name>`, `<local-command-*>` and `<task-notification>` spans; if a message is empty afterwards, skip it. **Drop `thinking` blocks.** Render `tool_use` as `Tool: <name>` plus the input JSON truncated to 1,500 chars; render `tool_result` truncated to 2,000 chars (head and tail with `[truncated N chars]`).
    - Redactions applied to every emitted string: `Bearer <token>`, `whsec_*`, `sk-*`, `sk-ant-*`, `ghp_*`, `gho_*`, `github_pat_*`, `xox[abprs]-*`, `AKIA[0-9A-Z]{16}`, JWT-shaped `eyJ...`, `postgres(ql)://...`, any 64-hex string, values of `password|secret|token|api_key|authorization` keys, `"code":"<32+ chars>"`, every email address except `pierresarrailh@gmail.com` and `@test.example`/`@example.com` test addresses, `/Users/<name>` to `~`, scratchpad paths to `<scratch>`.
    - Output per session `NN-<YYYY-MM-DD>-<title-slug>.md` with a header that states what was omitted (thinking, system prompts, injected context) and `INDEX.md`: short session id, start and end in ET, duration, models used, user turns, tool calls, title (from `ai-title` entries).
13. **`scripts/scrub-check.sh`** (exit non-zero on any hit): (a) `gitleaks detect --no-git -s docs/chat-logs` if installed, else `rg -n` over the redaction patterns; (b) `rg -n -i -f ~/.gatehouse-deny.txt docs/chat-logs README.md HARNESS.md DECISIONS.md docs` must be empty; (c) `rg -c "system-reminder|MEMORY.md|CLAUDE.md" docs/chat-logs` limited to the repo's own `CLAUDE.md` mentions (review each hit; global instruction text must be absent); (d) `find docs/chat-logs -name '*.jsonl'` empty; (e) `git ls-files | rg -i '\.env|\.seed\.json|\.pem|id_rsa|credentials'` empty. Then **read three random log files top to bottom** (3 minutes): automated scrubbing is a net, a human skim is the check.
14. Commit **B**: `docs: chat logs (scrubbed)`. Push immediately.

### D. Freeze checklist (18:35 to 18:45): `scripts/freeze-check.sh <owner>` plus eyes

15. **Fresh clone of what GitHub has, not your working tree:**
    ```bash
    docker compose down -v 2>/dev/null; docker ps -q | xargs -r docker stop   # free :8080
    D=$(mktemp -d) && git clone https://github.com/<owner>/gatehouse.git "$D/gatehouse" && cd "$D/gatehouse"
    S=$(date +%s); docker compose up -d --build
    until curl -sf localhost:8080/api/health | grep -q '"status":"ok"'; do sleep 1; [ $(( $(date +%s) - S )) -gt 120 ] && echo FAIL && exit 1; done
    echo "health after $(( $(date +%s) - S )) s"        # target < 60 s including build; record cold and warm
    ```
16. **Full suite against that stack:** `npm ci && npm test && npm run test:conc`; then `docker compose -f docker-compose.yml -f docker-compose.test.yml up -d` and `npm run test:slow`; finally `docker compose down -v && docker compose up -d` (default compose, exactly what a grader runs) and health again.
17. **Hygiene on the clone:** only 8080 published (`docker compose ps --format json`), app non-root, logs clean (`docker compose logs app | grep -Ei "bearer|whsec_|4242|password|authorization"` empty), `npm audit --omit=dev` no high/critical, `git ls-files | rg -i '\.env|\.seed\.json|\.jsonl$|\.pem'` empty, README/HARNESS/DECISIONS present and non-empty with no placeholders, a Sonnet subagent executes the README "Run" and "Tests" sections literally and reports any step that failed or needed knowledge not in the README.
18. **Time and visibility checks:**
    - `git log --reverse --format='%H %cI' | head -1` is after `2026-12-05T10:45:00-05:00`.
    - `git log -1 --format='%H %cI'` is before `2026-12-05T19:00:00-05:00`; `gh api repos/<owner>/gatehouse/events --jq '[.[]|select(.type=="PushEvent")][0].created_at'` is before `2026-12-06T00:00:00Z` (GitHub's push time is the one judges compare).
    - Public: `gh repo view <owner>/gatehouse --json visibility -q .visibility` is `PUBLIC`, and `GIT_TERMINAL_PROMPT=0 git ls-remote https://github.com/<owner>/gatehouse.git HEAD` works without credentials.
    - The final commit SHA on GitHub equals the SHA you tested.
19. **If anything fails:** fix on `main`, commit **C**, repeat only the failed checks plus health. Never leave main red; never rewrite history after B.

### E. Submission email (text only, never sent by an agent)

20. Write `docs/submission-email.txt` and copy it to `~/Desktop/gatehouse-submission-email.txt` with the real SHA and push time filled in. Lucas sends it from his own mail client by 18:45; agents must not use any mail-sending tool, and must not create a draft. No em dashes anywhere (subject included).

    ```
    To: pierresarrailh@gmail.com
    Subject: Gatehouse submission, Lucas Krawczak

    Hi Pierre,

    Here is my Gatehouse submission for the Harness Hackathon (Dec 5, 2026).

    Repo (public): https://github.com/<owner>/gatehouse
    Final commit: <sha>, pushed <HH:MM> ET

    Run: docker compose up from the repo root (API on http://localhost:8080/api, health at /api/health).
    README.md covers the architecture, how to run the tests and the known limitations.
    HARNESS.md, DECISIONS.md and the Claude Code chat logs (docs/chat-logs/) are in the repo.

    Thanks,
    Lucas Krawczak
    ```
21. Lucas confirms the repo opens in a private browser window, sends, and replies "sent" in the session; only then is the step closed.

## Test matrix

Rows are checks, run by `tests/security.test.ts` (generated from the route and access registry so a new route cannot be forgotten) or by the named script. Security sweep rows must be green before the freeze; docs and freeze rows are verified by script plus eyes.

| ID | What | Expected | Type | Test file |
|---|---|---|---|---|
| T10-01 | Boot guard: a route registered without `config.access` | app refuses to start | security | tests/security.test.ts |
| T10-02 | Precedence matrix over every route template (401, 404, 403, 400, 409 pairs) | first applicable error wins, always the spec code | spec | tests/security.test.ts |
| T10-03 | IDOR sweep: every `{id}` route with tenant A's ids and tenant B's token, plus mixed paths (`/orgs/<mine>/events/<theirs>`) | 404 never 403 or 200 | security | tests/security.test.ts |
| T10-04 | Unauthenticated sweep: no token, `Bearer `, `Bearer x`, `bearer <valid>`, `?token=`, logged-out, expired, tampered | 401 `unauthenticated` on every non-public route | security | tests/security.test.ts |
| T10-05 | Mass assignment on every POST and PATCH body: `role`, `status`, `org_id`, `user_id`, `price_cents`, `total_cents`, `secret`, `id`, `is_admin` | no effect on stored state | security | tests/security.test.ts |
| T10-06 | Malformed-input fuzz on every route: bad JSON, `null`, array, string body, 2 MB body, NUL, lone surrogates, 1 MB of `[[[[`, `1e999`, 2^64, floats in cents | 4xx (400 or 413), never 5xx; `/api/health` still 200 after | security | tests/security.test.ts |
| T10-07 | Secret scan over every response the sweep collected | no `password`, `password_hash`, `token_hash`, card number; `secret` only in webhook create; `code` only on permitted routes | security | tests/security.test.ts |
| T10-08 | Secrets in logs after the whole suite | no `Bearer`, `whsec_`, `4242`, passwords, ticket codes, receiver query tokens | security | scripts/freeze-check.sh |
| T10-09 | Login limiter: 50 parallel wrong passwords for one email; case and whitespace variants; `X-Forwarded-For` rotation | exactly 10 x 401 then 429; right password still 429; variants share the counter; other emails unaffected | concurrency | tests/security.test.ts |
| T10-10 | Login enumeration: unknown vs wrong password | identical status and body; median timing ratio within 1.5x over 30 samples | security | tests/security.test.ts |
| T10-11 | Token lifecycle: reuse after logout, expired (`expires_at` in the past), tampered, `Authorization` scheme case | 401 each; documented behaviour for lowercase `bearer` | security | tests/security.test.ts |
| T10-12 | Password boundaries: 9, 10, 1,024, 1,025 chars; NUL; two long passwords sharing a 72-byte prefix | 400, 201, 201, 400, 400; both long passwords authenticate only their own account | edge | tests/security.test.ts |
| T10-13 | SQLi strings in every string field, `q`, slug, email, `Idempotency-Key`; LIKE metacharacters `% _ \` in `?q=` | no 5xx, no data change, `%` and `_` matched literally | security | tests/security.test.ts |
| T10-14 | CSV export neutralisation: names starting `= + - @ \t \r` (via register and import) | exported cells prefixed or quoted so a spreadsheet never evaluates them | security | tests/security.test.ts |
| T10-15 | CSV import abuse: 1,000 vs 1,001 rows, 1,048,576 vs 1,048,577 bytes, BOM, invalid UTF-8, binary, header-only, quoted newlines | boundaries as spec; 413 `payload_too_large`; no 500 | edge | tests/security.test.ts |
| T10-16 | Cover upload abuse: SVG, HTML, GIF, WebP, polyglot, `.png` name with JPEG bytes, JPEG with `image/png` header, 0 bytes, 5 MiB vs +1, two files, filename `../../x` | magic bytes decide; 400 `unsupported_media_type`, 413; `nosniff` on the served image | security | tests/security.test.ts |
| T10-17 | SSRF final run: the full 02 §8.4 register table, delivery-time block, redirect, rebinding | all blocked or failed as specified (re-runs the T08 SSRF rows) | security | src/webhooks/ssrf.test.ts |
| T10-18 | Response hygiene: `X-Content-Type-Options`, no `X-Powered-By`, no server version, no stack or SQL in any error, unknown route and method give the 404/405 envelope, `TRACE`, `OPTIONS` | as listed; no CORS headers | security | tests/security.test.ts |
| T10-19 | Transport edges: 20 KB headers, very long path, encoded slashes, huge `limit`, forged and cross-route cursors | 431/404/400, never 500 | security | tests/security.test.ts |
| T10-20 | Config hygiene: only 8080 published; app runs non-root; db not published | `docker compose ps` and `id -u` checks | security | scripts/freeze-check.sh |
| T10-21 | No hardcoded credentials: `git grep` for password/secret/key assignments outside compose and tests | only compose dev values and test fixtures | security | scripts/freeze-check.sh |
| T10-22 | Dependency audit | `npm audit --omit=dev` no high or critical; lockfile committed | security | scripts/freeze-check.sh |
| T10-23 | Randomness: `git grep -n "Math.random" src` and any id, token, code or secret built from `Date.now()` | none | security | scripts/freeze-check.sh |
| T10-24 | Ticket codes: length >= 32 base64url chars from `randomBytes`, unique across 10k, absent from attendees list, CSV and webhooks | as listed | security | tests/security.test.ts |
| T10-25 | Idempotency scoping: same key from another user; same key on another event or route | no replay leak; `idempotency_conflict` or a fresh order, per spec | security | tests/security.test.ts |
| T10-26 | Ledger append-only: `UPDATE`, `DELETE`, `TRUNCATE` on `ledger_entries` | all raise | security | tests/db.test.ts |
| T10-27 | Cursor integrity: tampered, truncated, wrong route, wrong scope, valid-but-foreign org | 400 `validation_error` | security | tests/security.test.ts |
| T10-28 | Comparisons of secrets (token hash, cursor HMAC, webhook signature verify helper) use constant-time compare | Cryptographer verifies in code | security | tests/security.test.ts |
| T10-29 | Concurrency suite three times in a row | green all three, no flake | concurrency | npm run test:conc |
| T10-30 | `scripts/check-invariants.sql` after the full suite | zero rows | concurrency | tests/db.test.ts |
| T10-31 | Fresh clone boots; health after `up` | `{"status":"ok"}` in < 60 s (record cold and warm) | spec | scripts/freeze-check.sh |
| T10-32 | Full suites on the fresh clone | `npm test`, `test:conc`, `test:slow` green | spec | scripts/freeze-check.sh |
| T10-33 | README has Run, Architecture, Tests, Performance, Known limitations; a subagent executes it literally | healthy API and green tests with no outside knowledge | spec | scripts/freeze-check.sh |
| T10-34 | README performance table equals `docs/load-report.md`; no stale numbers | identical figures | spec | scripts/freeze-check.sh |
| T10-35 | `harness-check.sh`: every tracked harness file named in HARNESS.md | exit 0 | spec | scripts/harness-check.sh |
| T10-36 | HARNESS.md placeholders, model and version recorded, subagent table matches `docs/reviews/*` | no `<fill`, rows >= reports | spec | scripts/harness-check.sh |
| T10-37 | DECISIONS.md: index complete, every entry has Why and Rejected, ten random entries verified against code, locked-decision conflicts resolved | no contradiction | spec | scripts/freeze-check.sh |
| T10-38 | Checklist: every row ticked with a ref or open with a DECISIONS pointer | ticked/total reported | spec | scripts/freeze-check.sh |
| T10-39 | Chat logs present with `INDEX.md`; no `.jsonl` committed; scrub-check passes | exit 0 | security | scripts/scrub-check.sh |
| T10-40 | Chat logs contain no injected global instructions, memory text, account ids, deny-list terms | zero hits | security | scripts/scrub-check.sh |
| T10-41 | No `TODO`, `FIXME`, `XXX`, `<fill` in docs or `src`; no file over 500 lines | zero | edge | scripts/freeze-check.sh |
| T10-42 | Repo public; unauthenticated `git ls-remote` works; tested SHA equals GitHub HEAD | `PUBLIC`; SHAs equal | spec | scripts/freeze-check.sh |
| T10-43 | First commit after 10:45 ET; last commit and last GitHub push before 19:00 ET | per git and `gh api` | spec | scripts/freeze-check.sh |
| T10-44 | Submission email text: subject contains "Lucas Krawczak", body has the repo link, no em dash, not sent or drafted by an agent | text file on repo and Desktop | spec | scripts/freeze-check.sh |

## Documentation updates

This step is the documentation update: README, HARNESS.md and DECISIONS.md are finished and cross-checked here (Instructions 6 to 10). Also: `docs/review-log.md` closed out, `docs/spec-checklist.md` fully ticked, `docs/chat-logs/` added, `docs/submission-email.txt` added. Step 11 later adds `docs/POST-QUANTUM.md` on its own branch only.

## Review gate

All seven reviewers on the whole repository (Sonnet, `run_in_background: true`), reports to `docs/reviews/step-10-<name>.md`. Waves as in Instruction 2 and 3.

**Spec Lawyer (final sweep).** Re-walk `docs/spec-checklist.md` end to end, not just step 10; verify each tick has a passing test; check every error code in the spec table is reachable and spelled exactly; response shapes of every route against the spec tables; defaults (`max_per_order` 10, `limit` 50, 100 clamp); `Z` timestamps and integer cents everywhere including webhook payloads; every addendum rule present.

**Adversary (final sweep).** Execute `02-security.md` §8.1 to §8.6 against the running stack for real, every row, with curl; plus the §8.7 list. Report distinct vulnerabilities with the 8/4/2/1 mapping and one-line fixes. Specifically hunt: any route missing from the access registry, any response field not in a DTO, any log line with user input, any place a user-supplied string reaches SQL, a path, a header, or a URL.

**Chaos Engineer (final sweep).** Re-run the 14 races of `test-plan.md` three times plus `scripts/storm.ts`, `kill -9`, db restart; inspect every transaction for lock order and for I/O inside a transaction; run `check-invariants.sql`; look for deadlock (`40P01`) and serialization failures in db logs; break an invariant in a scratch DB to confirm the audit catches it.

**Grader (final sweep).** From the spec only (no code), write the 30 to 50 black-box tests a hidden suite would contain across all sections including the nasty ones, run them against the stack, report failures, and hand over a ready-to-commit test file for passing tests we lack. Pay special attention to anything that is not in our test names.

**Maintainer (final sweep).** Judge as a reviewer scoring architecture and documentation (10 points): structure and naming, duplicated logic, dead code, file sizes, comments on non-obvious locking, README accuracy, HARNESS.md completeness (every file), DECISIONS.md consistency, test readability. Score 1 to 10 with reasons and a ranked "fix before freeze" list of at most five items.

**Load Breaker (final sweep).** Reproduce the published p95 table from a fresh seed, cold and constrained; re-run `EXPLAIN` on every hot query after the last code changes; confirm no perf regression since step 9 (`docs/load-report.md` Run 2 vs now).

**Cryptographer (final sweep).** Randomness sources (`randomBytes` only; any `Math.random`, `Date.now`, UUIDv1 or counter-based value used for an id, token, code, secret or salt); token generation (256-bit) and storage (sha256 at rest); ticket code entropy (>= 128 bits, actual 192); scrypt parameters, salt length, `timingSafeEqual` use, dummy-hash timing for unknown emails; HMAC webhook construction (`ts.body`, secret entropy, header format); cursor HMAC (key storage and rotation, truncation length, constant-time verify); password length caps and NUL handling; no home-made crypto; note any place where a future post-quantum upgrade would touch the contract (input for step 11).

**Filled spawn prompt (one per reviewer; swap persona, file, probes):**

```
You are the [SPEC LAWYER | ADVERSARY | CHAOS ENGINEER | GRADER | MAINTAINER | LOAD BREAKER | CRYPTOGRAPHER]
reviewer for the FINAL sweep of Gatehouse (step 10, whole repository). Read
.claude/agents/[spec-lawyer|adversary|chaos-engineer|grader|maintainer|load-breaker|cryptographer].md for your
method, docs/plan/step-10-hardening-docs.md for your final-sweep probe list, docs/SPEC.md in full, and
docs/spec-checklist.md. The stack is running on http://localhost:8080 with the seeded dataset.
[Wave 1 reviewers: do not restart containers and do not run load.] [Load Breaker and Chaos Engineer:
you may re-seed and restart as your probe list says, you run alone, and you must report every restart.]
Do not edit files under src/, migrations/ or tests/. Write your report to
docs/reviews/step-10-[name].md using the severity table in docs/plan/review-protocol.md. Every finding needs
a repro (curl, SQL or script) and, for security findings, the scoring severity (critical 8, high 4, medium 2,
low 1). Return a 5-line summary: counts per severity and the top 3 findings.
```

## Exit criteria

- [ ] Seven reports exist; zero open blocker or major; every critical and high has a regression test.
- [ ] `docs/review-log.md` closed: each minor fixed, or accepted with a reason.
- [ ] README, HARNESS.md, DECISIONS.md complete, consistent with code and with each other; `harness-check.sh` exit 0; no placeholders.
- [ ] `docs/spec-checklist.md` fully ticked (or open rows explained).
- [ ] `docs/chat-logs/` committed, `scrub-check.sh` exit 0, three files skimmed by a human.
- [ ] Fresh public clone: `docker compose up` healthy in < 60 s, `npm test`, `test:conc`, `test:slow` green, tested SHA equals GitHub HEAD.
- [ ] Final commit and push before 19:00 ET (target 18:35), repo public, first commit after 10:45 ET.
- [ ] Submission email text on the repo and the Desktop; Lucas sent it (agents did not) by 18:45.

## Risks and fallbacks

| Risk | Mitigation / fallback |
|---|---|
| Seven reviewers overload the 16 GB machine | Waves as specified: four read-only/curl reviewers, then Load Breaker and Chaos Engineer one at a time; no builds during reviews; stop Docker-hungry extras. |
| A reviewer finds a major at 18:25 | Fix the root cause with a regression test only if it fits before 18:30; otherwise fix, accept a later final commit and say so. A known critical outweighs 15 minutes of speed score only if it is real and reproducible. |
| Chat-log scrubbing misses something private | Allow-list exporter, deny-list file outside the repo, human skim; if in doubt omit the file and list it in `INDEX.md` as omitted. Never publish raw `.jsonl`. |
| Fresh clone fails on a missing file (for example gitignored fixture) | That is exactly what the check is for: fix, commit C, re-run. Common causes: `.dockerignore` too aggressive, `package-lock.json` missing, migrations not committed. |
| Cold `docker compose up` slower than 60 s on a clean image cache | Keep the image minimal (`npm ci --omit=dev`, no build step, deps layer cached), record cold and warm times in the README, and if cold is over 60 s trim the Dockerfile before freeze; do not weaken healthchecks. |
| Behind schedule at 18:20 | Cut in this order: Load Breaker and Chaos Engineer final waves shrink to the steps-8/9 findings only, Grader's extra tests are proposed not committed, DECISIONS verification samples 10 entries instead of all. Never cut: Adversary sweep, fresh-clone check, chat-log scrub, harness-check. |
| Addendum lands late | Absorb per [addenda.md](addenda.md) before sweeps; the 30-minute buffer to 19:00 exists for this. Skip step 11 entirely. |
