import type { BoundingBox, CameraMotionDiagnostics } from '../../src/types/api.ts';

/**
 * Pure-TypeScript optical flow (SAD block-matching) and robust global camera-motion
 * estimator over raw 8-bit grayscale frames decoded by FFmpeg.
 *
 * Strictly zero external dependencies so it runs reliably in both GPU laptops and
 * CPU-only Node.js containers. Never claims physical km/h from stabilization alone.
 */

export interface FlowVector {
  x: number;
  y: number;
  dx: number;
  dy: number;
  sad: number;
  textured: boolean;
}

export interface GlobalCameraMotionEstimate {
  dxNorm: number;
  dyNorm: number;
  magnitudeNorm: number;
  inlierRatio: number;
  confidence: number; // 0..1
  isUnstable: boolean;
  sampleCount: number;
}

export interface PropagatedBoxEstimate {
  bbox: BoundingBox;
  dxNorm: number;
  dyNorm: number;
  confidence: number; // 0..1
  usedFallback: boolean;
  positionStatus: 'motion_propagated';
}

function patchStd(gray: Uint8Array, w: number, h: number, cx: number, cy: number, half: number): number {
  let sum = 0;
  let sum2 = 0;
  let n = 0;
  for (let y = cy - half; y <= cy + half; y++) {
    if (y < 0 || y >= h) continue;
    const row = y * w;
    for (let x = cx - half; x <= cx + half; x++) {
      if (x < 0 || x >= w) continue;
      const v = gray[row + x];
      sum += v;
      sum2 += v * v;
      n++;
    }
  }
  if (n === 0) return 0;
  const mean = sum / n;
  return Math.sqrt(Math.max(0, sum2 / n - mean * mean));
}

function matchBlockSad(
  prev: Uint8Array,
  curr: Uint8Array,
  w: number,
  h: number,
  cx: number,
  cy: number,
  half: number,
  searchRadius: number
): { dx: number; dy: number; bestSad: number; zeroSad: number } {
  let bestSad = Infinity;
  let bestDx = 0;
  let bestDy = 0;
  let zeroSad = 0;

  for (let dy = -searchRadius; dy <= searchRadius; dy++) {
    for (let dx = -searchRadius; dx <= searchRadius; dx++) {
      let sad = 0;
      let count = 0;
      for (let py = -half; py <= half; py++) {
        const y0 = cy + py;
        const y1 = y0 + dy;
        if (y0 < 0 || y0 >= h || y1 < 0 || y1 >= h) continue;
        const r0 = y0 * w;
        const r1 = y1 * w;
        for (let px = -half; px <= half; px++) {
          const x0 = cx + px;
          const x1 = x0 + dx;
          if (x0 < 0 || x0 >= w || x1 < 0 || x1 >= w) continue;
          sad += Math.abs(prev[r0 + x0] - curr[r1 + x1]);
          count++;
        }
      }
      if (count === 0) continue;
      const normSad = sad / count;
      if (dx === 0 && dy === 0) zeroSad = normSad;
      if (normSad < bestSad) {
        bestSad = normSad;
        bestDx = dx;
        bestDy = dy;
      }
    }
  }
  return { dx: bestDx, dy: bestDy, bestSad: Number.isFinite(bestSad) ? bestSad : 255, zeroSad };
}

function median(values: number[]): number {
  if (!values.length) return 0;
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 0 ? (s[mid - 1] + s[mid]) / 2 : s[mid];
}

/**
 * Estimates robust background/global camera translation between two grayscale frames
 * using border/upper-grid SAD block matching + median/MAD outlier rejection so
 * moving foreground vehicles do not corrupt camera-motion estimates.
 */
