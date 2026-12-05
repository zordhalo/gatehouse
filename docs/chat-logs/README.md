# Chat logs

Judges read these to see how the harness was used. Raw Claude Code transcripts (`.jsonl`), saved at
each review gate and at the end with `scripts/save-chat-log.sh <label>`, which also scans them for
secrets. The planning session ran from the advance-labs worktree (`*antler-hack*`), the build
sessions from this repo (`*gatehouse*`); both are copied. Never commit a transcript before the script
reports clean.
