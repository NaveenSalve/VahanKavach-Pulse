import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { MultiObjectTracker, interpolateTrackBetweenSamples } from '../server/vision/tracker.ts';
import {
  computeHomography,
  computeSpeeds,
  invertHomography,
  isConvexQuad,
  projectPointHomography,
  projectPointToMeters,
  validateCalibration,
} from '../server/analytics/speed.ts';
import { buildTrajectoryHeatmap } from '../server/analytics/heatmap.ts';
import { evaluateRiskEvents } from '../server/analytics/riskEngine.ts';
import { computeDemoSnapshot } from '../src/services/demoSimulation.ts';
import type { CalibrationConfig } from '../src/types/api.ts';

function boxAt(cx: number, cy: number, w = 0.08, h = 0.1) {
  return {
    xmin: Number((cx - w / 2).toFixed(4)),
    xmax: Number((cx + w / 2).toFixed(4)),
    ymin: Number((cy - h / 2).toFixed(4)),
    ymax: Number((cy + h / 2).toFixed(4)),
  };
}

const UNCAL: CalibrationConfig = {
  enabled: false,
  mode: 'uncalibrated' as 'linear_2pt',
  pointA: { x: 0.2, y: 0.7 },
  pointB: { x: 0.8, y: 0.7 },
  distanceMeters: 10,
};

const VALID_4PT: CalibrationConfig = {
  enabled: true,
  mode: 'homography_4pt',
  pointA: { x: 0.2, y: 0.7 },
  pointB: { x: 0.8, y: 0.7 },
  distanceMeters: 10,
  quadPoints: [
    { x: 0.35, y: 0.45 }, // TL
    { x: 0.65, y: 0.45 }, // TR
    { x: 0.85, y: 0.85 }, // BR
    { x: 0.15, y: 0.85 }, // BL
  ],
  widthMeters: 10,
  lengthMeters: 20,
};

const FRAME_W = 1000;
const FRAME_H = 600;
let passed = 0;

function test(name: string, fn: () => void) {
  fn();
  passed++;
  console.log(`PASS [${passed}]: ${name}`);
}

// 1. Two vehicles crossing each other (same class + opposite velocity vectors)
test('Two crossing vehicles preserve track IDs', () => {
  const tracker = new MultiObjectTracker();
  const f0 = tracker.update(0, 0.0, [
    { objectClass: 'car', confidence: 0.9, bbox: boxAt(0.2, 0.5) },
    { objectClass: 'car', confidence: 0.9, bbox: boxAt(0.8, 0.5) },
  ]);
  const leftId = f0.find((d) => d.centerX < 0.5)!.trackId;
  const rightId = f0.find((d) => d.centerX > 0.5)!.trackId;
  assert.notEqual(leftId, rightId);

  const f1 = tracker.update(1, 0.5, [
    { objectClass: 'car', confidence: 0.9, bbox: boxAt(0.38, 0.5) },
    { objectClass: 'car', confidence: 0.9, bbox: boxAt(0.62, 0.5) },
  ]);
  assert.equal(f1.find((d) => d.centerX < 0.5)!.trackId, leftId);
  assert.equal(f1.find((d) => d.centerX > 0.5)!.trackId, rightId);

  // After crossing past center, velocity prediction keeps IDs attached correctly
  const f2 = tracker.update(2, 1.0, [
    { objectClass: 'car', confidence: 0.9, bbox: boxAt(0.56, 0.5) },
    { objectClass: 'car', confidence: 0.9, bbox: boxAt(0.44, 0.5) },
  ]);
  assert.equal(f2.find((d) => d.centerX > 0.5)!.trackId, leftId);
  assert.equal(f2.find((d) => d.centerX < 0.5)!.trackId, rightId);
});

