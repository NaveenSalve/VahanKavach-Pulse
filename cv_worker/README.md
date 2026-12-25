# VahanKavach-Pulse — Local CV Worker (`cv_worker/`)

Optional isolated **localhost-only** Python inference service powering **RT-DETR** object detection and **OpenCV Farneback** optical flow on an NVIDIA RTX 3050 Laptop GPU (with automatic CPU fallback). The main backend, SQLite database, ByteTrack tracker, speed engine, risk engine, blind zones, and SOS state machine remain **100% Node.js / TypeScript**.

## License Audit

| Component | Repository / Source | License |
| --- | --- | --- |
| **RT-DETR** (`PekingU/rtdetr_r18vd_coco_o365` / `rtdetr_r50vd`) | https://github.com/lyuwenyu/RT-DETR | **Apache-2.0** |
| **ByteTrack** (2-stage + Kalman + Hungarian in `server/vision/byteTracker.ts`) | https://github.com/FoundationVision/ByteTrack | **MIT** |
| **OpenCV** (`opencv-python-headless`) | https://github.com/opencv/opencv | **Apache-2.0** |
| **Hugging Face Transformers** | https://github.com/huggingface/transformers | **Apache-2.0** |
| **FastAPI / Uvicorn** | https://github.com/tiangolo/fastapi | **MIT / BSD-3** |
| **NumPy / SciPy** | numpy / scipy | **BSD-3** |

## Setup & Offline Start

**Linux / macOS:**
```bash
chmod +x cv_worker/setup.sh
./cv_worker/setup.sh
source cv_worker/.venv/bin/activate
HF_LOCAL_FILES_ONLY=1 python cv_worker/worker.py
```

**Windows (PowerShell, RTX 3050 Laptop GPU):**
```powershell
.\cv_worker\setup.ps1
.\cv_worker\.venv\Scripts\Activate.ps1
$env:HF_LOCAL_FILES_ONLY="1"
python cv_worker\worker.py
```

## Run RTX 3050 Hardware Benchmark
```bash
python cv_worker/benchmark.py PekingU/rtdetr_r18vd_coco_o365
```

## IPC Contract (Loopback Only: `127.0.0.1:8765`)
- `GET /health` — process status, device, CUDA flag, precision, GPU name/VRAM
- `GET /ready` — `200` when RT-DETR weights are loaded and warmed up (`503` otherwise)
- `POST /detect` — `{ image_base64, confidence_threshold }` → normalized bboxes (strict 6-class allowlist: `car`, `motorcycle`, `bus`, `truck`, `bicycle`, `person`) + `latency_ms`
- `POST /flow` — `{ prev_image_base64, curr_image_base64 }` → OpenCV Farneback global camera motion (`dx_norm`, `dy_norm`, `inlier_ratio`, `confidence`, `is_unstable`)
- `POST /shutdown` — graceful termination

## Honest Limitations
- Pretrained COCO RT-DETR detects standard road-user classes only. It does **not** natively classify fallen riders, collisions, or near-misses.
- Video frames are never sent outside `127.0.0.1`. Node.js refuses non-loopback `CV_WORKER_URL` values.
