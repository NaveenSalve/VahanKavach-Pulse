import type { CalibrationConfig, NormalizedPoint } from '../../src/types/api.ts';
import type { TrackedDetection } from '../vision/tracker.ts';

export interface DetectionWithSpeed extends TrackedDetection {
  speedKmh: number | null;
  pixelSpeedPxPerSec: number | null;
  speedRejectedReason?: string | null;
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

export type SpeedRejectionReason =
  | 'invalid_timestamp'
  | 'duplicate_timestamp'
  | 'insufficient_dt'
  | 'frame_gap_too_large'
  | 'stationary_below_threshold'
  | 'pixel_spike_outlier'
  | 'homography_horizon_blowup'
  | 'physical_speed_outlier'
  | 'implausible_acceleration'
  | 'invalid_calibration'
  | 'moving_camera_unsupported'
  | 'uncalibrated';

export interface TrackSpeedDiagnostics {
  trackId: number;
  acceptedSamples: number;
  rejectedSamples: number;
  stationarySamples: number;
  rejectionCounts: Partial<Record<SpeedRejectionReason, number>>;
  lastRejectionReason: SpeedRejectionReason | null;
  durationSec: number;
}

export interface CalibrationValidationResult {
  valid: boolean;
  mode: 'homography_4pt' | 'linear_2pt' | 'uncalibrated';
  reason: string;
  areaPx?: number;
  conditionEstimate?: number;
  metersPerPixel?: number | null;
}

export type HomographyMatrix = [
  number, number, number,
  number, number, number,
  number, number, number,
];

/** Solves an 8x8 linear system Ax = b via Gaussian elimination with partial pivoting. */
function solveLinear8x8(A: number[][], b: number[]): { solution: number[]; pivotMin: number } | null {
  const n = 8;
  const M = A.map((row, i) => [...row, b[i]]);
  let pivotMin = Infinity;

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
    pivotMin = Math.min(pivotMin, maxAbs);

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
  return { solution: M.map((row) => row[n]), pivotMin };
}

function polygonArea(pts: Array<{ x: number; y: number }>): number {
  let area = 0;
  for (let i = 0; i < pts.length; i++) {
    const j = (i + 1) % pts.length;
    area += pts[i].x * pts[j].y - pts[j].x * pts[i].y;
  }
  return Math.abs(area) / 2;
}

/** Checks that a 4-point polygon is strictly convex and non-self-intersecting (no bow-tie ordering). */
export function isConvexQuad(pts: Array<{ x: number; y: number }>): boolean {
  if (pts.length !== 4) return false;
  let sign = 0;
  for (let i = 0; i < 4; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % 4];
    const c = pts[(i + 2) % 4];
    const cross = (b.x - a.x) * (c.y - b.y) - (b.y - a.y) * (c.x - b.x);
    if (Math.abs(cross) < 1e-3) return false; // collinear corner
    const s = cross > 0 ? 1 : -1;
    if (sign === 0) sign = s;
    else if (sign !== s) return false; // concave or self-intersecting bow-tie
  }
  return true;
}

/** 3x3 matrix determinant for numerical invertibility check. */
function det3x3(H: HomographyMatrix): number {
  return (
    H[0] * (H[4] * H[8] - H[5] * H[7]) -
    H[1] * (H[3] * H[8] - H[5] * H[6]) +
    H[2] * (H[3] * H[7] - H[4] * H[6])
  );
}

/**
 * Computes a 3x3 planar homography mapping image pixel coordinates (x, y)
 * to world road-plane coordinates (X, Y) in meters.
 * srcPts ordered strictly as [top-left, top-right, bottom-right, bottom-left].
 */
export function computeHomography(
  srcPts: Array<{ x: number; y: number }>,
  widthMeters: number,
  lengthMeters: number
): HomographyMatrix | null {
  if (srcPts.length !== 4 || !Number.isFinite(widthMeters) || !Number.isFinite(lengthMeters)) {
    return null;
  }
  if (widthMeters < 1 || lengthMeters < 1 || widthMeters > 200 || lengthMeters > 500) {
    return null;
  }
  if (!isConvexQuad(srcPts)) return null;
  if (polygonArea(srcPts) < 600) return null; // degenerate / too tiny on image plane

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

  const res = solveLinear8x8(A, b);
  if (!res || res.solution.some((val) => !Number.isFinite(val))) return null;
  const H: HomographyMatrix = [
    res.solution[0], res.solution[1], res.solution[2],
    res.solution[3], res.solution[4], res.solution[5],
    res.solution[6], res.solution[7], 1,
  ];
  if (Math.abs(det3x3(H)) < 1e-10) return null;
  return H;
}

