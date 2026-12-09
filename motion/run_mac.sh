#!/bin/bash
# Runs the motion service on this Mac: ARDY on MPS with the in-process MLX 4-bit text encoder.
# usage: run_mac.sh PYTHON MODELS_DIR TOKEN_FILE PORT [server.py options, e.g. --text-idle-s 20]
# MODELS_DIR holds ARDY-SOMA-RP-30FPS-KimodoRep-Horizon60, Qwen3-8B-4bit and
# kimodo-qwen3-projection/qwen3_8b_projection.safetensors; embeddings are cached in MODELS_DIR/embed-cache.npz.
set -euo pipefail
if [ $# -lt 4 ]; then
  echo "usage: $0 PYTHON MODELS_DIR TOKEN_FILE PORT [server.py options]" >&2
  exit 2
fi
python=$1 models=$2 token=$3 port=$4
shift 4
export CHECKPOINTS_DIR="$models" HF_HUB_OFFLINE=1 PYTORCH_ENABLE_MPS_FALLBACK=1
exec "$python" -I "$(dirname "$0")/server.py" --backend ardy --device mps --token-file "$token" --port "$port" \
  --text-encoder mlx --text-model "$models/Qwen3-8B-4bit" \
  --text-projection "$models/kimodo-qwen3-projection/qwen3_8b_projection.safetensors" \
  --embed-cache "$models/embed-cache.npz" "$@"
