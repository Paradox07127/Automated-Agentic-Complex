#!/bin/bash
# Builds the LZFSE decoder library keys_v2 loads (AAC_LZFSE_LIB) from lzfse/ to $1; writes nothing else.
set -euo pipefail
[ $# -eq 1 ] || { echo "usage: build_lzfse.sh <output.dylib>" >&2; exit 1; }
src=$(cd "$(dirname "$0")" && pwd)/lzfse
# Upstream code with its warnings off; only the LZFSE_API functions are exported.
clang -std=c99 -O2 -w -arch arm64 -mmacosx-version-min=15.0 -shared -fvisibility=hidden \
	"$src/lzfse_decode.c" "$src/lzfse_decode_base.c" "$src/lzfse_fse.c" "$src/lzvn_decode_base.c" -o "$1"
