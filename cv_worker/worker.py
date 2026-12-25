"""
VahanKavach-Pulse — Isolated Local Computer Vision Inference Worker
====================================================================
Runs strictly on localhost (127.0.0.1:8765) as the local GPU/CPU RT-DETR
inference service for the Node.js VahanKavach-Pulse backend.

Key reliability guarantees:
  - Binds HTTP server immediately; loads RT-DETR once on a background thread
    so /health responds right away with status: starting | ready | degraded.
  - Safe CUDA FP16 -> CUDA FP32 -> CPU FP32 fallback on warm-up failures.
  - Single-instance PID lockfile + loopback port-conflict guard (prevents
    duplicate worker processes).
  - Lazy ML imports so missing packages surface clearly in /health instead
    of crashing silently before binding.
  - Strict 6-class COCO allowlist: car, motorcycle, bus, truck, bicycle, person.
  - Zero external/cloud inference calls; loopback hosts only.
"""

from __future__ import annotations

import atexit
import base64
import io
import os
import socket
import sys
import tempfile
import threading
import time
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any, Dict, List, Optional

# Strict allowlist mapping COCO labels -> VahanKavach ObjectClass
COCO_TO_VK_CLASS: Dict[str, str] = {
    "person": "person",
    "bicycle": "bicycle",
    "car": "car",
    "motorcycle": "motorcycle",
    "bus": "bus",
    "truck": "truck",
}

DEFAULT_MODEL_ID = os.environ.get("RTDETR_MODEL_ID", "PekingU/rtdetr_r18vd_coco_o365")
PREFER_FP16 = os.environ.get("RTDETR_FP16", "1").strip().lower() not in ("0", "false", "no")
LOCAL_ONLY = os.environ.get("HF_LOCAL_FILES_ONLY", "0").strip().lower() in ("1", "true", "yes")
DEFAULT_HOST = os.environ.get("CV_WORKER_HOST", "127.0.0.1").strip()
DEFAULT_PORT = int(os.environ.get("CV_WORKER_PORT", "8765"))
LOCK_FILE = Path(os.environ.get("CV_WORKER_LOCK_FILE", str(Path(tempfile.gettempdir()) / f"vk_cv_worker_{DEFAULT_PORT}.pid")))


def _log(msg: str) -> None:
    print(f"[cv_worker] {msg}", flush=True)


def _is_loopback(host: str) -> bool:
    return host.lower() in ("127.0.0.1", "localhost", "::1")


def is_port_in_use(host: str, port: int, timeout: float = 0.5) -> bool:
    """Returns True if another process is already accepting TCP connections on host:port."""
    family = socket.AF_INET6 if ":" in host else socket.AF_INET
    with socket.socket(family, socket.SOCK_STREAM) as sock:
        sock.settimeout(timeout)
        try:
            sock.connect((host, port))
            return True
        except OSError:
            return False


def acquire_instance_lock(host: str, port: int, lock_path: Path = LOCK_FILE) -> None:
    """Prevents duplicate worker instances on the same loopback port."""
    if is_port_in_use(host, port):
        raise RuntimeError(
            f"Port {port} on {host} is already in use (another CV worker or service may already be running). "
            f"Check http://{host}:{port}/health before starting a new instance."
        )

    if lock_path.exists():
        try:
            old_pid = int(lock_path.read_text(encoding="utf-8").strip())
            if old_pid > 0 and old_pid != os.getpid():
                # Verify if process is still alive (cross-platform safe check)
                alive = False
                if os.name == "nt":
                    import ctypes

                    kernel32 = ctypes.windll.kernel32
                    handle = kernel32.OpenProcess(0x1000, False, old_pid)  # PROCESS_QUERY_LIMITED_INFORMATION
                    if handle:
                        code = ctypes.c_ulong()
                        if kernel32.GetExitCodeProcess(handle, ctypes.byref(code)):
                            alive = code.value == 259  # STILL_ACTIVE
                        kernel32.CloseHandle(handle)
                else:
                    try:
                        os.kill(old_pid, 0)
                        alive = True
                    except OSError:
                        alive = False
                if alive:
                    raise RuntimeError(
                        f"Duplicate CV worker detected (PID {old_pid}, lock {lock_path}). "
                        f"Stop the existing worker before starting a new one."
                    )
                _log(f"Removing stale PID lock from exited process {old_pid}.")
        except ValueError:
            _log(f"Removing invalid lock file {lock_path}.")
        try:
            lock_path.unlink(missing_ok=True)
        except OSError:
            pass

    lock_path.write_text(str(os.getpid()), encoding="utf-8")

    def _cleanup() -> None:
        try:
            if lock_path.exists() and lock_path.read_text(encoding="utf-8").strip() == str(os.getpid()):
                lock_path.unlink(missing_ok=True)
        except OSError:
            pass

    atexit.register(_cleanup)


