import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { CalibrationConfig } from '../src/types/api.ts';

// Isolate ALL mutating DB tests onto a temporary copy BEFORE importing server modules
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vk-remediation-'));
process.env.VAHANKAVACH_DATA_DIR = tmpDir;
fs.mkdirSync(path.join(tmpDir, 'frames'), { recursive: true });
fs.mkdirSync(path.join(tmpDir, 'videos'), { recursive: true });
if (fs.existsSync('data/vahankavach.sqlite')) {
  fs.copyFileSync('data/vahankavach.sqlite', path.join(tmpDir, 'vahankavach.sqlite'));
}

const { getDb, applyMigrations, rollbackMigration, resetDbForTesting } = await import(
  '../server/database/db.ts'
);
const {
  startSosSimulation,
  cancelSosSimulation,
  cancelActiveSosForIncident,
  recoverStaleSosCountdowns,
  finalizeSosCountdown,
  SosStateError,
} = await import('../server/incidents/sosSimulator.ts');
const { computeImageSpaceGeometry, evaluateRiskEvents } = await import(
  '../server/analytics/riskEngine.ts'
);
const { computeSpeeds } = await import('../server/analytics/speed.ts');
const { MultiObjectTracker, interpolateTrackBetweenSamples, computeTrackContinuityScore } =
  await import('../server/vision/tracker.ts');
const { buildTrajectoryHeatmap } = await import('../server/analytics/heatmap.ts');
const { detectBlindZoneOccupancy, isBlindZoneSupported } = await import(
  '../server/analytics/zones.ts'
);
const { classifyFrameLuminance } = await import('../server/vision/frameQuality.ts');
const { computeSessionMetrics } = await import('../server/services/metrics.ts');
const { computeDemoSnapshot } = await import('../src/services/demoSimulation.ts');

let passed = 0;
function test(name: string, fn: () => void) {
  fn();
  passed++;
  console.log(`PASS [${passed}]: ${name}`);
}

const VALID_4PT: CalibrationConfig = {
  enabled: true,
  mode: 'homography_4pt',
  pointA: { x: 0.2, y: 0.7 },
  pointB: { x: 0.8, y: 0.7 },
  distanceMeters: 10,
  quadPoints: [
    { x: 0.35, y: 0.45 },
    { x: 0.65, y: 0.45 },
    { x: 0.85, y: 0.85 },
    { x: 0.15, y: 0.85 },
  ],
  widthMeters: 10,
  lengthMeters: 20,
};

function boxAt(cx: number, cy: number, w = 0.08, h = 0.1) {
  return {
    xmin: Number((cx - w / 2).toFixed(4)),
    xmax: Number((cx + w / 2).toFixed(4)),
    ymin: Number((cy - h / 2).toFixed(4)),
    ymax: Number((cy + h / 2).toFixed(4)),
  };
}

function getTestIncidentIds(): string[] {
  const db = getDb();
  const rows = db.prepare('SELECT id, session_id FROM incidents LIMIT 6').all() as Array<{
    id: string;
    session_id: string;
  }>;
  assert.ok(rows.length >= 3, 'Expected isolated DB copy to contain >= 3 incidents');
  return rows.map((r) => r.id);
}

const incIds = getTestIncidentIds();
const db = getDb();

// Ensure we can confirm incidents inside isolated temp DB only
const setConfirmed = (id: string, status = 'confirmed') => {
  db.prepare('UPDATE incidents SET review_status = ?, updated_at = ? WHERE id = ?').run(
    status,
    new Date().toISOString(),
    id
  );
};
const clearSosFor = (id: string) => {
  db.prepare('DELETE FROM sos_simulations WHERE incident_id = ?').run(id);
};

