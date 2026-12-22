#!/bin/bash
# Builds the image library images.py loads to $1; writes nothing else.
set -euo pipefail
[ $# -eq 1 ] || { echo "usage: build.sh <output.dylib>" >&2; exit 1; }
src=$(cd "$(dirname "$0")" && pwd)
clang -std=c99 -O2 -DNDEBUG -w -arch arm64 -mmacosx-version-min=15.0 -shared -fvisibility=hidden "$src/image.c" "$src/bc7enc.c" -o "$1"