// 2. Single vehicle moving through consecutive frames
test('Single vehicle consecutive tracking & interpolation marked isInterpolated', () => {
  const tracker = new MultiObjectTracker();
  const dets = [
    ...tracker.update(0, 0.0, [{ objectClass: 'car', confidence: 0.92, bbox: boxAt(0.5, 0.8) }]),
    ...tracker.update(1, 0.5, [{ objectClass: 'car', confidence: 0.91, bbox: boxAt(0.5, 0.7) }]),
    ...tracker.update(2, 1.0, [{ objectClass: 'car', confidence: 0.93, bbox: boxAt(0.5, 0.6) }]),
  ];
  assert.equal(new Set(dets.map((d) => d.trackId)).size, 1);

  const interp = interpolateTrackBetweenSamples(dets, 2.0, 1);
  const freshCount = interp.filter((p) => !p.isInterpolated).length;
  const estCount = interp.filter((p) => p.isInterpolated).length;
  assert.equal(freshCount, 3);
  assert.equal(estCount, 2);
});

// 3. Vehicle disappearing and reappearing within TTL
test('Vehicle disappearing 1 frame and reappearing preserves track ID; long gap expires', () => {
  const tracker = new MultiObjectTracker();
  const f0 = tracker.update(0, 0.0, [{ objectClass: 'motorcycle', confidence: 0.9, bbox: boxAt(0.3, 0.6) }]);
  const id = f0[0].trackId;
  tracker.update(1, 0.8, []); // occluded
  const f2 = tracker.update(2, 1.6, [{ objectClass: 'motorcycle', confidence: 0.89, bbox: boxAt(0.32, 0.6) }]);
  assert.equal(f2[0].trackId, id);

  // Far beyond 8s TTL -> must receive NEW track ID
  const f3 = tracker.update(3, 12.0, [{ objectClass: 'motorcycle', confidence: 0.88, bbox: boxAt(0.32, 0.6) }]);
  assert.notEqual(f3[0].trackId, id);
});

// 4. Variable frame intervals
test('Variable frame intervals produce accurate constant speed using actual timestamps', () => {
  const cal: CalibrationConfig = {
    enabled: true,
    mode: 'linear_2pt',
    pointA: { x: 0.1, y: 0.7 },
    pointB: { x: 0.9, y: 0.7 }, // 800 px = 40 m -> 0.05 m/px
    distanceMeters: 40,
  };
  // True speed = 10 m/s = 36 km/h -> 200 px/s -> 0.2 normalized/s
  const tracker = new MultiObjectTracker();
  const dets = [
    ...tracker.update(0, 0.0, [{ objectClass: 'car', confidence: 0.95, bbox: boxAt(0.2, 0.7) }]),
    ...tracker.update(1, 0.5, [{ objectClass: 'car', confidence: 0.95, bbox: boxAt(0.3, 0.7) }]),
    ...tracker.update(2, 1.7, [{ objectClass: 'car', confidence: 0.95, bbox: boxAt(0.54, 0.7) }]),
  ];
  const res = computeSpeeds(dets, cal, 60, FRAME_W, FRAME_H);
  assert.equal(res.isCalibrated, true);
  assert.equal(res.detectionsWithSpeed[1].speedKmh, 36);
  assert.equal(res.detectionsWithSpeed[2].speedKmh, 36);
});