/** Projects a 2D point through a 3x3 homography without world-meter range clamping. */
export function projectPointHomography(
  pt: { x: number; y: number },
  H: HomographyMatrix
): { x: number; y: number } | null {
  const denom = H[6] * pt.x + H[7] * pt.y + H[8];
  if (!Number.isFinite(denom) || Math.abs(denom) < 1e-6) return null;
  const x = (H[0] * pt.x + H[1] * pt.y + H[2]) / denom;
  const y = (H[3] * pt.x + H[4] * pt.y + H[5]) / denom;
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  return { x, y };
}

/** Projects an image pixel point onto the calibrated world road plane (meters). */
export function projectPointToMeters(
  ptPx: { x: number; y: number },
  H: HomographyMatrix
): { x: number; y: number } | null {
  const denom = H[6] * ptPx.x + H[7] * ptPx.y + H[8];
  if (!Number.isFinite(denom) || Math.abs(denom) < 1e-4) return null;
  const pt = projectPointHomography(ptPx, H);
  if (!pt) return null;
  // Reject extreme projection outside reasonable road plane bounds around the quad
  if (Math.abs(pt.x) > 400 || Math.abs(pt.y) > 600) return null;
  return pt;
}

/** Inverts a 3x3 homography (world meters -> image pixels) for round-trip verification. */
export function invertHomography(H: HomographyMatrix): HomographyMatrix | null {
  const d = det3x3(H);
  if (!Number.isFinite(d) || Math.abs(d) < 1e-12) return null;
  return [
    (H[4] * H[8] - H[5] * H[7]) / d,
    (H[2] * H[7] - H[1] * H[8]) / d,
    (H[1] * H[5] - H[2] * H[4]) / d,
    (H[5] * H[6] - H[3] * H[8]) / d,
    (H[0] * H[8] - H[2] * H[6]) / d,
    (H[2] * H[3] - H[0] * H[5]) / d,
    (H[3] * H[7] - H[4] * H[6]) / d,
    (H[1] * H[6] - H[0] * H[7]) / d,
    (H[0] * H[4] - H[1] * H[3]) / d,
  ];
}

/**
 * Strictly validates camera calibration WITHOUT silently falling back from an invalid
 * 4-point homography to a 2-point reference line.
 */