class WorkerState:
    def __init__(self) -> None:
        self.lock = threading.Lock()
        self.status: str = "starting"  # starting | ready | degraded | unavailable
        self.ready: bool = False
        self.error: Optional[str] = None
        self.warnings: List[str] = []
        self.model_id: str = DEFAULT_MODEL_ID
        self.device: str = "cpu"
        self.cuda_available: bool = False
        self.precision: str = "fp32"
        self.gpu_name: Optional[str] = None
        self.gpu_memory_mb: Optional[float] = None
        self.model_load_time_ms: Optional[float] = None
        self.inference_count: int = 0
        self.started_at: float = time.time()
        self.processor: Any = None
        self.model: Any = None
        self.torch_mod: Any = None
        self.pil_image_mod: Any = None
        self.cv2_mod: Any = None
        self.np_mod: Any = None
        self.server_ref: Any = None
        self._load_thread_started: bool = False


STATE = WorkerState()


def _load_and_warmup_on_device(
    torch_mod: Any,
    image_mod: Any,
    np_mod: Any,
    processor_cls: Any,
    model_cls: Any,
    model_id: str,
    device: str,
    use_fp16: bool,
    local_only: bool,
):
    processor = processor_cls.from_pretrained(model_id, local_files_only=local_only)
    model = model_cls.from_pretrained(model_id, local_files_only=local_only)
    model.to(device)
    if use_fp16 and device.startswith("cuda"):
        model.half()
    model.eval()

    dummy = image_mod.fromarray(np_mod.zeros((320, 320, 3), dtype=np_mod.uint8))
    inputs = processor(images=dummy, return_tensors="pt")
    inputs = {
        k: v.to(
            device,
            dtype=torch_mod.float16 if (use_fp16 and device.startswith("cuda") and v.is_floating_point()) else v.dtype,
        )
        for k, v in inputs.items()
    }
    with torch_mod.no_grad():
        outputs = model(**inputs)
    if device.startswith("cuda"):
        torch_mod.cuda.synchronize()
    # Sanity-check output has logits/pred_boxes
    if not hasattr(outputs, "logits") or not hasattr(outputs, "pred_boxes"):
        raise RuntimeError("RT-DETR model output missing expected logits/pred_boxes tensors.")
    return processor, model


