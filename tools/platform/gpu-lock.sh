#!/bin/bash
# Usage: [AAC_LOCK=<name>] tools/platform/gpu-lock.sh [--yield] <label> <command...>
# Runs <command> while holding the named Mac lock of tools/platform/fifo_lock.py: first come, first served, and a waiter
# waits as long as it takes; there is no timeout.
# AAC_LOCK: gpu (default) for runs that start an app, player or probe window; any other name is its own lock.
# --yield: <command> is stopped whenever a run without --yield queues behind it and starts again once that one is done.
set -u
here=$(dirname "$0")
if [ "${1:-}" = --yield ]; then
  shift
  exec python3 -I "$here/fifo_lock.py" run --yield "${AAC_LOCK:-gpu}" "$@"
fi
exec python3 -I "$here/fifo_lock.py" run "${AAC_LOCK:-gpu}" "$@"
