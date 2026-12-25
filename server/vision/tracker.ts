import type { BoundingBox, ObjectClass } from '../../src/types/api.ts';
import type { RawFrameDetection } from './detector.ts';

export interface TrackedDetection {
  frameIndex: number;
  timestampSec: number;
  trackId: number;
  objectClass: ObjectClass;
  confidence: number;
  bbox: BoundingBox;
  centerX: number;
  centerY: number;
  sourceLabel?: string;
  isInterpolated?: boolean;
  positionStatus?: 'observed' | 'motion_propagated' | 'interpolated';
  associationConfidence?: number | null;
  detectorLatencyMs?: number | null;
  modelVersion?: string | null;
  cameraMotionConfidence?: number | null;
  uncertainAssociation?: boolean;
}

interface ActiveTrack {
  trackId: number;
  objectClass: ObjectClass;
  lastBbox: BoundingBox;
  lastCenterX: number;
  lastCenterY: number;
  vx: number;
  vy: number;
  hasVelocity: boolean;
  lastTimestampSec: number;
  lastFrameIndex: number;
  missedFrames: number;
}

function computeIoU(a: BoundingBox, b: BoundingBox): number {
  const interXMin = Math.max(a.xmin, b.xmin);
  const interYMin = Math.max(a.ymin, b.ymin);
  const interXMax = Math.min(a.xmax, b.xmax);
  const interYMax = Math.min(a.ymax, b.ymax);
  const interW = Math.max(0, interXMax - interXMin);
  const interH = Math.max(0, interYMax - interYMin);
  const interArea = interW * interH;
  if (interArea === 0) return 0;
  const areaA = (a.xmax - a.xmin) * (a.ymax - a.ymin);
  const areaB = (b.xmax - b.xmin) * (b.ymax - b.ymin);
  return interArea / Math.max(1e-6, areaA + areaB - interArea);
}

function centerOf(bbox: BoundingBox): { x: number; y: number } {
  return {
    x: Number(((bbox.xmin + bbox.xmax) / 2).toFixed(4)),
    y: Number(((bbox.ymin + bbox.ymax) / 2).toFixed(4)),
  };
}

/**
 * Multi-object tracker combining IoU overlap and velocity-predicted centroid proximity
 * for frame-to-frame ID association across sampled road video frames.
 */
export class MultiObjectTracker {
  private nextId = 1;
  private activeTracks: ActiveTrack[] = [];
  private readonly maxMissedFrames = 2;
  private readonly maxTrackAgeSec = 8.0;