def load_model_once() -> None:
    """Loads RT-DETR once with safe CUDA FP16 -> CUDA FP32 -> CPU FP32 fallback."""
    t0 = time.perf_counter()
    with STATE.lock:
        if STATE.ready and STATE.model is not None:
            return
        STATE.status = "starting"
        STATE.ready = False
        STATE.error = None
        STATE.warnings = []

    _log(f"Initializing RT-DETR worker (model={STATE.model_id}, prefer_fp16={PREFER_FP16}, local_only={LOCAL_ONLY})")

    try:
        import numpy as np_mod
        import torch as torch_mod
        from PIL import Image as pil_image_mod
        from transformers import RTDetrForObjectDetection, RTDetrImageProcessor
    except Exception as exc:
        err_msg = (
            f"Missing or incompatible Python CV dependency: {exc}. "
            "Run cv_worker/setup.ps1 (Windows) or cv_worker/setup.sh (Linux) to install pinned dependencies inside .venv."
        )
        _log(f"ERROR: {err_msg}")
        with STATE.lock:
            STATE.status = "degraded"
            STATE.ready = False
            STATE.device = "unavailable"
            STATE.precision = "unknown"
            STATE.error = err_msg
        return

    cv2_mod = None
    try:
        import cv2 as _cv2

        cv2_mod = _cv2
    except Exception as exc:
        warn = f"OpenCV unavailable (/flow disabled; Node.js SAD flow remains active): {exc}"
        _log(f"WARN: {warn}")
        with STATE.lock:
            STATE.warnings.append(warn)

    cuda_ok = False
    gpu_name: Optional[str] = None
    gpu_mem_mb: Optional[float] = None
    try:
        cuda_ok = bool(torch_mod.cuda.is_available())
        if cuda_ok:
            gpu_name = torch_mod.cuda.get_device_name(0)
            props = torch_mod.cuda.get_device_properties(0)
            gpu_mem_mb = round(props.total_memory / (1024 * 1024), 1)
            _log(f"CUDA detected: {gpu_name} ({gpu_mem_mb} MB VRAM)")
        else:
            _log("CUDA not available; using CPU fallback (FP32).")
    except Exception as exc:
        warn = f"CUDA initialization failed; falling back to CPU: {exc}"
        _log(f"WARN: {warn}")
        with STATE.lock:
            STATE.warnings.append(warn)
        cuda_ok = False

    attempts: List[tuple[str, bool, str]] = []
    if cuda_ok:
        if PREFER_FP16:
            attempts.append(("cuda:0", True, "fp16"))
        attempts.append(("cuda:0", False, "fp32"))
    attempts.append(("cpu", False, "fp32"))

    last_err: Optional[Exception] = None
    for device, use_fp16, prec in attempts:
        try:
            _log(f"Loading model '{STATE.model_id}' on {device} ({prec})...")
            processor, model = _load_and_warmup_on_device(
                torch_mod=torch_mod,
                image_mod=pil_image_mod,
                np_mod=np_mod,
                processor_cls=RTDetrImageProcessor,
                model_cls=RTDetrForObjectDetection,
                model_id=STATE.model_id,
                device=device,
                use_fp16=use_fp16,
                local_only=LOCAL_ONLY,
            )
            load_ms = round((time.perf_counter() - t0) * 1000.0, 1)
            with STATE.lock:
                STATE.torch_mod = torch_mod
                STATE.pil_image_mod = pil_image_mod
                STATE.np_mod = np_mod
                STATE.cv2_mod = cv2_mod
                STATE.processor = processor
                STATE.model = model
                STATE.device = device
                STATE.cuda_available = cuda_ok
                STATE.precision = prec
                STATE.gpu_name = gpu_name
                STATE.gpu_memory_mb = gpu_mem_mb
                STATE.model_load_time_ms = load_ms
                STATE.ready = True
                STATE.status = "ready"
                STATE.error = None
            _log(f"READY: {STATE.model_id} loaded on {device} ({prec}) in {load_ms}ms")
            return
        except Exception as exc:
            last_err = exc
            warn = f"Attempt failed on {device} ({prec}): {exc}"
            _log(f"WARN: {warn}")
            with STATE.lock:
                STATE.warnings.append(warn)
            if device.startswith("cuda"):
                try:
                    torch_mod.cuda.empty_cache()
                except Exception:
                    pass

    hint = (
        " If running offline, ensure weights were prefetched with HF_LOCAL_FILES_ONLY=0 first."
        if LOCAL_ONLY
        else " Verify network access during initial setup or run setup.ps1/setup.sh to prefetch weights."
    )
    err_msg = f"Failed to load RT-DETR ({STATE.model_id}): {last_err}.{hint}"
    _log(f"ERROR: {err_msg}")
    with STATE.lock:
        STATE.torch_mod = torch_mod
        STATE.cv2_mod = cv2_mod
        STATE.cuda_available = cuda_ok
        STATE.gpu_name = gpu_name
        STATE.gpu_memory_mb = gpu_mem_mb
        STATE.device = "unavailable"
        STATE.precision = "unknown"
        STATE.ready = False
        STATE.status = "degraded"
        STATE.error = err_msg


