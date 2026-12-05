# Step 00: Harness install

← [master](README.md) · [review protocol](review-protocol.md) · prev: none (start) · next: [step 01 skeleton](step-01-skeleton.md)

## Goal

Install the agent harness and the test tooling so every later step starts from tests-first with working helpers: root `CLAUDE.md`, the seven reviewer agents, the `addendum` skill, doc skeletons, `package.json` with `node:test` scripts, a tsconfig for Node 26 type stripping, `tests/helpers.ts`, the test compose override, the review log and the chat-log convention. No product code is written in this step.

## Time box

Start 10:50, **target end 11:30 (40 min)**, from the master table.

| Slot | Work |
|---|---|
| 10:50 to 11:05 | Instructions 1 to 4: copy harness, edit `CLAUDE.md`, settings, docs skeletons |
| 11:05 to 11:15 | Instructions 5 to 7: `package.json`, tsconfig, `tests/helpers.ts` |
| 11:15 to 11:25 | Instructions 8 to 11: helper tests, harness tests, compose override, scripts, log conventions |
| 11:25 to 11:30 | Green run, commit, push, launch the gate in the background, start step 01 tests |

Cut if late: skip `scripts/save-chat-log.sh` polish (a plain `cp` documented in `docs/chat-logs/README.md` is enough). Never cut `tests/helpers.ts`, `CLAUDE.md` or the agent files.

## Spec sections

Quote from `docs/SPEC.md`:

- **Overview** → "Rules": "Harnesses built in advance are allowed: agent configs, CLAUDE.md files, skills, prompts, and general-purpose tools and test helpers that aren't written for this spec. Everything specific to Gatehouse must be written during the event. That includes app code, project skeletons, Dockerfiles, migrations and tests." and "Where this spec is silent, make a reasonable decision and write it down in `DECISIONS.md`."
- **Overview** → "Submission": `README.md` covers "the architecture, how to run your tests, and known limitations"; `HARNESS.md` "describes your agent setup and where your harness files live in the repo. Include those files."; `DECISIONS.md` "lists the judgment calls".
- **Runtime contract** → env vars `ORDER_HOLD_SECONDS` (600), `WEBHOOK_RETRY_BASE_SECONDS` (2), `WEBHOOK_ALLOWED_HOSTS` (empty) and "Tests reset state by running `docker compose down -v` followed by `up`."
- **Non-functional requirements and scoring** → "Architecture and documentation" (10 points: structure, tests, README, HARNESS.md, DECISIONS.md).

## Research to read

| Doc | Section |
|---|---|
| `docs/research/00-build-plan.md` | whole file (locked decisions override everything below) |
| `docs/research/04-harness/README.md`, `HARNESS.md`, `CLAUDE.md`, `DECISIONS.md` | the files to install and edit |
| `docs/research/04-harness/test-plan.md` | "Decisions", "helpers/api.ts", "helpers/receiver.ts", "Concurrency tests", "Load test" |
| `docs/research/04-harness/spec-checklist.md` | row ids (the traceability matrix) |
| `docs/research/04-harness/addendum-playbook.md`, `.claude/skills/addendum/SKILL.md` | the addendum loop |
| `docs/research/05-stack-performance.md` | section 1 "Node-specific choices" (type stripping, tsconfig flags), section 8 checklist |
| `docs/plan/review-protocol.md` | spawn template and report path convention |

## Prerequisites

- Repo exists with `docs/SPEC.md`, `docs/plan/`, `docs/research/` committed; `.claude/agents/*.md` (seven reviewer agents) already present.
- `node -v` is 26.x (`node -p "typeof Temporal"` prints `object`), `docker compose version` works, `git remote -v` points at the public repo.
- Working tree clean except this step's files. First commit of product files must be after 10:45 (it is).

## Files to create or change

