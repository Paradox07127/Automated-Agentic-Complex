#!/bin/bash
# Runs the motion service on this Mac: ARDY and its text encoder on MPS.
# usage: run_mac.sh PYTHON MODELS_DIR TOKEN_FILE PORT [server.py options, e.g. --text-idle-s 20]
# With --backend both, acts done on the spot come from Kimodo-SOMA-RP-v1.2 in MODELS_DIR (setup_mac.py --kimodo).
# MODELS_DIR is the models directory setup_mac.py made: ARDY-SOMA-RP-30FPS-KimodoRep-Horizon60 and Multilingual-kimodo.
set -euo pipefail
if [ $# -lt 4 ]; then
  echo "usage: $0 PYTHON MODELS_DIR TOKEN_FILE PORT [server.py options]" >&2
  exit 2
fi
python=$1 models=$2 token=$3 port=$4
shift 4
export CHECKPOINTS_DIR="$models" CHECKPOINT_DIR="$models" HF_HUB_OFFLINE=1 PYTORCH_ENABLE_MPS_FALLBACK=1
exec "$python" -I "$(dirname "$0")/server.py" --backend ardy --device mps --token-file "$token" --port "$port" \
  --text-model "$models/Multilingual-kimodo" "$@"