export function validateCalibration(
  calibration: CalibrationConfig,
  frameWidth: number,
  frameHeight: number
): CalibrationValidationResult {
  if (!calibration || !calibration.enabled) {
    return {
      valid: false,
      mode: 'uncalibrated',
      reason: 'CALIBRATION REQUIRED — physical speed (km/h) is disabled.',
    };
  }

  const explicitMode =
    calibration.mode ||
    (Array.isArray(calibration.quadPoints) && calibration.quadPoints.length > 0
      ? 'homography_4pt'
      : 'linear_2pt');

  if (explicitMode === 'homography_4pt') {
    const qp = calibration.quadPoints;
    if (!Array.isArray(qp) || qp.length !== 4) {
      return {
        valid: false,
        mode: 'uncalibrated',
        reason: 'Invalid 4-point calibration: exactly 4 corners (TL, TR, BR, BL) are required.',
      };
    }
    const widthM = Number(calibration.widthMeters);
    const lengthM = Number(calibration.lengthMeters);
    if (!Number.isFinite(widthM) || !Number.isFinite(lengthM) || widthM < 1 || lengthM < 1 || widthM > 200 || lengthM > 500) {
      return {
        valid: false,
        mode: 'uncalibrated',
        reason: 'Invalid real-world dimensions: width (1–200 m) and length (1–500 m) required.',
      };
    }
    const srcPx = qp.map((p: NormalizedPoint) => ({
      x: Math.max(0, Math.min(frameWidth, p.x * frameWidth)),
      y: Math.max(0, Math.min(frameHeight, p.y * frameHeight)),
    }));
    const area = polygonArea(srcPx);
    if (!isConvexQuad(srcPx)) {
      return {
        valid: false,
        mode: 'uncalibrated',
        reason: 'Invalid quadrilateral: points are collinear or self-intersecting. Click TL → TR → BR → BL in order.',
        areaPx: Math.round(area),
      };
    }
    if (area < 600) {
      return {
        valid: false,
        mode: 'uncalibrated',
        reason: 'Invalid quadrilateral: selected road plane area is too small for stable projection.',
        areaPx: Math.round(area),
      };
    }
    const H = computeHomography(srcPx, widthM, lengthM);
    if (!H) {
      return {
        valid: false,
        mode: 'uncalibrated',
        reason: 'Homography matrix is singular or numerically unstable.',
        areaPx: Math.round(area),
      };
    }
    // Check round-trip reprojection error on all 4 corners
    const dstWorld = [
      { x: 0, y: 0 },
      { x: widthM, y: 0 },
      { x: widthM, y: lengthM },
      { x: 0, y: lengthM },
    ];
    let maxErr = 0;
    for (let i = 0; i < 4; i++) {
      const proj = projectPointToMeters(srcPx[i], H);
      if (!proj) {
        return {
          valid: false,
          mode: 'uncalibrated',
          reason: 'Homography horizon check failed on a calibration corner.',
          areaPx: Math.round(area),
        };
      }
      maxErr = Math.max(maxErr, Math.hypot(proj.x - dstWorld[i].x, proj.y - dstWorld[i].y));
    }
    if (maxErr > 0.05) {
      return {
        valid: false,
        mode: 'uncalibrated',
        reason: `Homography reprojection check failed (max error ${maxErr.toFixed(3)} m).`,
        areaPx: Math.round(area),
      };
    }
    return {
      valid: true,
      mode: 'homography_4pt',
      reason: `Valid 4-point road-plane homography (${widthM}m × ${lengthM}m, area ${Math.round(area)} px²).`,
      areaPx: Math.round(area),
      conditionEstimate: Number(Math.abs(det3x3(H)).toExponential(2)),
    };
  }

  // Explicit 2-point linear reference line calibration
  const distM = Number(calibration.distanceMeters);
  if (!Number.isFinite(distM) || distM < 1 || distM > 500) {
    return {
      valid: false,
      mode: 'uncalibrated',
      reason: 'Invalid 2-point calibration: distance must be between 1 and 500 meters.',
    };
  }
  const dx = (calibration.pointB.x - calibration.pointA.x) * frameWidth;
  const dy = (calibration.pointB.y - calibration.pointA.y) * frameHeight;
  const pxLen = Math.hypot(dx, dy);
  if (!Number.isFinite(pxLen) || pxLen < 25) {
    return {
      valid: false,
      mode: 'uncalibrated',
      reason: 'Invalid 2-point calibration: reference segment is shorter than 25 px.',
    };
  }
  const mpp = distM / pxLen;
  return {
    valid: true,
    mode: 'linear_2pt',
    reason: `Valid 2-point linear reference (${distM}m / ${pxLen.toFixed(0)} px = ${mpp.toFixed(4)} m/px).`,
    metersPerPixel: Number(mpp.toFixed(5)),
  };
}

export function getCalibrationMode(
  calibration: CalibrationConfig,
  frameWidth: number,
  frameHeight: number
): 'homography_4pt' | 'linear_2pt' | 'uncalibrated' {
  return validateCalibration(calibration, frameWidth, frameHeight).mode;
}

export function isCalibrationValid(
  calibration: CalibrationConfig,
  frameWidth: number,
  frameHeight: number
): boolean {
  return validateCalibration(calibration, frameWidth, frameHeight).valid;
}

function groundContactPx(d: TrackedDetection, frameWidth: number, frameHeight: number) {
  return {
    x: ((d.bbox.xmin + d.bbox.xmax) / 2) * frameWidth,
    y: d.bbox.ymax * frameHeight,
  };
}

