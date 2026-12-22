#!/bin/bash
# Builds the fbx-model tool fbx.py runs to $1, with the motion importer's ufbx; writes nothing else.
set -euo pipefail
[ $# -eq 1 ] || { echo "usage: build_fbx.sh <output>" >&2; exit 1; }
here=$(cd "$(dirname "$0")" && pwd)
ufbx=$here/../../motion_import/native
clang -std=c99 -O2 -arch arm64 -mmacosx-version-min=15.0 -I"$ufbx" \
	-DUFBX_NO_SUBDIVISION -DUFBX_NO_TESSELLATION -DUFBX_NO_GEOMETRY_CACHE -DUFBX_NO_SCENE_EVALUATION \
	-DUFBX_NO_SKINNING_EVALUATION -DUFBX_NO_ANIMATION_BAKING -DUFBX_NO_FORMAT_OBJ \
	"$ufbx/ufbx.c" "$here/fbx_model.c" -lm -o "$1"
