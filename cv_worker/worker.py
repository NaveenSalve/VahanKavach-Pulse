"""
VahanKavach-Pulse — Isolated Local Computer Vision Inference Worker
====================================================================
Runs strictly on localhost (127.0.0.1:8765) as an optional GPU/CPU inference
backend for the Node.js VahanKavach-Pulse server.

Open-source stack & verified licenses:
  - RT-DETR (PekingU/rtdetr_r18vd_coco_o365 or rtdetr_r50vd): Apache-2.0
  - ByteTrack tracking concepts (optional, Node.js also runs ByteTrack): MIT
  - Hugging Face Transformers: Apache-2.0
  - OpenCV (opencv-python-headless): Apache-2.0
  - FastAPI / Uvicorn / Pydantic: MIT / BSD-3

Important limitations:
  - Pretrained COCO RT-DETR detects standard road-user classes only:
    car, motorcycle, bus, truck, bicycle, person.
  - It does NOT natively detect fallen riders, collisions, or near-misses.
  - No video frames are ever transmitted outside localhost.
"""

from __future__ import annotations

import base64
import io
import os
import signal
import sys
import time
from typing import Dict, List, Optional

import cv2
import numpy as np
import torch
from fastapi import FastAPI, HTTPException
from PIL import Image
from pydantic import BaseModel, Field
from transformers import RTDetrForObjectDetection, RTDetrImageProcessor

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
PREFER_FP16 = os.environ.get("RTDETR_FP16", "1").strip() not in ("0", "false", "False")
LOCAL_ONLY = os.environ.get("HF_LOCAL_FILES_ONLY", "0").strip() in ("1", "true", "True")

app = FastAPI(title="VahanKavach-Pulse Local CV Worker", version="1.0.0")


class WorkerState:
    ready: bool = False
    error: Optional[str] = None
    model_id: str = DEFAULT_MODEL_ID
    device: str = "cpu"
    cuda_available: bool = False
    precision: str = "fp32"
    gpu_name: Optional[str] = None
    gpu_memory_mb: Optional[float] = None
    processor: Optional[RTDetrImageProcessor] = None
    model: Optional[RTDetrForObjectDetection] = None


STATE = WorkerState()


def load_model_once() -> None:
    if STATE.ready and STATE.model is not None:
        return
    try:
        cuda_ok = torch.cuda.is_available()
        STATE.cuda_available = cuda_ok
        if cuda_ok:
            STATE.device = "cuda:0"
            STATE.gpu_name = torch.cuda.get_device_name(0)
            props = torch.cuda.get_device_properties(0)
            STATE.gpu_memory_mb = round(props.total_memory / (1024 * 1024), 1)
            STATE.precision = "fp16" if PREFER_FP16 else "fp32"
        else:
            STATE.device = "cpu"
            STATE.precision = "fp32"

        processor = RTDetrImageProcessor.from_pretrained(
            STATE.model_id, local_files_only=LOCAL_ONLY
        )
        model = RTDetrForObjectDetection.from_pretrained(
            STATE.model_id, local_files_only=LOCAL_ONLY
        )
        model.to(STATE.device)
        if cuda_ok and PREFER_FP16:
            model.half()
        model.eval()

        # Verify actual execution with a small warm-up tensor
        dummy = Image.fromarray(np.zeros((320, 320, 3), dtype=np.uint8))
        inputs = processor(images=dummy, return_tensors="pt")
        inputs = {
            k: v.to(STATE.device, dtype=torch.float16 if (cuda_ok and PREFER_FP16 and v.is_floating_point()) else v.dtype)
            for k, v in inputs.items()
        }
        with torch.no_grad():
            _ = model(**inputs)
        if cuda_ok:
            torch.cuda.synchronize()

        STATE.processor = processor
        STATE.model = model
        STATE.ready = True
        STATE.error = None
    except Exception as exc:  # pragma: no cover
        STATE.ready = False
        STATE.error = f"Failed to load RT-DETR ({STATE.model_id}): {exc}"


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


@app.on_event("startup")
def on_startup() -> None:
    load_model_once()


@app.get("/health")
def health():
    return {
        "ok": True,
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
        "error": STATE.error,
    }


@app.get("/ready")
def ready():
    if not STATE.ready:
        raise HTTPException(status_code=503, detail=STATE.error or "Model still loading")
    return {
        "ready": True,
        "model": STATE.model_id,
        "model_license": "Apache-2.0",
        "tracker": "ByteTrack (MIT)",
        "tracker_license": "MIT",
        "device": STATE.device,
        "cuda_available": STATE.cuda_available,
        "precision": STATE.precision,
        "gpu_name": STATE.gpu_name,
        "gpu_memory_mb": STATE.gpu_memory_mb,
    }


