import type { BoundingBox, ObjectClass, PositionStatus } from '../../src/types/api.ts';
import type { RawFrameDetection } from './detector.ts';
import type { TrackedDetection } from './tracker.ts';

/**
 * Pure-TypeScript implementation of ByteTrack two-stage association algorithm
 * (Reference: Zhang et al., "ByteTrack: Multi-Object Tracking by Associating Every Detection Box",
 * MIT License — https://github.com/FoundationVision/ByteTrack).
 *
 * Key properties:
 * - Constant-velocity Kalman-style bbox state prediction [cx, cy, w, h, vx, vy, vw, vh].
 * - Stage 1: Associates high-confidence detections (>= highThresh) with active + lost tracks.
 * - Stage 2: Associates remaining unmatched tracks with low-confidence detections ([lowThresh, highThresh))
 *   using strict IoU gating to survive brief occlusions without spawning false tracks.
 * - Optimal Hungarian (Kuhn-Munkres) linear assignment for each matching stage.
 * - Strict same-class association safeguard (e.g. motorcycle can never inherit car track ID).
 * - Explicit positionStatus ('observed' | 'motion_propagated') and associationConfidence (0..1).
 * - Never fabricates confirmed detector observations.
 */

export interface ByteTrackConfig {
  highThresh: number;       // default 0.50
  lowThresh: number;        // default 0.15
  newTrackThresh: number;   // default 0.55
  matchIoUHigh: number;     // default 0.22
  matchIoULow: number;      // default 0.25
  maxMissedFrames: number;  // default 6
  maxTrackAgeSec: number;   // default 6.0
  minConfirmHits: number;   // default 1 (use 2 on dense streams to suppress 1-frame noise)
}

export const DEFAULT_BYTETRACK_CONFIG: ByteTrackConfig = {
  highThresh: 0.5,
  lowThresh: 0.15,
  newTrackThresh: 0.52,
  matchIoUHigh: 0.2,
  matchIoULow: 0.25,
  maxMissedFrames: 6,
  maxTrackAgeSec: 6.0,
  minConfirmHits: 1,
};

export interface ByteTrackedDetection extends TrackedDetection {
  positionStatus: PositionStatus;
  associationConfidence: number; // 0..1
  trackState: 'tracked' | 'lost';
  matchStage: 'stage1_high' | 'stage2_low' | 'birth' | 'propagated';
}

interface KalmanState {
  cx: number;
  cy: number;
  w: number;
  h: number;
  vx: number;
  vy: number;
  vw: number;
  vh: number;
}

interface STrack {
  trackId: number;
  objectClass: ObjectClass;
  state: 'tracked' | 'lost' | 'removed';
  kf: KalmanState;
  lastBbox: BoundingBox;
  lastTimestampSec: number;
  lastFrameIndex: number;
  missedFrames: number;
  hits: number;
  score: number;
  sourceLabel?: string;
}

function bboxToXYWH(b: BoundingBox): { cx: number; cy: number; w: number; h: number } {
  const w = Math.max(0.005, b.xmax - b.xmin);
  const h = Math.max(0.005, b.ymax - b.ymin);
  return {
    cx: b.xmin + w / 2,
    cy: b.ymin + h / 2,
    w,
    h,
  };
}

function xywhToBbox(cx: number, cy: number, w: number, h: number): BoundingBox {
  const hw = Math.max(0.0025, w / 2);
  const hh = Math.max(0.0025, h / 2);
  return {
    xmin: Number(Math.max(0, Math.min(1, cx - hw)).toFixed(4)),
    ymin: Number(Math.max(0, Math.min(1, cy - hh)).toFixed(4)),
    xmax: Number(Math.max(0, Math.min(1, cx + hw)).toFixed(4)),
    ymax: Number(Math.max(0, Math.min(1, cy + hh)).toFixed(4)),
  };
}

function computeIoU(a: BoundingBox, b: BoundingBox): number {
  const ix0 = Math.max(a.xmin, b.xmin);
  const iy0 = Math.max(a.ymin, b.ymin);
  const ix1 = Math.min(a.xmax, b.xmax);
  const iy1 = Math.min(a.ymax, b.ymax);
  const iw = Math.max(0, ix1 - ix0);
  const ih = Math.max(0, iy1 - iy0);
  const inter = iw * ih;
  if (inter <= 0) return 0;
  const areaA = Math.max(1e-6, (a.xmax - a.xmin) * (a.ymax - a.ymin));
  const areaB = Math.max(1e-6, (b.xmax - b.xmin) * (b.ymax - b.ymin));
  return inter / Math.max(1e-6, areaA + areaB - inter);
}

