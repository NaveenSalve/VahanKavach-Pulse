# VahanKavach-Pulse — Local CV Worker (`cv_worker/`)

Isolated **localhost-only** Python inference service powering **RT-DETR** object detection and **OpenCV Farneback** optical flow on an NVIDIA RTX 3050 Laptop GPU (with automatic CUDA FP16 → FP32 → CPU fallback). The main backend, SQLite database, ByteTrack tracker, speed engine, risk engine, blind zones, and SOS state machine remain **100% Node.js / TypeScript**.

## License Audit

| Component | Repository / Source | License |
| --- | --- | --- |
| **RT-DETR** (`PekingU/rtdetr_r18vd_coco_o365` / `rtdetr_r50vd`) | https://github.com/lyuwenyu/RT-DETR | **Apache-2.0** |
| **ByteTrack** (2-stage + Kalman + Hungarian in `server/vision/byteTracker.ts`) | https://github.com/FoundationVision/ByteTrack | **MIT** |
| **OpenCV** (`opencv-python-headless`) | https://github.com/opencv/opencv | **Apache-2.0** |
| **Hugging Face Transformers** | https://github.com/huggingface/transformers | **Apache-2.0** |
| **FastAPI / Uvicorn** | https://github.com/tiangolo/fastapi | **MIT / BSD-3** |
| **NumPy / SciPy / psutil** | numpy / scipy / psutil | **BSD-3** |

## Setup & Reliable Startup (No Global Package Changes)

**Windows (PowerShell, RTX 3050 Laptop GPU or CPU fallback):**
```powershell
powershell -ExecutionPolicy Bypass -File .\cv_worker\setup.ps1
powershell -ExecutionPolicy Bypass -File .\cv_worker\start_worker.ps1
```

**Linux / macOS:**
```bash
chmod +x cv_worker/setup.sh cv_worker/start_worker.sh
./cv_worker/setup.sh
./cv_worker/start_worker.sh
```

`setup.ps1` / `setup.sh` create `cv_worker/.venv`, install pinned compatible PyTorch 2.5.1 wheels (`cu121` only when `nvidia-smi` succeeds, otherwise `cpu`), install pinned `requirements.txt` (`numpy<2.0`), verify all imports, print exact `torch.cuda.is_available()` status, and prefetch RT-DETR weights.

## Worker States & Lifecycle

- **`starting`** — HTTP server is bound on `127.0.0.1:8765` and RT-DETR is loading/warming up on a background thread.
- **`ready`** — RT-DETR loaded once, warm-up succeeded, serving `/detect` requests.
- **`degraded`** — Worker bound, but missing dependencies, CUDA/load failure, or offline cache error occurred (exact error reported in `/health.error`).
- **`unavailable`** — Node.js cannot reach `http://127.0.0.1:8765`.

Duplicate-process protection checks both TCP port availability and a PID lockfile before binding.

## Run Hardware Benchmark (RTX 3050 / CPU)
```powershell
.\cv_worker\.venv\Scripts\python.exe .\cv_worker\benchmark.py PekingU/rtdetr_r18vd_coco_o365
```

## IPC Contract (Loopback Only: `127.0.0.1:8765`)
- `GET /health` — `{ ok, status, ready, model, device, cuda_available, precision, gpu_name, gpu_memory_mb, model_load_time_ms, inference_count, uptime_sec, pid, error, warnings, classes }`
- `GET /ready` — `200` when ready (`503` otherwise with JSON `detail`)
- `POST /detect` — `{ image_base64, confidence_threshold }` → normalized bboxes (strict 6-class allowlist: `car`, `motorcycle`, `bus`, `truck`, `bicycle`, `person`) + `latency_ms`
- `POST /flow` — `{ prev_image_base64, curr_image_base64 }` → OpenCV Farneback global camera motion
- `POST /shutdown` — graceful shutdown via `uvicorn` `should_exit`
