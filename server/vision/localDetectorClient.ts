import fs from 'node:fs';
import type {
  BoundingBox,
  LocalCvWorkerStatus,
  ObjectClass,
} from '../../src/types/api.ts';
import type { RawFrameDetection } from './detector.ts';

export const DEFAULT_CV_WORKER_URL = 'http://127.0.0.1:8765';
export const DEFAULT_RTDETR_MODEL = 'PekingU/rtdetr_r18vd_coco_o365';
export const SUPPORTED_CV_CLASSES: ObjectClass[] = [
  'car',
  'motorcycle',
  'bus',
  'truck',
  'bicycle',
  'person',
];

const VALID_CLASSES = new Set<ObjectClass>(SUPPORTED_CV_CLASSES);

export type LocalCvErrorCategory =
  | 'worker_unavailable'
  | 'model_not_loaded'
  | 'timeout'
  | 'invalid_response'
  | 'invalid_url'
  | 'inference_failed';

export class LocalCvError extends Error {
  public readonly category: LocalCvErrorCategory;
  public readonly statusCode: number;

  constructor(category: LocalCvErrorCategory, message: string, statusCode = 503) {
    super(message);
    this.name = 'LocalCvError';
    this.category = category;
    this.statusCode = statusCode;
  }
}

export interface LocalFrameDetectionResult {
  detections: RawFrameDetection[];
  inferenceLatencyMs: number;
  modelVersion: string;
  device: string;
  precision: string;
  width: number;
  height: number;
}

/**
 * Resolves CV worker base URL and enforces loopback-only hostnames so video frames
 * are never transmitted to an external cloud endpoint.
 */
export function getLocalCvWorkerUrl(): string {
  const raw = (process.env.CV_WORKER_URL || DEFAULT_CV_WORKER_URL).trim().replace(/\/+$/, '');
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new LocalCvError('invalid_url', `Invalid CV_WORKER_URL: ${raw}`, 400);
  }
  const host = parsed.hostname.toLowerCase();
  const isLoopback = host === '127.0.0.1' || host === 'localhost' || host === '::1';
  if (!isLoopback) {
    throw new LocalCvError(
      'invalid_url',
      `CV_WORKER_URL must point to localhost/loopback only (got "${host}"). External endpoints are blocked.`,
      400
    );
  }
  return parsed.origin;
}

function clampBox(raw: Partial<BoundingBox>): BoundingBox | null {
  const ymin = Number(raw.ymin);
  const xmin = Number(raw.xmin);
  const ymax = Number(raw.ymax);
  const xmax = Number(raw.xmax);
  if (![ymin, xmin, ymax, xmax].every(Number.isFinite)) return null;
  const cYmin = Math.max(0, Math.min(1, ymin));
  const cXmin = Math.max(0, Math.min(1, xmin));
  const cYmax = Math.max(0, Math.min(1, ymax));
  const cXmax = Math.max(0, Math.min(1, xmax));
  if (cYmax <= cYmin + 0.01 || cXmax <= cXmin + 0.01) return null;
  return {
    ymin: Number(cYmin.toFixed(4)),
    xmin: Number(cXmin.toFixed(4)),
    ymax: Number(cYmax.toFixed(4)),
    xmax: Number(cXmax.toFixed(4)),
  };
}

/**
 * Checks local RT-DETR Python inference worker readiness (never hangs; 1.5s timeout).
 */