```
CLAUDE.md                          root agent rules (adapted from research/04-harness/CLAUDE.md, stack updated to the locked decisions)
README.md                          skeleton: run, architecture placeholder, tests, performance, security, known limitations
HARNESS.md                         skeleton: agent setup, where files live, workflow, usage log tables
DECISIONS.md                       seeded D1..D35 reconciled with the locked decisions (see Documentation updates)
.gitignore                         node_modules, .env, *.log, tests/load/seed.json
package.json                       "type":"module", engines node >=26, scripts, devDependencies (typescript, @types/node)
package-lock.json                  from npm install
tsconfig.json                      noEmit, NodeNext, erasableSyntaxOnly, allowImportingTsExtensions, strict
.claude/settings.json              permissions allow-list for curl/psql/docker/npm/node; no commit attribution trailer
.claude/agents/*.md                seven reviewer agents (already written; verify only)
.claude/skills/addendum/SKILL.md   copied from research/04-harness
docker-compose.test.yml            override: ORDER_HOLD_SECONDS=3, WEBHOOK_RETRY_BASE_SECONDS=1, WEBHOOK_ALLOWED_HOSTS, extra_hosts
docs/spec-checklist.md             copied; G10 and E3 rows edited to the locked decisions
docs/test-plan.md                  copied; paths and script names edited (single tests/helpers.ts, test:slow, fanOut)
docs/addendum-playbook.md          copied unchanged
docs/review-log.md                 table of minor findings deferred to step 10
docs/reviews/.gitkeep              reviewers write reports here
docs/chat-logs/README.md           convention: how and when transcripts are saved
scripts/save-chat-log.sh           copies Claude Code session transcripts into docs/chat-logs/ with a secret scan
scripts/scan-secrets.sh            grep gate for committed secrets
tests/helpers.ts                   api client, register, createOrg, addMember, createEvent, createTicketType, publishEvent, buyTicket, payOrder, expectError, listAll, setupTenant, psql, fanOut, startReceiver, verifySignature
tests/helpers.test.ts              unit tests of the helpers against a local fake server (no compose needed)
tests/harness.test.ts              checks the harness files, scripts, agent frontmatter, checklist ids, doc links (no compose needed)
tests/conc/smoke.test.ts           proves the `test:conc` glob runs and `fanOut` works
tests/slow/.gitkeep                tests needing docker-compose.test.yml (short hold) live here
```

## Instructions

1. **Repo hygiene.** `git status`, `git pull --ff-only`. Create the directories above. `.gitignore`: `node_modules/`, `.env`, `.env.*`, `*.log`, `tests/load/seed.json`, `.DS_Store`.
2. **Copy the harness** from `docs/research/04-harness/`:
   `cp CLAUDE.md README.md HARNESS.md DECISIONS.md` to the repo root; `spec-checklist.md`, `test-plan.md`, `addendum-playbook.md` to `docs/`; `cp -a .claude/skills .claude/` . Do **not** copy `.claude/agents/security-reviewer.md` or `spec-auditor.md`: the new `adversary` and `spec-lawyer` agents supersede them (note this in `HARNESS.md`). Verify the seven agents exist: `spec-lawyer adversary chaos-engineer grader maintainer load-breaker cryptographer`, each with `name` equal to the file name, `model: sonnet`, and `tools` that do not include `Edit` (they have `Write` only for their report under `docs/reviews/`).
3. **Edit root `CLAUDE.md`** to the locked decisions (`docs/research/00-build-plan.md` wins):
   - Stack line: `TypeScript (ESM, erasable syntax only, run directly by Node 26 type stripping, no build step) + Fastify 5 + Postgres 17 via the postgres (porsager) driver, plain SQL, no ORM. docker compose up runs app + db.`
   - Layout section: replace with the tree from step 01's "Files to create" (do not list files that do not exist yet; say "grows per step, see docs/plan/").
   - Commands: `docker compose up -d --build`, `docker compose down -v`, `npm run typecheck`, `npm test` (fast suite against :8080, includes `src/**/*.test.ts`), `npm run test:conc`, `npm run test:slow` (needs the test override stack), `npm run check` (= typecheck + test), `npm run load`.
   - Hard rules: keep the 15, then **edit** #7 to say "SQL via `postgres`: inside `sql.begin(async tx => ...)` always use `tx`, never the outer `sql`; never open a second connection while holding a transaction; no `sql.unsafe` except in `src/migrate.ts`"; **add** the lock order (`idempotency row -> events -> orders -> ticket_types (id asc) -> tickets/waitlist/rest`), "DB clock only (`clock_timestamp()`), never JS `Date` for expiry", "Ajv `coerceTypes:false`; never declare `type: integer` on querystring or params, parse them by hand", "`max_per_order` is checked inside the locked transaction", "`synchronous_commit` stays ON", "no work (scrypt, DNS, HTTP, multipart parsing) inside a transaction", "cursor tokens are HMAC-signed and bound to route and scope".
   - Replace "Keep files < 400 lines" with "< 500 lines" (master plan).
   - Add a **Review gates** section: how to spawn (`docs/plan/review-protocol.md` template, Sonnet, `run_in_background: true`, reports in `docs/reviews/`), severity handling (fix blockers and majors before the next commit, log minors in `docs/review-log.md`).
   - Add: "Never add a `Co-Authored-By` trailer; commit messages are `feat(stepN): ...` / `fix(stepN): ...`".
