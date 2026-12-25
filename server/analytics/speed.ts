import type { CalibrationConfig, NormalizedPoint } from '../../src/types/api.ts';
import type { TrackedDetection } from '../vision/tracker.ts';

export interface DetectionWithSpeed extends TrackedDetection {
  speedKmh: number | null;
  pixelSpeedPxPerSec: number | null;
}

export interface SpeedEventCandidate {
  trackId: number;
  objectClass: DetectionWithSpeed['objectClass'];
  timestampSec: number;
  speedKmh: number | null;
  pixelSpeedPxPerSec: number | null;
  speedLimitKmh: number;
  isOverspeed: boolean;
}

export type HomographyMatrix = [
  number, number, number,
  number, number, number,
  number, number, number,
];

/** Solves an 8x8 linear system Ax = b via Gaussian elimination with partial pivoting. */
function solveLinear8x8(A: number[][], b: number[]): number[] | null {
  const n = 8;
  const M = A.map((row, i) => [...row, b[i]]);

  for (let col = 0; col < n; col++) {
    let pivotRow = col;
    let maxAbs = Math.abs(M[col][col]);
    for (let r = col + 1; r < n; r++) {
      const val = Math.abs(M[r][col]);
      if (val > maxAbs) {
        maxAbs = val;
        pivotRow = r;
      }
    }
    if (maxAbs < 1e-10) return null;
    if (pivotRow !== col) {
      const tmp = M[col];
      M[col] = M[pivotRow];
      M[pivotRow] = tmp;
    }

    const pivot = M[col][col];
    for (let j = col; j <= n; j++) M[col][j] /= pivot;

    for (let r = 0; r < n; r++) {
      if (r === col) continue;
      const factor = M[r][col];
      for (let j = col; j <= n; j++) M[r][j] -= factor * M[col][j];
    }
  }
  return M.map((row) => row[n]);
}

function polygonArea(pts: Array<{ x: number; y: number }>): number {
  let area = 0;
  for (let i = 0; i < pts.length; i++) {
    const j = (i + 1) % pts.length;
    area += pts[i].x * pts[j].y - pts[j].x * pts[i].y;
  }
  return Math.abs(area) / 2;
}

/**
 * Computes a 3x3 planar homography mapping image pixel coordinates (x, y)
 * to world road-plane coordinates (X, Y) in meters.
 * srcPts ordered as [top-left, top-right, bottom-right, bottom-left].
 */
export function computeHomography(
  srcPts: Array<{ x: number; y: number }>,
  widthMeters: number,
  lengthMeters: number
): HomographyMatrix | null {
  if (srcPts.length !== 4 || widthMeters < 1 || lengthMeters < 1) return null;
  if (polygonArea(srcPts) < 400) return null; // degenerate / collinear quad

  const dstPts = [
    { x: 0, y: 0 },
    { x: widthMeters, y: 0 },
    { x: widthMeters, y: lengthMeters },
    { x: 0, y: lengthMeters },
  ];

  const A: number[][] = [];
  const b: number[] = [];
  for (let i = 0; i < 4; i++) {
    const { x, y } = srcPts[i];
    const { x: u, y: v } = dstPts[i];
    A.push([x, y, 1, 0, 0, 0, -u * x, -u * y]);
    b.push(u);
    A.push([0, 0, 0, x, y, 1, -v * x, -v * y]);
    b.push(v);
  }

  const h = solveLinear8x8(A, b);
  if (!h || h.some((val) => !Number.isFinite(val))) return null;
  return [h[0], h[1], h[2], h[3], h[4], h[5], h[6], h[7], 1];
}

export function projectPointToMeters(
  ptPx: { x: number; y: number },
  H: HomographyMatrix
): { x: number; y: number } | null {
  const denom = H[6] * ptPx.x + H[7] * ptPx.y + H[8];
  if (Math.abs(denom) < 1e-6) return null;
  const X = (H[0] * ptPx.x + H[1] * ptPx.y + H[2]) / denom;
  const Y = (H[3] * ptPx.x + H[4] * ptPx.y + H[5]) / denom;
  if (!Number.isFinite(X) || !Number.isFinite(Y)) return null;
  return { x: X, y: Y };
}