/**
 * Exact Hungarian (Kuhn-Munkres) algorithm minimizing total assignment cost
 * on an arbitrary rectangular matrix (rows <= cols or cols < rows).
 */
export function hungarianAssign(costMatrix: number[][]): Array<[number, number]> {
  const nRows = costMatrix.length;
  if (nRows === 0) return [];
  const nCols = costMatrix[0].length;
  if (nCols === 0) return [];

  const transposed = nRows > nCols;
  const rows = transposed ? nCols : nRows;
  const cols = transposed ? nRows : nCols;

  const u = new Array<number>(rows + 1).fill(0);
  const v = new Array<number>(cols + 1).fill(0);
  const p = new Array<number>(cols + 1).fill(0);
  const way = new Array<number>(cols + 1).fill(0);

  for (let i = 1; i <= rows; i++) {
    p[0] = i;
    let j0 = 0;
    const minv = new Array<number>(cols + 1).fill(Infinity);
    const used = new Array<boolean>(cols + 1).fill(false);

    do {
      used[j0] = true;
      const i0 = p[j0];
      let delta = Infinity;
      let j1 = 0;
      for (let j = 1; j <= cols; j++) {
        if (used[j]) continue;
        const c = transposed ? costMatrix[j - 1][i0 - 1] : costMatrix[i0 - 1][j - 1];
        const cur = c - u[i0] - v[j];
        if (cur < minv[j]) {
          minv[j] = cur;
          way[j] = j0;
        }
        if (minv[j] < delta) {
          delta = minv[j];
          j1 = j;
        }
      }
      for (let j = 0; j <= cols; j++) {
        if (used[j]) {
          u[p[j]] += delta;
          v[j] -= delta;
        } else {
          minv[j] -= delta;
        }
      }
      j0 = j1;
    } while (p[j0] !== 0);

    do {
      const j1 = way[j0];
      p[j0] = p[j1];
      j0 = j1;
    } while (j0 !== 0);
  }

  const pairs: Array<[number, number]> = [];
  for (let j = 1; j <= cols; j++) {
    if (p[j] !== 0) {
      pairs.push(transposed ? [j - 1, p[j] - 1] : [p[j] - 1, j - 1]);
    }
  }
  return pairs;
}

export class ByteTracker {
  private nextId = 1;
  private tracks: STrack[] = [];
  private readonly cfg: ByteTrackConfig;

  constructor(config?: Partial<ByteTrackConfig>) {
    this.cfg = { ...DEFAULT_BYTETRACK_CONFIG, ...(config || {}) };
  }

  getActiveTrackCount(): number {
    return this.tracks.filter((t) => t.state === 'tracked').length;
  }

  private predictBox(tr: STrack, timestampSec: number): BoundingBox {
    const dt = Math.max(0, Math.min(2.5, timestampSec - tr.lastTimestampSec));
    if (dt === 0) return tr.lastBbox;
    // Slight damping on long gaps avoids runaway drift
    const damp = dt > 1.0 ? 0.55 : 0.9;
    const cx = Math.max(0, Math.min(1, tr.kf.cx + tr.kf.vx * dt * damp));
    const cy = Math.max(0, Math.min(1, tr.kf.cy + tr.kf.vy * dt * damp));
    const w = Math.max(0.01, Math.min(1, tr.kf.w + tr.kf.vw * dt * 0.25));
    const h = Math.max(0.01, Math.min(1, tr.kf.h + tr.kf.vh * dt * 0.25));
    return xywhToBbox(cx, cy, w, h);
  }

