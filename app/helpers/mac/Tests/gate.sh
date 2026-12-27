#!/bin/bash
# A standalone run builds the helper. The gate builds it once for both Electron and this replay.
cd "$(dirname "$0")/.." || exit 1
if [ "${1:-}" != "--built" ] && ! build=$(swift build -c release 2>&1); then
  printf '%s\n' "$build" | tail -20
  echo "HELPER-MAC: FAIL swift build"
  exit 1
fi
# The replay checks SenseVoice only where its model is; the libraries lie beside the model, once for every worktree.
models=$(cd ../../.. && pwd)/.local/cache/helper-models
if [ -d "$models/sensevoice-c71f0ce0" ] && [ ! -e .build/release/speech ]; then
  bash third_party.sh "$models" && ln -s "$models/speech" .build/release/speech
fi
unit=$(swift test 2>&1)
unit_rc=$?
executed=$(printf '%s\n' "$unit" | grep -E 'Executed [0-9]+ tests?' | tail -1)
tests=$(printf '%s\n' "$executed" | sed -nE 's/.*Executed ([0-9]+) tests?.*/\1/p')
skipped=$(printf '%s\n' "$executed" | sed -nE 's/.*with ([0-9]+) tests? skipped.*/\1/p')
failures=$(printf '%s\n' "$executed" | sed -nE 's/.*[^0-9]([0-9]+) failures?.*/\1/p')
if [ $unit_rc -ne 0 ] || [ "${tests:-0}" -eq 0 ]; then
  printf '%s\n' "$unit" | grep -E 'error:' | head -8
  echo "HELPER-MAC: FAIL swift test ${tests:-0} tests, ${failures:-?} failed"
  exit 1
fi
replay=$(python3 -I Tests/replay.py)
replay_rc=$?
printf '%s\n' "$replay" | sed '$d'
echo "$(printf '%s\n' "$replay" | tail -1); swift test ${tests} tests, ${skipped:-0} skipped, ${failures:-0} failed"
exit $replay_rc