// 5. Incorrect calibration points (no silent fallback!)
test('Incorrect calibration points rejected with zero silent fallback', () => {
  const bowTie: CalibrationConfig = {
    ...VALID_4PT,
    quadPoints: [
      { x: 0.35, y: 0.45 }, // TL
      { x: 0.85, y: 0.85 }, // BR (wrong order!)
      { x: 0.65, y: 0.45 }, // TR
      { x: 0.15, y: 0.85 }, // BL
    ],
  };
  assert.equal(isConvexQuad(bowTie.quadPoints!.map((p) => ({ x: p.x * FRAME_W, y: p.y * FRAME_H }))), false);
  const bowRes = validateCalibration(bowTie, FRAME_W, FRAME_H);
  assert.equal(bowRes.valid, false);
  assert.equal(bowRes.mode, 'uncalibrated'); // MUST NOT silently fall back to linear_2pt!

  const tinyQuad: CalibrationConfig = {
    ...VALID_4PT,
    quadPoints: [
      { x: 0.5, y: 0.5 },
      { x: 0.51, y: 0.5 },
      { x: 0.51, y: 0.51 },
      { x: 0.5, y: 0.51 },
    ],
  };
  assert.equal(validateCalibration(tinyQuad, FRAME_W, FRAME_H).valid, false);

  const missingPts: CalibrationConfig = {
    ...VALID_4PT,
    quadPoints: VALID_4PT.quadPoints!.slice(0, 3),
  };
  assert.equal(validateCalibration(missingPts, FRAME_W, FRAME_H).mode, 'uncalibrated');
});

// 6. Valid 4-point homography calibration & round-trip inversion
test('Valid 4-point homography projects corners and inverts cleanly', () => {
  const v = validateCalibration(VALID_4PT, FRAME_W, FRAME_H);
  assert.equal(v.valid, true);
  assert.equal(v.mode, 'homography_4pt');
  const srcPx = VALID_4PT.quadPoints!.map((p) => ({ x: p.x * FRAME_W, y: p.y * FRAME_H }));
  const H = computeHomography(srcPx, 10, 20)!;
  const inv = invertHomography(H)!;
  const worldBR = projectPointToMeters(srcPx[2], H)!;
  assert.ok(Math.abs(worldBR.x - 10) < 0.01 && Math.abs(worldBR.y - 20) < 0.01);
  const backPx = projectPointHomography(worldBR, inv)!;
  assert.ok(Math.abs(backPx.x - srcPx[2].x) < 0.1 && Math.abs(backPx.y - srcPx[2].y) < 0.1);
});

// 7. Invalid / duplicate timestamps rejected
test('Invalid and duplicate timestamps are rejected with explicit reasons', () => {
  const dets = [
    { frameIndex: 0, timestampSec: 1.0, trackId: 1, objectClass: 'car' as const, confidence: 0.9, bbox: boxAt(0.2, 0.7), centerX: 0.2, centerY: 0.7 },
    { frameIndex: 1, timestampSec: 1.0, trackId: 1, objectClass: 'car' as const, confidence: 0.9, bbox: boxAt(0.3, 0.7), centerX: 0.3, centerY: 0.7 },
    { frameIndex: 2, timestampSec: 0.5, trackId: 1, objectClass: 'car' as const, confidence: 0.9, bbox: boxAt(0.4, 0.7), centerX: 0.4, centerY: 0.7 },
  ];
  const res = computeSpeeds(dets, VALID_4PT, 60, FRAME_W, FRAME_H);
  assert.ok((res.quality.rejectionCounts.duplicate_timestamp || 0) >= 1);
  assert.ok((res.quality.rejectionCounts.invalid_timestamp || 0) >= 1);
  assert.equal(res.detectionsWithSpeed[1].speedKmh, null);
  assert.equal(res.detectionsWithSpeed[2].speedKmh, null);
});

// 8. Track ID class-mismatch prevention
test('Tracker never lets motorcycle inherit car track ID or vice versa', () => {
  const tracker = new MultiObjectTracker();
  const f0 = tracker.update(0, 0.0, [{ objectClass: 'car', confidence: 0.9, bbox: boxAt(0.5, 0.5) }]);
  const f1 = tracker.update(1, 0.5, [{ objectClass: 'motorcycle', confidence: 0.9, bbox: boxAt(0.5, 0.5) }]);
  assert.notEqual(f0[0].trackId, f1[0].trackId);
  assert.equal(f1[0].objectClass, 'motorcycle');
});

