# Step 0 review: Maintainer

Reviewed commit `f0d0539` (`feat(step0): harness, helpers, tooling`). Read-only. Ran under the gate: `npx tsc --noEmit` exit 0; `node --test tests/helpers.test.ts tests/harness.test.ts tests/conc/smoke.test.ts` 22/22 pass; `bash scripts/scan-secrets.sh` clean; `node --test "src/**/*.test.ts"` (no files) exits 0, so `npm test` does not break before step 1. No `src/` yet, so no file-size or duplication findings; no file over 500 lines (largest is `tests/helpers.ts`, 240).

## Findings

| # | Severity | Where (file:line) | Problem | Fix (one line) |
|---|---|---|---|---|
| 1 | major | `scripts/save-chat-log.sh:9` and `docs/chat-logs/README.md:3-6` | The loop globs `~/.claude/projects/*antler-hack*`, which is the planning session run from the Advance Labs worktree (`ls ~/.claude/projects` shows `-Users-zordhalo-ninebrains-worktrees-advance-labs-62efaecd-antler-hack-hdu44`). Those transcripts carry that repo's CLAUDE.md, the personal memory index and business data, and the repo must be public. The secret regex (`:15`) only matches token shapes, so it will report "clean" on personal or client data. | Copy only the planning session by explicit file after a manual read, or redact it; do not glob `*antler-hack*`. Add a human-review step to the README before `git add`. |
| 2 | major | `DECISIONS.md:4-5, 11, 49, 57, 59` | The file ships as a draft: it says "pre-seeded proposals ... delete any that turn out unnecessary" and presents 38 decisions as made before any code exists. It also states measurements that have not been taken ("24 ms per hash measured" D3, "measured zero locally" D37). Judges read this file for "judgment calls"; unmeasured claims read as invented. | Reword the header, mark D1-D38 "proposed" until the implementing step, and delete the "measured" claims or replace them with real numbers at step 9/10. |
| 3 | major | `README.md:33, 48, 51, 54, 61` | Five unfilled `<...>` placeholders remain, one of them `<short tree, same as CLAUDE.md>`; "Known limitations" is a list of un-validated examples. Nothing tracks that these must be filled (`docs/review-log.md` is empty). A judge opening an early snapshot sees a template. | Log each placeholder in `docs/review-log.md` for step 10 (owner + step), and fill the Project layout now with the tree from `CLAUDE.md:14-18`. |
| 4 | major | `scripts/scan-secrets.sh:4-5` | The password pattern is case-sensitive and requires quotes after `=`/`:`. Repro: `printf 'POSTGRES_PASSWORD: "hunter2hunter2"\nDB_PASSWORD="hunter2hunter2"\n' \| grep -nEI "(password *[:=] *['\"][^'\"]{6,})"` prints nothing, so the typical `docker-compose.yml`/env-style secret is missed. The `grep -vE "^(docs/\|tests/\|...)"` also exempts all of `docs/` and `tests/` from the scan, which is where transcripts and fixtures land. | Add `-i`, allow optional quotes, and scan `docs/` too (use the `dev-only` marker for the intended exceptions). |
| 5 | major | `docs/plan/step-00-harness.md:168-169, 189-194` vs `git log -1` | Manual rows T00-01, 02, 04, 26, 27 are specified as "recorded in the commit message"; the commit message is the single line `feat(step0): harness, helpers, tooling`. Nothing proves `npm ci` from lockfile, the `enum` rejection (erasableSyntaxOnly) or the scan/save scripts' failure exit codes. Finding 4 shows T00-26 would have failed. | Run the five commands, record results in `docs/STATUS.md` step log, or convert T00-04/T00-26 into `tests/harness.test.ts` cases. |
| 6 | minor | `README.md:43`, `CLAUDE.md:24` vs `package.json:9-18` | `npm run load` is documented in two places and does not exist. Same for `docker-compose.yml` (README Run section) and `docs/addenda/` (`CLAUDE.md:3`, `HARNESS.md:13`, addendum skill). Expected to arrive in steps 1/9, but until then the commands are wrong. | Add a "(step 9)" marker, or add the script when step 9 lands; track in `docs/review-log.md`. |
| 7 | minor | `README.md:60` vs `DECISIONS.md:34` (D16) | Drift: README says "Expiry sweeper granularity is 1 s", D16 says a 500 ms sweeper. | Pick one value (config constant) and use it in both. |
| 8 | minor | `HARNESS.md:7` | Says pre-built pieces "are marked 'pre-existing' below"; grep finds no such marker. Also `HARNESS.md:6` states "Opus 5.5 (lead)" and the clumsy "(Opus 5.5 (lead), Sonnet subagents)... Sonnet subagents" repeats itself; verify the model name against the real sessions. Rows list `tests/load/` (`:26`) that does not exist and `docs/addenda/*` (`:13`). | Delete the "pre-existing" sentence or mark rows; confirm model; mark not-yet-existing paths "(created step N)". |
| 9 | minor | `package.json:20-23`, `DECISIONS.md` | `typescript ^7.0.2` (the plan said `^5`) and `@types/node` have no DECISIONS entry, though `CLAUDE.md:54` says "every dependency justified in DECISIONS.md". TS 7 works today (tsc exit 0) but is a surprise to a judge. | Add one D-entry: why TS 7 and `@types/node` 26, no runtime deps until step 1. |
| 10 | minor | `DECISIONS.md:49-59` | Structure: D36-D38 are appended after D35 with a stray blank line, outside any section heading; D38 (runtime choice) sits under "Operations". Commit is 11:37 yet entries say "reconciled 11:40" (D1, D3, D4, D6, D16). | Move D36-D38 under proper headings; fix or drop the timestamps. |
| 11 | minor | `tests/helpers.ts:181-182, 185` | `fanOut` returns `PromiseSettledResult<T>[]` but `histogram` takes `Res[]`; every conc test must unwrap (smoke test casts at `tests/conc/smoke.test.ts:17`). A rejected fetch is silently dropped from the count. | Add `fanOutRes(n, fn)` that returns `Res[]` and maps rejections to a `{status: 0}` entry, and use it in smoke. |
| 12 | minor | `tests/helpers.ts:139, 22` | `listAll` always appends `limit=`, so a path already carrying `limit` sends it twice; `api()` sets `content-type` when `contentType` is passed with a `FormData` `raw`, which would break the multipart boundary. | Skip `limit` if the path has it; ignore `contentType` for `FormData` (matters in step 7 uploads). |
| 13 | minor | `docs/review-log.md:1-2` | The review log is empty, but this report's minors and the step-10 TODOs (README placeholders, HARNESS tables, "How skills and subagents were used") need a home. | Append findings 6-12 and the HARNESS to-fill tables. |
| 14 | note | `tests/helpers.ts:216` | `startReceiver` binds `0.0.0.0` (needed for `host.docker.internal`); fine for a hackathon, mention in Known limitations if kept. | None. |
| 15 | note | repo root | No `.dockerignore` yet; step 1 should add it with `node_modules`, `docs`, `tests`. | None for step 0. |
| 16 | note | `tests/harness.test.ts:15-16` | `T00-03` fails on any Node other than 26 (even 27). Deliberate (Dockerfile `node:26-alpine`) but will red the suite on a newer laptop. | None. |