4. **`.claude/settings.json`**: `permissions.allow` for `Bash(curl:*)`, `Bash(docker compose:*)`, `Bash(docker:*)`, `Bash(npm:*)`, `Bash(node:*)`, `Bash(psql:*)`, `Bash(git:*)`, `Bash(grep:*)`, `Bash(wc:*)`; plus `"attribution": {"commit": "", "pr": ""}` so no trailer is added. If the running Claude Code rejects the attribution key, delete it and rely on the CLAUDE.md rule. Edit the copied `README.md`, `HARNESS.md`, `DECISIONS.md` per "Documentation updates".
5. **`package.json`**:
   ```json
   { "name": "gatehouse", "private": true, "type": "module", "engines": { "node": ">=26" },
     "scripts": {
       "typecheck": "tsc --noEmit",
       "test": "node --test --test-concurrency=4 \"tests/*.test.ts\" \"src/**/*.test.ts\"",
       "test:unit": "node --test \"src/**/*.test.ts\"",
       "test:conc": "node --test \"tests/conc/*.test.ts\"",
       "test:slow": "node --test --test-concurrency=1 \"tests/slow/*.test.ts\"",
       "check": "npm run typecheck && npm test",
       "stack:up": "docker compose up -d --build",
       "stack:test": "docker compose -f docker-compose.yml -f docker-compose.test.yml up -d --build",
       "stack:reset": "docker compose down -v && docker compose up -d --build" },
     "devDependencies": { "typescript": "^5", "@types/node": "^26" } }
   ```
   Runtime dependencies are added by the step that first uses them (step 01: `fastify`, `postgres`, `secure-json-parse`; step 07: `@fastify/multipart`; step 08: `undici`; step 09: `autocannon` as dev). Run `npm install` once to create `package-lock.json`. If `@types/node@26` does not resolve, use the highest available (`npm view @types/node versions`).