export function getCalibrationMode(
  calibration: CalibrationConfig,
  frameWidth: number,
  frameHeight: number
): 'homography_4pt' | 'linear_2pt' | 'uncalibrated' {
  if (!calibration.enabled) return 'uncalibrated';

  // Prefer 4-point perspective homography when valid
  if (
    Array.isArray(calibration.quadPoints) &&
    calibration.quadPoints.length === 4 &&
    Number.isFinite(calibration.widthMeters) &&
    Number.isFinite(calibration.lengthMeters) &&
    (calibration.widthMeters || 0) >= 1 &&
    (calibration.lengthMeters || 0) >= 1
  ) {
    const srcPx = calibration.quadPoints.map((p: NormalizedPoint) => ({
      x: p.x * frameWidth,
      y: p.y * frameHeight,
    }));
    const H = computeHomography(
      srcPx,
      Number(calibration.widthMeters),
      Number(calibration.lengthMeters)
    );
    if (H) return 'homography_4pt';
  }

  // Fallback to 2-point planar reference line
  if (
    Number.isFinite(calibration.distanceMeters) &&
    calibration.distanceMeters >= 1 &&
    calibration.distanceMeters <= 500
  ) {
    const dx = (calibration.pointB.x - calibration.pointA.x) * frameWidth;
    const dy = (calibration.pointB.y - calibration.pointA.y) * frameHeight;
    if (Math.hypot(dx, dy) >= 25) return 'linear_2pt';
  }

  return 'uncalibrated';
}

export function isCalibrationValid(
  calibration: CalibrationConfig,
  frameWidth: number,
  frameHeight: number
): boolean {
  return getCalibrationMode(calibration, frameWidth, frameHeight) !== 'uncalibrated';
}

function groundContactPx(d: TrackedDetection, frameWidth: number, frameHeight: number) {
  return {
    x: ((d.bbox.xmin + d.bbox.xmax) / 2) * frameWidth,
    y: d.bbox.ymax * frameHeight,
  };
}

/**
 * Computes physical speed (km/h) using:
 *   Speed (km/h) = Distance (meters) / Time (seconds) * 3.6
 * Uses 4-point road-plane homography when configured (or valid 2-point reference fallback).
 * Applies gap rejection (<=2 missed frames), min elapsed duration (>=0.2s), sanity bounds,
 * and exponential smoothing per track ID to suppress detection jitter.
 * Without valid calibration, speedKmh is strictly null (only uncalibrated px/s reported).
 */