  private updateTrackState(
    tr: STrack,
    det: RawFrameDetection,
    frameIndex: number,
    timestampSec: number
  ): void {
    const next = bboxToXYWH(det.bbox);
    const dt = timestampSec - tr.lastTimestampSec;
    if (dt > 0.02 && dt <= 3.0) {
      const nvx = (next.cx - tr.kf.cx) / dt;
      const nvy = (next.cy - tr.kf.cy) / dt;
      const nvw = (next.w - tr.kf.w) / dt;
      const nvh = (next.h - tr.kf.h) / dt;
      const alpha = tr.hits <= 1 ? 0.8 : 0.55;
      tr.kf.vx = tr.kf.vx * (1 - alpha) + nvx * alpha;
      tr.kf.vy = tr.kf.vy * (1 - alpha) + nvy * alpha;
      tr.kf.vw = tr.kf.vw * 0.7 + nvw * 0.3;
      tr.kf.vh = tr.kf.vh * 0.7 + nvh * 0.3;
    } else {
      tr.kf.vx *= 0.25;
      tr.kf.vy *= 0.25;
      tr.kf.vw = 0;
      tr.kf.vh = 0;
    }
    // Measurement update (smoothed lightly to suppress detector jitter)
    tr.kf.cx = next.cx;
    tr.kf.cy = next.cy;
    tr.kf.w = next.w;
    tr.kf.h = next.h;
    tr.lastBbox = det.bbox;
    tr.lastTimestampSec = timestampSec;
    tr.lastFrameIndex = frameIndex;
    tr.missedFrames = 0;
    tr.hits += 1;
    tr.score = det.confidence;
    tr.state = 'tracked';
    if (det.sourceLabel) tr.sourceLabel = det.sourceLabel;
  }

  private matchStage(
    trackIndices: number[],
    detIndices: number[],
    detections: RawFrameDetection[],
    timestampSec: number,
    minIoU: number,
    allowCentroidGate: boolean
  ): {
    matches: Array<{ trackIdx: number; detIdx: number; iou: number; dist: number; assocConf: number; uncertain: boolean }>;
    unmatchedTracks: number[];
    unmatchedDets: number[];
  } {
    if (!trackIndices.length || !detIndices.length) {
      return {
        matches: [],
        unmatchedTracks: [...trackIndices],
        unmatchedDets: [...detIndices],
      };
    }

    const BIG_COST = 100;
    const costMatrix: number[][] = [];
    const meta: Array<Array<{ iou: number; dist: number; valid: boolean; assocConf: number; uncertain: boolean }>> = [];

    for (const ti of trackIndices) {
      const tr = this.tracks[ti];
      const predBox = this.predictBox(tr, timestampSec);
      const pc = bboxToXYWH(predBox);
      const rawDt = Math.max(0, timestampSec - tr.lastTimestampSec);
      const trArea = Math.max(1e-5, (tr.lastBbox.xmax - tr.lastBbox.xmin) * (tr.lastBbox.ymax - tr.lastBbox.ymin));

      const costRow: number[] = [];
      const metaRow: Array<{ iou: number; dist: number; valid: boolean; assocConf: number; uncertain: boolean }> = [];

      for (const di of detIndices) {
        const det = detections[di];
        // Strict same-class association safeguard
        if (det.objectClass !== tr.objectClass) {
          costRow.push(BIG_COST);
          metaRow.push({ iou: 0, dist: 1, valid: false, assocConf: 0, uncertain: true });
          continue;
        }
        const detArea = Math.max(1e-5, (det.bbox.xmax - det.bbox.xmin) * (det.bbox.ymax - det.bbox.ymin));
        const areaRatio = Math.max(detArea / trArea, trArea / detArea);
        const iou = computeIoU(det.bbox, predBox);
        const dc = bboxToXYWH(det.bbox);
        const dist = Math.hypot(dc.cx - pc.cx, dc.cy - pc.cy);

        const areaBlocked = areaRatio > 2.35 && iou < 0.25;
        const maxDist = rawDt > 2.5 ? 0.11 : 0.22;
        const passesIoU = iou >= minIoU;
        const passesCentroid = allowCentroidGate && dist <= maxDist && !areaBlocked;

        if (areaBlocked || (!passesIoU && !passesCentroid)) {
          costRow.push(BIG_COST);
          metaRow.push({ iou, dist, valid: false, assocConf: 0, uncertain: true });
          continue;
        }

        // Combined IoU + distance + slight score weighting (lower cost = better match)
        const iouCost = 1 - iou;
        const distCost = Math.min(1, dist / Math.max(0.05, maxDist));
        const gapPenalty = rawDt > 2.5 ? 0.22 : 0;
        const totalCost = iouCost * 0.65 + distCost * 0.25 + (areaRatio - 1) * 0.08 + gapPenalty;

        const assocConf = Number(
          Math.max(
            0.1,
            Math.min(
              0.99,
              iou * 0.6 + (1 - Math.min(1, dist / maxDist)) * 0.25 + det.confidence * 0.15 - gapPenalty * 0.5
            )
          ).toFixed(3)
        );
        const uncertain =
          rawDt > 2.5 || (iou < 0.12 && dist > 0.09) || (areaRatio > 1.85 && iou < 0.35);

        costRow.push(totalCost);
        metaRow.push({ iou, dist, valid: true, assocConf, uncertain });
      }
      costMatrix.push(costRow);
      meta.push(metaRow);
    }

    const assignedPairs = hungarianAssign(costMatrix);
    const matchedT = new Set<number>();
    const matchedD = new Set<number>();
    const matches: Array<{
      trackIdx: number;
      detIdx: number;
      iou: number;
      dist: number;
      assocConf: number;
      uncertain: boolean;
    }> = [];

    for (const [r, c] of assignedPairs) {
      const m = meta[r][c];
      if (!m.valid || costMatrix[r][c] >= BIG_COST * 0.5) continue;
      const trackIdx = trackIndices[r];
      const detIdx = detIndices[c];
      matchedT.add(trackIdx);
      matchedD.add(detIdx);
      matches.push({
        trackIdx,
        detIdx,
        iou: m.iou,
        dist: m.dist,
        assocConf: m.assocConf,
        uncertain: m.uncertain,
      });
    }

    return {
      matches,
      unmatchedTracks: trackIndices.filter((ti) => !matchedT.has(ti)),
      unmatchedDets: detIndices.filter((di) => !matchedD.has(di)),
    };
  }