6. **`tsconfig.json`**: `{"compilerOptions":{"target":"es2023","module":"nodenext","moduleResolution":"nodenext","strict":true,"noEmit":true,"allowImportingTsExtensions":true,"erasableSyntaxOnly":true,"verbatimModuleSyntax":true,"noUncheckedIndexedAccess":false,"skipLibCheck":true,"types":["node"]},"include":["src","tests","scripts"]}`. Consequences to remember: imports end in `.ts`, `import type` for types, no `enum`, `namespace` or parameter properties, `Temporal` is not in the TS lib types so declare `declare const Temporal: any` in `src/lib/time.ts` (step 03).
7. **`tests/helpers.ts`** (single file, under 500 lines, no imports from `src/`). Every helper asserts its own success status so a setup failure points at the helper. Required exports:
   ```ts
   export const BASE = process.env.BASE_URL ?? 'http://localhost:8080/api';
   export const HOLD_SECONDS = Number(process.env.ORDER_HOLD_SECONDS ?? 600);   // slow tests skip when > 10
   export type Res<T = any> = { status: number; body: T; text: string; headers: Headers };
   export function api(method: string, path: string, o?: { token?: string; body?: unknown;
     headers?: Record<string, string>; raw?: string | Uint8Array | FormData; contentType?: string; idem?: string }): Promise<Res>;
   export const uniq: () => string;                            // 12 hex chars from crypto.randomUUID
   export const newEmail: (prefix?: string) => string;         // `${prefix}-${uniq()}@test.example`
   export function register(p?: { email?: string; password?: string; name?: string }):
     Promise<{ email: string; password: string; name: string; token: string; user: any }>;
   export function login(email: string, password: string): Promise<Res>;
   export function createOrg(token: string, p?: { name?: string; slug?: string }): Promise<{ org: any; slug: string }>;
   export function addMember(ownerToken: string, orgId: string, email: string, role: 'owner' | 'staff'): Promise<Res>;
   export function createEvent(token: string, orgId: string, o?: Record<string, unknown>): Promise<any>;
     // defaults: title, description, timezone America/Toronto, starts_at_local 2027-06-01T10:00, ends_at_local 2027-06-01T12:00
   export function createTicketType(token: string, orgId: string, eventId: string, o?: Record<string, unknown>): Promise<any>;
     // defaults: name 'General', price_cents 1000, quantity 10
   export function publishEvent(token: string, orgId: string, eventId: string): Promise<any>;
   export function publishedEvent(token: string, orgId: string, tt?: Record<string, unknown>): Promise<{ event: any; tt: any }>;
   export function buyTicket(token: string, eventId: string, items: { ticket_type_id: string; quantity: number }[], idem?: string): Promise<Res>;
   export const CARD_OK = '4242424242424242', CARD_DECLINE = '4000000000000002';
   export function payOrder(token: string, orderId: string, card?: string): Promise<Res>;
   export function expectError(r: Res, status: number, code: string): void;   // asserts status, code, typeof message === 'string', exactly one key `error`
   export function listAll(path: string, token?: string, limit?: number): Promise<any[]>;   // follows next_cursor, throws on a repeated cursor or > 1000 pages
   export function setupTenant(): Promise<{ owner: Actor; staff: Actor; outsider: Actor; org: any }>;  // second tenant via setupTenant() again for IDOR tests
   export function psql(sql: string): string;                  // execFileSync docker compose exec -T db psql -U gatehouse -d gatehouse -tAc
   export function waitHealthy(ms?: number): Promise<void>;
   export function fanOut<T>(n: number, fn: (i: number) => Promise<T>): Promise<PromiseSettledResult<T>[]>;
   export function histogram(rs: Res[]): Record<string, number>;       // `${status}` or `${status}:${code}` -> count
   export function startReceiver(o?: { failFirst?: number; status?: number; delayMs?: number }): Promise<Receiver>;
   export function verifySignature(secret: string, headers: Record<string, any>, raw: string): boolean;
   ```
   Receiver: `node:http` server on port 0, listens on `0.0.0.0`, URL `http://host.docker.internal:<port>/hook`, records `{at, headers, raw, json}`, `failFirst` answers 500 that many times, `delayMs` delays the reply, `waitFor(n, ms)` polls and throws `got X/n hooks`, `close()`. `verifySignature` recomputes `sha256=` + HMAC-SHA256 of `${x-gatehouse-timestamp}.${raw}` and compares with `timingSafeEqual` after a length check. Fixtures use far-future dates (2027) so events are never "started"; helpers that need a started event take explicit local times in the past.
8. **`tests/helpers.test.ts`** (write first, run, then fix helpers): start a local `node:http` fake API on port 0 and point `BASE_URL` at it by importing helpers after setting `process.env.BASE_URL`. Cover the rows T00-06 to T00-15 of the matrix.
9. **`tests/harness.test.ts`**: filesystem and JSON checks only (no network): rows T00-16 to T00-26.
10. **`docker-compose.test.yml`** (override; the base `docker-compose.yml` arrives in step 01):
    ```yaml
    services:
      app:
        environment:
          ORDER_HOLD_SECONDS: "3"
          WEBHOOK_RETRY_BASE_SECONDS: "1"
          WEBHOOK_ALLOWED_HOSTS: "host.docker.internal"
        extra_hosts: ["host.docker.internal:host-gateway"]
    ```
    Use: `npm run stack:test`. The default stack and the test stack never run together (both use :8080). Convention: `npm test` (default stack, hold 600) never needs the override; anything that waits for expiry or webhook retries lives in `tests/slow/` and begins with `test.skip` when `HOLD_SECONDS > 10`. Gate for steps 0 to 3 uses only the default stack.