export function computeSpeeds(
  detections: TrackedDetection[],
  calibration: CalibrationConfig,
  speedLimitKmh: number,
  frameWidth: number,
  frameHeight: number
): {
  detectionsWithSpeed: DetectionWithSpeed[];
  speedEvents: SpeedEventCandidate[];
  isCalibrated: boolean;
  calibrationMode: 'homography_4pt' | 'linear_2pt' | 'uncalibrated';
  metersPerPixel: number | null;
} {
  const calMode = getCalibrationMode(calibration, frameWidth, frameHeight);
  const validCal = calMode !== 'uncalibrated';

  let homography: HomographyMatrix | null = null;
  let metersPerPixel: number | null = null;

  if (calMode === 'homography_4pt' && calibration.quadPoints) {
    homography = computeHomography(
      calibration.quadPoints.map((p) => ({ x: p.x * frameWidth, y: p.y * frameHeight })),
      Number(calibration.widthMeters),
      Number(calibration.lengthMeters)
    );
  } else if (calMode === 'linear_2pt') {
    const dx = (calibration.pointB.x - calibration.pointA.x) * frameWidth;
    const dy = (calibration.pointB.y - calibration.pointA.y) * frameHeight;
    metersPerPixel = calibration.distanceMeters / Math.hypot(dx, dy);
  }

  const byTrack = new Map<number, TrackedDetection[]>();
  for (const d of detections) {
    const list = byTrack.get(d.trackId) || [];
    list.push(d);
    byTrack.set(d.trackId, list);
  }

  const speedLookup = new Map<string, { speedKmh: number | null; pixelSpeed: number | null }>();
  const speedEvents: SpeedEventCandidate[] = [];

  for (const [trackId, list] of byTrack.entries()) {
    list.sort((a, b) => a.timestampSec - b.timestampSec);

    let smoothedKmh: number | null = null;
    let smoothedPx: number | null = null;

    for (let i = 1; i < list.length; i++) {
      const prev = list[i - 1];
      const curr = list[i];
      const dt = curr.timestampSec - prev.timestampSec;
      const frameGap = curr.frameIndex - prev.frameIndex;

      // Reject unreliable pairs caused by insufficient duration or long missed-detection gaps
      if (dt < 0.2 || frameGap <= 0 || frameGap > 2) continue;

      const prevPt = groundContactPx(prev, frameWidth, frameHeight);
      const currPt = groundContactPx(curr, frameWidth, frameHeight);
      const rawPxSpeed = Math.hypot(currPt.x - prevPt.x, currPt.y - prevPt.y) / dt;

      // Reject impossible teleporting jitter / probable ID switch
      if (!Number.isFinite(rawPxSpeed) || rawPxSpeed > 1800) continue;

      const pxSpeed: number =
        smoothedPx === null ? rawPxSpeed : smoothedPx * 0.35 + rawPxSpeed * 0.65;
      smoothedPx = pxSpeed;
      const roundedPx = Number(pxSpeed.toFixed(1));

      let speedKmh: number | null = null;
      if (calMode === 'homography_4pt' && homography) {
        const wPrev = projectPointToMeters(prevPt, homography);
        const wCurr = projectPointToMeters(currPt, homography);
        if (wPrev && wCurr) {
          const distMeters = Math.hypot(wCurr.x - wPrev.x, wCurr.y - wPrev.y);
          // Guard against extreme perspective blow-up far outside calibrated quad
          if (distMeters < 200) {
            const rawKmh = (distMeters / dt) * 3.6;
            if (rawKmh <= 180) {
              if (smoothedKmh !== null && Math.abs(rawKmh - smoothedKmh) > 55) {
                // Dampen isolated spike strongly
                smoothedKmh = smoothedKmh * 0.75 + rawKmh * 0.25;
              } else {
                smoothedKmh = smoothedKmh === null ? rawKmh : smoothedKmh * 0.4 + rawKmh * 0.6;
              }
              speedKmh = Number(smoothedKmh.toFixed(1));
            }
          }
        }
      } else if (calMode === 'linear_2pt' && metersPerPixel !== null) {
        const rawKmh = (Math.hypot(currPt.x - prevPt.x, currPt.y - prevPt.y) * metersPerPixel / dt) * 3.6;
        if (rawKmh <= 180) {
          smoothedKmh = smoothedKmh === null ? rawKmh : smoothedKmh * 0.4 + rawKmh * 0.6;
          speedKmh = Number(smoothedKmh.toFixed(1));
        }
      }

      speedLookup.set(`${curr.frameIndex}:${trackId}`, { speedKmh, pixelSpeed: roundedPx });

      if (speedKmh !== null && speedKmh > speedLimitKmh) {
        speedEvents.push({
          trackId,
          objectClass: curr.objectClass,
          timestampSec: curr.timestampSec,
          speedKmh,
          pixelSpeedPxPerSec: roundedPx,
          speedLimitKmh,
          isOverspeed: true,
        });
      }
    }
  }

  const detectionsWithSpeed: DetectionWithSpeed[] = detections.map((d) => {
    const found = speedLookup.get(`${d.frameIndex}:${d.trackId}`);
    return {
      ...d,
      speedKmh: found ? found.speedKmh : null,
      pixelSpeedPxPerSec: found ? found.pixelSpeed : null,
    };
  });

  return {
    detectionsWithSpeed,
    speedEvents,
    isCalibrated: validCal,
    calibrationMode: calMode,
    metersPerPixel,
  };
}
