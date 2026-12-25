import type { RawFrameDetection } from './detector.ts';
import { MultiObjectTracker, type TrackedDetection } from './tracker.ts';
import { ByteTracker } from './byteTracker.ts';

export interface TrackerRunMetrics {
  trackerName: string;
  uniqueTracks: number;
  totalObservations: number;
  singleFrameTracks: number;
  fragmentationRatio: number; // singleFrameTracks / uniqueTracks (lower is better)
  avgTrackLength: number;
  avgTrackDurationSec: number;
  uncertainAssociations: number;
  classSwitches: number; // MUST be 0 with same-class safeguards
  elapsedMs: number;
  trackingFps: number;
}

export interface TrackerComparisonResult {
  frameCount: number;
  detectionCount: number;
  baselineIouCentroid: TrackerRunMetrics;
  byteTrack: TrackerRunMetrics;
  groundTruthNote: string;
}

function summarize(
  trackerName: string,
  outputs: TrackedDetection[],
  frameCount: number,
  elapsedMs: number
): TrackerRunMetrics {
  const byTrack = new Map<number, TrackedDetection[]>();
  for (const d of outputs) {
    const arr = byTrack.get(d.trackId) || [];
    arr.push(d);
    byTrack.set(d.trackId, arr);
  }
  const uniqueTracks = byTrack.size;
  let singleFrameTracks = 0;
  let totalLen = 0;
  let totalDur = 0;
  let classSwitches = 0;
  let uncertainAssociations = 0;

  for (const list of byTrack.values()) {
    list.sort((a, b) => a.timestampSec - b.timestampSec);
    if (list.length === 1) singleFrameTracks++;
    totalLen += list.length;
    totalDur += Math.max(0, list[list.length - 1].timestampSec - list[0].timestampSec);
    const firstCls = list[0].objectClass;
    if (list.some((x) => x.objectClass !== firstCls)) classSwitches++;
    uncertainAssociations += list.filter((x) => Boolean(x.uncertainAssociation)).length;
  }

  return {
    trackerName,
    uniqueTracks,
    totalObservations: outputs.length,
    singleFrameTracks,
    fragmentationRatio: uniqueTracks > 0 ? Number((singleFrameTracks / uniqueTracks).toFixed(3)) : 0,
    avgTrackLength: uniqueTracks > 0 ? Number((totalLen / uniqueTracks).toFixed(2)) : 0,
    avgTrackDurationSec: uniqueTracks > 0 ? Number((totalDur / uniqueTracks).toFixed(2)) : 0,
    uncertainAssociations,
    classSwitches,
    elapsedMs: Number(elapsedMs.toFixed(2)),
    trackingFps: elapsedMs > 0 ? Number(((frameCount / elapsedMs) * 1000).toFixed(1)) : 0,
  };
}

/**
 * Replays identical timestamped detections through BOTH the existing custom
 * IoU+Centroid tracker and the new ByteTrack (2-stage + Kalman + Hungarian) tracker.
 * Explicitly avoids claiming MOTA/IDF1 without manually annotated ground truth.
 */
export function compareTrackersOnFrames(
  frames: Array<{ frameIndex: number; timestampSec: number; detections: RawFrameDetection[] }>
): TrackerComparisonResult {
  const ordered = [...frames].sort((a, b) => a.timestampSec - b.timestampSec || a.frameIndex - b.frameIndex);
  const totalDets = ordered.reduce((s, f) => s + f.detections.length, 0);

  const legacy = new MultiObjectTracker();
  const legacyOut: TrackedDetection[] = [];
  const t0 = performance.now();
  for (const f of ordered) {
    legacyOut.push(...legacy.update(f.frameIndex, f.timestampSec, f.detections));
  }
  const tLegacy = performance.now() - t0;

  const bt = new ByteTracker({ newTrackThresh: 0.45, highThresh: 0.5, lowThresh: 0.15 });
  const btOut: TrackedDetection[] = [];
  const t1 = performance.now();
  for (const f of ordered) {
    btOut.push(...bt.update(f.frameIndex, f.timestampSec, f.detections));
  }
  const tBt = performance.now() - t1;

  return {
    frameCount: ordered.length,
    detectionCount: totalDets,
    baselineIouCentroid: summarize('IoU + Centroid (baseline)', legacyOut, ordered.length, tLegacy),
    byteTrack: summarize('ByteTrack 2-Stage + Kalman (MIT)', btOut, ordered.length, tBt),
    groundTruthNote:
      'MOTA, IDF1, and exact ID-switch counts are NOT claimed because manually annotated ground-truth tracks are unavailable.',
  };
}
