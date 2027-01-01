#!/bin/bash
# Fetches the speech runtime ac-helper loads (SenseVoice.swift) into <ac-helper's folder>/speech/: sherpa-onnx's two dylibs
# and the Silero VAD model, each checked by its sha256 before use. Nothing of it is committed; with this release's files
# there it does nothing.
#
# Usage: third_party.sh <ac-helper's folder>
#
# sherpa-onnx v2.0.2, the macOS arm64 shared-library release without TTS (lib/libsherpa-onnx-c-api.dylib, Apache-2.0, and
# lib/libonnxruntime.dylib, ONNX Runtime 1.28.2, MIT), and Silero VAD (MIT), which splits speech into segments; NOTICE lists them.
# Sources/CSherpa holds the same release's c-api.h.
set -euo pipefail
speech="$1/speech"
releases=https://github.com/k2-fsa/sherpa-onnx/releases/download
name=sherpa-onnx-v2.0.2-osx-arm64-shared-no-tts-lib
[ "$(cat "$speech/release" 2>/dev/null)" != "$name" ] || exit 0

work=$(mktemp -d "$1/.speech-XXXXXX")
trap 'rm -rf "$work"' EXIT

pinned() {  # <url> <file> <sha256>
    curl --fail --silent --show-error --location --retry 3 --connect-timeout 30 --speed-limit 1024 --speed-time 60 --output "$2" "$1"
    echo "$3  $2" | shasum -a 256 --check --quiet
}

pinned "$releases/v2.0.2/$name.tar.bz2" "$work/lib.tar.bz2" 451f9fd778b32213ea9b590a2e1fef85c4c1b607c5f1b310f93a40b22fde85ae
mkdir "$work/speech"
pinned "$releases/asr-models/silero_vad.onnx" "$work/speech/silero_vad.onnx" 9e2449e1087496d8d4caba907f23e0bd3f78d91fa552479bb9c23ac09cbb1fd6
tar -xjf "$work/lib.tar.bz2" -C "$work/speech" --strip-components 2 "$name/lib/libsherpa-onnx-c-api.dylib" "$name/lib/libonnxruntime.dylib"
echo "$name" > "$work/speech/release"
rm -rf "$speech"
mv "$work/speech" "$speech"
