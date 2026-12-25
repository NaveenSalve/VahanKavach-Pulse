#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"

PY_BIN=""
for cand in python3.11 python3.12 python3.10 python3; do
  if command -v "$cand" >/dev/null 2>&1; then
    VER="$($cand -c 'import sys; print(f"{sys.version_info.major}.{sys.version_info.minor}")')"
    if [[ "$VER" =~ ^3\.(10|11|12)$ ]]; then
      PY_BIN="$cand"
      break
    fi
  fi
done
if [[ -z "$PY_BIN" ]]; then
  echo "ERROR: Python 3.10-3.12 is required." >&2
  exit 1
fi
echo "[setup] Using $PY_BIN"

if [[ ! -x ".venv/bin/python" ]]; then
  "$PY_BIN" -m venv .venv
fi
VENV_PY="./.venv/bin/python"
"$VENV_PY" -m pip install --upgrade pip setuptools wheel

if command -v nvidia-smi >/dev/null 2>&1 && nvidia-smi >/dev/null 2>&1; then
  echo "[setup] NVIDIA driver detected. Installing PyTorch 2.5.1 CUDA 12.1 wheels..."
  "$VENV_PY" -m pip install "torch==2.5.1" "torchvision==0.20.1" --index-url https://download.pytorch.org/whl/cu121 || \
    "$VENV_PY" -m pip install "torch==2.5.1" "torchvision==0.20.1" --index-url https://download.pytorch.org/whl/cpu
else
  echo "[setup] No NVIDIA GPU detected. Installing CPU-only PyTorch 2.5.1 wheels..."
  "$VENV_PY" -m pip install "torch==2.5.1" "torchvision==0.20.1" --index-url https://download.pytorch.org/whl/cpu
fi

"$VENV_PY" -m pip install -r requirements.txt

"$VENV_PY" -c "
import sys
for m in ['torch','torchvision','transformers','cv2','numpy','scipy','PIL','fastapi','uvicorn','pydantic','psutil']:
    mod = __import__(m)
    print(f'  OK   {m} ({getattr(mod, \"__version__\", \"?\")})')
import torch
print('CUDA available in PyTorch:', torch.cuda.is_available())
if torch.cuda.is_available():
    print('GPU:', torch.cuda.get_device_name(0))
"

MODEL_ID="${RTDETR_MODEL_ID:-PekingU/rtdetr_r18vd_coco_o365}"
"$VENV_PY" -c "
import os
from transformers import RTDetrForObjectDetection, RTDetrImageProcessor
m = os.environ.get('RTDETR_MODEL_ID', '${MODEL_ID}')
RTDetrImageProcessor.from_pretrained(m)
RTDetrForObjectDetection.from_pretrained(m)
print('Prefetched local model:', m)
" || echo "WARN: Prefetch failed; worker will retry on first startup."

echo "Done! Start worker with: ./cv_worker/start_worker.sh"