@app.post("/detect", response_model=DetectResponse)
def detect(req: DetectRequest):
    if not STATE.ready or STATE.model is None or STATE.processor is None:
        raise HTTPException(status_code=503, detail=STATE.error or "RT-DETR model not ready")
    t0 = time.perf_counter()
    try:
        raw = base64.b64decode(req.image_base64)
        img = Image.open(io.BytesIO(raw)).convert("RGB")
    except Exception as exc:
        raise HTTPException(status_code=400, detail=f"Invalid image payload: {exc}")

    w, h = img.size
    use_fp16 = STATE.cuda_available and STATE.precision == "fp16"
    inputs = STATE.processor(images=img, return_tensors="pt")
    inputs = {
        k: v.to(STATE.device, dtype=torch.float16 if (use_fp16 and v.is_floating_point()) else v.dtype)
        for k, v in inputs.items()
    }
    with torch.no_grad():
        outputs = STATE.model(**inputs)
    if STATE.cuda_available:
        torch.cuda.synchronize()

    target_sizes = torch.tensor([[h, w]], device=STATE.device)
    results = STATE.processor.post_process_object_detection(
        outputs, target_sizes=target_sizes, threshold=req.confidence_threshold
    )[0]

    id2label = STATE.model.config.id2label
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

    latency_ms = round((time.perf_counter() - t0) * 1000.0, 2)
    return DetectResponse(
        detections=detections,
        latency_ms=latency_ms,
        model_version=STATE.model_id,
        device=STATE.device,
        precision=STATE.precision,
        width=w,
        height=h,
    )


@app.post("/flow", response_model=FlowResponse)
def estimate_flow(req: FlowRequest):
    """OpenCV dense Farneback + median/MAD global camera motion estimation."""
    t0 = time.perf_counter()
    try:
        prev_arr = np.frombuffer(base64.b64decode(req.prev_image_base64), dtype=np.uint8)
        curr_arr = np.frombuffer(base64.b64decode(req.curr_image_base64), dtype=np.uint8)
        prev_img = cv2.imdecode(prev_arr, cv2.IMREAD_GRAYSCALE)
        curr_img = cv2.imdecode(curr_arr, cv2.IMREAD_GRAYSCALE)
        if prev_img is None or curr_img is None:
            raise ValueError("Unable to decode grayscale images")
    except Exception as exc:
        raise HTTPException(status_code=400, detail=f"Invalid flow payload: {exc}")

    # Resize down to max 320px wide for predictable RTX/CPU throughput
    h, w = prev_img.shape[:2]
    scale = min(1.0, 320.0 / max(1, w))
    pw, ph = max(32, int(w * scale)), max(24, int(h * scale))
    p_small = cv2.resize(prev_img, (pw, ph))
    c_small = cv2.resize(curr_img, (pw, ph))

    flow = cv2.calcOpticalFlowFarneback(p_small, c_small, None, 0.5, 3, 15, 3, 5, 1.2, 0)
    dx = flow[:: req.grid_step // 2, :: req.grid_step // 2, 0].reshape(-1)
    dy = flow[:: req.grid_step // 2, :: req.grid_step // 2, 1].reshape(-1)

    med_dx = float(np.median(dx))
    med_dy = float(np.median(dy))
    dists = np.hypot(dx - med_dx, dy - med_dy)
    mad = float(np.median(dists))
    thresh = max(1.0, mad * 2.5)
    inliers = dists <= thresh
    inlier_ratio = float(np.mean(inliers)) if dists.size else 0.0
    avg_dx = float(np.mean(dx[inliers])) if np.any(inliers) else 0.0
    avg_dy = float(np.mean(dy[inliers])) if np.any(inliers) else 0.0
    dx_norm = avg_dx / max(1, pw)
    dy_norm = avg_dy / max(1, ph)
    mag_norm = float(np.hypot(dx_norm, dy_norm))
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
    os.kill(os.getpid(), signal.SIGTERM)
    return {"shutting_down": True}


if __name__ == "__main__":  # pragma: no cover
    import uvicorn

    host = os.environ.get("CV_WORKER_HOST", "127.0.0.1")
    if host not in ("127.0.0.1", "localhost", "::1"):
        print(f"ERROR: Refusing to bind CV worker to non-loopback host: {host}", file=sys.stderr)
        sys.exit(1)
    port = int(os.environ.get("CV_WORKER_PORT", "8765"))
    uvicorn.run(app, host=host, port=port, log_level="info")
