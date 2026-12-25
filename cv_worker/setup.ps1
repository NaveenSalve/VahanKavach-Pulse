# VahanKavach-Pulse Local CV Worker Setup (Windows + NVIDIA RTX 3050 / CPU Fallback)
# Creates an isolated .venv and invokes .venv\Scripts\python.exe directly so it
# never depends on PowerShell ExecutionPolicy or modifies global Python packages.
$ErrorActionPreference = "Stop"
Set-Location $PSScriptRoot

function Find-Python {
  foreach ($cmd in @("py -3.11", "py -3.12", "py -3.10", "py -3", "python")) {
    try {
      $parts = $cmd -split " "
      if ($parts.Length -eq 2) {
        $ver = & $parts[0] $parts[1] -c "import sys; print(f'{sys.version_info.major}.{sys.version_info.minor}')" 2>$null
      } else {
        $ver = & $parts[0] -c "import sys; print(f'{sys.version_info.major}.{sys.version_info.minor}')" 2>$null
      }
      if ($LASTEXITCODE -eq 0 -and $ver -match "^3\.(10|11|12)$") {
        return $cmd
      }
    } catch { }
  }
  throw "Python 3.10, 3.11, or 3.12 not found. Install Python 3.11 (64-bit) from https://www.python.org/downloads/windows/ and re-run setup.ps1."
}

$PyCmd = Find-Python
Write-Host "[setup] Using Python launcher: $PyCmd"

if (-not (Test-Path ".venv\Scripts\python.exe")) {
  Write-Host "[setup] Creating isolated virtual environment at cv_worker\.venv ..."
  $parts = $PyCmd -split " "
  if ($parts.Length -eq 2) { & $parts[0] $parts[1] -m venv .venv } else { & $parts[0] -m venv .venv }
  if ($LASTEXITCODE -ne 0) { throw "Failed to create virtual environment." }
} else {
  Write-Host "[setup] Reusing existing cv_worker\.venv"
}

$VenvPy = Join-Path $PSScriptRoot ".venv\Scripts\python.exe"
if (-not (Test-Path $VenvPy)) { throw "Virtual environment python.exe missing at $VenvPy" }

Write-Host "[setup] Upgrading pip/setuptools/wheel inside .venv ..."
& $VenvPy -m pip install --upgrade pip setuptools wheel
if ($LASTEXITCODE -ne 0) { throw "Failed to upgrade pip inside .venv." }

# Install PyTorch first with matching CUDA 12.1 or CPU wheel
$HasNvidia = $false
if (Get-Command nvidia-smi -ErrorAction SilentlyContinue) {
  & nvidia-smi *> $null
  if ($LASTEXITCODE -eq 0) { $HasNvidia = $true }
}

if ($HasNvidia) {
  Write-Host "[setup] NVIDIA driver detected via nvidia-smi. Installing PyTorch CUDA 12.1 wheels (2.5.1) ..."
  & $VenvPy -m pip install "torch==2.5.1" "torchvision==0.20.1" --index-url https://download.pytorch.org/whl/cu121
  if ($LASTEXITCODE -ne 0) {
    Write-Warning "[setup] CUDA 12.1 wheel install failed. Falling back to CPU PyTorch wheels."
    & $VenvPy -m pip install "torch==2.5.1" "torchvision==0.20.1" --index-url https://download.pytorch.org/whl/cpu
    if ($LASTEXITCODE -ne 0) { throw "Failed to install PyTorch CPU wheels." }
  }
} else {
  Write-Host "[setup] No NVIDIA GPU detected via nvidia-smi. Installing CPU-only PyTorch wheels (2.5.1) ..."
  & $VenvPy -m pip install "torch==2.5.1" "torchvision==0.20.1" --index-url https://download.pytorch.org/whl/cpu
  if ($LASTEXITCODE -ne 0) { throw "Failed to install PyTorch CPU wheels." }
}

Write-Host "[setup] Installing pinned non-torch dependencies from requirements.txt ..."
& $VenvPy -m pip install --no-build-isolation -r requirements.txt
if ($LASTEXITCODE -ne 0) { throw "Failed to install requirements.txt dependencies." }

Write-Host "[setup] Verifying imports and CUDA availability ..."
& $VenvPy -c @"
import sys
required = ['torch', 'torchvision', 'transformers', 'cv2', 'numpy', 'scipy', 'PIL', 'fastapi', 'uvicorn', 'pydantic', 'psutil']
missing = []
for name in required:
    try:
        mod = __import__(name)
        print(f'  OK   {name} ({getattr(mod, "__version__", "?")})')
    except Exception as e:
        print(f'  FAIL {name}: {e}')
        missing.append(name)
if missing:
    sys.exit(1)
import torch
cuda_ok = torch.cuda.is_available()
print(f'CUDA available in PyTorch: {cuda_ok}')
if cuda_ok:
    print(f'GPU: {torch.cuda.get_device_name(0)}')
else:
    print('Running in CPU fallback mode (no GPU acceleration claimed).')
"@
if ($LASTEXITCODE -ne 0) { throw "Dependency import verification failed." }

$ModelId = if ($env:RTDETR_MODEL_ID) { $env:RTDETR_MODEL_ID } else { "PekingU/rtdetr_r18vd_coco_o365" }
Write-Host "[setup] Prefetching RT-DETR weights locally: $ModelId ..."
& $VenvPy -c "import os; from transformers import RTDetrForObjectDetection, RTDetrImageProcessor; m=os.environ.get('RTDETR_MODEL_ID','PekingU/rtdetr_r18vd_coco_o365'); RTDetrImageProcessor.from_pretrained(m); RTDetrForObjectDetection.from_pretrained(m); print('Prefetched:', m)"
if ($LASTEXITCODE -ne 0) {
  Write-Warning "[setup] Model prefetch failed (check internet/firewall). Worker will attempt download on first start."
}

Write-Host ""
Write-Host "Setup complete! Start the local CV worker with:"
Write-Host "  .\cv_worker\start_worker.ps1"
Write-Host "Run hardware benchmark with:"
Write-Host "  .\cv_worker\.venv\Scripts\python.exe .\cv_worker\benchmark.py $ModelId"
