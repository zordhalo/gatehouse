#!/usr/bin/env bash
# Copy Claude Code transcripts for this build into docs/chat-logs/ and scan them for secrets.
# Usage: scripts/save-chat-log.sh <label>   (e.g. step-04). Exit 1 = scrub before committing.
set -eu
label=${1:?label required}
out="$(cd "$(dirname "$0")/.." && pwd)/docs/chat-logs"
mkdir -p "$out"
n=0
# Only sessions started inside this repo. The planning session (started in another repo) is NOT
# globbed: it carries private context and is exported by hand after a manual read.
for dir in "$HOME"/.claude/projects/*zGithub-gatehouse*; do
  [ -d "$dir" ] || continue
  for f in "$dir"/*.jsonl; do
    [ -f "$f" ] || continue
    cp "$f" "$out/$(basename "$dir" | tail -c 40)-$(basename "$f")"; n=$((n+1))
  done
done
echo "copied $n transcript(s) to $out ($label)"
if grep -lE "Bearer [A-Za-z0-9_-]{40,}|sk-ant-[A-Za-z0-9_-]{20,}|ghp_[A-Za-z0-9]{36}|BEGIN [A-Z ]*PRIVATE KEY" "$out"/*.jsonl 2>/dev/null; then
  echo "save-chat-log: possible secrets in the files above, scrub before committing"; exit 1
fi
echo "save-chat-log: no token-shaped secrets found. Now READ the diff for personal/client data before git add."
