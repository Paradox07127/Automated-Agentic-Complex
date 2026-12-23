#!/bin/bash
# Builds one of native_library's targets to $2: the tool fbx, or the library lzfse or image; writes nothing else.
set -euo pipefail
[ $# -eq 2 ] || { echo "usage: build.sh fbx|lzfse|image <output>" >&2; exit 1; }
here=$(cd "$(dirname "$0")" && pwd)
image=$here/../../model_import/native
build() { clang -std=c99 -O2 -arch arm64 -mmacosx-version-min=15.0 "$@"; }
# Upstream code with its warnings off; only the functions marked for export are exported.
library() { build -w -shared -fvisibility=hidden "$@"; }
case $1 in
fbx)
	build -DUFBX_NO_SUBDIVISION -DUFBX_NO_TESSELLATION -DUFBX_NO_GEOMETRY_CACHE -DUFBX_NO_SKINNING_EVALUATION \
		-DUFBX_NO_ANIMATION_BAKING -DUFBX_NO_FORMAT_OBJ "$here/ufbx.c" "$here/fbx_tool.c" -lm -o "$2" ;;
lzfse)
	library "$here"/lzfse/{lzfse_decode,lzfse_decode_base,lzfse_fse,lzvn_decode_base}.c -o "$2" ;;
image)
	library -DNDEBUG "$image/image.c" "$image/bc7enc.c" -o "$2" ;;
*)
	echo "build.sh: no target $1" >&2; exit 1 ;;
esac
