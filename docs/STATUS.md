# Build status (handoff file)

**Any new session, on any account, reads this file first.** It is the single source of truth for
where the build is. Update it in the same commit as every step's work, then push.

## Resume prompt (paste into a fresh Claude Code session started in `~/zGithub/gatehouse`)

```
We're mid-build on Gatehouse for a hackathon (freeze 19:00 ET). Read docs/STATUS.md, then
docs/plan/README.md, then the plan file for the current step. Run `git log --oneline -15` and
`git status`. Confirm the stack is up (`docker compose ps`, curl localhost:8080/api/health).
Continue the current step from its first unchecked exit criterion. Update docs/STATUS.md and push
after each commit.
```

## Current state

| Field | Value |
|---|---|
| Current step | 10 hardening/docs; addendum A + step 8 review gate running |
| Last green commit | feat(addendum-01) 0d843db: 678 pass / 25 skipped on a fresh boot; step 9 load all p95 < 105 ms; storm OK; restarts OK |
| Stack running | yes, `docker compose up -d --build`, health 200 in ~8 s |
| Open blockers/majors | none |
| Addenda received | A (teams) at 12:59 ET: raw + analysis docs/addenda/01-teams.md, research docs/research/addendum-01/ |
| Next action | Process addendum-01 gate reports (docs/reviews/addendum-01-*.md); step 10 sweep (chat logs, secret scan, final README check); final push before 18:50 ET; draft submission email (never send). |

## Step log

| Step | Status | Commit | Tests | Reviews | Notes |
|---|---|---|---|---|---|
| 0 harness | done 11:38 | (this commit) | 22/22 harness+helper tests | spec-lawyer, maintainer, grader running | |
| 1 skeleton | done 12:10 | (this commit) | 18 unit + 6 black-box + shell rows T01-14..21,24 by hand | spec-lawyer, adversary, chaos, maintainer running | T01-22 boot race and T01-23 cut (late) |
| 2 auth/orgs | done 12:00 | feat(step2) | 37 black-box + conc | gate clean (0 blocker/major), minors fixed | |
| 3 events | done 12:07 | feat(step3) | 56 + 33 grader | gate clean, 2 minors fixed in step 4 commit | |
| 4 orders | done 13:25 | feat(step4) | 60 new (orders, payments, reads, conc, slow) | gate running | invariants script I1-I6 |
| 5 refunds/ledger | done | 84c97dc | 51 new | gate not yet run | D64-D68 |
| 6 waitlist | done | d6e02ba | 44 new | gate not yet run | D69-D70 |
| 7 check-in/CSV/covers | done | 1376286 | 51 + 48 grader | gate: 1 blocker + 1 major fixed (721eb25) | D71-D75 |
| 8 webhooks | done | see log | 53 + SSRF unit | gate pending (with addendum gate) | D77-D80 |
| 9 load | done | see log | load table in README, storm OK, kill -9/db restart/graceful stop OK | | |
| 10 hardening/docs | todo | | | | |
| 11 post-quantum | todo (after freeze) | | | | |

## Account-swap notes

- Everything that matters is in this repo and pushed: spec, research, plans, decisions, reviews,
  code, tests. Nothing lives only in a chat.
- Claude Code transcripts, `~/.claude` settings, skills and memory are local files and survive a
  `/login` to another account on this machine. `claude --resume` lists earlier sessions.
- Reviewer and builder subagents are stateless: re-spawn them from `docs/plan/review-protocol.md`.
- Background agents that were running when limits hit are lost: check `docs/reviews/` for what
  landed, and re-run the missing ones.
- Chat logs for submission: copy every session in `~/.claude/projects/*gatehouse*/` (both
  accounts' sessions land in the same folder when run from this repo) in step 10.