def start_background_loader() -> None:
    with STATE.lock:
        if STATE._load_thread_started:
            return
        STATE._load_thread_started = True
    t = threading.Thread(target=load_model_once, name="rtdetr-loader", daemon=True)
    t.start()


def build_health_payload() -> Dict[str, Any]:
    with STATE.lock:
        return {
            "ok": True,
            "status": STATE.status,  # starting | ready | degraded | unavailable
            "ready": STATE.ready,
            "model": STATE.model_id,
            "model_license": "Apache-2.0",
            "tracker": "ByteTrack (MIT)",
            "tracker_license": "MIT",
            "device": STATE.device,
            "cuda_available": STATE.cuda_available,
            "precision": STATE.precision,
            "gpu_name": STATE.gpu_name,
            "gpu_memory_mb": STATE.gpu_memory_mb,
            "model_load_time_ms": STATE.model_load_time_ms,
            "inference_count": STATE.inference_count,
            "uptime_sec": round(time.time() - STATE.started_at, 1),
            "pid": os.getpid(),
            "error": STATE.error,
            "warnings": list(STATE.warnings),
            "classes": list(COCO_TO_VK_CLASS.values()),
        }


# FastAPI app creation (lazy-safe import only when run as server)
try:
    from fastapi import FastAPI, HTTPException
    from pydantic import BaseModel, Field

    @asynccontextmanager
    async def lifespan(_app: FastAPI):
        start_background_loader()
        yield
        _log("Shutting down local CV worker cleanly.")

    app = FastAPI(title="VahanKavach-Pulse Local CV Worker", version="1.1.0", lifespan=lifespan)

    class DetectRequest(BaseModel):
        image_base64: str = Field(..., description="Base64-encoded JPEG/PNG image frame")
        confidence_threshold: float = Field(0.15, ge=0.05, le=0.95)

    class BBoxOut(BaseModel):
        ymin: float
        xmin: float
        ymax: float
        xmax: float

    class DetectionOut(BaseModel):
        object_class: str
        confidence: float
        bbox: BBoxOut
        label: str

    class DetectResponse(BaseModel):
        detections: List[DetectionOut]
        latency_ms: float
        model_version: str
        device: str
        precision: str
        width: int
        height: int

    class FlowRequest(BaseModel):
        prev_image_base64: str
        curr_image_base64: str
        grid_step: int = Field(24, ge=8, le=64)

    class FlowResponse(BaseModel):
        dx_norm: float
        dy_norm: float
        magnitude_norm: float
        inlier_ratio: float
        confidence: float
        is_unstable: bool
        latency_ms: float

    @app.get("/health")
    def health():
        return build_health_payload()

    @app.get("/ready")
    def ready():
        payload = build_health_payload()
        if not payload["ready"]:
            raise HTTPException(status_code=503, detail=payload["error"] or f"Worker status: {payload['status']}")
        return payload

    @app.post("/detect", response_model=DetectResponse)
    def detect(req: DetectRequest):
        with STATE.lock:
            is_ready = STATE.ready
            model = STATE.model
            processor = STATE.processor
            torch_mod = STATE.torch_mod
            image_mod = STATE.pil_image_mod
            device = STATE.device
            precision = STATE.precision
            cuda_available = STATE.cuda_available
            model_id = STATE.model_id
            err = STATE.error

        if not is_ready or model is None or processor is None or torch_mod is None or image_mod is None:
            raise HTTPException(status_code=503, detail=err or f"RT-DETR model not ready (status={STATE.status})")

        t0 = time.perf_counter()
        try:
            raw = base64.b64decode(req.image_base64)
            img = image_mod.open(io.BytesIO(raw)).convert("RGB")
        except Exception as exc:
            raise HTTPException(status_code=400, detail=f"Invalid image payload: {exc}")

        w, h = img.size
        use_fp16 = cuda_available and precision == "fp16"
        try:
            inputs = processor(images=img, return_tensors="pt")
            inputs = {
                k: v.to(device, dtype=torch_mod.float16 if (use_fp16 and v.is_floating_point()) else v.dtype)
                for k, v in inputs.items()
            }
            with torch_mod.no_grad():
                outputs = model(**inputs)
            if cuda_available:
                torch_mod.cuda.synchronize()

            # Convert fp16 outputs to fp32 before post-processing for cross-version safety
            if use_fp16 and hasattr(outputs, "logits") and hasattr(outputs, "pred_boxes"):
                outputs.logits = outputs.logits.float()
                outputs.pred_boxes = outputs.pred_boxes.float()

            target_sizes = torch_mod.tensor([[h, w]], device=device)
            results = processor.post_process_object_detection(
                outputs, target_sizes=target_sizes, threshold=req.confidence_threshold
            )[0]
        except Exception as exc:
            _log(f"ERROR during /detect inference: {exc}")
            raise HTTPException(status_code=500, detail=f"RT-DETR inference failed: {exc}")

        id2label = model.config.id2label
        detections: List[DetectionOut] = []
        for score, label_id, box in zip(results["scores"], results["labels"], results["boxes"]):
            coco_name = str(id2label.get(int(label_id), "")).lower()
            vk_cls = COCO_TO_VK_CLASS.get(coco_name)
            if not vk_cls:
                continue
            x0, y0, x1, y1 = [float(v) for v in box.tolist()]
            xmin = max(0.0, min(1.0, x0 / max(1, w)))
            ymin = max(0.0, min(1.0, y0 / max(1, h)))
            xmax = max(0.0, min(1.0, x1 / max(1, w)))
            ymax = max(0.0, min(1.0, y1 / max(1, h)))
            if xmax <= xmin + 0.01 or ymax <= ymin + 0.01:
                continue
            detections.append(
                DetectionOut(
                    object_class=vk_cls,
                    confidence=round(float(score), 3),
                    bbox=BBoxOut(
                        ymin=round(ymin, 4),
                        xmin=round(xmin, 4),
                        ymax=round(ymax, 4),
                        xmax=round(xmax, 4),
                    ),
                    label=f"{vk_cls} (RT-DETR)",
                )
            )

        with STATE.lock:
            STATE.inference_count += 1

        latency_ms = round((time.perf_counter() - t0) * 1000.0, 2)
        return DetectResponse(
            detections=detections,
            latency_ms=latency_ms,
            model_version=model_id,
            device=device,
            precision=precision,
            width=w,
            height=h,
        )

    @app.post("/flow", response_model=FlowResponse)
    def estimate_flow(req: FlowRequest):
        """OpenCV dense Farneback + median/MAD global camera motion estimation."""
        with STATE.lock:
            cv2_mod = STATE.cv2_mod
            np_mod = STATE.np_mod
        if cv2_mod is None or np_mod is None:
            raise HTTPException(status_code=503, detail="OpenCV/NumPy unavailable in this worker environment.")
        t0 = time.perf_counter()
        try:
            prev_arr = np_mod.frombuffer(base64.b64decode(req.prev_image_base64), dtype=np_mod.uint8)
            curr_arr = np_mod.frombuffer(base64.b64decode(req.curr_image_base64), dtype=np_mod.uint8)
            prev_img = cv2_mod.imdecode(prev_arr, cv2_mod.IMREAD_GRAYSCALE)
            curr_img = cv2_mod.imdecode(curr_arr, cv2_mod.IMREAD_GRAYSCALE)
            if prev_img is None or curr_img is None:
                raise ValueError("Unable to decode grayscale images")
        except Exception as exc:
            raise HTTPException(status_code=400, detail=f"Invalid flow payload: {exc}")

        h, w = prev_img.shape[:2]
        scale = min(1.0, 320.0 / max(1, w))
        pw, ph = max(32, int(w * scale)), max(24, int(h * scale))
        p_small = cv2_mod.resize(prev_img, (pw, ph))
        c_small = cv2_mod.resize(curr_img, (pw, ph))

        flow = cv2_mod.calcOpticalFlowFarneback(p_small, c_small, None, 0.5, 3, 15, 3, 5, 1.2, 0)
        step = max(2, req.grid_step // 2)
        dx = flow[::step, ::step, 0].reshape(-1)
        dy = flow[::step, ::step, 1].reshape(-1)

        med_dx = float(np_mod.median(dx))
        med_dy = float(np_mod.median(dy))
        dists = np_mod.hypot(dx - med_dx, dy - med_dy)
        mad = float(np_mod.median(dists))
        thresh = max(1.0, mad * 2.5)
        inliers = dists <= thresh
        inlier_ratio = float(np_mod.mean(inliers)) if dists.size else 0.0
        avg_dx = float(np_mod.mean(dx[inliers])) if np_mod.any(inliers) else 0.0
        avg_dy = float(np_mod.mean(dy[inliers])) if np_mod.any(inliers) else 0.0
        dx_norm = avg_dx / max(1, pw)
        dy_norm = avg_dy / max(1, ph)
        mag_norm = float(np_mod.hypot(dx_norm, dy_norm))
        confidence = round(max(0.0, min(1.0, inlier_ratio * 0.8 + 0.2)), 3)

        return FlowResponse(
            dx_norm=round(dx_norm, 5),
            dy_norm=round(dy_norm, 5),
            magnitude_norm=round(mag_norm, 5),
            inlier_ratio=round(inlier_ratio, 3),
            confidence=confidence,
            is_unstable=confidence < 0.45 or inlier_ratio < 0.45,
            latency_ms=round((time.perf_counter() - t0) * 1000.0, 2),
        )

    @app.post("/shutdown")
    def shutdown():
        srv = STATE.server_ref
        if srv is not None:
            srv.should_exit = True
            return {"shutting_down": True, "method": "uvicorn_should_exit"}
        # Fallback when invoked externally via `uvicorn worker:app`
        import signal

        def _stop() -> None:
            time.sleep(0.15)
            os.kill(os.getpid(), signal.SIGTERM)

        threading.Thread(target=_stop, daemon=True).start()
        return {"shutting_down": True, "method": "signal_term"}

except ImportError as _fastapi_err:  # pragma: no cover
    app = None  # type: ignore[assignment]
    _IMPORT_ERR = _fastapi_err


if __name__ == "__main__":  # pragma: no cover
    if app is None:
        print(
            "ERROR: FastAPI/Pydantic are not installed in this Python environment.\n"
            "Run cv_worker/setup.ps1 (Windows) or cv_worker/setup.sh (Linux) first.",
            file=sys.stderr,
        )
        sys.exit(1)

    if not _is_loopback(DEFAULT_HOST):
        print(
            f"ERROR: Refusing to bind CV worker to non-loopback host '{DEFAULT_HOST}'. "
            "Use 127.0.0.1 or localhost only.",
            file=sys.stderr,
        )
        sys.exit(1)

    try:
        acquire_instance_lock(DEFAULT_HOST, DEFAULT_PORT)
    except RuntimeError as exc:
        print(f"ERROR: {exc}", file=sys.stderr)
        sys.exit(2)

    try:
        import uvicorn
    except ImportError:
        print(
            "ERROR: uvicorn is not installed. Run cv_worker/setup.ps1 (Windows) or cv_worker/setup.sh (Linux).",
            file=sys.stderr,
        )
        sys.exit(1)

    _log(f"Starting isolated CV worker on http://{DEFAULT_HOST}:{DEFAULT_PORT} (PID {os.getpid()})")
    config = uvicorn.Config(app, host=DEFAULT_HOST, port=DEFAULT_PORT, log_level="info")
    server = uvicorn.Server(config)
    STATE.server_ref = server
    server.run()