11. **Scripts and logs.** `scripts/scan-secrets.sh`: `git ls-files | xargs grep -nEI "(BEGIN [A-Z ]*PRIVATE KEY|password *= *['\"][^'\"]+|sk_live|AKIA[0-9A-Z]{16})"` exits 1 on any hit (allow-list the compose DB default with a trailing `# dev-only` marker). `scripts/save-chat-log.sh <step>`: copies `~/.claude/projects/<this repo path with / replaced by ->/*.jsonl` modified since the last log to `docs/chat-logs/step-<step>-<timestamp>.jsonl`, then greps the copy for `Bearer [A-Za-z0-9_-]{43}`, `4242424242424242` outside test context, and API keys; prints hits and exits 1 so you scrub before committing. `docs/chat-logs/README.md`: "Judges read these. One file per step, saved at each gate (and at the end). Raw Claude Code transcripts (`.jsonl`) plus an optional `step-NN-notes.md` with 3 lines on what the agent got wrong. Never commit a transcript before `scripts/save-chat-log.sh` reports clean."
12. **Docs.** Fill the "Documentation updates" below. Create `docs/review-log.md` with the table header `| Step | Reviewer | Severity | Finding | Where | Status |`.
13. **Green run**: `npm install && npm run typecheck && node --test tests/helpers.test.ts tests/harness.test.ts tests/conc/smoke.test.ts` all green; `bash scripts/scan-secrets.sh` clean. Commit `feat(step0): harness, helpers, tooling`, push.
14. **Gate**: run `git log -1 --format=%cI` (must be after 10:45), then launch the reviewers (spawn prompts below) in the background and start step 01 test files while they run.

## Test matrix

All rows run without the compose stack. Files: `tests/helpers.test.ts` (H), `tests/harness.test.ts` (R), `tests/conc/smoke.test.ts` (C), or a manual command (M) recorded in the commit message.

