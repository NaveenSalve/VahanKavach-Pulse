#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"

python3 -m venv .venv
source .venv/bin/activate
python -m pip install --upgrade pip

# Install PyTorch (CUDA 12.1 if NVIDIA GPU detected, otherwise CPU wheel)
if command -v nvidia-smi >/dev/null 2>&1; then
  pip install torch torchvision --index-url https://download.pytorch.org/whl/cu121
else
  pip install torch torchvision --index-url https://download.pytorch.org/whl/cpu
fi
pip install -r requirements.txt

# Pre-download lightweight RT-DETR weights locally so runtime needs zero network access
MODEL_ID="${RTDETR_MODEL_ID:-PekingU/rtdetr_r18vd_coco_o365}"
python -c "
from transformers import RTDetrForObjectDetection, RTDetrImageProcessor
RTDetrImageProcessor.from_pretrained('${MODEL_ID}')
RTDetrForObjectDetection.from_pretrained('${MODEL_ID}')
print('Prefetched local model:', '${MODEL_ID}')
"

echo "Done! Start worker with:"
echo "  source cv_worker/.venv/bin/activate && HF_LOCAL_FILES_ONLY=1 python cv_worker/worker.py"