function incrementReason(
  map: Record<string, number>,
  trackMap: Partial<Record<SpeedRejectionReason, number>>,
  reason: SpeedRejectionReason
) {
  map[reason] = (map[reason] || 0) + 1;
  trackMap[reason] = (trackMap[reason] || 0) + 1;
}

/**
 * Computes physical speed (km/h) strictly from actual source-video timestamps:
 *   Speed (km/h) = Distance (meters) / Elapsed Time (seconds) * 3.6
 *
 * Guarantees:
 * - Never calculates speed across unrelated track IDs.
 * - Validates monotonic timestamps, minimum dt (>=0.2s), frame gap (<=2),
 *   stationary displacement floor, max pixel spike, max physical speed (<=180 km/h),
 *   and max plausible acceleration (<=15 m/s^2 for road vehicles).
 * - Without valid calibration, speedKmh is STRICTLY null (px/s only).
 * - Exposes structured rejection counts and per-track reasons.
 */
export function computeSpeeds(
  detections: TrackedDetection[],
  calibration: CalibrationConfig,
  speedLimitKmh: number,
  frameWidth: number,
  frameHeight: number,
  options?: { isMovingCamera?: boolean }
): {
  detectionsWithSpeed: DetectionWithSpeed[];
  speedEvents: SpeedEventCandidate[];
  isCalibrated: boolean;
  calibrationMode: 'homography_4pt' | 'linear_2pt' | 'uncalibrated';
  calibrationReason: string;
  metersPerPixel: number | null;
  quality: {
    acceptedSamples: number;
    rejectedSamples: number;
    stationarySamples: number;
    rejectionCounts: Record<string, number>;
    perTrack: TrackSpeedDiagnostics[];
  };
} {
  const isMovingCamera = Boolean(options?.isMovingCamera);
  const rawCalValidation = validateCalibration(calibration, frameWidth, frameHeight);
  const calValidation: CalibrationValidationResult = isMovingCamera
    ? {
        valid: false,
        mode: 'uncalibrated',
        reason:
          'MOVING CAMERA — stationary road-plane homography and physical km/h speed estimation are disabled for in-vehicle footage.',
      }
    : rawCalValidation;
  const calMode = calValidation.mode;
  const validCal = calValidation.valid;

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

  const speedLookup = new Map<
    string,
    { speedKmh: number | null; pixelSpeed: number | null; rejectedReason: string | null }
  >();
  const speedEvents: SpeedEventCandidate[] = [];
  const globalRejections: Record<string, number> = {};
  const perTrack: TrackSpeedDiagnostics[] = [];
  let acceptedSamples = 0;
  let rejectedSamples = 0;
  let stationarySamples = 0;

  const MIN_DT_SEC = 0.2;
  const MAX_FRAME_GAP = 2;
  const MIN_DISPLACEMENT_PX = 2.5; // suppress stationary box jitter
  const MAX_PIXEL_SPEED = 1800; // px/s teleport guard
  const MAX_PHYSICAL_KMH = 180;
  const MAX_ACCEL_MPS2 = 15.0; // physical plausibility bound (emergency braking ~10 m/s^2)

  for (const [trackId, list] of byTrack.entries()) {
    list.sort((a, b) => a.frameIndex - b.frameIndex || a.timestampSec - b.timestampSec);

    let smoothedKmh: number | null = null;
    let smoothedPx: number | null = null;
    let prevAcceptedKmh: number | null = null;
    let trackAccepted = 0;
    let trackRejected = 0;
    let trackStationary = 0;
    let lastReason: SpeedRejectionReason | null = null;
    const trackRejections: Partial<Record<SpeedRejectionReason, number>> = {};

    const firstTs = list[0]?.timestampSec ?? 0;
    const lastTs = list[list.length - 1]?.timestampSec ?? firstTs;

    for (let i = 1; i < list.length; i++) {
      const prev = list[i - 1];
      const curr = list[i];
      const key = `${curr.frameIndex}:${trackId}`;

      // Guard against non-finite or non-monotonic timestamps
      if (!Number.isFinite(prev.timestampSec) || !Number.isFinite(curr.timestampSec)) {
        trackRejected++;
        rejectedSamples++;
        lastReason = 'invalid_timestamp';
        incrementReason(globalRejections, trackRejections, 'invalid_timestamp');
        speedLookup.set(key, { speedKmh: null, pixelSpeed: null, rejectedReason: lastReason });
        continue;
      }

      const dt = curr.timestampSec - prev.timestampSec;
      if (dt === 0) {
        trackRejected++;
        rejectedSamples++;
        lastReason = 'duplicate_timestamp';
        incrementReason(globalRejections, trackRejections, 'duplicate_timestamp');
        speedLookup.set(key, { speedKmh: null, pixelSpeed: null, rejectedReason: lastReason });
        continue;
      }
      if (dt < 0) {
        trackRejected++;
        rejectedSamples++;
        lastReason = 'invalid_timestamp';
        incrementReason(globalRejections, trackRejections, 'invalid_timestamp');
        speedLookup.set(key, { speedKmh: null, pixelSpeed: null, rejectedReason: lastReason });
        continue;
      }
      if (dt < MIN_DT_SEC) {
        trackRejected++;
        rejectedSamples++;
        lastReason = 'insufficient_dt';
        incrementReason(globalRejections, trackRejections, 'insufficient_dt');
        speedLookup.set(key, { speedKmh: null, pixelSpeed: null, rejectedReason: lastReason });
        continue;
      }

      const frameGap = curr.frameIndex - prev.frameIndex;
      if (frameGap <= 0 || frameGap > MAX_FRAME_GAP) {
        trackRejected++;
        rejectedSamples++;
        lastReason = 'frame_gap_too_large';
        incrementReason(globalRejections, trackRejections, 'frame_gap_too_large');
        speedLookup.set(key, { speedKmh: null, pixelSpeed: null, rejectedReason: lastReason });
        continue;
      }

      // Skip computing raw speed from interpolated or motion-propagated estimates
      if (
        prev.isInterpolated ||
        curr.isInterpolated ||
        prev.positionStatus === 'motion_propagated' ||
        curr.positionStatus === 'motion_propagated' ||
        prev.positionStatus === 'interpolated' ||
        curr.positionStatus === 'interpolated'
      ) {
        speedLookup.set(key, { speedKmh: null, pixelSpeed: null, rejectedReason: null });
        continue;
      }

      const prevPt = groundContactPx(prev, frameWidth, frameHeight);
      const currPt = groundContactPx(curr, frameWidth, frameHeight);
      const pxDisp = Math.hypot(currPt.x - prevPt.x, currPt.y - prevPt.y);

      if (pxDisp < MIN_DISPLACEMENT_PX) {
        // Record 0 px/s cleanly for stationary objects without polluting moving-track averages
        trackStationary++;
        stationarySamples++;
        speedLookup.set(key, {
          speedKmh: validCal ? 0 : null,
          pixelSpeed: 0,
          rejectedReason: 'stationary_below_threshold',
        });
        incrementReason(globalRejections, trackRejections, 'stationary_below_threshold');
        continue;
      }

      const rawPxSpeed = pxDisp / dt;
      if (!Number.isFinite(rawPxSpeed) || rawPxSpeed > MAX_PIXEL_SPEED) {
        trackRejected++;
        rejectedSamples++;
        lastReason = 'pixel_spike_outlier';
        incrementReason(globalRejections, trackRejections, 'pixel_spike_outlier');
        speedLookup.set(key, { speedKmh: null, pixelSpeed: null, rejectedReason: lastReason });
        continue;
      }

      const pxSpeed: number = smoothedPx === null ? rawPxSpeed : smoothedPx * 0.3 + rawPxSpeed * 0.7;
      smoothedPx = pxSpeed;
      const roundedPx = Number(pxSpeed.toFixed(1));

      let speedKmh: number | null = null;
      let sampleReject: SpeedRejectionReason | null = null;

      if (calMode === 'homography_4pt' && homography) {
        const wPrev = projectPointToMeters(prevPt, homography);
        const wCurr = projectPointToMeters(currPt, homography);
        if (!wPrev || !wCurr) {
          sampleReject = 'homography_horizon_blowup';
        } else {
          const distMeters = Math.hypot(wCurr.x - wPrev.x, wCurr.y - wPrev.y);
          const rawKmh = (distMeters / dt) * 3.6;
          if (!Number.isFinite(rawKmh) || rawKmh > MAX_PHYSICAL_KMH || distMeters > 200) {
            sampleReject = 'physical_speed_outlier';
          } else if (prevAcceptedKmh !== null) {
            const accelMps2 = Math.abs(rawKmh - prevAcceptedKmh) / 3.6 / dt;
            if (accelMps2 > MAX_ACCEL_MPS2) {
              sampleReject = 'implausible_acceleration';
            }
          }
          if (!sampleReject) {
            // Adaptive smoothing: preserves genuine sharp braking/acceleration while suppressing jitter
            const delta: number = smoothedKmh === null ? 0 : Math.abs(rawKmh - smoothedKmh);
            const alpha: number = delta > 20 ? 0.75 : 0.6;
            const nextKmh: number = smoothedKmh === null ? rawKmh : smoothedKmh * (1 - alpha) + rawKmh * alpha;
            smoothedKmh = nextKmh;
            prevAcceptedKmh = rawKmh;
            speedKmh = Number(nextKmh.toFixed(1));
          }
        }
      } else if (calMode === 'linear_2pt' && metersPerPixel !== null) {
        const rawKmh = ((pxDisp * metersPerPixel) / dt) * 3.6;
        if (!Number.isFinite(rawKmh) || rawKmh > MAX_PHYSICAL_KMH) {
          sampleReject = 'physical_speed_outlier';
        } else if (prevAcceptedKmh !== null) {
          const accelMps2 = Math.abs(rawKmh - prevAcceptedKmh) / 3.6 / dt;
          if (accelMps2 > MAX_ACCEL_MPS2) {
            sampleReject = 'implausible_acceleration';
          }
        }
        if (!sampleReject) {
          const delta: number = smoothedKmh === null ? 0 : Math.abs(rawKmh - smoothedKmh);
          const alpha: number = delta > 20 ? 0.75 : 0.6;
          const nextKmh: number = smoothedKmh === null ? rawKmh : smoothedKmh * (1 - alpha) + rawKmh * alpha;
          smoothedKmh = nextKmh;
          prevAcceptedKmh = rawKmh;
          speedKmh = Number(nextKmh.toFixed(1));
        }
      }

      if (sampleReject) {
        trackRejected++;
        rejectedSamples++;
        lastReason = sampleReject;
        incrementReason(globalRejections, trackRejections, sampleReject);
        speedLookup.set(key, { speedKmh: null, pixelSpeed: roundedPx, rejectedReason: sampleReject });
        continue;
      }

      trackAccepted++;
      acceptedSamples++;
      speedLookup.set(key, { speedKmh, pixelSpeed: roundedPx, rejectedReason: null });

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

    perTrack.push({
      trackId,
      acceptedSamples: trackAccepted,
      rejectedSamples: trackRejected,
      stationarySamples: trackStationary,
      rejectionCounts: trackRejections,
      lastRejectionReason: lastReason,
      durationSec: Number(Math.max(0, lastTs - firstTs).toFixed(2)),
    });
  }

  const detectionsWithSpeed: DetectionWithSpeed[] = detections.map((d) => {
    if (
      d.isInterpolated ||
      d.positionStatus === 'motion_propagated' ||
      d.positionStatus === 'interpolated'
    ) {
      return {
        ...d,
        speedKmh: null,
        pixelSpeedPxPerSec: null,
        speedRejectedReason: null,
      };
    }
    const found = speedLookup.get(`${d.frameIndex}:${d.trackId}`);
    return {
      ...d,
      speedKmh: validCal && found ? found.speedKmh : null,
      pixelSpeedPxPerSec: found ? found.pixelSpeed : null,
      speedRejectedReason: found ? found.rejectedReason : null,
    };
  });

  return {
    detectionsWithSpeed,
    speedEvents,
    isCalibrated: validCal,
    calibrationMode: calMode,
    calibrationReason: calValidation.reason,
    metersPerPixel,
    quality: {
      acceptedSamples,
      rejectedSamples,
      stationarySamples,
      rejectionCounts: globalRejections,
      perTrack,
    },
  };
}
