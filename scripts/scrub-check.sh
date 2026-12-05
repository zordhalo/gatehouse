#!/usr/bin/env bash
# Net for the chat-log export. Exit 1 on any hit; each hit prints file:line.
# A human skim of a few logs is still the real check.
cd "$(dirname "$0")/.."
hits=0
logs=${CHAT_LOGS_DIR:-docs/chat-logs}
sec='(^|[^A-Za-z0-9])(Bearer[ ]+[A-Za-z0-9._~+/=-]{8,}|whsec_[A-Za-z0-9+/=_-]{8,}|sk-ant-[A-Za-z0-9_-]{8,}|sk-[A-Za-z0-9_-]{16,}|gh[po]_[A-Za-z0-9]{8,}|github_pat_[A-Za-z0-9_]{8,}|xox[abprs]-[A-Za-z0-9-]{8,}|AKIA[0-9A-Z]{16}|eyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*|postgres(ql)?://[^[ ]+|[0-9a-fA-F]{32,})|(password|secret|token|api_key|authorization)["'"'"']?[ ]*[:=][ ]*["'"'"']?[^[ "'"'"',;]'
report() { # $1 = label, $2 = hit lines (empty = none)
  [ -z "$2" ] && return
  echo "scrub-check: $1"; echo "$2"; hits=1
}

if [ -d "$logs" ]; then
  report "(a) secret-shaped text" "$(grep -rEn "$sec" "$logs")"
  report "(c) private-context markers" "$(grep -rEn 'system-reminder|MEMORY\.md|claude-mem|Advance Labs|advancelabs' "$logs")"
  report "(d) raw .jsonl present" "$(find "$logs" -name '*.jsonl')"
fi

deny="$HOME/.gatehouse-deny.txt"
if [ -f "$deny" ]; then
  tmp=$(mktemp); grep -v '^[[:space:]]*$' "$deny" > "$tmp"
  if [ -s "$tmp" ]; then
    targets=(); for t in README.md HARNESS.md DECISIONS.md docs; do [ -e "$t" ] && targets+=("$t"); done
    [ ${#targets[@]} -gt 0 ] && report "(b) deny-list term" "$(grep -rinF -f "$tmp" "${targets[@]}")"
  fi
  rm -f "$tmp"
fi

report "(e) tracked sensitive-looking file" "$(git ls-files | grep -iE '\.env|\.seed\.json|\.pem|id_rsa|credentials')"

[ $hits -eq 0 ] && echo "scrub-check: clean"
exit $hits