  update(
    frameIndex: number,
    timestampSec: number,
    detections: RawFrameDetection[]
  ): TrackedDetection[] {
    // Expire tracks that haven't been observed recently on sparse/moving camera clips
    this.activeTracks = this.activeTracks.filter(
      (tr) => timestampSec - tr.lastTimestampSec <= this.maxTrackAgeSec
    );

    const matchedTrackIds = new Set<number>();
    const assigned: TrackedDetection[] = [];

    // Score candidate pairs — strictly require same object class so IDs never switch class
    const pairs: Array<{
      detIdx: number;
      trackIdx: number;
      score: number;
      uncertain: boolean;
    }> = [];
    for (let d = 0; d < detections.length; d++) {
      const det = detections[d];
      const cDet = centerOf(det.bbox);
      for (let t = 0; t < this.activeTracks.length; t++) {
        const tr = this.activeTracks[t];
        if (det.objectClass !== tr.objectClass) continue;

        const rawDt = Math.max(0, timestampSec - tr.lastTimestampSec);
        // Reject implausible scale jumps between consecutive frames (reduces cross-vehicle swaps)
        const detArea = Math.max(1e-5, (det.bbox.xmax - det.bbox.xmin) * (det.bbox.ymax - det.bbox.ymin));
        const trArea = Math.max(1e-5, (tr.lastBbox.xmax - tr.lastBbox.xmin) * (tr.lastBbox.ymax - tr.lastBbox.ymin));
        const areaRatio = Math.max(detArea / trArea, trArea / detArea);
        const rawIoU = computeIoU(det.bbox, tr.lastBbox);
        if (areaRatio > 2.2 && rawIoU < 0.25) continue;

        // Only extrapolate velocity for short intervals; sparse frame gaps use direct position
        const useVel = rawDt > 0 && rawDt <= 2.5 && tr.hasVelocity;
        const predX = useVel ? Math.max(0, Math.min(1, tr.lastCenterX + tr.vx * rawDt)) : tr.lastCenterX;
        const predY = useVel ? Math.max(0, Math.min(1, tr.lastCenterY + tr.vy * rawDt)) : tr.lastCenterY;
        const shiftX = predX - tr.lastCenterX;
        const shiftY = predY - tr.lastCenterY;
        const predBbox: BoundingBox = useVel
          ? {
              xmin: Math.max(0, Math.min(1, tr.lastBbox.xmin + shiftX)),
              xmax: Math.max(0, Math.min(1, tr.lastBbox.xmax + shiftX)),
              ymin: Math.max(0, Math.min(1, tr.lastBbox.ymin + shiftY)),
              ymax: Math.max(0, Math.min(1, tr.lastBbox.ymax + shiftY)),
            }
          : tr.lastBbox;
        const iou = computeIoU(det.bbox, predBbox);
        const dist = Math.hypot(cDet.x - predX, cDet.y - predY);

        // Tighter spatial gate on sparse intervals (>2.5s) where velocity extrapolation is unreliable
        const maxDist = rawDt > 2.5 ? 0.11 : 0.24;
        if (dist > maxDist && iou < 0.14) continue;

        const areaPenalty = Math.min(0.45, Math.max(0, areaRatio - 1.35) * 0.18);
        const gapPenalty = rawDt > 2.5 ? 0.18 : 0;
        const score = iou * 2.5 + Math.max(0, maxDist - dist) * 2.5 - areaPenalty - gapPenalty;
        const uncertain =
          rawDt > 2.5 || (iou < 0.08 && dist > 0.09) || (areaRatio > 1.85 && iou < 0.35);
        pairs.push({ detIdx: d, trackIdx: t, score, uncertain });
      }
    }

    pairs.sort((a, b) => b.score - a.score);
    const usedDet = new Set<number>();
    const usedTrack = new Set<number>();

    for (const pair of pairs) {
      if (usedDet.has(pair.detIdx) || usedTrack.has(pair.trackIdx)) continue;
      usedDet.add(pair.detIdx);
      usedTrack.add(pair.trackIdx);

      const det = detections[pair.detIdx];
      const tr = this.activeTracks[pair.trackIdx];
      const c = centerOf(det.bbox);
      const dt = timestampSec - tr.lastTimestampSec;
      if (dt > 0.05 && dt <= 3.0) {
        const newVx = (c.x - tr.lastCenterX) / dt;
        const newVy = (c.y - tr.lastCenterY) / dt;
        if (!tr.hasVelocity) {
          tr.vx = newVx;
          tr.vy = newVy;
          tr.hasVelocity = true;
        } else {
          tr.vx = tr.vx * 0.3 + newVx * 0.7;
          tr.vy = tr.vy * 0.3 + newVy * 0.7;
        }
      } else {
        tr.vx = 0;
        tr.vy = 0;
        tr.hasVelocity = false;
      }

      tr.lastBbox = det.bbox;
      tr.lastCenterX = c.x;
      tr.lastCenterY = c.y;
      tr.lastTimestampSec = timestampSec;
      tr.lastFrameIndex = frameIndex;
      tr.missedFrames = 0;
      matchedTrackIds.add(tr.trackId);

      assigned.push({
        frameIndex,
        timestampSec,
        trackId: tr.trackId,
        objectClass: det.objectClass,
        confidence: det.confidence,
        bbox: det.bbox,
        centerX: c.x,
        centerY: c.y,
        sourceLabel: det.sourceLabel,
        isInterpolated: false,
        uncertainAssociation: pair.uncertain,
      });
    }

    // Create new tracks for unmatched detections
    for (let d = 0; d < detections.length; d++) {
      if (usedDet.has(d)) continue;
      const det = detections[d];
      const c = centerOf(det.bbox);
      const trackId = this.nextId++;
      this.activeTracks.push({
        trackId,
        objectClass: det.objectClass,
        lastBbox: det.bbox,
        lastCenterX: c.x,
        lastCenterY: c.y,
        vx: 0,
        vy: 0,
        hasVelocity: false,
        lastTimestampSec: timestampSec,
        lastFrameIndex: frameIndex,
        missedFrames: 0,
      });
      matchedTrackIds.add(trackId);
      assigned.push({
        frameIndex,
        timestampSec,
        trackId,
        objectClass: det.objectClass,
        confidence: det.confidence,
        bbox: det.bbox,
        centerX: c.x,
        centerY: c.y,
        sourceLabel: det.sourceLabel,
        isInterpolated: false,
        uncertainAssociation: false,
      });
    }

    // Increment missed frame count and prune stale tracks
    this.activeTracks = this.activeTracks
      .map((tr) => (matchedTrackIds.has(tr.trackId) ? tr : { ...tr, missedFrames: tr.missedFrames + 1 }))
      .filter((tr) => tr.missedFrames <= this.maxMissedFrames);

    return assigned;
  }
}

