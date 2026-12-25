"""
Hardware benchmark CLI for VahanKavach-Pulse RTX 3050 Laptop GPU / CPU worker.
Measures model load time, warm-up latency, avg/median/p95 inference latency,
FPS, peak VRAM, CPU RAM RSS, FP16 vs FP32 stability, and OpenCV Farneback flow.
Never fabricates measurements — run directly on target hardware.
"""

from __future__ import annotations

import json
import os
import statistics
import sys
import time
from typing import Any, Dict, List, Optional

import cv2
import numpy as np
import torch
from PIL import Image
from transformers import RTDetrForObjectDetection, RTDetrImageProcessor

try:
    import psutil
except ImportError:
    psutil = None


def _rss_mb() -> Optional[float]:
    if psutil is None:
        return None
    return round(psutil.Process(os.getpid()).memory_info().rss / (1024 * 1024), 1)


def _percentile(values: List[float], pct: float) -> float:
    if not values:
        return 0.0
    ordered = sorted(values)
    idx = min(len(ordered) - 1, max(0, int(round((pct / 100.0) * (len(ordered) - 1)))))
    return round(ordered[idx], 2)


def bench_rtdetr(
    model_id: str,
    device: str,
    fp16: bool,
    size: int,
    iters: int = 15,
    local_only: bool = False,
) -> Dict[str, Any]:
    t_load0 = time.perf_counter()
    processor = RTDetrImageProcessor.from_pretrained(model_id, local_files_only=local_only)
    model = RTDetrForObjectDetection.from_pretrained(model_id, local_files_only=local_only).to(device)
    use_fp16 = fp16 and device.startswith("cuda")
    if use_fp16:
        model.half()
    model.eval()
    load_ms = round((time.perf_counter() - t_load0) * 1000.0, 1)

    img = Image.fromarray(np.random.randint(0, 255, (size, size, 3), dtype=np.uint8))
    inputs = processor(images=img, return_tensors="pt")
    inputs = {
        k: v.to(device, dtype=torch.float16 if (use_fp16 and v.is_floating_point()) else v.dtype)
        for k, v in inputs.items()
    }

    if device.startswith("cuda"):
        torch.cuda.reset_peak_memory_stats()

    t_warm0 = time.perf_counter()
    with torch.no_grad():
        for _ in range(3):
            _ = model(**inputs)
    if device.startswith("cuda"):
        torch.cuda.synchronize()
    warmup_ms = round((time.perf_counter() - t_warm0) * 1000.0, 2)

    latencies_ms: List[float] = []
    with torch.no_grad():
        for _ in range(iters):
            ti0 = time.perf_counter()
            _ = model(**inputs)
            if device.startswith("cuda"):
                torch.cuda.synchronize()
            latencies_ms.append((time.perf_counter() - ti0) * 1000.0)

    total_sec = max(1e-6, sum(latencies_ms) / 1000.0)
    peak_vram_mb = (
        round(torch.cuda.max_memory_allocated() / (1024 * 1024), 1)
        if device.startswith("cuda")
        else None
    )
    return {
        "model": model_id,
        "device": device,
        "precision": "fp16" if use_fp16 else "fp32",
        "input_size": size,
        "iterations": iters,
        "model_load_time_ms": load_ms,
        "warmup_total_ms": warmup_ms,
        "avg_latency_ms": round(statistics.mean(latencies_ms), 2),
        "median_latency_ms": round(statistics.median(latencies_ms), 2),
        "p95_latency_ms": _percentile(latencies_ms, 95),
        "detector_fps": round(iters / total_sec, 2),
        "peak_vram_mb": peak_vram_mb,
        "cpu_ram_rss_mb": _rss_mb(),
    }


def bench_flow(w: int = 320, h: int = 180, iters: int = 30) -> Dict[str, Any]:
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
    args = [a for a in sys.argv[1:] if a != "--local-only"]
    local_only = "--local-only" in sys.argv[1:]
    model_id = args[0] if args else os.environ.get("RTDETR_MODEL_ID", "PekingU/rtdetr_r18vd_coco_o365")
    cuda_ok = torch.cuda.is_available()
    results: Dict[str, Any] = {
        "cuda_available": cuda_ok,
        "gpu_name": torch.cuda.get_device_name(0) if cuda_ok else None,
        "torch_version": torch.__version__,
        "benchmarks": [],
        "errors": [],
        "optical_flow": bench_flow(),
    }
    if cuda_ok:
        for size in (480, 640):
            for fp16 in (True, False):
                try:
                    results["benchmarks"].append(bench_rtdetr(model_id, "cuda:0", fp16, size, local_only=local_only))
                except Exception as exc:
                    results["errors"].append(f"cuda:{size}:{'fp16' if fp16 else 'fp32'}: {exc}")
                    torch.cuda.empty_cache()
    # Always include CPU fallback reference
    try:
        results["benchmarks"].append(bench_rtdetr(model_id, "cpu", False, 640, iters=5, local_only=local_only))
    except Exception as exc:
        results["errors"].append(f"cpu:640:fp32: {exc}")
    print(json.dumps(results, indent=2))


if __name__ == "__main__":
    main()