| ID | What | Expected | Type | File |
|---|---|---|---|---|
| T00-01 | `npm ci` from the lockfile in a clean clone | exit 0, `node_modules/typescript` present | spec | M |
| T00-02 | `npm run typecheck` on helpers and tests | exit 0 | spec | M |
| T00-03 | `node -p "typeof Temporal"` and `node -v` | `object`, major 26 (needed by step 03 and the Dockerfile `node:26-alpine`) | spec | R |
| T00-04 | A `.ts` file with `enum` fails `tsc --noEmit` (erasableSyntaxOnly) | exit non-zero | edge | M |
| T00-05 | `node tests/helpers.test.ts` runs a `.ts` file with `.ts` imports and no flags | exits 0 (type stripping works) | edge | H |
| T00-06 | `api()` sets `authorization: Bearer <token>` only when a token is given | fake server saw the header or not | spec | H |
| T00-07 | `api()` with `body` sends JSON and `content-type: application/json`; with `raw` sends bytes untouched and no JSON content-type unless `contentType` given | server saw exact bytes | spec | H |
| T00-08 | `api()` with `idem` sends the `idempotency-key` header | header present | spec | H |
| T00-09 | `api()` on a non-JSON body (HTML, empty) | `body` is the text or `null`, never throws | edge | H |
| T00-10 | `expectError` passes for `{error:{code,message}}` and fails for wrong status, wrong code, missing message, extra top-level keys, non-JSON body | assert throws in the four bad cases | edge | H |
| T00-11 | `listAll` follows `next_cursor` across 3 pages and returns the flat items | length matches, order preserved | spec | H |
| T00-12 | `listAll` throws on a repeated cursor (server bug) and on more than 1000 pages | throws with a clear message | edge | H |
| T00-13 | `register()` asserts 201 and returns `{email, password, name, token, user}`; two calls give different emails | distinct | spec | H |
| T00-14 | `startReceiver` records hits, `failFirst: 2` answers 500 twice then 200, `waitFor(3)` resolves, `waitFor(4, 200)` throws `got 3/4 hooks` | as listed | spec | H |
| T00-15 | `verifySignature` is true for a correct `sha256=` HMAC over `ts.raw`, false for tampered body, wrong secret, wrong timestamp, wrong length hex, missing header | five false cases, no throw | security | H |
| T00-16 | `fanOut(50, fn)` runs all 50 and `histogram` counts `status` and `status:code` keys | counts add up to 50 | concurrency | C |
| T00-17 | `package.json` has the scripts `typecheck test test:unit test:conc test:slow check stack:up stack:test stack:reset`, `"type":"module"`, `engines.node` `>=26` | all present | spec | R |
| T00-18 | `tsconfig.json` has `erasableSyntaxOnly`, `allowImportingTsExtensions`, `noEmit`, `strict` | all true | spec | R |
| T00-19 | Each of the 7 agent files exists, front matter parses, `name` equals the file name, `model: sonnet`, `tools` has no `Edit`, body names its report path `docs/reviews/step-NN-<name>.md` | 7 pass | spec | R |
| T00-20 | `.claude/skills/addendum/SKILL.md` exists with `name: addendum`; `.claude/settings.json` parses as JSON | pass | spec | R |
| T00-21 | `CLAUDE.md` mentions: `postgres` driver, `Node 26`, lock order string, `coerceTypes`, `clock_timestamp`, `401 > 404 > 403 > 400 > 409`, and does not contain `Co-Authored-By` instructions nor the string "`pg` Pool" | pass | spec | R |
| T00-22 | `docker-compose.test.yml` contains the three env vars with the values from the master plan and `host.docker.internal:host-gateway` | pass | spec | R |
| T00-23 | `docs/spec-checklist.md` row ids are unique (`^- \[.\] ([A-Z]+\d+)`), and groups G P A O E T PU OR ID PAY OC RF LG WL CI CSV CV W N exist | pass | spec | R |
| T00-24 | Relative markdown links in `docs/plan/*.md`, `README.md`, `HARNESS.md` resolve to existing files (links to steps 04 to 11 and `addenda.md` are allow-listed until written) | no dangling links | edge | R |
| T00-25 | `README.md`, `HARNESS.md`, `DECISIONS.md` exist and contain the headings the spec's Submission section requires (`Architecture`, `Tests`, `Known limitations`; `Agent setup`; entries `D1`..) | pass | spec | R |
| T00-26 | `scripts/scan-secrets.sh` exits 0 on the repo and exits 1 when a file containing `password = "hunter2hunter2"` is staged in a temp worktree | 0 and 1 | security | M |
| T00-27 | `scripts/save-chat-log.sh` dry run copies a fixture transcript and flags a fixture containing a 43-char bearer token | exit 0 and exit 1 | security | M |
| T00-28 | Fresh clone: `git ls-files` excludes `node_modules`, `.env`, `tests/load/seed.json` | none tracked | edge | R |

## Documentation updates