export async function checkLocalWorkerHealth(timeoutMs = 1500): Promise<LocalCvWorkerStatus> {
  const checkedAt = new Date().toISOString();
  let workerUrl = DEFAULT_CV_WORKER_URL;
  try {
    workerUrl = getLocalCvWorkerUrl();
  } catch (err) {
    return {
      available: false,
      status: 'error',
      workerUrl,
      model: DEFAULT_RTDETR_MODEL,
      modelLicense: 'Apache-2.0',
      tracker: 'ByteTrack (TypeScript + optional Python)',
      trackerLicense: 'MIT',
      device: 'unavailable',
      cudaAvailable: false,
      precision: 'unknown',
      gpuName: null,
      gpuMemoryMb: null,
      classes: SUPPORTED_CV_CLASSES,
      error: err instanceof Error ? err.message : 'Invalid CV_WORKER_URL',
      checkedAt,
    };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`${workerUrl}/ready`, {
      method: 'GET',
      signal: controller.signal,
    });
    if (!res.ok) {
      return {
        available: false,
        status: res.status === 503 ? 'loading' : 'error',
        workerUrl,
        model: DEFAULT_RTDETR_MODEL,
        modelLicense: 'Apache-2.0',
        tracker: 'ByteTrack (MIT)',
        trackerLicense: 'MIT',
        device: 'unavailable',
        cudaAvailable: false,
        precision: 'unknown',
        gpuName: null,
        gpuMemoryMb: null,
        classes: SUPPORTED_CV_CLASSES,
        error: `Worker responded HTTP ${res.status}`,
        checkedAt,
      };
    }
    const data = (await res.json()) as Record<string, unknown>;
    const ready = Boolean(data.ready);
    return {
      available: ready,
      status: ready ? 'ready' : 'loading',
      workerUrl,
      model: String(data.model || DEFAULT_RTDETR_MODEL),
      modelLicense: String(data.model_license || 'Apache-2.0'),
      tracker: String(data.tracker || 'ByteTrack (MIT)'),
      trackerLicense: String(data.tracker_license || 'MIT'),
      device: String(data.device || 'cpu'),
      cudaAvailable: Boolean(data.cuda_available),
      precision: String(data.precision || 'fp32'),
      gpuName: data.gpu_name ? String(data.gpu_name) : null,
      gpuMemoryMb:
        typeof data.gpu_memory_mb === 'number' && Number.isFinite(data.gpu_memory_mb)
          ? data.gpu_memory_mb
          : null,
      classes: SUPPORTED_CV_CLASSES,
      error: null,
      checkedAt,
    };
  } catch (err) {
    const isAbort = err instanceof Error && err.name === 'AbortError';
    return {
      available: false,
      status: 'unavailable',
      workerUrl,
      model: process.env.RTDETR_MODEL_ID || DEFAULT_RTDETR_MODEL,
      modelLicense: 'Apache-2.0',
      tracker: 'ByteTrack (MIT)',
      trackerLicense: 'MIT',
      device: 'unavailable',
      cudaAvailable: false,
      precision: 'unknown',
      gpuName: null,
      gpuMemoryMb: null,
      classes: SUPPORTED_CV_CLASSES,
      error: isAbort
        ? `Local CV worker timed out at ${workerUrl}`
        : `Local CV worker unreachable at ${workerUrl}. Start cv_worker/worker.py to enable local RT-DETR inference.`,
      checkedAt,
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Runs single-frame RT-DETR object detection via the isolated localhost Python worker.
 * Requests low-confidence detections as well so ByteTrack can perform two-stage matching.
 * Never transmits video to external services and never falls back to Gemini or Demo Mode.
 */
export async function detectFrameViaLocalWorker(
  framePath: string,
  opts?: {
    lowConfidenceThreshold?: number;
    timeoutMs?: number;
  }
): Promise<LocalFrameDetectionResult> {
  const workerUrl = getLocalCvWorkerUrl();
  if (!fs.existsSync(framePath)) {
    throw new LocalCvError('inference_failed', `Frame file not found: ${framePath}`, 404);
  }
  const base64Image = fs.readFileSync(framePath).toString('base64');
  const lowThresh = Math.max(0.05, Math.min(0.6, opts?.lowConfidenceThreshold ?? 0.15));
  const timeoutMs = Math.max(1000, Math.min(30000, opts?.timeoutMs ?? 12000));

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const startedAt = Date.now();
  try {
    const res = await fetch(`${workerUrl}/detect`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        image_base64: base64Image,
        confidence_threshold: lowThresh,
      }),
      signal: controller.signal,
    });

    if (res.status === 503) {
      throw new LocalCvError(
        'model_not_loaded',
        'Local RT-DETR model is still loading or failed to initialize.',
        503
      );
    }
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new LocalCvError(
        'inference_failed',
        `Local CV worker returned HTTP ${res.status}: ${text.slice(0, 200)}`,
        502
      );
    }

    let data: {
      detections?: Array<{
        object_class?: string;
        confidence?: number;
        bbox?: Partial<BoundingBox>;
        label?: string;
      }>;
      latency_ms?: number;
      model_version?: string;
      device?: string;
      precision?: string;
      width?: number;
      height?: number;
    };
    try {
      data = (await res.json()) as typeof data;
    } catch {
      throw new LocalCvError(
        'invalid_response',
        'Local CV worker returned malformed JSON.',
        502
      );
    }

    const detections: RawFrameDetection[] = [];
    for (const raw of data.detections || []) {
      const cls = String(raw.object_class || '').toLowerCase() as ObjectClass;
      if (!VALID_CLASSES.has(cls)) continue;
      const bbox = clampBox(raw.bbox || {});
      if (!bbox) continue;
      const conf = Number(raw.confidence);
      if (!Number.isFinite(conf) || conf < lowThresh) continue;
      detections.push({
        objectClass: cls,
        confidence: Number(Math.max(0.05, Math.min(0.999, conf)).toFixed(3)),
        bbox,
        sourceLabel: raw.label ? String(raw.label).slice(0, 40) : `${cls} (RT-DETR)`,
      });
    }

    return {
      detections,
      inferenceLatencyMs:
        typeof data.latency_ms === 'number' && Number.isFinite(data.latency_ms)
          ? Number(data.latency_ms.toFixed(1))
          : Date.now() - startedAt,
      modelVersion: String(data.model_version || DEFAULT_RTDETR_MODEL),
      device: String(data.device || 'cpu'),
      precision: String(data.precision || 'fp32'),
      width: Number(data.width || 0),
      height: Number(data.height || 0),
    };
  } catch (err) {
    if (err instanceof LocalCvError) throw err;
    if (err instanceof Error && err.name === 'AbortError') {
      throw new LocalCvError(
        'timeout',
        `Local RT-DETR inference timed out after ${timeoutMs}ms at ${workerUrl}.`,
        504
      );
    }
    throw new LocalCvError(
      'worker_unavailable',
      `Local RT-DETR worker is unreachable at ${workerUrl}. Run "cd cv_worker && ./setup.sh && uvicorn worker:app --host 127.0.0.1 --port 8765" to start local inference (zero Gemini/cloud keys required).`,
      503
    );
  } finally {
    clearTimeout(timer);
  }
}
