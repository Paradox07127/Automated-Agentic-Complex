#!/bin/bash
# Runs the motion service on this Mac: ARDY on MPS with the in-process Qwen3-Embedding-0.6B + adapter text encoder.
# usage: run_mac.sh PYTHON MODELS_DIR TOKEN_FILE PORT [server.py options, e.g. --text-idle-s 20]
# With --backend both, acts done on the spot come from Kimodo-SOMA-RP-v1.2 in MODELS_DIR (setup_mac.py --kimodo).
# MODELS_DIR holds ARDY-SOMA-RP-30FPS-KimodoRep-Horizon60, Qwen3-Embedding-0.6B, kimodo-qwen3-0.6b-adapter and
# Qwen3.5-2B-8bit (the MLX translator for Chinese prompts); embeddings are cached in
# MODELS_DIR/embed-cache-Qwen3-Embedding-0.6B-<hash>.npz (server.py adds the encoder's name).
set -euo pipefail
if [ $# -lt 4 ]; then
  echo "usage: $0 PYTHON MODELS_DIR TOKEN_FILE PORT [server.py options]" >&2
  exit 2
fi
python=$1 models=$2 token=$3 port=$4
shift 4
export CHECKPOINTS_DIR="$models" CHECKPOINT_DIR="$models" HF_HUB_OFFLINE=1 PYTORCH_ENABLE_MPS_FALLBACK=1
exec "$python" -I "$(dirname "$0")/server.py" --backend ardy --device mps --token-file "$token" --port "$port" \
  --text-encoder adapter --text-model "$models/Qwen3-Embedding-0.6B" \
  --text-projection "$models/kimodo-qwen3-0.6b-adapter/adapter.safetensors" \
  --translate-model "$models/Qwen3.5-2B-8bit" --embed-cache "$models/embed-cache.npz" "$@"