export function estimateGlobalCameraMotion(
  prevGray: Uint8Array,
  currGray: Uint8Array,
  width: number,
  height: number,
  searchRadius = 5
): GlobalCameraMotionEstimate {
  if (prevGray.length < width * height || currGray.length < width * height || width < 32 || height < 24) {
    return {
      dxNorm: 0,
      dyNorm: 0,
      magnitudeNorm: 0,
      inlierRatio: 0,
      confidence: 0,
      isUnstable: true,
      sampleCount: 0,
    };
  }

  const half = 3;
  const cols = 7;
  const rows = 5;
  const vectors: FlowVector[] = [];

  for (let gy = 0; gy < rows; gy++) {
    for (let gx = 0; gx < cols; gx++) {
      // Sample lightly across frame, emphasizing background regions (outer ring + upper band)
      const cx = Math.round(((gx + 0.5) / cols) * (width - 2 * (half + searchRadius)) + half + searchRadius);
      const cy = Math.round(((gy + 0.5) / rows) * (height - 2 * (half + searchRadius)) + half + searchRadius);
      const std = patchStd(prevGray, width, height, cx, cy, half);
      if (std < 5.5) continue; // skip flat sky/road patches

      const m = matchBlockSad(prevGray, currGray, width, height, cx, cy, half, searchRadius);
      if (m.bestSad > 32) continue; // reject occluded or lighting-changed blocks
      vectors.push({ x: cx, y: cy, dx: m.dx, dy: m.dy, sad: m.bestSad, textured: true });
    }
  }

  if (vectors.length < 4) {
    return {
      dxNorm: 0,
      dyNorm: 0,
      magnitudeNorm: 0,
      inlierRatio: 0,
      confidence: 0,
      isUnstable: true,
      sampleCount: vectors.length,
    };
  }

  const medDx = median(vectors.map((v) => v.dx));
  const medDy = median(vectors.map((v) => v.dy));
  const dists = vectors.map((v) => Math.hypot(v.dx - medDx, v.dy - medDy));
  const mad = median(dists);
  const inlierThresh = Math.max(1.5, mad * 2.5);
  const inliers = vectors.filter((_, i) => dists[i] <= inlierThresh);
  const inlierRatio = inliers.length / vectors.length;

  const avgDx = inliers.reduce((s, v) => s + v.dx, 0) / Math.max(1, inliers.length);
  const avgDy = inliers.reduce((s, v) => s + v.dy, 0) / Math.max(1, inliers.length);
  const avgSad = inliers.reduce((s, v) => s + v.sad, 0) / Math.max(1, inliers.length);
  const dxNorm = avgDx / width;
  const dyNorm = avgDy / height;
  const magnitudeNorm = Math.hypot(dxNorm, dyNorm);

  const sampleFactor = Math.min(1, vectors.length / 12);
  const sadFactor = Math.max(0, Math.min(1, 1 - avgSad / 35));
  const confidence = Number((inlierRatio * 0.55 + sampleFactor * 0.25 + sadFactor * 0.2).toFixed(3));
  const isUnstable = confidence < 0.38 || inlierRatio < 0.45;

  return {
    dxNorm: Number(dxNorm.toFixed(5)),
    dyNorm: Number(dyNorm.toFixed(5)),
    magnitudeNorm: Number(magnitudeNorm.toFixed(5)),
    inlierRatio: Number(inlierRatio.toFixed(3)),
    confidence,
    isUnstable,
    sampleCount: vectors.length,
  };
}

/**
 * Propagates a tracked object's bounding box between two frames using local
 * optical-flow block matching compensated against global camera motion.
 */