try {
  // 1. Migration apply & rollback reversibility
  test('Migration v1 applies cleanly, rolls back indexes, and re-applies safely', () => {
    const idxBefore = db
      .prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='idx_sos_unique_active_sent'")
      .get();
    assert.ok(idxBefore, 'Partial unique index should exist after migration v1');
    rollbackMigration(db, 1);
    const idxDropped = db
      .prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='idx_sos_unique_active_sent'")
      .get();
    assert.equal(idxDropped, undefined, 'Rollback must drop v1 index');
    applyMigrations(db);
    const idxRestored = db
      .prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='idx_sos_unique_active_sent'")
      .get();
    assert.ok(idxRestored, 'Re-apply must restore v1 index');
  });

  // 2. SOS Normal countdown & double cancellation idempotency
  test('SOS normal countdown start and idempotent double cancellation', () => {
    const id = incIds[0];
    clearSosFor(id);
    setConfirmed(id, 'confirmed');

    const started = startSosSimulation(id);
    assert.equal(started.state, 'countdown');

    const cancel1 = cancelSosSimulation(id);
    assert.equal(cancel1.state, 'cancelled');
    const cancel2 = cancelSosSimulation(id);
    assert.equal(cancel2.state, 'cancelled');
    assert.equal(cancel2.id, cancel1.id);
  });

  // 3. SOS Duplicate start & partial unique index enforcement
  test('SOS duplicate start and concurrent active rows rejected by DB constraint', () => {
    const id = incIds[0];
    clearSosFor(id);
    setConfirmed(id, 'confirmed');

    const first = startSosSimulation(id);
    assert.equal(first.state, 'countdown');

    let threwConflict = false;
    try {
      startSosSimulation(id);
    } catch (err) {
      threwConflict = err instanceof SosStateError && err.statusCode === 409;
    }
    assert.equal(threwConflict, true);

    // Direct SQL insert must also be blocked by partial unique index
    const sess = db.prepare('SELECT session_id FROM incidents WHERE id = ?').get(id) as {
      session_id: string;
    };
    let dbBlocked = false;
    try {
      db.prepare(
        `INSERT INTO sos_simulations (id, incident_id, session_id, state, countdown_seconds, updated_at)
         VALUES ('sos_dup_test', ?, ?, 'countdown', 10, ?)`
      ).run(id, sess.session_id, new Date().toISOString());
    } catch (err) {
      dbBlocked = /UNIQUE/i.test(String(err));
    }
    assert.equal(dbBlocked, true, 'SQLite partial unique index must reject concurrent countdown');
    cancelSosSimulation(id);
  });

  // 4. SOS Expired countdown recovery unlocks incident
  test('SOS expired countdown recovered safely and never permanently locks incident', () => {
    const id = incIds[1];
    clearSosFor(id);
    setConfirmed(id, 'confirmed');
    const sess = db.prepare('SELECT session_id FROM incidents WHERE id = ?').get(id) as {
      session_id: string;
    };
    const pastIso = new Date(Date.now() - 60_000).toISOString();
    db.prepare(
      `INSERT INTO sos_simulations (id, incident_id, session_id, state, countdown_seconds, started_at, ends_at, updated_at)
       VALUES ('sos_stale_exp', ?, ?, 'countdown', 10, ?, ?, ?)`
    ).run(id, sess.session_id, pastIso, pastIso, pastIso);

    const rec = recoverStaleSosCountdowns();
    assert.ok(rec.recoveredExpired >= 1);
    const stale = db
      .prepare("SELECT state, simulated_payload FROM sos_simulations WHERE id = 'sos_stale_exp'")
      .get() as { state: string; simulated_payload: string };
    assert.equal(stale.state, 'cancelled');
    assert.match(stale.simulated_payload, /countdown_expired_on_recovery/);

    // Incident is unlocked and can start a fresh countdown
    const fresh = startSosSimulation(id);
    assert.equal(fresh.state, 'countdown');
    cancelSosSimulation(id);
  });

  // 5. SOS Server restart recovery for non-expired interrupted timer
  test('SOS interrupted non-expired countdown without in-memory timer recovered on restart', () => {
    const id = incIds[1];
    clearSosFor(id);
    setConfirmed(id, 'confirmed');
    const sess = db.prepare('SELECT session_id FROM incidents WHERE id = ?').get(id) as {
      session_id: string;
    };
    const futureIso = new Date(Date.now() + 30_000).toISOString();
    db.prepare(
      `INSERT INTO sos_simulations (id, incident_id, session_id, state, countdown_seconds, started_at, ends_at, updated_at)
       VALUES ('sos_interrupted', ?, ?, 'countdown', 10, ?, ?, ?)`
    ).run(id, sess.session_id, new Date().toISOString(), futureIso, new Date().toISOString());

    const rec = recoverStaleSosCountdowns();
    assert.ok(rec.recoveredInterrupted >= 1);
    const row = db
      .prepare("SELECT state, simulated_payload FROM sos_simulations WHERE id = 'sos_interrupted'")
      .get() as { state: string; simulated_payload: string };
    assert.equal(row.state, 'cancelled');
    assert.match(row.simulated_payload, /interrupted_by_server_restart/);
  });

  // 6. SOS Confirmation revocation cancels active countdown & blocks finalizeSosCountdown
  test('SOS confirmation revocation cancels active countdown and blocks sent_simulated', () => {
    const id = incIds[2];
    clearSosFor(id);
    setConfirmed(id, 'confirmed');

    const started = startSosSimulation(id);
    assert.equal(started.state, 'countdown');
    setConfirmed(id, 'pending');
    const revoked = cancelActiveSosForIncident(id, 'operator_revoked_confirmation');
    assert.ok(revoked && revoked.state === 'cancelled');

    // Simulate race: countdown still active in DB while incident revoked right before finalize
    clearSosFor(id);
    setConfirmed(id, 'confirmed');
    const raced = startSosSimulation(id);
    setConfirmed(id, 'rejected');
    const finalized = finalizeSosCountdown(raced.id, id, raced.sessionId, 'Test', 'high', 5.0);
    assert.ok(finalized);
    assert.equal(finalized!.state, 'cancelled');
    assert.match(finalized!.simulatedPayload || '', /operator_confirmation_revoked_before_dispatch/);
    cancelSosSimulation(id);
  });

  // 7. Aspect-ratio-corrected geometry (16:9, 9:16, 1:1, scaled resolution)
  test('Image-space geometry corrects aspect ratio across 16:9, 9:16, 1:1, and scaled resolutions', () => {
    const a = { bbox: boxAt(0.5, 0.2, 0.05, 0.05), centerX: 0.5, centerY: 0.2 };
    const b = { bbox: boxAt(0.5, 0.4, 0.05, 0.05), centerX: 0.5, centerY: 0.4 };
    const gLand = computeImageSpaceGeometry(a, b, 1920, 1080);
    const gPort = computeImageSpaceGeometry(a, b, 480, 864);
    const gSq = computeImageSpaceGeometry(a, b, 720, 720);
    const gLandHalf = computeImageSpaceGeometry(a, b, 960, 540);

    // Same aspect ratio at different resolutions must yield IDENTICAL normalized ratios
    assert.equal(gLand.centerDistDiagRatio, gLandHalf.centerDistDiagRatio);
    assert.equal(gLand.edgeGapShortSideRatio, gLandHalf.edgeGapShortSideRatio);
    // Vertical 0.2 delta is physically MUCH larger fraction of diagonal in portrait (9:16) than landscape (16:9)
    assert.ok(gPort.centerDistDiagRatio > gLand.centerDistDiagRatio);
    assert.ok(gPort.centerDistDiagRatio > gSq.centerDistDiagRatio);
  });

  // 8. Proximity alone NEVER produces high-severity incident in normal traffic
  test('Normal traffic close proximity does not promote to high-severity incident', () => {
    const risks = evaluateRiskEvents({
      detections: [
        { frameIndex: 0, timestampSec: 1.0, trackId: 1, objectClass: 'car', confidence: 0.9, bbox: boxAt(0.45, 0.5), centerX: 0.45, centerY: 0.5, speedKmh: null, pixelSpeedPxPerSec: 60 },
        { frameIndex: 0, timestampSec: 1.0, trackId: 2, objectClass: 'motorcycle', confidence: 0.9, bbox: boxAt(0.56, 0.5), centerX: 0.56, centerY: 0.5, speedKmh: null, pixelSpeedPxPerSec: 60 },
        { frameIndex: 1, timestampSec: 2.0, trackId: 1, objectClass: 'car', confidence: 0.9, bbox: boxAt(0.49, 0.5), centerX: 0.49, centerY: 0.5, speedKmh: null, pixelSpeedPxPerSec: 60 },
        { frameIndex: 1, timestampSec: 2.0, trackId: 2, objectClass: 'motorcycle', confidence: 0.9, bbox: boxAt(0.52, 0.5), centerX: 0.52, centerY: 0.5, speedKmh: null, pixelSpeedPxPerSec: 60 },
      ],
      speedEvents: [],
      crossingEvents: [],
      zoneEvents: [],
      isCalibrated: false,
      speedLimitKmh: 50,
      frameWidth: 960,
      frameHeight: 540,
    });
    assert.equal(risks.filter((r) => r.category === 'incident_candidate').length, 0);
    assert.equal(risks.filter((r) => r.promoteToIncident).length, 0);
  });

  // 9. Rescue-crowd suppression & duplicate episode merging
  test('Rescue-crowd suppression silences helper proximity alerts and merges episode cues', () => {
    const risks = evaluateRiskEvents({
      detections: [
        { frameIndex: 1, timestampSec: 10.0, trackId: 1, objectClass: 'motorcycle', confidence: 0.9, bbox: boxAt(0.5, 0.6), centerX: 0.5, centerY: 0.6, speedKmh: null, pixelSpeedPxPerSec: 0, sourceLabel: 'fallen scooter' },
        { frameIndex: 1, timestampSec: 10.0, trackId: 2, objectClass: 'person', confidence: 0.9, bbox: boxAt(0.53, 0.6), centerX: 0.53, centerY: 0.6, speedKmh: null, pixelSpeedPxPerSec: 10, sourceLabel: 'bystander helping' },
      ],
      speedEvents: [],
      crossingEvents: [],
      zoneEvents: [],
      visualIncidentCues: [
        { timestampSec: 5.0, cueType: 'fallen_vehicle', severity: 'high', confidence: 0.9, summary: 'Fallen bike' },
        { timestampSec: 10.0, cueType: 'roadside_rescue', severity: 'medium', confidence: 0.85, summary: 'Helpers lifting bike' },
        { timestampSec: 22.0, cueType: 'fallen_vehicle', severity: 'high', confidence: 0.88, summary: 'Still fallen' },
      ],
      isCalibrated: false,
      speedLimitKmh: 50,
      frameWidth: 480,
      frameHeight: 864,
    });
    assert.equal(risks.filter((r) => r.category === 'incident_candidate').length, 1);
    assert.equal(risks.filter((r) => r.category === 'near_miss').length, 0);
  });

  // 10. Outro / dimmed overlay card handling (generic luminance drop)
  test('Dimmed / outro card flagged generically by luminance drop and never promoted to incident', () => {
    const luma = classifyFrameLuminance([
      { key: 'f0', meanLuma: 120, stdLuma: 48 },
      { key: 'f1', meanLuma: 118, stdLuma: 50 },
      { key: 'f2', meanLuma: 122, stdLuma: 46 },
      { key: 'f3', meanLuma: 52, stdLuma: 22 }, // dimmed fade card
    ]);
    assert.equal(luma.byKey.get('f1')?.isDimmedOverlay, false);
    assert.equal(luma.byKey.get('f3')?.isDimmedOverlay, true);

    const risks = evaluateRiskEvents({
      detections: [],
      speedEvents: [],
      crossingEvents: [],
      zoneEvents: [],
      visualIncidentCues: [
        {
          timestampSec: 16.0,
          cueType: 'fallen_vehicle',
          severity: 'high',
          confidence: 0.9,
          summary: 'Dimmed replay overlay',
          isDimmedOrOutro: true,
        },
      ],
      isCalibrated: false,
      speedLimitKmh: 50,
    });
    assert.equal(risks.length, 1);
    assert.equal(risks[0].promoteToIncident, false);
    assert.equal(risks[0].severity, 'low');
  });

  // 11. Fallen vehicle alone is NOT auto-confirmed as collision
  test('Single fallen vehicle cue remains medium-severity unconfirmed risk_candidate', () => {
    const risks = evaluateRiskEvents({
      detections: [],
      speedEvents: [],
      crossingEvents: [],
      zoneEvents: [],
      visualIncidentCues: [
        { timestampSec: 4.0, cueType: 'fallen_vehicle', severity: 'high', confidence: 0.85, summary: 'Scooter on side' },
      ],
      isCalibrated: false,
      speedLimitKmh: 50,
    });
    assert.equal(risks.length, 1);
    assert.equal(risks[0].severity, 'medium');
    assert.equal(risks[0].measurements.lifecycleStage, 'risk_candidate');
    assert.match(risks[0].title, /Unconfirmed/i);
  });

  // 12. Moving camera disables stationary homography & physical km/h
  test('Moving camera (in_vehicle) disables stationary homography and returns null km/h', () => {
    const dets = [
      { frameIndex: 0, timestampSec: 0.0, trackId: 1, objectClass: 'car' as const, confidence: 0.9, bbox: boxAt(0.4, 0.7), centerX: 0.4, centerY: 0.7 },
      { frameIndex: 1, timestampSec: 1.0, trackId: 1, objectClass: 'car' as const, confidence: 0.9, bbox: boxAt(0.55, 0.7), centerX: 0.55, centerY: 0.7 },
    ];
    const spd = computeSpeeds(dets, VALID_4PT, 60, 1000, 600, { isMovingCamera: true });
    assert.equal(spd.isCalibrated, false);
    assert.match(spd.calibrationReason, /MOVING CAMERA/i);
    assert.equal(spd.detectionsWithSpeed[1].speedKmh, null);
  });

  // 13. Stationary 0 px/s samples tracked separately from accepted/rejected
  test('Stationary 0 px/s samples tracked separately and excluded from moving avg', () => {
    const dets = [
      { frameIndex: 0, timestampSec: 0.0, trackId: 1, objectClass: 'car' as const, confidence: 0.9, bbox: boxAt(0.3, 0.7), centerX: 0.3, centerY: 0.7 },
      { frameIndex: 1, timestampSec: 1.0, trackId: 1, objectClass: 'car' as const, confidence: 0.9, bbox: boxAt(0.3, 0.7), centerX: 0.3, centerY: 0.7 }, // stationary
      { frameIndex: 2, timestampSec: 2.0, trackId: 1, objectClass: 'car' as const, confidence: 0.9, bbox: boxAt(0.4, 0.7), centerX: 0.4, centerY: 0.7 }, // moving 100 px/s
    ];
    const spd = computeSpeeds(dets, { ...VALID_4PT, enabled: false }, 60, 1000, 600);
    assert.equal(spd.quality.stationarySamples, 1);
    assert.equal(spd.quality.acceptedSamples, 1);
    assert.equal(spd.quality.rejectedSamples, 0);
  });

  // 14. Tracker large-dt gating, scale guard, continuity score, and interpolation integrity
  test('Tracker flags uncertain associations on large dt and blocks extreme scale swaps', () => {
    const tracker = new MultiObjectTracker();
    const f0 = tracker.update(0, 0.0, [{ objectClass: 'car', confidence: 0.9, bbox: boxAt(0.5, 0.5, 0.08, 0.1) }]);
    // Huge scale jump (4x area) must NOT inherit same track ID
    const f1 = tracker.update(1, 0.5, [{ objectClass: 'car', confidence: 0.9, bbox: boxAt(0.52, 0.5, 0.18, 0.22) }]);
    assert.notEqual(f0[0].trackId, f1[0].trackId);

    // Sparse gap > 2.5s within 0.11 dist marks uncertainAssociation = true
    const tr2 = new MultiObjectTracker();
    const s0 = tr2.update(0, 0.0, [{ objectClass: 'car', confidence: 0.9, bbox: boxAt(0.4, 0.5) }]);
    const s1 = tr2.update(1, 3.2, [{ objectClass: 'car', confidence: 0.9, bbox: boxAt(0.48, 0.5) }]);
    assert.equal(s0[0].trackId, s1[0].trackId);
    assert.equal(s1[0].uncertainAssociation, true);

    const score = computeTrackContinuityScore([...s0, ...s1]);
    assert.ok(score > 0 && score < 1);

    const interp = interpolateTrackBetweenSamples([...s0, ...s1], 4.0, 1);
    const est = interp.find((p) => p.isInterpolated);
    assert.ok(est);
    const spdWithInterp = computeSpeeds(interp, { ...VALID_4PT, enabled: false }, 60, 1000, 600);
    assert.ok(
      spdWithInterp.detectionsWithSpeed
        .filter((d) => d.isInterpolated)
        .every((d) => d.speedKmh === null && d.pixelSpeedPxPerSec === null)
    );
  });

  // 15. Heatmap excludes interpolated & invalid coordinates, keeps aspect-ratio alignment
  test('Heatmap excludes interpolated and invalid points and preserves counts separately', () => {
    const hm = buildTrajectoryHeatmap(
      'TEST',
      [
        { x: 0.2, y: 0.3, objectClass: 'car', trackId: 1, timestampSec: 0, isInterpolated: false },
        { x: 0.25, y: 0.4, objectClass: 'car', trackId: 1, timestampSec: 1, isInterpolated: true },
        { x: 0.3, y: 0.5, objectClass: 'car', trackId: 1, timestampSec: 2, isInterpolated: false },
        { x: NaN, y: 0.5, objectClass: 'car', trackId: 2, timestampSec: 1 },
        { x: 1.5, y: 0.5, objectClass: 'car', trackId: 3, timestampSec: 1 },
      ],
      'all',
      null,
      64,
      36,
      480,
      864
    );
    assert.equal(hm.observedPointCount, 2);
    assert.equal(hm.interpolatedPointCount, 1);
    assert.equal(hm.pointCount, 2);
    assert.equal(hm.referenceWidth, 480);
    assert.equal(hm.referenceHeight, 864);
  });

  // 16. Blind-zone camera-orientation validation
  test('Blind-zone monitoring strictly restricted to in_vehicle side/rear views', () => {
    assert.equal(isBlindZoneSupported('roadside', 'junction_cctv'), false);
    assert.equal(isBlindZoneSupported('in_vehicle', 'dashcam_front'), false);
    assert.equal(isBlindZoneSupported('in_vehicle', 'side_left'), true);
    assert.equal(isBlindZoneSupported('in_vehicle', 'rear'), true);

    const dets = [
      { frameIndex: 0, timestampSec: 1.0, trackId: 1, objectClass: 'motorcycle' as const, confidence: 0.9, bbox: boxAt(0.5, 0.5), centerX: 0.5, centerY: 0.5, speedKmh: null, pixelSpeedPxPerSec: 10 },
    ];
    const poly = [{ id: 'z1', label: 'left' as const, points: [{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 1, y: 1 }, { x: 0, y: 1 }] }];
    assert.equal(detectBlindZoneOccupancy(dets, 'roadside', 'junction_cctv', poly).length, 0);
    assert.equal(detectBlindZoneOccupancy(dets, 'in_vehicle', 'side_left', poly).length, 1);
  });

  // 17. Actual vs Demo isolation & metrics backward-compatibility on real SQLite copy
  test('Real SQLite session metrics compute speedQuality fallback cleanly without mutating Demo isolation', () => {
    const metrics = computeSessionMetrics('VKP-20261225-7528');
    assert.equal(metrics.isCalibrated, false);
    assert.ok(metrics.speedQuality);
    assert.ok(metrics.observedDetections !== undefined);
    assert.equal(metrics.interpolatedDetections, 0);
    const demo = computeDemoSnapshot({
      scenarioId: 'junction_crash_sim',
      simTimeSec: 8,
      heatmapCategory: 'all',
      reviews: {},
      sosMap: {},
      historyClearedAtSec: 0,
      calibratedScenario: false,
      speedLimitKmh: 50,
    });
    assert.ok(demo.syntheticSession.id.startsWith('DEMO-'));
    assert.notEqual(demo.syntheticSession.id, metrics.sessionId);
  });

  // 18. Before vs After riskEngine comparison on real SQLite sessions (read-only)
  test('Before vs After riskEngine comparison on all 4 real validation sessions', () => {
    const sessions = db
      .prepare('SELECT id, video_id, config_id FROM analysis_sessions ORDER BY id')
      .all() as Array<{ id: string; video_id: string; config_id: string }>;

    console.log('\n  --- BEFORE vs AFTER RISK ENGINE (REAL SQLITE DETECTIONS) ---');
    for (const s of sessions) {
      const v = db
        .prepare('SELECT original_name, width, height FROM video_files WHERE id=?')
        .get(s.video_id) as { original_name: string; width: number; height: number };
      const c = db
        .prepare('SELECT camera_mode FROM camera_configs WHERE id=?')
        .get(s.config_id) as { camera_mode: string };
      const beforeInc = (
        db.prepare('SELECT COUNT(*) as cnt FROM incidents WHERE session_id=?').get(s.id) as { cnt: number }
      ).cnt;
      const beforeNm = (
        db
          .prepare("SELECT COUNT(*) as cnt FROM risk_events WHERE session_id=? AND category='near_miss'")
          .get(s.id) as { cnt: number }
      ).cnt;
      const origCues = db
        .prepare("SELECT timestamp_sec, measurements_json, confidence, reason FROM risk_events WHERE session_id=? AND rule_status='Visual Frame Incident Cue'")
        .all(s.id) as Array<{ timestamp_sec: number; measurements_json: string; confidence: number; reason: string }>;
      const detRows = db
        .prepare('SELECT * FROM detections WHERE session_id=? ORDER BY frame_index, track_id')
        .all(s.id) as Array<Record<string, unknown>>;
      const dets = detRows.map((r) => ({
        frameIndex: Number(r.frame_index),
        timestampSec: Number(r.timestamp_sec),
        trackId: Number(r.track_id),
        objectClass: String(r.object_class) as 'car',
        confidence: Number(r.confidence),
        bbox: { xmin: Number(r.xmin), ymin: Number(r.ymin), xmax: Number(r.xmax), ymax: Number(r.ymax) },
        centerX: Number(r.center_x),
        centerY: Number(r.center_y),
        speedKmh: null,
        pixelSpeedPxPerSec: r.pixel_speed_px_per_sec === null ? null : Number(r.pixel_speed_px_per_sec),
        sourceLabel: r.source_label ? String(r.source_label) : undefined,
        isInterpolated: false,
      }));
      const cues = origCues.map((oc) => {
        let cueType: 'fallen_vehicle' | 'fallen_person' | 'collision_impact' | 'roadside_rescue' =
          'fallen_vehicle';
        try {
          const m = JSON.parse(oc.measurements_json);
          if (m.cueType) cueType = m.cueType;
        } catch {
          // keep default
        }
        return {
          timestampSec: Number(oc.timestamp_sec),
          cueType,
          severity: 'high' as const,
          confidence: Number(oc.confidence || 0.8),
          summary: String(oc.reason).slice(0, 120),
        };
      });
      const after = evaluateRiskEvents({
        detections: dets,
        speedEvents: [],
        crossingEvents: [],
        zoneEvents: [],
        visualIncidentCues: cues,
        isCalibrated: false,
        speedLimitKmh: 60,
        frameWidth: v.width,
        frameHeight: v.height,
        isMovingCamera: c.camera_mode === 'in_vehicle',
      });
      const afterInc = after.filter((r) => r.promoteToIncident).length;
      const afterNm = after.filter((r) => r.category === 'near_miss').length;
      console.log(
        `  ${s.id} (${v.original_name}, ${v.width}x${v.height}): incidents ${beforeInc} -> ${afterInc} | near_miss ${beforeNm} -> ${afterNm}`
      );
      if (s.id === 'VKP-20261225-7528') {
        assert.equal(afterInc, 0, 'Normal traffic session 7528 must emit 0 false incident candidates');
      }
    }
  });

  console.log(`\nALL_${passed}_REMEDIATION_TESTS_PASSED`);
} finally {
  resetDbForTesting();
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
