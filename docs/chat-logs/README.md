# Chat logs

Judges read these to see how the harness was used. Raw Claude Code transcripts (`.jsonl`) of the
build sessions started in this repo, saved at each review gate and at the end with
`scripts/save-chat-log.sh <label>`.

The script only catches token-shaped secrets. Before `git add`, a human reads every new transcript
for personal or third-party data. The planning session (10:45 to 11:40) ran from a different,
private repo and is **not** copied automatically: a redacted export goes in
`planning-session-redacted.md` after a manual read.
