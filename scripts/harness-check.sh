#!/usr/bin/env bash
# Every tracked harness path must be named in HARNESS.md or covered by a directory/glob row.
# Exit 1 and print the uncovered paths otherwise.
cd "$(dirname "$0")/.."
doc=HARNESS.md
missing=0
while IFS= read -r p; do
  [ -z "$p" ] && continue
  # exact name in backticks or plain text
  [ "$p" = "$doc" ] && continue   # the host file names itself implicitly
  esc=$(printf '%s' "$p" | sed 's/[][\.*^$/]/\\&/g')
  grep -qE -- "(^|[^A-Za-z0-9_./-])$esc([^A-Za-z0-9_-]|$)" "$doc" && continue
  # any ancestor directory named as `dir/`, `dir/*` or `dir/**`
  d=$p; covered=0
  while [ "$d" != "." ] && [ "$d" != "/" ]; do
    d=$(dirname "$d"); [ "$d" = "." ] && break
    grep -qE -- "$d/(\*|\*\*|[^A-Za-z0-9_.-])" "$doc" && { covered=1; break; }
    grep -qE -- "$d/\`" "$doc" && { covered=1; break; }
  done
  # glob rows on the file name: scripts/*.ts, tests/*.test.ts, src/**/*.test.ts, docker-compose*.yml
  if [ $covered -eq 0 ]; then
    dir=$(dirname "$p"); base=$(basename "$p")
    while IFS= read -r g; do
      case "$g" in *'*'*) ;; *) continue ;; esac
      # shellcheck disable=SC2254
      case "$p" in $g) covered=1; break ;; esac
      case "$base" in ${g##*/}) [ "${g%/*}" = "$dir" ] || [ "${g%/*}" = "${dir%%/*}/**" ] && { covered=1; break; } ;; esac
    done < <(grep -oE '`[A-Za-z0-9_./*-]+`' "$doc" | tr -d '`')
  fi
  [ $covered -eq 1 ] || { echo "uncovered: $p"; missing=1; }
done < <(git ls-files CLAUDE.md '.claude/**' 'docs/**' 'scripts/**' 'tests/**' HARNESS.md DECISIONS.md README.md Dockerfile 'docker-compose*.yml')
[ $missing -eq 0 ] && echo "harness-check: ok"
exit $missing
