#!/bin/bash
# Runs the motion service on this Mac: ARDY on MPS with the in-process MLX 8-bit (6-bit at 16 GB or less) text encoder.
# usage: run_mac.sh PYTHON MODELS_DIR TOKEN_FILE PORT [server.py options, e.g. --text-idle-s 20]
# MODELS_DIR holds ARDY-SOMA-RP-30FPS-KimodoRep-Horizon60, Qwen3-8B-8bit (Qwen3-8B-6bit on a Mac with 16 GB or less)
# and kimodo-qwen3-projection/qwen3_8b_projection.safetensors; embeddings are cached per encoder in
# MODELS_DIR/embed-cache-<encoder>.npz (server.py adds the encoder's name), since another quantization encodes a prompt
# differently.
set -euo pipefail
if [ $# -lt 4 ]; then
  echo "usage: $0 PYTHON MODELS_DIR TOKEN_FILE PORT [server.py options]" >&2
  exit 2
fi
python=$1 models=$2 token=$3 port=$4
shift 4
export CHECKPOINTS_DIR="$models" HF_HUB_OFFLINE=1 PYTORCH_ENABLE_MPS_FALLBACK=1
# 8-bit peaks at about 11 GB with ARDY, near a 16 GB Mac's GPU working set; 6-bit peaks at about 9 GB.
text=Qwen3-8B-8bit
if [ "$(sysctl -n hw.memsize)" -le $((16 * 1024 * 1024 * 1024)) ]; then text=Qwen3-8B-6bit; fi
exec "$python" -I "$(dirname "$0")/server.py" --backend ardy --device mps --token-file "$token" --port "$port" \
  --text-encoder mlx --text-model "$models/$text" \
  --text-projection "$models/kimodo-qwen3-projection/qwen3_8b_projection.safetensors" \
  --embed-cache "$models/embed-cache.npz" "$@"
