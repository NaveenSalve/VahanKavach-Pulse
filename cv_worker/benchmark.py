"""
Hardware benchmark CLI for VahanKavach-Pulse RTX 3050 Laptop GPU / CPU worker.
Measures FP32 vs FP16 RT-DETR latency, FPS, peak VRAM, and OpenCV Farneback flow FPS.
Never fabricates measurements — run directly on target hardware.
"""

from __future__ import annotations

import json
import sys
import time

import cv2
import numpy as np
import torch
from PIL import Image
from transformers import RTDetrForObjectDetection, RTDetrImageProcessor


def bench_rtdetr(model_id: str, device: str, fp16: bool, size: int, iters: int = 15):
    processor = RTDetrImageProcessor.from_pretrained(model_id)
    model = RTDetrForObjectDetection.from_pretrained(model_id).to(device)
    if fp16 and device.startswith("cuda"):
        model.half()
    model.eval()

    img = Image.fromarray(np.random.randint(0, 255, (size, size, 3), dtype=np.uint8))
    inputs = processor(images=img, return_tensors="pt")
    inputs = {
        k: v.to(device, dtype=torch.float16 if (fp16 and device.startswith("cuda") and v.is_floating_point()) else v.dtype)
        for k, v in inputs.items()
    }

    if device.startswith("cuda"):
        torch.cuda.reset_peak_memory_stats()

    # Warm-up
    with torch.no_grad():
        for _ in range(3):
            _ = model(**inputs)
    if device.startswith("cuda"):
        torch.cuda.synchronize()

    t0 = time.perf_counter()
    with torch.no_grad():
        for _ in range(iters):
            _ = model(**inputs)
    if device.startswith("cuda"):
        torch.cuda.synchronize()
    elapsed = time.perf_counter() - t0
    peak_vram_mb = (
        round(torch.cuda.max_memory_allocated() / (1024 * 1024), 1)
        if device.startswith("cuda")
        else None
    )
    return {
        "model": model_id,
        "device": device,
        "precision": "fp16" if (fp16 and device.startswith("cuda")) else "fp32",
        "input_size": size,
        "iterations": iters,
        "avg_latency_ms": round((elapsed / iters) * 1000.0, 2),
        "detector_fps": round(iters / elapsed, 2),
        "peak_vram_mb": peak_vram_mb,
    }


def bench_flow(w: int = 320, h: int = 180, iters: int = 30):
    a = np.random.randint(0, 255, (h, w), dtype=np.uint8)
    b = np.roll(a, shift=3, axis=1)
    t0 = time.perf_counter()
    for _ in range(iters):
        _ = cv2.calcOpticalFlowFarneback(a, b, None, 0.5, 3, 15, 3, 5, 1.2, 0)
    elapsed = time.perf_counter() - t0
    return {
        "method": "OpenCV Farneback",
        "size": f"{w}x{h}",
        "iterations": iters,
        "avg_latency_ms": round((elapsed / iters) * 1000.0, 2),
        "flow_fps": round(iters / elapsed, 2),
    }


def main():
    model_id = sys.argv[1] if len(sys.argv) > 1 else "PekingU/rtdetr_r18vd_coco_o365"
    results = {
        "cuda_available": torch.cuda.is_available(),
        "gpu_name": torch.cuda.get_device_name(0) if torch.cuda.is_available() else None,
        "benchmarks": [],
        "optical_flow": bench_flow(),
    }
    if torch.cuda.is_available():
        for size in (480, 640):
            results["benchmarks"].append(bench_rtdetr(model_id, "cuda:0", True, size))
            results["benchmarks"].append(bench_rtdetr(model_id, "cuda:0", False, size))
    else:
        results["benchmarks"].append(bench_rtdetr(model_id, "cpu", False, 640, iters=5))
    print(json.dumps(results, indent=2))


if __name__ == "__main__":
    main()
