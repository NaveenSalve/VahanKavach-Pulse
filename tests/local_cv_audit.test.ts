import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Isolate SQLite DB in a temp directory BEFORE importing server modules
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vk-local-cv-'));
const srcDb = path.resolve(process.cwd(), 'data', 'vahankavach.sqlite');
if (fs.existsSync(srcDb)) {
  fs.copyFileSync(srcDb, path.join(tmpDir, 'vahankavach.sqlite'));
}
process.env.VAHANKAVACH_DATA_DIR = tmpDir;

const { applyMigrations, getDb, mapSessionRow, resetDbForTesting, rollbackMigration } = await import(
  '../server/database/db.ts'
);
const { ByteTracker, hungarianAssign } = await import('../server/vision/byteTracker.ts');
const { checkLocalWorkerHealth, getLocalCvWorkerUrl, LocalCvError } = await import(
  '../server/vision/localDetectorClient.ts'
);
const { estimateGlobalCameraMotion, propagateBoxWithFlow } = await import(
  '../server/vision/opticalFlow.ts'
);
const { runDenseTemporalDecode } = await import('../server/vision/denseDecoder.ts');
const { compareTrackersOnFrames } = await import('../server/vision/trackerComparison.ts');
const { computeSpeeds } = await import('../server/analytics/speed.ts');
const { probeVideo } = await import('../server/vision/media.ts');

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
  // 1. Migration v2 idempotency, rollback, re-apply, and legacy compatibility
  await test('SQLite migration v2 applies, rolls back indexes cleanly, re-applies, and preserves legacy sessions', () => {
    const db = getDb();
    const sessionsBefore = db
      .prepare('SELECT id, engine_type, engine_label FROM analysis_sessions ORDER BY id')
      .all() as Array<{ id: string; engine_type: string; engine_label: string }>;
    assert.equal(sessionsBefore.length, 4);
    assert.ok(sessionsBefore.every((s) => s.engine_type === 'legacy_gemini'));

    rollbackMigration(db, 2);
    const migsAfterRollback = (
      db.prepare('SELECT version FROM schema_migrations').all() as Array<{ version: number }>
    ).map((r) => r.version);
    assert.equal(migsAfterRollback.includes(2), false);

    applyMigrations(db);
    const migsAfterReapply = (
      db.prepare('SELECT version FROM schema_migrations').all() as Array<{ version: number }>
    ).map((r) => r.version);
    assert.equal(migsAfterReapply.includes(2), true);

    const row = db.prepare('SELECT * FROM analysis_sessions LIMIT 1').get() as Record<string, unknown>;
    const mapped = mapSessionRow(row);
    assert.equal(mapped.engineType, 'legacy_gemini');
    assert.equal(mapped.trackerType, 'iou_centroid');
  });

  // 2. Loopback-only local CV worker client safety
  await test('Local detector client blocks non-loopback endpoints and reports graceful unavailable status', async () => {
    const prev = process.env.CV_WORKER_URL;
    try {
      process.env.CV_WORKER_URL = 'https://external.example.com:8765';
      assert.throws(() => getLocalCvWorkerUrl(), LocalCvError);
      const blocked = await checkLocalWorkerHealth(500);
      assert.equal(blocked.available, false);
      assert.equal(blocked.status, 'error');

      process.env.CV_WORKER_URL = 'http://127.0.0.1:59999';
      const offline = await checkLocalWorkerHealth(500);
      assert.equal(offline.available, false);
      assert.equal(offline.status, 'unavailable');
    } finally {
      if (prev === undefined) delete process.env.CV_WORKER_URL;
      else process.env.CV_WORKER_URL = prev;
    }
  });

  // 3. Exact Hungarian assignment
  await test('Hungarian linear assignment finds optimal minimum-cost matching on rectangular matrix', () => {
    const cost = [
      [10, 2, 8],
      [1, 9, 7],
    ];
    const pairs = hungarianAssign(cost);
    const total = pairs.reduce((s, [r, c]) => s + cost[r][c], 0);
    assert.equal(pairs.length, 2);
    assert.equal(total, 3);
  });

  // 4. ByteTrack two-stage matching, occlusion recovery, class guard, and propagation tagging
  await test('ByteTrack recovers occluded track via low-confidence Stage 2 and enforces same-class guard', () => {
    const bt = new ByteTracker({ highThresh: 0.5, lowThresh: 0.15, newTrackThresh: 0.5 });
    const f0 = bt.update(0, 0.0, [
      { objectClass: 'car', confidence: 0.9, bbox: { xmin: 0.1, ymin: 0.4, xmax: 0.25, ymax: 0.6 } },
    ]);
    assert.equal(f0.length, 1);
    const carId = f0[0].trackId;

    // Occluded frame: car detection drops to 0.22 (low-confidence Stage 2) + nearby motorcycle appears
    const f1 = bt.update(1, 0.25, [
      { objectClass: 'car', confidence: 0.22, bbox: { xmin: 0.12, ymin: 0.4, xmax: 0.27, ymax: 0.6 } },
      { objectClass: 'motorcycle', confidence: 0.85, bbox: { xmin: 0.11, ymin: 0.4, xmax: 0.24, ymax: 0.6 } },
    ]);
    const car1 = f1.find((d) => d.objectClass === 'car');
    const moto1 = f1.find((d) => d.objectClass === 'motorcycle');
    assert.ok(car1 && moto1);
    assert.equal(car1.trackId, carId, 'Car must retain ID through low-conf Stage 2');
    assert.equal(car1.matchStage, 'stage2_low');
    assert.equal(car1.uncertainAssociation, true);
    assert.notEqual(moto1.trackId, carId, 'Motorcycle must NEVER inherit car track ID');

    // Optical-flow / velocity propagation must be explicitly tagged motion_propagated
    const prop = bt.predictBetweenDetectorFrames(2, 0.4);
    assert.ok(prop.length >= 1);
    assert.ok(prop.every((p) => p.positionStatus === 'motion_propagated'));
    assert.ok(prop.every((p) => p.matchStage === 'propagated'));
  });

  // 5. Speed engine excludes motion_propagated positions
  await test('Speed engine strictly excludes motion_propagated estimates from speed calculations', () => {
    const res = computeSpeeds(
      [
        {
          frameIndex: 0,
          timestampSec: 0.0,
          trackId: 1,
          objectClass: 'car',
          confidence: 0.9,
          bbox: { xmin: 0.1, ymin: 0.5, xmax: 0.2, ymax: 0.7 },
          centerX: 0.15,
          centerY: 0.6,
          positionStatus: 'observed',
        },
        {
          frameIndex: 1,
          timestampSec: 0.35,
          trackId: 1,
          objectClass: 'car',
          confidence: 0.75,
          bbox: { xmin: 0.16, ymin: 0.5, xmax: 0.26, ymax: 0.7 },
          centerX: 0.21,
          centerY: 0.6,
          positionStatus: 'motion_propagated',
        },
      ],
      {
        enabled: true,
        mode: 'linear_2pt',
        pointA: { x: 0.1, y: 0.7 },
        pointB: { x: 0.9, y: 0.7 },
        distanceMeters: 20,
      },
      60,
      960,
      540
    );
    const propagated = res.detectionsWithSpeed.find((d) => d.positionStatus === 'motion_propagated');
    assert.equal(propagated?.speedKmh, null);
    assert.equal(propagated?.pixelSpeedPxPerSec, null);
  });

  // 6. Optical flow global camera motion & flat-frame instability rejection
  await test('Optical flow recovers synthetic camera shift and flags flat/featureless frames as unstable', () => {
    const w = 120;
    const h = 80;
    const prev = new Uint8Array(w * h);
    const curr = new Uint8Array(w * h);
    // Deterministic high-texture checkerboard/sinusoid pattern
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        prev[y * w + x] = Math.floor(127 + 60 * Math.sin(x * 0.45) * Math.cos(y * 0.45) + 40 * Math.sin(x * 0.13 + y * 0.17));
      }
    }
    const shiftX = 3;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const sx = Math.max(0, Math.min(w - 1, x - shiftX));
        curr[y * w + x] = prev[y * w + sx];
      }
    }
    const est = estimateGlobalCameraMotion(prev, curr, w, h, 5);
    assert.ok(est.dxNorm > 0.015, `Expected positive dxNorm for +3px shift, got ${est.dxNorm}`);
    assert.equal(est.isUnstable, false);

    const propBox = propagateBoxWithFlow(prev, curr, w, h, {
      xmin: 0.3,
      ymin: 0.3,
      xmax: 0.5,
      ymax: 0.5,
    });
    assert.ok(propBox.dxNorm > 0.015);
    assert.equal(propBox.positionStatus, 'motion_propagated');

    const flatA = new Uint8Array(w * h).fill(100);
    const flatB = new Uint8Array(w * h).fill(100);
    const flatEst = estimateGlobalCameraMotion(flatA, flatB, w, h, 5);
    assert.equal(flatEst.isUnstable, true);
  });

  // 7. Side-by-side Tracker Comparison on ALL 4 real SQLite sessions
  await test('Tracker comparison (IoU+Centroid vs ByteTrack) runs cleanly on all 4 real SQLite sessions', () => {
    const db = getDb();
    const sessions = db
      .prepare(
        `SELECT s.id, v.original_name FROM analysis_sessions s
         JOIN video_files v ON v.id = s.video_id ORDER BY s.id`
      )
      .all() as Array<{ id: string; original_name: string }>;
    console.log('\n  --- TRACKER COMPARISON (IDENTICAL STORED DETECTIONS) ---');
    for (const s of sessions) {
      const rows = db
        .prepare(
          `SELECT frame_index, timestamp_sec, object_class, confidence, ymin, xmin, ymax, xmax, source_label
           FROM detections WHERE session_id = ? AND COALESCE(is_interpolated, 0) = 0
           ORDER BY timestamp_sec ASC, frame_index ASC`
        )
        .all(s.id) as Array<Record<string, unknown>>;
      const map = new Map<
        string,
        {
          frameIndex: number;
          timestampSec: number;
          detections: Array<{
            objectClass: 'car' | 'motorcycle' | 'bus' | 'truck' | 'bicycle' | 'person';
            confidence: number;
            bbox: { ymin: number; xmin: number; ymax: number; xmax: number };
            sourceLabel?: string;
          }>;
        }
      >();
      for (const r of rows) {
        const key = `${r.frame_index}:${r.timestamp_sec}`;
        const entry = map.get(key) || {
          frameIndex: Number(r.frame_index),
          timestampSec: Number(r.timestamp_sec),
          detections: [],
        };
        entry.detections.push({
          objectClass: String(r.object_class) as 'car' | 'motorcycle' | 'bus' | 'truck' | 'bicycle' | 'person',
          confidence: Number(r.confidence),
          bbox: { ymin: Number(r.ymin), xmin: Number(r.xmin), ymax: Number(r.ymax), xmax: Number(r.xmax) },
          sourceLabel: r.source_label ? String(r.source_label) : undefined,
        });
        map.set(key, entry);
      }
      const cmp = compareTrackersOnFrames(Array.from(map.values()));
      assert.equal(cmp.baselineIouCentroid.classSwitches, 0);
      assert.equal(cmp.byteTrack.classSwitches, 0);
      console.log(
        `  ${s.id} (${s.original_name}): ` +
          `IoU[tracks=${cmp.baselineIouCentroid.uniqueTracks}, frag=${cmp.baselineIouCentroid.fragmentationRatio}, avgLen=${cmp.baselineIouCentroid.avgTrackLength}, fps=${cmp.baselineIouCentroid.trackingFps}] | ` +
          `ByteTrack[tracks=${cmp.byteTrack.uniqueTracks}, frag=${cmp.byteTrack.fragmentationRatio}, avgLen=${cmp.byteTrack.avgTrackLength}, fps=${cmp.byteTrack.trackingFps}]`
      );
    }
    console.log('');
  });

  // 8. Real Dense FFmpeg Temporal Decode & Global Camera Motion Benchmark on all 3 present videos
  await test('Dense FFmpeg decoder eliminates multi-second gaps & measures camera motion on real videos', async () => {
    const videos = [
      { label: 'ua_detrac_48bedf6f.mp4', file: 'data/videos/vid_1798200913601_45bf0df3c4de.mp4', mode: 'roadside' as const },
      { label: 'junction_two_wheeler_crash.mp4', file: 'data/videos/default_069dc6a705f4.mp4', mode: 'roadside' as const },
      { label: 'scooter_accident_cctv.mp4', file: 'data/videos/vid_1798204006890_7139a5084d55.mp4', mode: 'roadside' as const },
    ];
    console.log('\n  --- DENSE FFMPEG TEMPORAL COVERAGE BENCHMARK (4 fps, maxDetGap=0.75s) ---');
    for (const v of videos) {
      if (!fs.existsSync(v.file)) {
        console.log(`  ${v.label}: MISSING_ON_DISK`);
        continue;
      }
      const meta = await probeVideo(v.file);
      const res = await runDenseTemporalDecode(v.file, meta.durationSec, meta.fps, {
        analysisFps: 4,
        maxDetectorIntervalSec: 0.75,
        flowWidth: 160,
        flowHeight: 90,
        maxDecodedFrames: 360,
        cameraMode: v.mode,
      });
      assert.ok(res.coverage.decodedFrames >= 10);
      assert.ok(
        res.coverage.observedMaxGapSec <= 1.0,
        `Expected dense max gap <= 1.0s, got ${res.coverage.observedMaxGapSec}s for ${v.label}`
      );
      console.log(
        `  ${v.label} (${meta.durationSec}s, ${meta.fps}fps): ` +
          `decoded=${res.coverage.decodedFrames}, detKeys=${res.coverage.detectorFrames}, ` +
          `maxGap=${res.coverage.observedMaxGapSec}s, medGap=${res.coverage.observedMedianGapSec}s, ` +
          `cov=${res.coverage.coveragePct}%, dropped=${res.coverage.droppedFrames}, ` +
          `decodeMs=${res.coverage.totalDecodeMs}, flowMs=${res.coverage.totalFlowMs}, ` +
          `effFps=${res.coverage.effectiveFps}, camShift=${(res.cameraMotion.avgGlobalShiftNorm * 100).toFixed(2)}%, ` +
          `camConf=${res.cameraMotion.avgConfidence}`
      );
    }
    console.log('');
  });
} finally {
  resetDbForTesting();
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

console.log(`LOCAL CV AUDIT SUITE: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
