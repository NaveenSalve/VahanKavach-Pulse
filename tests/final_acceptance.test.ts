import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Isolate SQLite DB in a temp directory BEFORE importing server modules
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vk-final-accept-'));
const srcDb = path.resolve(process.cwd(), 'data', 'vahankavach.sqlite');
if (fs.existsSync(srcDb)) {
  fs.copyFileSync(srcDb, path.join(tmpDir, 'vahankavach.sqlite'));
}
process.env.VAHANKAVACH_DATA_DIR = tmpDir;

const { getDb, resetDbForTesting } = await import('../server/database/db.ts');
const {
  classifyGeminiError,
  GeminiVisionError,
  isGeminiConfigured,
  redactSecrets,
} = await import('../server/vision/detector.ts');
const {
  buildUniformSampleTimestamps,
  computeAdaptiveSampleTimestamps,
  selectAdaptiveTimestamps,
} = await import('../server/vision/sampling.ts');
const {
  computeBlindZoneOccupants,
  isBlindZoneSupported,
  isValidBlindZonePolygon,
} = await import('../server/analytics/zones.ts');
const {
  cancelActiveSosForIncident,
  cancelSosSimulation,
  finalizeSosCountdown,
  getLatestSosForIncident,
  listSosLog,
  recoverStaleSosCountdowns,
  SosStateError,
  startSosSimulation,
} = await import('../server/incidents/sosSimulator.ts');
const {
  buildReportPayload,
  generateCsvReport,
  generatePdfReport,
} = await import('../server/services/reportGenerator.ts');

let passed = 0;
let failed = 0;

async function test(name: string, fn: () => void | Promise<void>) {
  try {
    await fn();
    passed++;
    console.log(`PASS  ${name}`);
  } catch (err) {
    failed++;
    console.error(`FAIL  ${name}`);
    console.error('     ', err instanceof Error ? err.message : err);
  }
}