- **`README.md`**: keep the skeleton, fix the architecture sketch to `postgres` (porsager), Node 26, Fastify 5; `## Tests` lists `npm test`, `npm run test:conc`, `npm run test:slow` with the `stack:test` override explained in 3 lines; leave Performance and Security as placeholders to fill in step 10.
- **`HARNESS.md`**: set `<model + version used>`; the "Where the harness lives" table gains rows for `.claude/agents/{spec-lawyer,adversary,chaos-engineer,grader,maintainer,load-breaker,cryptographer}.md`, `docs/plan/*`, `docs/reviews/`, `docs/review-log.md`, `docs/chat-logs/`, `tests/helpers.ts`; note that `security-reviewer`/`spec-auditor` were folded into `adversary`/`spec-lawyer`; add a "Review gates" paragraph (seven personas, Sonnet, background, severity rules) and keep the usage-log table empty for later rows (one row per gate: time, agent, purpose, outcome).
- **`DECISIONS.md`** (root): keep D1 to D35 and apply these edits in place, marking changed ones `(reconciled 11:20 with research/00-build-plan.md)`:
  - D1: "IDs are `prefix_` + 32 lowercase hex (128-bit CSPRNG in the app, or `gen_random_uuid()` without dashes in SQL defaults); a hidden `seq` identity column provides keyset order and is never exposed. Ticket codes are at least 128 random bits (two concatenated UUIDs or 24 `randomBytes`)."
  - D3: "scrypt via `node:crypto`, N=2^14 r=8 p=1, 16-byte salt, params encoded in the stored string, `maxmem` 64 MiB. Below OWASP's N=2^17 on purpose to protect p95 under 50 clients (24 ms per hash measured). `SCRYPT_LOG2_N` env makes it tunable. bcrypt rejected (72-byte truncation vs 1,024-char passwords), argon2 rejected (native build risk)."
  - D4: "Cursor = base64url payload `{v,r,s,k}` + HMAC-SHA256, bound to route tag and scope; key is 32 random bytes generated on first boot and persisted in `app_config` (survives restart)."
  - D6: "Timezone validated by shape regex plus `Intl.DateTimeFormat`; conversion uses `Temporal` on Node 26 with an Intl-based fallback."
  - D16/D34: unchanged; add "`synchronous_commit` stays ON (default): ledger durability over a gain that measured zero locally."
  - New D36: "`GET /api/health` returns 503 with the error envelope code `unavailable` while the database is unreachable; before migrations finish the port is not listening."
- **`docs/spec-checklist.md`**: edit G10 to "env vars read in `src/config.ts`, defaults set in `docker-compose.yml`", E3 to "validated by shape regex + Intl; conversion by Temporal with Intl fallback". Tick no rows.
- **`docs/test-plan.md`**: replace the `helpers/api.ts` + `helpers/receiver.ts` paths with `tests/helpers.ts`; scripts section matches `package.json`; the override file section references `npm run stack:test`; delete the `ts-node/tsx` fallback sentence (Node 26 strips types).
- **Checklist rows to tick**: none (no behaviour yet).

## Review gate

Reviewers (master table): **Spec Lawyer, Maintainer, Grader**. No stack is running for this gate: tell the reviewers to review files only and to skip the `curl` parts.

**Spec Lawyer, step-specific checks**
- Every testable rule in `docs/SPEC.md` has a row in `docs/spec-checklist.md` (walk the spec top to bottom and list rules with no row); flags `[C]`/`[S]` are right; no row contradicts the spec (status, code, number).
- The error-code table in G15 equals the spec table character for character.
- `DECISIONS.md` seeded entries do not contradict the spec or the locked decisions (D1, D3, D4, D6 were reconciled; check D16, D27, D29 to D35).
- Submission requirements are covered by files that will exist: README sections, HARNESS.md, DECISIONS.md, public repo, first commit time after 10:45.

**Maintainer, step-specific checks**
- `CLAUDE.md` is consistent with `docs/research/00-build-plan.md` and names no removed tool (no `pg`, no ruflo/claude-flow, no `Co-Authored-By`).
- `package.json` scripts, tsconfig flags and helper API are minimal and match the plan; no dependency without a use; helpers file under 500 lines and without copy-paste.
- Doc skeletons are placeholders, not fiction (nothing claims results that do not exist yet); `docs/chat-logs/README.md` and `scripts/save-chat-log.sh` are workable in 2 minutes.
- Agent files match `docs/plan/review-protocol.md` (personality, method, output) and none can edit `src/`.

**Grader, step-specific checks**
- Using only `docs/SPEC.md` and `tests/helpers.ts`, try to write the first test of each of steps 1 to 3 (health, register, create event with time zone, public list). Report every helper you wished existed or that is awkward (token handling, two-tenant setup, DB peeks, expecting errors, paging, DST fixtures).
- Confirm `expectError` is strict enough to catch a missing `message`, a wrong code, and an HTML 404.
- Confirm `tests/helpers.test.ts` and `tests/harness.test.ts` run with no stack and in under 10 seconds.

**Spawn prompts** (template from `docs/plan/review-protocol.md`, filled in; run each with Sonnet, `run_in_background: true`)

