# VahanKavach-Pulse Local CV Worker Launcher (Windows PowerShell)
$ErrorActionPreference = "Stop"
Set-Location $PSScriptRoot

$HostAddr = if ($env:CV_WORKER_HOST) { $env:CV_WORKER_HOST } else { "127.0.0.1" }
$Port = if ($env:CV_WORKER_PORT) { [int]$env:CV_WORKER_PORT } else { 8765 }
$VenvPy = Join-Path $PSScriptRoot ".venv\Scripts\python.exe"

if (-not (Test-Path $VenvPy)) {
  throw "Virtual environment not found at $VenvPy. Run .\cv_worker\setup.ps1 first."
}

# Check if a worker is already running on loopback port to avoid duplicate instances
try {
  $resp = Invoke-RestMethod -Uri "http://${HostAddr}:${Port}/health" -TimeoutSec 2 -ErrorAction Stop
  Write-Host "[start_worker] Worker already active at http://${HostAddr}:${Port} (status=$($resp.status), device=$($resp.device), model=$($resp.model))."
  exit 0
} catch {
  # Not running yet; continue
}

$env:CV_WORKER_HOST = $HostAddr
$env:CV_WORKER_PORT = "$Port"
if (-not $env:RTDETR_MODEL_ID) { $env:RTDETR_MODEL_ID = "PekingU/rtdetr_r18vd_coco_o365" }
if (-not $env:RTDETR_FP16) { $env:RTDETR_FP16 = "1" }

Write-Host "[start_worker] Starting RT-DETR worker at http://${HostAddr}:${Port} (model=$env:RTDETR_MODEL_ID)..."
& $VenvPy (Join-Path $PSScriptRoot "worker.py")