## Would a judge like this: 6 / 10

- Good: root `CLAUDE.md` is tight (65 lines), numbered hard rules, commands and gates, and every claim in it matches the compose/test files that exist.
- Good: helpers are one 240-line file, strict, self-asserting, with unit tests against a fake server; test names start with matrix ids; `expectError` pins the exact envelope.
- Good: harness is itself tested (`tests/harness.test.ts`), including agent frontmatter, link rot and checklist id uniqueness; the suite runs in under a second.
- Weak: the submission trio reads like a template (placeholders, "delete any that turn out unnecessary", unfilled tables, unmeasured claims). A judge sampling the repo at any commit sees an unfinished document.
- Weak: the chat-log tooling is the one item that can hurt (private data into a public repo) and the secret scan has a hole.

The single change that raises it most: fix finding 1 plus 2 (safe transcript handling, and an honest "proposed/decided" DECISIONS file), since a leaked private transcript or invented measurements cost more than any code-quality gain.

## Docs drift

- `README.md:60` (sweeper 1 s) vs `DECISIONS.md` D16 (500 ms).
- `README.md:43`, `CLAUDE.md:24`: `npm run load` not in `package.json`.
- `README.md` Run section: `docker-compose.yml` does not exist yet (step 1).
- `CLAUDE.md:3`, `HARNESS.md:13`, addendum skill: `docs/addenda/` does not exist yet.
- `HARNESS.md:7`: "marked pre-existing below" with no markers; `HARNESS.md:26`: `tests/load/` missing.
- `HARNESS.md:6`: model name and duplicated "Sonnet subagents" wording.
- `DECISIONS.md` D1/D3/D4/D6/D16 "reconciled 11:40" vs commit time 11:37; D3 and D37 claim measurements not taken.
- `docs/STATUS.md` still lists "Last green commit fa62627 (plans only)" although `f0d0539` is the step-0 commit.
- Step plan T00 rows 01/02/04/26/27 have no recorded evidence (finding 5).