```
You are the Spec Lawyer reviewer for Gatehouse step 0. Read .claude/agents/spec-lawyer.md for your
method, docs/plan/step-00-harness.md for what was built, docs/SPEC.md sections "Overview" (Rules, Submission), "Runtime contract" and all rule sections (to check checklist completeness), and
docs/spec-checklist.md rows G1-G19, P1-P8 and every other row (completeness audit). No stack is running for this step; skip curl probes and
review files only. Do not edit files under src/, migrations/ or tests/. Write your report to
docs/reviews/step-00-spec-lawyer.md using the severity table in docs/plan/review-protocol.md. Every
finding needs a repro (grep, diff or file:line). Return a 5-line summary: counts per severity and the top 3 findings.
```
```
You are the Maintainer reviewer for Gatehouse step 0. Read .claude/agents/maintainer.md for your
method, docs/plan/step-00-harness.md for what was built, docs/SPEC.md sections "Overview" (Submission) and "Non-functional requirements and scoring" (Architecture and documentation), and
docs/spec-checklist.md rows (none ticked yet). No stack is running for this step; review files only. Do not edit files under src/, migrations/ or tests/. Write your report to
docs/reviews/step-00-maintainer.md using the severity table in docs/plan/review-protocol.md. Every
finding needs a repro (file:line or command). Return a 5-line summary: counts per severity and the top 3 findings, plus your 1-10 score.
```
```
You are the Grader reviewer for Gatehouse step 0. Read .claude/agents/grader.md for your
method, docs/plan/step-00-harness.md for what was built, docs/SPEC.md sections "Runtime contract", "API: auth, orgs and members", "API: events and ticket types" (to try writing step 1 to 3 tests with the helpers), and
docs/spec-checklist.md rows G1-G19, A1-A17, E1-E9. No stack is running for this step; do not run tests against :8080, write the tests, typecheck them (npm run typecheck) and run node --test tests/helpers.test.ts. Do not edit files under src/, migrations/ or tests/. Write your report to
docs/reviews/step-00-grader.md using the severity table in docs/plan/review-protocol.md. Every
finding needs a repro. Return a 5-line summary: counts per severity and the top 3 findings.
```

## Exit criteria

- [ ] `npm run typecheck` passes; `node --test tests/helpers.test.ts tests/harness.test.ts tests/conc/smoke.test.ts` passes with no stack running
- [ ] Seven agent files present and valid; `addendum` skill installed; superseded agents not copied
- [ ] `CLAUDE.md` reflects the locked decisions (Node 26, Fastify 5, `postgres`, lock order, hard rules)
- [ ] `README.md`, `HARNESS.md`, `DECISIONS.md` (reconciled), `docs/spec-checklist.md`, `docs/test-plan.md`, `docs/addendum-playbook.md`, `docs/review-log.md`, `docs/chat-logs/README.md` in place
- [ ] `docker-compose.test.yml` and `tests/helpers.ts` complete; `scripts/scan-secrets.sh` clean
- [ ] Committed and pushed; first product commit time is after 10:45 ET
- [ ] Gate reports in `docs/reviews/step-00-*.md`; zero open blockers or majors; minors copied to `docs/review-log.md`
- [ ] Step 01 test files started (tests first)

## Risks and fallbacks

- **`@types/node@26` or `typescript@5` mismatch with Node 26 types:** use the newest `@types/node`; if `tsc` rejects `erasableSyntaxOnly` (TypeScript older than 5.8) bump to `typescript@latest`. Fallback: drop the flag and rely on the harness test that greps sources for `enum `.
- **`node --test` glob quoting differs in your shell:** the quoted globs are expanded by Node 22+; if it errors, list directories (`node --test tests/ src/`) in the scripts instead.
- **Claude Code rejects `attribution` or permission syntax:** delete the offending keys, keep the CLAUDE.md rule, move on; settings are convenience only.
- **Time overrun:** skip `save-chat-log.sh` polish and the T00-26/27 manual rows; keep T00-01 to T00-25. Reviewer agents can be launched after the step 01 skeleton compiles if the gate would block.
- **Docker not needed yet:** do not build images in this step; the first compose run is step 01.
