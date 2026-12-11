#!/bin/bash
# build_mac.sh OUT_DIR: builds gsv_server for macOS arm64 (Metal + CPU, ggml linked statically) from the
# sources and patches pinned in lock.json, and writes OUT_DIR/gsv_server.
set -euo pipefail
[ $# -eq 1 ] || { echo "usage: $0 OUT_DIR" >&2; exit 2; }
HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
CACHE="$ROOT/.local/cache/gsv-build"
WORK="$CACHE/work"
mkdir -p "$1" "$CACHE/src"
OUT="$(cd "$1" && pwd)"
# Keeps git (git apply, ggml's commit probe) from finding the repository that holds the cache.
export GIT_CEILING_DIRECTORIES="$CACHE"
export ZERO_AR_DATE=1

lock() { python3 -I -c 'import functools, json, sys; print(functools.reduce(lambda d, k: d[k], sys.argv[2:], json.load(open(sys.argv[1], encoding="utf-8"))))' "$HERE/lock.json" "$@"; }
patch_list() { python3 -I -c 'import json, sys; [print(p["file"], p["sha256"]) for p in json.load(open(sys.argv[1], encoding="utf-8"))["patches"][sys.argv[2]]]' "$HERE/lock.json" "$1"; }
check_sha() { [ "$(shasum -a 256 "$1" | cut -d' ' -f1)" = "$2" ] || { echo "sha256 mismatch: $1" >&2; exit 1; }; }

# fetch NAME: a clean export of NAME's pinned commit in $WORK/NAME
fetch() {
    local url commit dir
    url="$(lock "$1" url)"; commit="$(lock "$1" commit)"; dir="$CACHE/src/$1-$commit"
    if [ ! -d "$dir/.git" ]; then
        rm -rf "$dir.tmp"
        git init -q "$dir.tmp"
        git -C "$dir.tmp" fetch -q --depth 1 "$url" "$commit"
        git -C "$dir.tmp" -c advice.detachedHead=false checkout -q FETCH_HEAD
        mv "$dir.tmp" "$dir"
    fi
    [ "$(git -C "$dir" rev-parse HEAD)" = "$commit" ] || { echo "commit mismatch in $dir" >&2; exit 1; }
    mkdir -p "$WORK/$1"
    git -C "$dir" archive "$commit" | tar -x -C "$WORK/$1"
}

rm -rf "$WORK"
fetch gsv.cpp
fetch llama.cpp

UP="$WORK/gsv.cpp/$(lock gsv.cpp upstream_patch path)"
check_sha "$UP" "$(lock gsv.cpp upstream_patch sha256)"
(cd "$WORK/llama.cpp" && git apply "$UP")
for tree in llama.cpp gsv.cpp; do
    patch_list "$tree" | while read -r file sha; do
        check_sha "$HERE/$file" "$sha"
        (cd "$WORK/$tree" && git apply "$HERE/$file")
    done
done

MAP="-ffile-prefix-map=$WORK=/gsv-build"
cmake -S "$WORK/gsv.cpp" -B "$WORK/build" -DCMAKE_BUILD_TYPE=Release \
    -DCMAKE_OSX_ARCHITECTURES=arm64 -DCMAKE_OSX_DEPLOYMENT_TARGET=15.0 \
    -DCMAKE_C_FLAGS="$MAP" -DCMAKE_CXX_FLAGS="$MAP" -DCMAKE_OBJC_FLAGS="$MAP" \
    -DGSV_LLAMA_DIR="$WORK/llama.cpp" -DGSV_GGML_LIB_DIR= -DGSV_BUILD_TESTS=OFF \
    -DBUILD_SHARED_LIBS=OFF -DGGML_NATIVE=OFF -DGGML_VULKAN=OFF -DGGML_METAL=ON -DGGML_METAL_EMBED_LIBRARY=ON \
    -DGGML_OPENMP=OFF -DCMAKE_DISABLE_FIND_PACKAGE_OpenMP=ON > "$WORK/configure.log"
cmake --build "$WORK/build" --target gsv_server -j "$(sysctl -n hw.ncpu)" > "$WORK/build.log"

BIN="$WORK/build/gsv_server"
BAD="$(otool -L "$BIN" | tail -n +2 | awk '{print $1}' | grep -v -E '^(/usr/lib/|/System/Library/)' || true)"
[ -z "$BAD" ] || { echo "gsv_server links non-system libraries:" >&2; echo "$BAD" >&2; exit 1; }
cp "$BIN" "$OUT/gsv_server"
echo "$(shasum -a 256 "$OUT/gsv_server" | cut -d' ' -f1)  $(stat -f %z "$OUT/gsv_server") bytes  $OUT/gsv_server"