  update(
    frameIndex: number,
    timestampSec: number,
    detections: RawFrameDetection[]
  ): ByteTrackedDetection[] {
    // Expire tracks exceeding max track age
    this.tracks = this.tracks.filter(
      (t) => t.state !== 'removed' && timestampSec - t.lastTimestampSec <= this.cfg.maxTrackAgeSec
    );

    const highDetIdx: number[] = [];
    const lowDetIdx: number[] = [];
    for (let i = 0; i < detections.length; i++) {
      const s = detections[i].confidence;
      if (s >= this.cfg.highThresh) highDetIdx.push(i);
      else if (s >= this.cfg.lowThresh) lowDetIdx.push(i);
    }

    const poolIndices = this.tracks.map((_, idx) => idx);
    const output: ByteTrackedDetection[] = [];

    // Stage 1: High-confidence detections vs all active & lost tracks
    const s1 = this.matchStage(
      poolIndices,
      highDetIdx,
      detections,
      timestampSec,
      this.cfg.matchIoUHigh,
      true
    );
    const matchedTrackSet = new Set<number>();

    for (const m of s1.matches) {
      const tr = this.tracks[m.trackIdx];
      const det = detections[m.detIdx];
      this.updateTrackState(tr, det, frameIndex, timestampSec);
      matchedTrackSet.add(tr.trackId);
      const c = bboxToXYWH(det.bbox);
      output.push({
        frameIndex,
        timestampSec,
        trackId: tr.trackId,
        objectClass: det.objectClass,
        confidence: det.confidence,
        bbox: det.bbox,
        centerX: Number(c.cx.toFixed(4)),
        centerY: Number(c.cy.toFixed(4)),
        sourceLabel: det.sourceLabel,
        isInterpolated: false,
        positionStatus: 'observed',
        associationConfidence: m.assocConf,
        uncertainAssociation: m.uncertain,
        trackState: 'tracked',
        matchStage: 'stage1_high',
      });
    }

    // Stage 2: Remaining unmatched TRACKED tracks vs low-confidence detections (strict IoU, no centroid teleport)
    const activeUnmatched = s1.unmatchedTracks.filter((ti) => this.tracks[ti].state === 'tracked');
    const s2 = this.matchStage(
      activeUnmatched,
      lowDetIdx,
      detections,
      timestampSec,
      this.cfg.matchIoULow,
      false
    );
    for (const m of s2.matches) {
      const tr = this.tracks[m.trackIdx];
      const det = detections[m.detIdx];
      this.updateTrackState(tr, det, frameIndex, timestampSec);
      matchedTrackSet.add(tr.trackId);
      const c = bboxToXYWH(det.bbox);
      output.push({
        frameIndex,
        timestampSec,
        trackId: tr.trackId,
        objectClass: det.objectClass,
        confidence: det.confidence,
        bbox: det.bbox,
        centerX: Number(c.cx.toFixed(4)),
        centerY: Number(c.cy.toFixed(4)),
        sourceLabel: det.sourceLabel,
        isInterpolated: false,
        positionStatus: 'observed',
        associationConfidence: Number((m.assocConf * 0.85).toFixed(3)),
        uncertainAssociation: true, // recovered via low-confidence stage
        trackState: 'tracked',
        matchStage: 'stage2_low',
      });
    }

    // Track birth: only from unmatched HIGH-confidence detections >= newTrackThresh
    for (const di of s1.unmatchedDets) {
      const det = detections[di];
      if (det.confidence < this.cfg.newTrackThresh) continue;
      const xywh = bboxToXYWH(det.bbox);
      const trackId = this.nextId++;
      const tr: STrack = {
        trackId,
        objectClass: det.objectClass,
        state: 'tracked',
        kf: { cx: xywh.cx, cy: xywh.cy, w: xywh.w, h: xywh.h, vx: 0, vy: 0, vw: 0, vh: 0 },
        lastBbox: det.bbox,
        lastTimestampSec: timestampSec,
        lastFrameIndex: frameIndex,
        missedFrames: 0,
        hits: 1,
        score: det.confidence,
        sourceLabel: det.sourceLabel,
      };
      this.tracks.push(tr);
      matchedTrackSet.add(trackId);
      if (tr.hits >= this.cfg.minConfirmHits) {
        output.push({
          frameIndex,
          timestampSec,
          trackId,
          objectClass: det.objectClass,
          confidence: det.confidence,
          bbox: det.bbox,
          centerX: Number(xywh.cx.toFixed(4)),
          centerY: Number(xywh.cy.toFixed(4)),
          sourceLabel: det.sourceLabel,
          isInterpolated: false,
          positionStatus: 'observed',
          associationConfidence: det.confidence,
          uncertainAssociation: false,
          trackState: 'tracked',
          matchStage: 'birth',
        });
      }
    }

    // Mark unmatched tracks as lost and expire stale ones
    for (const tr of this.tracks) {
      if (matchedTrackSet.has(tr.trackId)) continue;
      tr.missedFrames += 1;
      tr.state = tr.missedFrames > this.cfg.maxMissedFrames ? 'removed' : 'lost';
    }
    this.tracks = this.tracks.filter((t) => t.state !== 'removed');

    return output;
  }

