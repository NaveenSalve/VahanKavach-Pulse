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
}

interface ActiveTrack {
  trackId: number;
  objectClass: ObjectClass;
  lastBbox: BoundingBox;
  lastCenterX: number;
  lastCenterY: number;
  vx: number;
  vy: number;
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

  update(
    frameIndex: number,
    timestampSec: number,
    detections: RawFrameDetection[]
  ): TrackedDetection[] {
    const matchedTrackIds = new Set<number>();
    const assigned: TrackedDetection[] = [];

    // Score candidate pairs (same class strongly preferred)
    const pairs: Array<{ detIdx: number; trackIdx: number; score: number }> = [];
    for (let d = 0; d < detections.length; d++) {
      const det = detections[d];
      const cDet = centerOf(det.bbox);
      for (let t = 0; t < this.activeTracks.length; t++) {
        const tr = this.activeTracks[t];
        const sameClass = det.objectClass === tr.objectClass;
        const iou = computeIoU(det.bbox, tr.lastBbox);
        const dt = Math.max(0, Math.min(3, timestampSec - tr.lastTimestampSec));
        const predX = Math.max(0, Math.min(1, tr.lastCenterX + tr.vx * dt));
        const predY = Math.max(0, Math.min(1, tr.lastCenterY + tr.vy * dt));
        const dist = Math.hypot(cDet.x - predX, cDet.y - predY);

        // Allow larger centroid movement on sampled video intervals while preventing impossible jumps
        if (dist > 0.28 && iou < 0.08) continue;
        if (!sameClass && iou < 0.35) continue;

        const score = iou * 2.0 + Math.max(0, 0.28 - dist) * 2.5 + (sameClass ? 0.35 : 0);
        pairs.push({ detIdx: d, trackIdx: t, score });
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
      if (dt > 0.05) {
        const newVx = (c.x - tr.lastCenterX) / dt;
        const newVy = (c.y - tr.lastCenterY) / dt;
        tr.vx = tr.vx * 0.3 + newVx * 0.7;
        tr.vy = tr.vy * 0.3 + newVy * 0.7;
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
        objectClass: tr.objectClass,
        confidence: det.confidence,
        bbox: det.bbox,
        centerX: c.x,
        centerY: c.y,
        sourceLabel: det.sourceLabel,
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
      });
    }

    // Increment missed frame count and prune stale tracks
    this.activeTracks = this.activeTracks
      .map((tr) => (matchedTrackIds.has(tr.trackId) ? tr : { ...tr, missedFrames: tr.missedFrames + 1 }))
      .filter((tr) => tr.missedFrames <= this.maxMissedFrames);

    return assigned;
  }
}