// 9. Uncalibrated speed mode
test('Uncalibrated mode returns strictly null km/h and reports px/s only', () => {
  const tracker = new MultiObjectTracker();
  const dets = [
    ...tracker.update(0, 0.0, [{ objectClass: 'car', confidence: 0.9, bbox: boxAt(0.2, 0.7) }]),
    ...tracker.update(1, 1.0, [{ objectClass: 'car', confidence: 0.9, bbox: boxAt(0.3, 0.7) }]),
  ];
  const res = computeSpeeds(dets, UNCAL, 60, FRAME_W, FRAME_H);
  assert.equal(res.isCalibrated, false);
  assert.equal(res.calibrationMode, 'uncalibrated');
  assert.match(res.calibrationReason, /CALIBRATION REQUIRED/i);
  assert.equal(res.detectionsWithSpeed[1].speedKmh, null);
  assert.equal(res.detectionsWithSpeed[1].pixelSpeedPxPerSec, 100);
});

// 10. Calibrated speed mode + acceleration outlier check
test('Calibrated mode computes physical km/h and rejects implausible acceleration spike', () => {
  const cal: CalibrationConfig = {
    enabled: true,
    mode: 'linear_2pt',
    pointA: { x: 0.0, y: 0.7 },
    pointB: { x: 1.0, y: 0.7 },
    distanceMeters: 100, // 0.1 m/px
  };
  // Tracker guard: refuses sudden 0.40-width teleport jump onto same ID
  const tracker = new MultiObjectTracker();
  const f0 = tracker.update(0, 0.0, [{ objectClass: 'car', confidence: 0.95, bbox: boxAt(0.05, 0.7) }]);
  const f1 = tracker.update(1, 1.0, [{ objectClass: 'car', confidence: 0.95, bbox: boxAt(0.15, 0.7) }]);
  const f2 = tracker.update(2, 2.0, [{ objectClass: 'car', confidence: 0.95, bbox: boxAt(0.55, 0.7) }]);
  assert.equal(f0[0].trackId, f1[0].trackId);
  assert.notEqual(f1[0].trackId, f2[0].trackId);

  // Speed engine guard: rejects +30 m/s^2 spike even if same trackId is forced in
  const forced = [
    { frameIndex: 0, timestampSec: 0.0, trackId: 9, objectClass: 'car' as const, confidence: 0.95, bbox: boxAt(0.05, 0.7), centerX: 0.05, centerY: 0.7 },
    { frameIndex: 1, timestampSec: 1.0, trackId: 9, objectClass: 'car' as const, confidence: 0.95, bbox: boxAt(0.15, 0.7), centerX: 0.15, centerY: 0.7 },
    { frameIndex: 2, timestampSec: 2.0, trackId: 9, objectClass: 'car' as const, confidence: 0.95, bbox: boxAt(0.55, 0.7), centerX: 0.55, centerY: 0.7 },
  ];
  const res = computeSpeeds(forced, cal, 60, FRAME_W, FRAME_H);
  assert.equal(res.detectionsWithSpeed[1].speedKmh, 36);
  assert.equal(res.detectionsWithSpeed[2].speedKmh, null);
  assert.equal(res.detectionsWithSpeed[2].speedRejectedReason, 'implausible_acceleration');
});

// 11. Actual vs Demo data separation
test('Demo simulation produces isolated synthetic IDs and never claims real SQLite session', () => {
  const demo = computeDemoSnapshot({
    scenarioId: 'junction_crash_sim',
    simTimeSec: 12,
    heatmapCategory: 'all',
    reviews: {},
    sosMap: {},
    historyClearedAtSec: 0,
    calibratedScenario: false,
    speedLimitKmh: 50,
  });
  assert.ok(demo.syntheticSession.id.startsWith('DEMO-'));
  assert.equal(demo.metrics.isCalibrated, false);
  assert.equal(demo.metrics.avgSpeedKmh, null);
  assert.ok(demo.heatmap.pointCount > 0);
});