export interface InterpolatedTrackPoint extends TrackedDetection {
  isInterpolated: boolean;
}

/**
 * Generates linearly interpolated intermediate points between real same-track detections
 * strictly for smooth visualization (NEVER counted as fresh Gemini detections or used for raw speed).
 */
export function interpolateTrackBetweenSamples(
  detections: TrackedDetection[],
  maxGapSec = 3.0,
  subdivisions = 1
): InterpolatedTrackPoint[] {
  if (subdivisions <= 0) {
    return detections.map((d) => ({ ...d, isInterpolated: false }));
  }
  const byTrack = new Map<number, TrackedDetection[]>();
  for (const d of detections) {
    const arr = byTrack.get(d.trackId) || [];
    arr.push(d);
    byTrack.set(d.trackId, arr);
  }
  const out: InterpolatedTrackPoint[] = [];
  for (const list of byTrack.values()) {
    list.sort((a, b) => a.timestampSec - b.timestampSec);
    for (let i = 0; i < list.length; i++) {
      const cur = list[i];
      out.push({ ...cur, isInterpolated: false });
      const next = list[i + 1];
      if (!next || next.objectClass !== cur.objectClass) continue;
      const dt = next.timestampSec - cur.timestampSec;
      if (dt <= 0.25 || dt > maxGapSec) continue;
      for (let s = 1; s <= subdivisions; s++) {
        const t = s / (subdivisions + 1);
        const bbox: BoundingBox = {
          ymin: Number((cur.bbox.ymin + (next.bbox.ymin - cur.bbox.ymin) * t).toFixed(4)),
          xmin: Number((cur.bbox.xmin + (next.bbox.xmin - cur.bbox.xmin) * t).toFixed(4)),
          ymax: Number((cur.bbox.ymax + (next.bbox.ymax - cur.bbox.ymax) * t).toFixed(4)),
          xmax: Number((cur.bbox.xmax + (next.bbox.xmax - cur.bbox.xmax) * t).toFixed(4)),
        };
        out.push({
          frameIndex: cur.frameIndex,
          timestampSec: Number((cur.timestampSec + dt * t).toFixed(2)),
          trackId: cur.trackId,
          objectClass: cur.objectClass,
          confidence: Number((Math.min(cur.confidence, next.confidence) * 0.85).toFixed(3)),
          bbox,
          centerX: Number(((bbox.xmin + bbox.xmax) / 2).toFixed(4)),
          centerY: Number(((bbox.ymin + bbox.ymax) / 2).toFixed(4)),
          sourceLabel: 'estimated_interpolation',
          isInterpolated: true,
          uncertainAssociation: true,
        });
      }
    }
  }
  return out.sort((a, b) => a.timestampSec - b.timestampSec || a.trackId - b.trackId);
}

/**
 * Computes a lightweight 0..1 track continuity score reflecting frame-span density,
 * missed gaps, and uncertain associations (1.0 = steady consecutive observations).
 */
export function computeTrackContinuityScore(
  points: Array<{ frameIndex: number; uncertainAssociation?: boolean; isInterpolated?: boolean }>
): number {
  const observed = points.filter((p) => !p.isInterpolated);
  if (observed.length === 0) return 0;
  if (observed.length === 1) return 0.25;
  const frames = observed.map((p) => p.frameIndex).sort((a, b) => a - b);
  const span = Math.max(1, frames[frames.length - 1] - frames[0] + 1);
  const coverage = Math.min(1, observed.length / span);
  const uncertainRatio = observed.filter((p) => p.uncertainAssociation).length / observed.length;
  const lengthBonus = Math.min(1, observed.length / 4);
  const raw = coverage * 0.55 + lengthBonus * 0.35 + (1 - uncertainRatio) * 0.1 - uncertainRatio * 0.2;
  return Number(Math.max(0.05, Math.min(1, raw)).toFixed(2));
}