export function propagateBoxWithFlow(
  prevGray: Uint8Array,
  currGray: Uint8Array,
  width: number,
  height: number,
  bbox: BoundingBox,
  searchRadius = 6
): PropagatedBoxEstimate {
  const cx = Math.round(((bbox.xmin + bbox.xmax) / 2) * width);
  const cy = Math.round(((bbox.ymin + bbox.ymax) / 2) * height);
  const half = Math.max(2, Math.min(6, Math.round(Math.min((bbox.xmax - bbox.xmin) * width, (bbox.ymax - bbox.ymin) * height) * 0.35)));

  const std = patchStd(prevGray, width, height, cx, cy, half);
  if (std < 5.0 || prevGray.length < width * height || currGray.length < width * height) {
    return {
      bbox,
      dxNorm: 0,
      dyNorm: 0,
      confidence: 0.2,
      usedFallback: true,
      positionStatus: 'motion_propagated',
    };
  }

  const m = matchBlockSad(prevGray, currGray, width, height, cx, cy, half, searchRadius);
  const dxNorm = m.dx / width;
  const dyNorm = m.dy / height;
  const conf = Number(Math.max(0.15, Math.min(0.92, 1 - m.bestSad / 40)).toFixed(3));
  if (conf < 0.3) {
    return {
      bbox,
      dxNorm: 0,
      dyNorm: 0,
      confidence: conf,
      usedFallback: true,
      positionStatus: 'motion_propagated',
    };
  }

  const shifted: BoundingBox = {
    xmin: Number(Math.max(0, Math.min(1, bbox.xmin + dxNorm)).toFixed(4)),
    ymin: Number(Math.max(0, Math.min(1, bbox.ymin + dyNorm)).toFixed(4)),
    xmax: Number(Math.max(0, Math.min(1, bbox.xmax + dxNorm)).toFixed(4)),
    ymax: Number(Math.max(0, Math.min(1, bbox.ymax + dyNorm)).toFixed(4)),
  };
  return {
    bbox: shifted,
    dxNorm: Number(dxNorm.toFixed(5)),
    dyNorm: Number(dyNorm.toFixed(5)),
    confidence: conf,
    usedFallback: false,
    positionStatus: 'motion_propagated',
  };
}

/**
 * Summarizes frame-pair camera motion estimates into session-level diagnostics.
 */
export function summarizeCameraMotion(
  estimates: GlobalCameraMotionEstimate[],
  declaredCameraMode: 'roadside' | 'in_vehicle'
): CameraMotionDiagnostics {
  if (!estimates.length) {
    return {
      method: 'SAD block-matching + median/MAD outlier rejection',
      avgGlobalShiftNorm: 0,
      maxGlobalShiftNorm: 0,
      avgInlierRatio: 0,
      avgConfidence: 0,
      unstableFrames: 0,
      totalPairs: 0,
      isLikelyMoving: declaredCameraMode === 'in_vehicle',
      stabilizationNote: 'Insufficient frame pairs for camera-motion estimation.',
    };
  }

  const stable = estimates.filter((e) => !e.isUnstable);
  const pool = stable.length > 0 ? stable : estimates;
  const avgShift = pool.reduce((s, e) => s + e.magnitudeNorm, 0) / pool.length;
  const maxShift = Math.max(...pool.map((e) => e.magnitudeNorm));
  const avgInlier = estimates.reduce((s, e) => s + e.inlierRatio, 0) / estimates.length;
  const avgConf = estimates.reduce((s, e) => s + e.confidence, 0) / estimates.length;
  const unstableFrames = estimates.filter((e) => e.isUnstable).length;
  const isLikelyMoving = declaredCameraMode === 'in_vehicle' || (stable.length >= 3 && avgShift >= 0.008);

  const stabilizationNote =
    declaredCameraMode === 'in_vehicle'
      ? 'In-vehicle camera declared: stationary homography & physical km/h remain disabled regardless of stabilization.'
      : isLikelyMoving
      ? `Background motion detected (avg shift ${(avgShift * 100).toFixed(2)}% frame/step); treat camera as non-stationary until verified.`
      : 'Low background shift consistent with a stationary roadside camera.';

  return {
    method: 'SAD block-matching + median/MAD outlier rejection (OpenCV-ready in cv_worker)',
    avgGlobalShiftNorm: Number(avgShift.toFixed(5)),
    maxGlobalShiftNorm: Number(maxShift.toFixed(5)),
    avgInlierRatio: Number(avgInlier.toFixed(3)),
    avgConfidence: Number(avgConf.toFixed(3)),
    unstableFrames,
    totalPairs: estimates.length,
    isLikelyMoving,
    stabilizationNote,
  };
}