// 12. Event timeline deduplication & seated-rider suppression
test('Risk engine suppresses rider-on-own-bike overlaps and deduplicates cues', () => {
  const risks = evaluateRiskEvents({
    detections: [
      {
        frameIndex: 0, timestampSec: 1.0, trackId: 1, objectClass: 'motorcycle', confidence: 0.92,
        bbox: { xmin: 0.4, ymin: 0.4, xmax: 0.5, ymax: 0.6 }, centerX: 0.45, centerY: 0.5,
        speedKmh: null, pixelSpeedPxPerSec: 80, sourceLabel: 'scooter',
      },
      {
        frameIndex: 0, timestampSec: 1.0, trackId: 2, objectClass: 'person', confidence: 0.88,
        bbox: { xmin: 0.42, ymin: 0.36, xmax: 0.49, ymax: 0.54 }, centerX: 0.455, centerY: 0.45,
        speedKmh: null, pixelSpeedPxPerSec: 80, sourceLabel: 'rider',
      },
    ],
    speedEvents: [],
    crossingEvents: [],
    zoneEvents: [],
    visualIncidentCues: [
      { timestampSec: 3.0, cueType: 'fallen_vehicle', severity: 'high', confidence: 0.9, summary: 'Fallen scooter' },
      { timestampSec: 7.0, cueType: 'fallen_vehicle', severity: 'high', confidence: 0.89, summary: 'Same fallen scooter' },
    ],
    isCalibrated: false,
    speedLimitKmh: 50,
  });
  assert.equal(risks.filter((r) => r.category === 'near_miss').length, 0);
  assert.equal(risks.filter((r) => r.category === 'incident_candidate').length, 1);
});

// Real SQLite footage audit
test('Real SQLite footage (all 4 sessions) validates cleanly in uncalibrated speed & heatmap engines', () => {
  const db = new DatabaseSync('data/vahankavach.sqlite');
  const sessions = db.prepare('SELECT id, video_id FROM analysis_sessions').all() as Array<{ id: string; video_id: string }>;
  assert.ok(sessions.length >= 4);
  for (const s of sessions) {
    const v = db.prepare('SELECT original_name, width, height FROM video_files WHERE id=?').get(s.video_id) as { original_name: string; width: number; height: number };
    const rows = db.prepare('SELECT frame_index, timestamp_sec, track_id, object_class, confidence, xmin, ymin, xmax, ymax, center_x, center_y, source_label FROM detections WHERE session_id=?').all(s.id) as Array<Record<string, unknown>>;
    const dets = rows.map((r) => ({
      frameIndex: Number(r.frame_index),
      timestampSec: Number(r.timestamp_sec),
      trackId: Number(r.track_id),
      objectClass: String(r.object_class) as 'car',
      confidence: Number(r.confidence),
      bbox: { xmin: Number(r.xmin), ymin: Number(r.ymin), xmax: Number(r.xmax), ymax: Number(r.ymax) },
      centerX: Number(r.center_x),
      centerY: Number(r.center_y),
      sourceLabel: r.source_label ? String(r.source_label) : undefined,
    }));
    const spd = computeSpeeds(dets, UNCAL, 60, v.width, v.height);
    assert.equal(spd.isCalibrated, false);
    assert.ok(spd.detectionsWithSpeed.every((d) => d.speedKmh === null));
    const hm = buildTrajectoryHeatmap(
      s.id,
      dets.map((d) => ({ x: d.centerX, y: d.centerY, objectClass: d.objectClass, trackId: d.trackId, timestampSec: d.timestampSec })),
      'all',
      null
    );
    assert.ok(hm.pointCount > 0 && (hm.trackCount || 0) > 0);
    console.log(`  REAL ${v.original_name}: tracks=${hm.trackCount}, pts=${hm.pointCount}, speedAccepted=${spd.quality.acceptedSamples}, speedRejected=${spd.quality.rejectedSamples}, reasons=${JSON.stringify(spd.quality.rejectionCounts)}`);
  }
});

console.log(`\nALL_${passed}_AUDIT_TESTS_PASSED`);
