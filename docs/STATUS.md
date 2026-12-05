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
| Current step | 2, auth and orgs (step 1 committed, gate reviews running) |
| Last green commit | step 1 skeleton (see git log) |
| Stack running | yes, `docker compose up -d --build`, health 200 in ~8 s |
| Open blockers/majors | none |
| Addenda received | none |
| Next action | step 02 tests first, per docs/plan/step-02-auth-orgs.md; apply step-00 Spec Lawyer findings (D21 zero-amount ledger, codes visible to holder, 11th login 429, bad ids 404) |

## Step log

| Step | Status | Commit | Tests | Reviews | Notes |
|---|---|---|---|---|---|
| 0 harness | done 11:38 | (this commit) | 22/22 harness+helper tests | spec-lawyer, maintainer, grader running | |
| 1 skeleton | done 12:10 | (this commit) | 18 unit + 6 black-box + shell rows T01-14..21,24 by hand | spec-lawyer, adversary, chaos, maintainer running | T01-22 boot race and T01-23 cut (late) |
| 2 auth/orgs | todo | | | | |
| 3 events | todo | | | | |
| 4 orders | todo | | | | |
| 5 refunds/ledger | todo | | | | |
| 6 waitlist | todo | | | | |
| 7 check-in/CSV/covers | todo | | | | |
| 8 webhooks | todo | | | | |
| 9 load | todo | | | | |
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
