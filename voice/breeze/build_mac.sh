#!/bin/bash
# build_mac.sh OUT_DIR: builds breeze-server for macOS arm64 (Metal + CPU, ggml linked statically with its Metal library
# embedded, no MP3 encoder) from the sources and patches pinned in lock.json, and writes OUT_DIR/breeze-server.
set -euo pipefail
[ $# -eq 1 ] || { echo "usage: $0 OUT_DIR" >&2; exit 2; }
HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
CACHE="$ROOT/.local/cache/breeze-build"
WORK="$CACHE/work"
mkdir -p "$1" "$CACHE/src"
OUT="$(cd "$1" && pwd)"
# Keeps git (git apply, ggml's commit probe) from finding the repository that holds the cache.
export GIT_CEILING_DIRECTORIES="$CACHE"
export ZERO_AR_DATE=1

lock() { python3 -I -c 'import functools, json, sys; print(functools.reduce(lambda d, k: d[k], sys.argv[2:], json.load(open(sys.argv[1], encoding="utf-8"))))' "$HERE/lock.json" "$@"; }
patch_list() { python3 -I -c 'import json, sys; [print(p["file"], p["sha256"]) for p in json.load(open(sys.argv[1], encoding="utf-8"))["patches"][sys.argv[2]]]' "$HERE/lock.json" "$1"; }
check_sha() { [ "$(shasum -a 256 "$1" | cut -d' ' -f1)" = "$2" ] || { echo "sha256 mismatch: $1" >&2; exit 1; }; }

# fetch NAME DIR: a clean export of NAME's pinned commit in DIR
fetch() {
    local url commit repo
    url="$(lock "$1" url)"; commit="$(lock "$1" commit)"; repo="$CACHE/src/$1-$commit"
    if [ ! -d "$repo/.git" ]; then
        rm -rf "$repo.tmp"
        git init -q "$repo.tmp"
        git -C "$repo.tmp" fetch -q --depth 1 "$url" "$commit"
        mv "$repo.tmp" "$repo"
    fi
    [ "$(git -C "$repo" rev-parse FETCH_HEAD)" = "$commit" ] || { echo "commit mismatch in $repo" >&2; exit 1; }
    mkdir -p "$2"
    git -C "$repo" archive "$commit" | tar -x -C "$2"
}

rm -rf "$WORK"
SRC="$WORK/Breeze-TTS-2.cpp"
fetch Breeze-TTS-2.cpp "$SRC"
# ggml is a submodule of Breeze-TTS-2.cpp, which git archive leaves empty.
fetch ggml "$SRC/$(lock ggml path)"
patch_list Breeze-TTS-2.cpp | while read -r file sha; do
    check_sha "$HERE/$file" "$sha"
    (cd "$SRC" && git apply "$HERE/$file")
done

MAP="-ffile-prefix-map=$WORK=/breeze-build"
cmake -S "$SRC" -B "$WORK/build" -DCMAKE_BUILD_TYPE=Release \
    -DCMAKE_OSX_ARCHITECTURES=arm64 -DCMAKE_OSX_DEPLOYMENT_TARGET=15.0 \
    -DCMAKE_C_FLAGS="$MAP" -DCMAKE_CXX_FLAGS="$MAP" \
    -DBREEZE_VULKAN=OFF -DBREEZE_MP3=OFF -DBREEZE_BUILD_SHARED=OFF -DBREEZE_BUILD_CLI=OFF \
    -DBUILD_SHARED_LIBS=OFF -DGGML_NATIVE=OFF -DGGML_METAL=ON -DGGML_METAL_EMBED_LIBRARY=ON \
    -DGGML_OPENMP=OFF > "$WORK/configure.log"
cmake --build "$WORK/build" --target breeze-server -j "$(sysctl -n hw.ncpu)" > "$WORK/build.log"

BIN="$WORK/build/breeze-server"
BAD="$(otool -L "$BIN" | tail -n +2 | awk '{print $1}' | grep -v -E '^(/usr/lib/|/System/Library/)' || true)"
[ -z "$BAD" ] || { echo "breeze-server links non-system libraries:" >&2; echo "$BAD" >&2; exit 1; }
cp "$BIN" "$OUT/breeze-server"
echo "$(shasum -a 256 "$OUT/breeze-server" | cut -d' ' -f1)  $(stat -f %z "$OUT/breeze-server") bytes  $OUT/breeze-server"
