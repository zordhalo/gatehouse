# Chat logs

How the harness was used, as Claude Code saw it. The whole build ran in **one** lead session (10:47 to ~15:00 ET,
`INDEX.md`), from planning through both addenda; ~100 subagents (research, test writers, module builders, review
gates) were spawned from it, and their briefs and results appear in the lead session as tool calls and their reports.

**How these files were made.** `scripts/export-chat-logs.ts` is an allow-list exporter, not a filter: it emits only
the human's typed prompts, the assistant's text, one line per tool call (tool name and a short description) and the
model per turn. It never emits system prompts, injected context, thinking, tool results or file contents. Every emitted
string is redacted (tokens, keys, secrets, connection strings, long hex runs, email addresses other than the
organiser's and test domains, home paths), plus a private deny-list of literals. `scripts/scrub-check.sh` then scans
the result and the repo docs (exit 0 at commit time), and a human read the prompts and spot-checked the rest before
`git add`. Raw `.jsonl` transcripts are never committed.
