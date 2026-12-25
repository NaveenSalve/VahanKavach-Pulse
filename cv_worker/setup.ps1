# VahanKavach-Pulse Local CV Worker Setup (Windows + NVIDIA RTX 3050 Laptop GPU)
$ErrorActionPreference = "Stop"
Set-Location $PSScriptRoot

python -m venv .venv
.\.venv\Scripts\Activate.ps1
python -m pip install --upgrade pip

if (Get-Command nvidia-smi -ErrorAction SilentlyContinue) {
  pip install torch torchvision --index-url https://download.pytorch.org/whl/cu121
} else {
  pip install torch torchvision --index-url https://download.pytorch.org/whl/cpu
}
pip install -r requirements.txt

$ModelId = if ($env:RTDETR_MODEL_ID) { $env:RTDETR_MODEL_ID } else { "PekingU/rtdetr_r18vd_coco_o365" }
python -c "from transformers import RTDetrForObjectDetection, RTDetrImageProcessor; RTDetrImageProcessor.from_pretrained('$ModelId'); RTDetrForObjectDetection.from_pretrained('$ModelId'); print('Prefetched:', '$ModelId')"

Write-Host "Done! Start worker with:"
Write-Host "  .\cv_worker\.venv\Scripts\Activate.ps1; `$env:HF_LOCAL_FILES_ONLY='1'; python cv_worker\worker.py"