  /**
   * Produces explicit 'motion_propagated' predictions for currently tracked objects
   * between detector frames (NEVER marked as 'observed' detector evidence).
   */
  predictBetweenDetectorFrames(
    frameIndex: number,
    timestampSec: number,
    externalShift?: Map<number, { dxNorm: number; dyNorm: number; confidence: number }>
  ): ByteTrackedDetection[] {
    const propagated: ByteTrackedDetection[] = [];
    for (const tr of this.tracks) {
      if (tr.state !== 'tracked') continue;
      const dt = timestampSec - tr.lastTimestampSec;
      if (dt <= 0 || dt > 1.5) continue;

      const ext = externalShift?.get(tr.trackId);
      let bbox: BoundingBox;
      let assocConf: number;
      if (ext && ext.confidence >= 0.35) {
        bbox = {
          xmin: Number(Math.max(0, Math.min(1, tr.lastBbox.xmin + ext.dxNorm)).toFixed(4)),
          ymin: Number(Math.max(0, Math.min(1, tr.lastBbox.ymin + ext.dyNorm)).toFixed(4)),
          xmax: Number(Math.max(0, Math.min(1, tr.lastBbox.xmax + ext.dxNorm)).toFixed(4)),
          ymax: Number(Math.max(0, Math.min(1, tr.lastBbox.ymax + ext.dyNorm)).toFixed(4)),
        };
        assocConf = Number((ext.confidence * 0.85).toFixed(3));
      } else {
        bbox = this.predictBox(tr, timestampSec);
        assocConf = Number(Math.max(0.2, 0.65 - dt * 0.25).toFixed(3));
      }
      const c = bboxToXYWH(bbox);
      propagated.push({
        frameIndex,
        timestampSec,
        trackId: tr.trackId,
        objectClass: tr.objectClass,
        confidence: Number((tr.score * 0.85).toFixed(3)),
        bbox,
        centerX: Number(c.cx.toFixed(4)),
        centerY: Number(c.cy.toFixed(4)),
        sourceLabel: 'motion_propagated',
        isInterpolated: false,
        positionStatus: 'motion_propagated',
        associationConfidence: assocConf,
        uncertainAssociation: true,
        trackState: 'tracked',
        matchStage: 'propagated',
      });
    }
    return propagated;
  }
}