try {
  // ---- 1. Gemini error classification & secret redaction ----
  await test('Gemini config check trims empty/whitespace API keys', () => {
    const prev = process.env.GEMINI_API_KEY;
    try {
      delete process.env.GEMINI_API_KEY;
      assert.equal(isGeminiConfigured(), false);
      process.env.GEMINI_API_KEY = '   \t\n  ';
      assert.equal(isGeminiConfigured(), false);
      process.env.GEMINI_API_KEY = 'test-non-secret-placeholder-12345';
      assert.equal(isGeminiConfigured(), true);
    } finally {
      if (prev === undefined) delete process.env.GEMINI_API_KEY;
      else process.env.GEMINI_API_KEY = prev;
    }
  });

  await test('Gemini error classifier covers all error categories and redacts secrets', () => {
    const fakeKey = 'AIzaSyFakeKeyForRedactionTest9876543210';
    assert.equal(classifyGeminiError(new Error('GEMINI_API_KEY is not configured')).category, 'not_configured');
    assert.equal(classifyGeminiError(new Error(`403 API_KEY_INVALID key=${fakeKey}`)).category, 'invalid_credentials');
    assert.equal(classifyGeminiError(new Error('429 RESOURCE_EXHAUSTED quota exceeded')).category, 'quota_rate_limit');
    const abortErr = new Error('The operation was aborted');
    abortErr.name = 'AbortError';
    assert.equal(classifyGeminiError(abortErr).category, 'network_timeout');
    assert.equal(classifyGeminiError(new Error('404 model not found')).category, 'model_not_found');
    assert.equal(classifyGeminiError(new Error('Unexpected token in JSON at position 0')).category, 'invalid_response');
    assert.equal(classifyGeminiError(new Error('some unexpected failure')).category, 'unknown');

    const redacted = redactSecrets(
      `Failed calling ?key=${fakeKey} with Authorization: Bearer secret.jwt.token and x-goog-api-key: ${fakeKey}`
    );
    assert.equal(redacted.includes(fakeKey), false, 'API key must be redacted');
    assert.equal(redacted.includes('secret.jwt.token'), false, 'Bearer token must be redacted');
    assert.ok(classifiedHasNoKey(classifyGeminiError(new Error(`401 invalid ${fakeKey}`)), fakeKey));
  });

  function classifiedHasNoKey(err: unknown, key: string): boolean {
    return err instanceof GeminiVisionError && !err.message.includes(key);
  }

  // ---- 2. Adaptive vs uniform sampling invariants ----
  await test('Adaptive sampling preserves sorted unique timestamps within budget and picks motion peaks', () => {
    const duration = 20;
    const budget = 10;
    // Uniform 6 anchors fall at ~0.4, 4.24, 8.08, 11.92, 15.76, 19.6 — put peaks cleanly in between
    const motion = Array.from({ length: 40 }, (_, i) => ({
      timestampSec: Number((i * 0.5).toFixed(2)),
      motionDelta: i === 5 ? 42 : i === 27 ? 36 : 1.0, // peaks at 2.5s and 13.5s
    }));
    const sel = selectAdaptiveTimestamps(motion, duration, budget);
    assert.ok(sel.timestamps.length >= 3 && sel.timestamps.length <= budget);
    assert.ok(sel.motionPeakCount >= 2, `Expected >=2 motion peaks, got ${sel.motionPeakCount}`);
    for (let i = 1; i < sel.timestamps.length; i++) {
      assert.ok(sel.timestamps[i] > sel.timestamps[i - 1], 'Timestamps must be strictly increasing');
    }
    assert.ok(sel.timestamps.every((t) => t >= 0 && t <= duration));

    const uniform = buildUniformSampleTimestamps(duration, budget);
    assert.equal(uniform.length, budget);
  });

  await test('Adaptive sampling falls back cleanly to uniform on missing video path', async () => {
    const plan = await computeAdaptiveSampleTimestamps('/nonexistent/missing.mp4', 18.0, 8);
    assert.equal(plan.mode, 'uniform_fallback');
    assert.equal(plan.timestamps.length, 8);
  });

  // ---- 3. Blind-zone validation & mode restrictions ----
  await test('Blind-zone validator rejects malformed, out-of-bounds, collinear, and tiny polygons', () => {
    assert.equal(isValidBlindZonePolygon([]).valid, false);
    assert.equal(isValidBlindZonePolygon([{ x: 0.1, y: 0.1 }, { x: 0.2, y: 0.2 }]).valid, false);
    assert.equal(
      isValidBlindZonePolygon([
        { x: 0.1, y: 0.1 },
        { x: 0.5, y: 0.1 },
        { x: 0.9, y: 0.1 },
      ]).valid,
      false,
      'Collinear polygon must be rejected'
    );
    assert.equal(
      isValidBlindZonePolygon([
        { x: 0.1, y: 0.1 },
        { x: 1.5, y: 0.1 },
        { x: 0.5, y: 0.5 },
      ]).valid,
      false,
      'Out-of-range coordinate must be rejected'
    );
    assert.equal(
      isValidBlindZonePolygon([
        { x: 0.1, y: 0.1 },
        { x: 0.12, y: 0.1 },
        { x: 0.1, y: 0.12 },
      ]).valid,
      false,
      'Tiny area polygon must be rejected'
    );
    assert.equal(
      isValidBlindZonePolygon([
        { x: 0.05, y: 0.5 },
        { x: 0.35, y: 0.5 },
        { x: 0.35, y: 0.9 },
        { x: 0.05, y: 0.9 },
      ]).valid,
      true
    );

    // Unsupported camera modes/views must return zero occupants
    assert.equal(isBlindZoneSupported('roadside', 'junction_cctv'), false);
    assert.equal(isBlindZoneSupported('in_vehicle', 'dashcam_front'), false);
    assert.equal(isBlindZoneSupported('in_vehicle', 'side_left'), true);
    const occ = computeBlindZoneOccupants(
      [
        {
          frameIndex: 0,
          timestampSec: 1.0,
          trackId: 1,
          objectClass: 'motorcycle',
          confidence: 0.9,
          bbox: { ymin: 0.6, xmin: 0.1, ymax: 0.85, xmax: 0.25 },
          centerX: 0.175,
          centerY: 0.725,
          speedKmh: null,
          pixelSpeedPxPerSec: 10,
          isInterpolated: false,
        },
      ],
      'roadside',
      'junction_cctv',
      [
        {
          id: 'z1',
          label: 'left',
          points: [
            { x: 0.0, y: 0.4 },
            { x: 0.5, y: 0.4 },
            { x: 0.5, y: 1.0 },
            { x: 0.0, y: 1.0 },
          ],
        },
      ]
    );
    assert.equal(occ.length, 0);
  });

  // ---- 4. All 12 SOS Lifecycle Scenarios (isolated temp SQLite copy) ----
  const db = getDb();
  const sampleSession = db
    .prepare('SELECT id FROM analysis_sessions LIMIT 1')
    .get() as { id: string } | undefined;
  assert.ok(sampleSession?.id, 'Expected at least 1 session in temp SQLite copy');
  const sid = sampleSession.id;

  function insertTestIncident(reviewStatus: 'pending' | 'confirmed' | 'rejected'): string {
    const evtId = `evt_t_${crypto.randomBytes(4).toString('hex')}`;
    const incId = `inc_t_${crypto.randomBytes(4).toString('hex')}`;
    const now = new Date().toISOString();
    db.prepare(
      `INSERT INTO risk_events
       (id, session_id, category, severity, timestamp_sec, title, reason, involved_track_ids_json, measurements_json, rule_status, confidence, evidence_path, review_status, review_note, created_at)
       VALUES (?, ?, 'incident_candidate', 'high', 5.0, 'SOS Test Incident', 'Synthetic test', '[1]', '{}', 'candidate', 0.9, NULL, ?, NULL, ?)`
    ).run(evtId, sid, reviewStatus, now);
    db.prepare(
      `INSERT INTO incidents
       (id, session_id, event_id, timestamp_sec, severity, title, reason, involved_track_ids_json, evidence_path, review_status, review_note, created_at, updated_at)
       VALUES (?, ?, ?, 5.0, 'high', 'SOS Test Incident', 'Synthetic test', '[1]', NULL, ?, NULL, ?, ?)`
    ).run(incId, sid, evtId, reviewStatus, now, now);
    return incId;
  }

  await test('SOS 1-2: Pending and rejected incidents cannot start SOS countdown', () => {
    const pendingId = insertTestIncident('pending');
    const rejectedId = insertTestIncident('rejected');
    assert.throws(() => startSosSimulation(pendingId), SosStateError);
    assert.throws(() => startSosSimulation(rejectedId), SosStateError);
  });

  await test('SOS 3-5: Confirmed starts countdown, cancel works, double-cancel is idempotent', () => {
    const incId = insertTestIncident('confirmed');
    const started = startSosSimulation(incId);
    assert.equal(started.state, 'countdown');
    const cancelled1 = cancelSosSimulation(incId);
    assert.equal(cancelled1.state, 'cancelled');
    const cancelled2 = cancelSosSimulation(incId);
    assert.equal(cancelled2.state, 'cancelled');
    assert.equal(cancelled2.id, cancelled1.id);
  });

  await test('SOS 6-7: Restart interrupted & expired countdown recovery unlock incidents', () => {
    // Insert rows directly to simulate persisted DB state after process restart (no in-memory timers)
    const incFuture = insertTestIncident('confirmed');
    const simFutureId = `sos_fut_${crypto.randomBytes(4).toString('hex')}`;
    const incExpired = insertTestIncident('confirmed');
    const simExpiredId = `sos_exp_${crypto.randomBytes(4).toString('hex')}`;
    const nowIso = new Date().toISOString();
    const futureIso = new Date(Date.now() + 30_000).toISOString();
    const pastIso = new Date(Date.now() - 30_000).toISOString();

    db.prepare(
      `INSERT INTO sos_simulations
       (id, incident_id, session_id, state, countdown_seconds, started_at, ends_at, cancelled_at, sent_at, simulated_payload, updated_at)
       VALUES (?, ?, ?, 'countdown', 10, ?, ?, NULL, NULL, NULL, ?)`
    ).run(simFutureId, incFuture, sid, nowIso, futureIso, nowIso);
    db.prepare(
      `INSERT INTO sos_simulations
       (id, incident_id, session_id, state, countdown_seconds, started_at, ends_at, cancelled_at, sent_at, simulated_payload, updated_at)
       VALUES (?, ?, ?, 'countdown', 10, ?, ?, NULL, NULL, NULL, ?)`
    ).run(simExpiredId, incExpired, sid, nowIso, pastIso, nowIso);

    const rec = recoverStaleSosCountdowns();
    assert.ok(rec.recoveredExpired >= 1, 'Expected expired countdown recovered');
    assert.ok(rec.recoveredInterrupted >= 1, 'Expected interrupted future countdown recovered');

    assert.equal(getLatestSosForIncident(incFuture)?.state, 'cancelled');
    assert.equal(getLatestSosForIncident(incExpired)?.state, 'cancelled');

    // Both incidents are unlocked and can safely start a new countdown
    const restarted = startSosSimulation(incExpired);
    assert.equal(restarted.state, 'countdown');
    cancelSosSimulation(incExpired);
  });

  await test('SOS 8-9: Confirmation revocation cancels active countdown and blocks sent_simulated race', () => {
    const incId = insertTestIncident('confirmed');
    const started = startSosSimulation(incId);
    db.prepare("UPDATE incidents SET review_status = 'pending' WHERE id = ?").run(incId);
    const finalized = finalizeSosCountdown(started.id, incId, sid, 'SOS Test Incident', 'high', 5.0);
    assert.notEqual(finalized?.state, 'sent_simulated');
    assert.equal(finalized?.state, 'cancelled');

    // Re-confirm, start, then explicit revoke via cancelActiveSosForIncident
    db.prepare("UPDATE incidents SET review_status = 'confirmed' WHERE id = ?").run(incId);
    startSosSimulation(incId);
    db.prepare("UPDATE incidents SET review_status = 'rejected' WHERE id = ?").run(incId);
    const revoked = cancelActiveSosForIncident(incId, 'operator_revoked_confirmation');
    assert.equal(revoked?.state, 'cancelled');
  });

  await test('SOS 10-12: Duplicate active start blocked (409), sent_simulated blocks restart, full log preserved', () => {
    const incId = insertTestIncident('confirmed');
    const s1 = startSosSimulation(incId);
    let dupStatus = 0;
    try {
      startSosSimulation(incId);
    } catch (err) {
      if (err instanceof SosStateError) dupStatus = err.statusCode;
    }
    assert.equal(dupStatus, 409, 'Concurrent duplicate start must throw 409 Conflict');

    // Force finalization to sent_simulated (incident remains confirmed)
    const sent = finalizeSosCountdown(s1.id, incId, sid, 'SOS Test Incident', 'high', 5.0);
    assert.equal(sent?.state, 'sent_simulated');
    assert.ok(sent?.sentAt);

    // Starting a second SOS after sent_simulated must throw 409
    let postSentStatus = 0;
    try {
      startSosSimulation(incId);
    } catch (err) {
      if (err instanceof SosStateError) postSentStatus = err.statusCode;
    }
    assert.equal(postSentStatus, 409, 'Restart after sent_simulated must throw 409 Conflict');

    const log = listSosLog(sid);
    assert.ok(log.some((r) => r.incidentId === incId && r.state === 'sent_simulated'));
    assert.ok(log.length >= 6, 'Lifecycle history rows must remain preserved');
  });

  // ---- 5. Report JSON/CSV/PDF exports & mode labels ----
  await test('Report generator exports valid JSON, CSV, and PDF with honest calibration & SOS disclaimer', async () => {
    const sessions = db
      .prepare('SELECT id FROM analysis_sessions ORDER BY id ASC')
      .all() as Array<{ id: string }>;
    assert.ok(sessions.length >= 1);

    for (const row of sessions) {
      const payload = buildReportPayload(row.id);
      assert.ok(payload.disclaimer.includes('SIMULATION ONLY'));
      const csv = generateCsvReport(payload);
      assert.ok(csv.includes('SECTION,KEY,VALUE'));
      if (payload.config.cameraMode === 'in_vehicle') {
        assert.ok(csv.includes('Moving Camera'), `Expected Moving Camera label in CSV for ${row.id}`);
      }
      const pdfBuf = await generatePdfReport(payload);
      assert.equal(pdfBuf.subarray(0, 4).toString('ascii'), '%PDF', `Invalid PDF header for ${row.id}`);
      assert.ok(pdfBuf.length > 1000, `PDF unexpectedly small for ${row.id}`);
    }
  });
} finally {
  resetDbForTesting();
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

console.log(`\nFINAL ACCEPTANCE SUITE: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
