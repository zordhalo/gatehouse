#!/usr/bin/env bash
# Fails (exit 1) if a tracked file looks like it holds a real secret. Lines marked `dev-only` are allowed.
set -u
hits=$(git ls-files -z | xargs -0 grep -nEIi "(BEGIN [A-Z ]*PRIVATE KEY|password\"? *[:=] *['\"][^'\"]{6,}['\"]|sk_live_|AKIA[0-9A-Z]{16}|ghp_[A-Za-z0-9]{36})" 2>/dev/null \
  | grep -v "dev-only" | grep -vE "^(scripts/scan-secrets.sh|tests/helpers.test.ts|docs/(research|plan|reviews)/)")
if [ -n "$hits" ]; then echo "$hits"; echo "scan-secrets: possible secrets above"; exit 1; fi
echo "scan-secrets: clean"
