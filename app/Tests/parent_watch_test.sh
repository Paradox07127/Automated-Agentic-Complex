#!/bin/bash
# A parent crash and an explicit stop must reap the whole process group even if it ignores SIGTERM.
set -euo pipefail
tests="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
watch="$(dirname "$tests")/Resources/parent_watch.py"
agentd="$(dirname "$(dirname "$tests")")/agent/agentd"
tick() { perl -e 'select(undef, undef, undef, 1)'; }
fail=0
# A command that ignores TERM and forks a worker that inherits that: writes "<sh pid> <sleep pid>" to its argument.
scratch="$(mktemp -d)" || exit 1
trap 'for f in "$scratch"/*.pids; do [ -s "$f" ] && kill -9 $(cat "$f") 2>/dev/null || true; done; rm -rf "$scratch"' EXIT
stubborn=(sh -c 'trap "" TERM; sleep 300 & echo $$ $! > "$1.tmp"; mv "$1.tmp" "$1"; wait' _)
started() { for i in 1 2 3; do [ -s "$1" ] && return 0; tick; done; echo "$2: command did not start"; fail=1; return 1; }
# Within 3 s (under the supervisor's 4 s before its SIGKILL), neither the sh nor its sleep is alive.
gone() { tick; tick; tick; for p in $(cat "$1"); do if kill -0 "$p" 2>/dev/null; then echo "$2: pid $p survived"; fail=1; fi; done; }

python3 -I "$watch" --agentd-dir "$agentd" --parent-pid $$ -- "${stubborn[@]}" "$scratch/c.pids" &
wpid=$!
if started "$scratch/c.pids" "SIGTERM, process group"; then
  kill -TERM "$wpid"
  gone "$scratch/c.pids" "SIGTERM, process group"
  if kill -0 "$wpid" 2>/dev/null; then echo "watcher still running 3 s after SIGTERM"; fail=1; kill -9 "$wpid"; fi
fi

bash -c 'python3 -I "$1" --agentd-dir "$2" --parent-pid $$ -- "${@:3}" & wait' _ "$watch" "$agentd" "${stubborn[@]}" "$scratch/d.pids" &
parent=$!
if started "$scratch/d.pids" "parent kill -9, process group"; then
  kill -9 "$parent"
  gone "$scratch/d.pids" "parent kill -9, process group"
fi

[ "$fail" = 0 ] && echo "PARENT-WATCH PASS" || { echo "PARENT-WATCH FAIL"; exit 1; }
