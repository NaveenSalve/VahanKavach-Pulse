import crypto from 'node:crypto';
import fs from 'node:fs';
import { PATHS, resolveConfinedPath, resolveSafeNestedPath } from '../config.ts';
import { getDb, mapConfigRow, mapEventRow, mapVideoRow } from '../database/db.ts';
import { extractFrameJpeg } from '../vision/media.ts';
import { analyzeSessionFrameQuality } from '../vision/frameQuality.ts';
import { buildUniformSampleTimestamps } from '../vision/sampling.ts';
import { runDenseTemporalDecode } from '../vision/denseDecoder.ts';
import {
  checkLocalWorkerHealth,
  DEFAULT_RTDETR_MODEL,
  detectFrameViaLocalWorker,
  LocalCvError,
} from '../vision/localDetectorClient.ts';
import { ByteTracker } from '../vision/byteTracker.ts';
import {
  computeTrackContinuityScore,
  type TrackedDetection,
} from '../vision/tracker.ts';
import { computeSpeeds, validateCalibration } from '../analytics/speed.ts';
import { detectLineCrossings } from '../analytics/trajectory.ts';
import { detectBlindZoneOccupancy, isBlindZoneSupported } from '../analytics/zones.ts';
import { evaluateRiskEvents } from '../analytics/riskEngine.ts';
import { computeSessionMetrics } from './metrics.ts';
import { wsHub } from './wsHub.ts';
import type {
  CameraMotionDiagnostics,
  ProcessingCoverageDiagnostics,
} from '../../src/types/api.ts';

/** Re-exported baseline uniform sampler for backwards compatibility & comparisons. */
export const buildSampleTimestamps = buildUniformSampleTimestamps;

function updateSessionState(
  sessionId: string,
  fields: {
    status?: string;
    progress?: number;
    currentStage?: string;
    currentTimestampSec?: number;
    framesProcessed?: number;
    framesTotal?: number;
    isCalibrated?: boolean;
    errorMessage?: string | null;
    limitations?: string[];
    referenceFramePath?: string | null;
    speedQuality?: Record<string, unknown>;
    engineType?: 'local_cv' | 'legacy_gemini';
    modelVersion?: string | null;
    trackerType?: 'bytetrack' | 'iou_centroid';
    processingCoverage?: ProcessingCoverageDiagnostics;
    cameraMotion?: CameraMotionDiagnostics;
    completedAt?: string | null;
  }
): void {
  const db = getDb();
  const updates: string[] = ['updated_at = ?'];
  const values: Array<string | number | null> = [new Date().toISOString()];

  if (fields.status !== undefined) {
    updates.push('status = ?');
    values.push(fields.status);
  }
  if (fields.progress !== undefined) {
    updates.push('progress = ?');
    values.push(Math.max(0, Math.min(100, Math.round(fields.progress))));
  }
  if (fields.currentStage !== undefined) {
    updates.push('current_stage = ?');
    values.push(fields.currentStage);
  }
  if (fields.currentTimestampSec !== undefined) {
    updates.push('current_timestamp_sec = ?');
    values.push(fields.currentTimestampSec);
  }
  if (fields.framesProcessed !== undefined) {
    updates.push('frames_processed = ?');
    values.push(fields.framesProcessed);
  }
  if (fields.framesTotal !== undefined) {
    updates.push('frames_total = ?');
    values.push(fields.framesTotal);
  }
  if (fields.isCalibrated !== undefined) {
    updates.push('is_calibrated = ?');
    values.push(fields.isCalibrated ? 1 : 0);
  }
  if (fields.errorMessage !== undefined) {
    updates.push('error_message = ?');
    values.push(fields.errorMessage);
  }
  if (fields.limitations !== undefined) {
    updates.push('limitations_json = ?');
    values.push(JSON.stringify(fields.limitations));
  }
  if (fields.referenceFramePath !== undefined) {
    updates.push('reference_frame_path = ?');
    values.push(fields.referenceFramePath);
  }
  if (fields.speedQuality !== undefined) {
    updates.push('speed_quality_json = ?');
    values.push(JSON.stringify(fields.speedQuality));
  }
  if (fields.engineType !== undefined) {
    updates.push('engine_type = ?');
    values.push(fields.engineType);
  }
  if (fields.modelVersion !== undefined) {
    updates.push('model_version = ?');
    values.push(fields.modelVersion);
  }
  if (fields.trackerType !== undefined) {
    updates.push('tracker_type = ?');
    values.push(fields.trackerType);
  }
  if (fields.processingCoverage !== undefined) {
    updates.push('processing_coverage_json = ?');
    values.push(JSON.stringify(fields.processingCoverage));
  }
  if (fields.cameraMotion !== undefined) {
    updates.push('camera_motion_json = ?');
    values.push(JSON.stringify(fields.cameraMotion));
  }
  if (fields.completedAt !== undefined) {
    updates.push('completed_at = ?');
    values.push(fields.completedAt);
  }

  values.push(sessionId);
  db.prepare(`UPDATE analysis_sessions SET ${updates.join(', ')} WHERE id = ?`).run(...values);
}

/**
 * Executes the Gemini-free Local Computer Vision analysis pipeline:
 *   FFmpeg Dense Continuous Decode -> Global Camera Motion Estimation
 *   -> Local RT-DETR Worker Detection (Apache-2.0, localhost only)
 *   -> ByteTrack Two-Stage + Kalman Tracking (MIT)
 *   -> Optical-Flow / Velocity Propagation (explicitly tagged 'motion_propagated')
 *   -> Homography Speed Engine (observed detections only)
 *   -> Crossing, Blind-Zone & Risk Candidate Engines
 *
 * ZERO cloud/Gemini API calls. Never falls back to Demo Mode or fabricated detections.
 */
export async function runAnalysisPipeline(
  sessionId: string,
  options?: { analysisFps?: number; maxDetectorIntervalSec?: number }
): Promise<void> {
  const pipelineStartMs = Date.now();
  const db = getDb();
  const sessionRow = db
    .prepare('SELECT * FROM analysis_sessions WHERE id = ?')
    .get(sessionId) as Record<string, unknown> | undefined;
  if (!sessionRow) return;

  const videoRow = db
    .prepare('SELECT * FROM video_files WHERE id = ?')
    .get(String(sessionRow.video_id)) as Record<string, unknown> | undefined;
  const configRow = db
    .prepare('SELECT * FROM camera_configs WHERE id = ?')
    .get(String(sessionRow.config_id)) as Record<string, unknown> | undefined;

  if (!videoRow || !configRow) {
    updateSessionState(sessionId, {
      status: 'failed',
      currentStage: 'Configuration missing',
      errorMessage: 'Video record or camera configuration could not be loaded.',
    });
    wsHub.broadcast(sessionId, {
      type: 'error',
      sessionId,
      status: 'failed',
      error: 'Video record or camera configuration could not be loaded.',
    });
    return;
  }

  const video = mapVideoRow(videoRow);
  const config = mapConfigRow(configRow);
  const videoPath = resolveConfinedPath(PATHS.videos, video.storedName);

  const analysisFps = Math.max(1, Math.min(15, Number(options?.analysisFps || process.env.ANALYSIS_FPS || 4)));
  const maxDetectorIntervalSec = Math.max(
    0.25,
    Math.min(2.0, Number(options?.maxDetectorIntervalSec || process.env.MAX_DETECTOR_INTERVAL_SEC || 0.75))
  );

  const limitations: string[] = [
    'Local Gemini-free CV pipeline: prerecorded video analysis (zero cloud API calls).',
    `Pretrained RT-DETR (${DEFAULT_RTDETR_MODEL}, Apache-2.0) detects 6 road-user classes only (car, motorcycle, bus, truck, bicycle, person). It does NOT natively classify fallen riders or collisions.`,
    'Motion-propagated estimates between detector keyframes are explicitly flagged and excluded from confirmed speed/evidence calculations.',
    'Bounding-box overlap is never treated as a confirmed collision; operator review is required.',
    'Time-to-Collision (TTC) is unavailable without validated 3D camera depth.',
  ];

  const isMovingCamera = config.cameraMode === 'in_vehicle';
  const rawCalValidation = validateCalibration(config.calibration, video.width, video.height);
  const validCal = !isMovingCamera && rawCalValidation.valid;

  if (isMovingCamera) {
    limitations.push(
      'MOVING CAMERA: Stationary-camera road-plane homography and physical speed (km/h) are disabled in In-Vehicle mode.'
    );
  } else if (!validCal) {
    limitations.push(
      `CALIBRATION REQUIRED: ${rawCalValidation.reason} Only relative pixel displacement (px/s) is reported.`
    );
  } else {
    limitations.push(
      `${rawCalValidation.reason} Assumes flat road plane and stationary camera angle.`
    );
  }

  if (!isBlindZoneSupported(config.cameraMode, config.cameraView)) {
    limitations.push(
      'Blind-zone monitoring is disabled (requires In-Vehicle mode with side_left, side_right, or rear view).'
    );
  }

  try {
    updateSessionState(sessionId, {
      status: 'processing',
      progress: 5,
      currentStage: `Dense FFmpeg decode (${analysisFps} fps) & camera-motion scan`,
      isCalibrated: validCal,
      engineType: 'local_cv',
      trackerType: 'bytetrack',
      limitations,
      errorMessage: null,
    });
    wsHub.broadcast(sessionId, {
      type: 'status',
      sessionId,
      status: 'processing',
      progress: 5,
      stage: `Dense FFmpeg decode (${analysisFps} fps) & camera-motion scan`,
    });

    // Step 1: Real dense continuous FFmpeg decoding + global camera motion estimation
    const denseResult = await runDenseTemporalDecode(videoPath, video.durationSec, video.fps, {
      analysisFps,
      maxDetectorIntervalSec,
      flowWidth: 160,
      flowHeight: 90,
      maxDecodedFrames: 360,
      cameraMode: config.cameraMode,
    });

    if (denseResult.coverage.gapWarning) {
      limitations.push(`TEMPORAL COVERAGE WARNING: ${denseResult.coverage.gapWarning}`);
    }
    if (denseResult.cameraMotion.isLikelyMoving && !isMovingCamera) {
      limitations.push(
        `CAMERA MOTION DETECTED: ${denseResult.cameraMotion.stabilizationNote}`
      );
    }

    // Persist real measured dense decoding coverage & camera motion IMMEDIATELY so diagnostics survive worker errors
    updateSessionState(sessionId, {
      progress: 22,
      currentStage: `Decoded ${denseResult.coverage.decodedFrames} frames; extracting ${denseResult.detectorTimestamps.length} RT-DETR keyframes`,
      framesTotal: denseResult.detectorTimestamps.length,
      processingCoverage: denseResult.coverage,
      cameraMotion: denseResult.cameraMotion,
      limitations,
    });

    // Step 2: Extract JPEG keyframes at dense detector timestamps (bounded by maxDetectorIntervalSec)
    const extractedFrames: Array<{ frameIndex: number; ts: number; filename: string; fullPath: string }> = [];
    for (let i = 0; i < denseResult.detectorTimestamps.length; i++) {
      const ts = denseResult.detectorTimestamps[i];
      const fname = `${sessionId}_f${String(extractedFrames.length).padStart(3, '0')}.jpg`;
      try {
        await extractFrameJpeg(videoPath, ts, fname, 960);
        extractedFrames.push({
          frameIndex: i,
          ts,
          filename: fname,
          fullPath: resolveSafeNestedPath(PATHS.frames, fname),
        });
      } catch {
        // Container duration can slightly exceed video stream EOF
      }
    }

    if (extractedFrames.length < 2) {
      throw new Error('Could not extract enough readable video frames from this file.');
    }

    const referenceFramePath =
      extractedFrames[Math.floor(extractedFrames.length / 2)]?.filename || extractedFrames[0]?.filename || null;
    updateSessionState(sessionId, {
      progress: 30,
      currentStage: 'Running local RT-DETR object detection & ByteTrack',
      referenceFramePath,
      framesTotal: extractedFrames.length,
    });

    // Step 3: Local RT-DETR worker inference (zero Gemini / zero external cloud calls)
    const tracker = new ByteTracker({
      highThresh: 0.5,
      lowThresh: 0.15,
      newTrackThresh: 0.52,
      maxMissedFrames: 6,
      maxTrackAgeSec: 6.0,
      minConfirmHits: 1,
    });

    // Preflight worker health check so starting/degraded/unavailable states surface accurately
    const preflight = await checkLocalWorkerHealth(1500);
    if (!preflight.available) {
      if (preflight.status === 'starting' || preflight.status === 'degraded') {
        throw new LocalCvError(
          'model_not_loaded',
          `Local RT-DETR worker is ${preflight.status} at ${preflight.workerUrl}: ${preflight.error || 'Model not ready yet.'}`,
          503
        );
      }
      if (preflight.status === 'error') {
        throw new LocalCvError(
          'invalid_url',
          preflight.error || `Invalid local CV worker configuration (${preflight.workerUrl}).`,
          400
        );
      }
      throw new LocalCvError(
        'worker_unavailable',
        preflight.error || `Local RT-DETR worker is unreachable at ${preflight.workerUrl}.`,
        503
      );
    }

    const inferenceTimeoutMs = Math.max(
      1000,
      Math.min(60000, Number(process.env.CV_WORKER_TIMEOUT_MS || 30000))
    );

    const allTracked: TrackedDetection[] = [];
    let totalDetectorMs = 0;
    let detectedModelVersion = DEFAULT_RTDETR_MODEL;
    let completedCount = 0;

    for (let i = 0; i < extractedFrames.length; i++) {
      const frame = extractedFrames[i];
      const detResult = await detectFrameViaLocalWorker(frame.fullPath, {
        lowConfidenceThreshold: 0.15,
        timeoutMs: inferenceTimeoutMs,
      });
      totalDetectorMs += detResult.inferenceLatencyMs;
      detectedModelVersion = detResult.modelVersion;

      // Match global camera-motion confidence for this timestamp
      const nearestDense = denseResult.frames.find((f) => Math.abs(f.timestampSec - frame.ts) <= 0.5 / analysisFps + 0.05);
      const camMotionConf = nearestDense?.globalMotion?.confidence ?? denseResult.cameraMotion.avgConfidence;

      const observedTracked = tracker.update(frame.frameIndex, frame.ts, detResult.detections);
      for (const tr of observedTracked) {
        allTracked.push({
          ...tr,
          positionStatus: 'observed',
          isInterpolated: false,
          detectorLatencyMs: detResult.inferenceLatencyMs,
          modelVersion: detResult.modelVersion,
          cameraMotionConfidence: camMotionConf,
        });
      }

      // Generate explicit 'motion_propagated' predictions for intermediate decoded timestamps (visual continuity only)
      const nextDetTs = extractedFrames[i + 1]?.ts;
      if (nextDetTs !== undefined) {
        const intermediateFrames = denseResult.frames.filter(
          (f) => f.timestampSec > frame.ts + 0.05 && f.timestampSec < nextDetTs - 0.05
        );
        for (const mf of intermediateFrames.slice(0, 3)) {
          const prop = tracker.predictBetweenDetectorFrames(mf.frameIndex, mf.timestampSec);
          for (const p of prop) {
            allTracked.push({
              ...p,
              positionStatus: 'motion_propagated',
              isInterpolated: false,
              modelVersion: detResult.modelVersion,
              cameraMotionConfidence: mf.globalMotion?.confidence ?? null,
            });
          }
        }
      }

      completedCount++;
      const progress = 30 + Math.round((completedCount / extractedFrames.length) * 48);
      updateSessionState(sessionId, {
        progress,
        currentStage: `RT-DETR frame ${completedCount}/${extractedFrames.length} (${frame.ts.toFixed(2)}s, ${detResult.inferenceLatencyMs.toFixed(0)}ms)`,
        currentTimestampSec: frame.ts,
        framesProcessed: completedCount,
        modelVersion: detectedModelVersion,
      });
      wsHub.broadcast(sessionId, {
        type: 'progress',
        sessionId,
        status: 'processing',
        progress,
        stage: `RT-DETR frame ${completedCount}/${extractedFrames.length} (${detResult.detections.length} objs)`,
        currentTimestampSec: frame.ts,
        framesProcessed: completedCount,
        framesTotal: extractedFrames.length,
      });
    }

    // Update final coverage telemetry with real detector timings
    const endToEndMs = Math.max(1, Date.now() - pipelineStartMs);
    denseResult.coverage.totalDetectorMs = Math.round(totalDetectorMs);
    denseResult.coverage.avgDetectorLatencyMs =
      completedCount > 0 ? Number((totalDetectorMs / completedCount).toFixed(1)) : null;
    denseResult.coverage.detectorFps =
      totalDetectorMs > 0 ? Number(((completedCount / totalDetectorMs) * 1000).toFixed(2)) : null;
    denseResult.coverage.endToEndFps = Number(
      ((denseResult.coverage.decodedFrames / endToEndMs) * 1000).toFixed(2)
    );

    // Step 4: Generic frame luminance quality check
    const frameQuality = await analyzeSessionFrameQuality(extractedFrames);
    const dimmedTimestamps = extractedFrames
      .filter((f) => Boolean(frameQuality.byFilename.get(f.filename)?.isDimmedOverlay))
      .map((f) => f.ts);

    // Step 5: Analytics strictly on observed detections for speed/blind-zone/risk integrity
    updateSessionState(sessionId, {
      progress: 84,
      currentStage: 'Computing speed, crossings, blind zones & risk candidates',
      processingCoverage: denseResult.coverage,
      cameraMotion: denseResult.cameraMotion,
    });

    const speedResult = computeSpeeds(
      allTracked,
      config.calibration,
      config.speedLimitKmh,
      video.width,
      video.height,
      { isMovingCamera: isMovingCamera || denseResult.cameraMotion.isLikelyMoving }
    );

    const observedOnly = speedResult.detectionsWithSpeed.filter(
      (d) => d.positionStatus === 'observed' && !d.isInterpolated
    );
    const crossingEvents = detectLineCrossings(observedOnly, config.crossingLine);
    const zoneEvents = detectBlindZoneOccupancy(
      observedOnly,
      config.cameraMode,
      config.cameraView,
      config.blindZones
    );

    // NOTE: Pretrained COCO RT-DETR emits no crash/fall cue label; risk engine operates strictly on tracked motion & geometry.
    const riskCandidates = evaluateRiskEvents({
      detections: observedOnly,
      speedEvents: speedResult.speedEvents,
      crossingEvents,
      zoneEvents,
      visualIncidentCues: [],
      isCalibrated: speedResult.isCalibrated,
      speedLimitKmh: config.speedLimitKmh,
      frameWidth: video.width,
      frameHeight: video.height,
      dimmedTimestamps,
      isMovingCamera: isMovingCamera || denseResult.cameraMotion.isLikelyMoving,
    });

    const findEvidenceFrame = (ts: number): string | null => {
      if (!extractedFrames.length) return null;
      let best = extractedFrames[0];
      let minDiff = Math.abs(best.ts - ts);
      for (const f of extractedFrames) {
        const diff = Math.abs(f.ts - ts);
        if (diff < minDiff) {
          minDiff = diff;
          best = f;
        }
      }
      return best.filename;
    };

    const nowIso = new Date().toISOString();
    const insertDet = db.prepare(
      `INSERT INTO detections
       (session_id, frame_index, timestamp_sec, track_id, object_class, confidence, ymin, xmin, ymax, xmax, center_x, center_y, speed_kmh, pixel_speed_px_per_sec, source_label, is_interpolated, speed_rejected_reason, position_status, association_confidence, detector_latency_ms, model_version, camera_motion_confidence)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );

    for (const d of speedResult.detectionsWithSpeed) {
      const posStatus = d.positionStatus || (d.isInterpolated ? 'interpolated' : 'observed');
      insertDet.run(
        sessionId,
        d.frameIndex,
        d.timestampSec,
        d.trackId,
        d.objectClass,
        d.confidence,
        d.bbox.ymin,
        d.bbox.xmin,
        d.bbox.ymax,
        d.bbox.xmax,
        d.centerX,
        d.centerY,
        d.speedKmh,
        d.pixelSpeedPxPerSec,
        d.sourceLabel || null,
        posStatus === 'interpolated' ? 1 : 0,
        d.speedRejectedReason || null,
        posStatus,
        d.associationConfidence ?? null,
        d.detectorLatencyMs ?? null,
        d.modelVersion ?? detectedModelVersion,
        d.cameraMotionConfidence ?? null
      );
    }

    // Aggregate tracks with continuity, association confidence & propagation diagnostics
    const speedDiagByTrack = new Map(speedResult.quality.perTrack.map((p) => [p.trackId, p]));
    const trackMap = new Map<number, typeof speedResult.detectionsWithSpeed>();
    for (const d of speedResult.detectionsWithSpeed) {
      const arr = trackMap.get(d.trackId) || [];
      arr.push(d);
      trackMap.set(d.trackId, arr);
    }

    const insertTrack = db.prepare(
      `INSERT INTO tracks
       (session_id, track_id, object_class, first_timestamp_sec, last_timestamp_sec, frame_count, avg_confidence, max_speed_kmh, avg_pixel_speed, points_json, accepted_speed_samples, rejected_speed_samples, stationary_samples, speed_rejection_counts_json, last_speed_rejection_reason, continuity_score, uncertain_associations, avg_association_confidence, propagated_count)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );

    for (const [trackId, list] of trackMap.entries()) {
      list.sort((a, b) => a.timestampSec - b.timestampSec);
      const observed = list.filter((x) => (x.positionStatus || 'observed') === 'observed' && !x.isInterpolated);
      const propagatedCount = list.filter((x) => x.positionStatus === 'motion_propagated').length;
      const avgConf = observed.length
        ? observed.reduce((acc, x) => acc + x.confidence, 0) / observed.length
        : 0;
      const assocVals = observed
        .map((x) => x.associationConfidence)
        .filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
      const avgAssoc = assocVals.length
        ? Number((assocVals.reduce((a, b) => a + b, 0) / assocVals.length).toFixed(3))
        : null;
      const validSpeeds = observed
        .map((x) => x.speedKmh)
        .filter((v): v is number => v !== null && v > 0);
      const maxSpd = validSpeeds.length ? Math.max(...validSpeeds) : null;
      const validPx = observed
        .map((x) => x.pixelSpeedPxPerSec)
        .filter((v): v is number => v !== null && v > 0);
      const avgPx = validPx.length ? validPx.reduce((a, b) => a + b, 0) / validPx.length : null;
      const pts = list.map((x) => ({
        x: x.centerX,
        y: x.centerY,
        t: x.timestampSec,
        positionStatus: x.positionStatus || (x.isInterpolated ? 'interpolated' : 'observed'),
      }));
      const diag = speedDiagByTrack.get(trackId);
      const continuityScore = computeTrackContinuityScore(observed);
      const uncertainCount = observed.filter((x) => Boolean(x.uncertainAssociation)).length;

      insertTrack.run(
        sessionId,
        trackId,
        list[0].objectClass,
        list[0].timestampSec,
        list[list.length - 1].timestampSec,
        observed.length,
        Number(avgConf.toFixed(3)),
        maxSpd !== null ? Number(maxSpd.toFixed(1)) : null,
        avgPx !== null ? Number(avgPx.toFixed(1)) : null,
        JSON.stringify(pts),
        diag?.acceptedSamples ?? 0,
        diag?.rejectedSamples ?? 0,
        diag?.stationarySamples ?? 0,
        JSON.stringify(diag?.rejectionCounts ?? {}),
        diag?.lastRejectionReason ?? null,
        continuityScore,
        uncertainCount,
        avgAssoc,
        propagatedCount
      );
    }

    const insertSpeedEvt = db.prepare(
      `INSERT INTO speed_events
       (id, session_id, track_id, timestamp_sec, speed_kmh, pixel_speed_px_per_sec, speed_limit_kmh, is_overspeed, evidence_path, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    for (const se of speedResult.speedEvents) {
      insertSpeedEvt.run(
        `spd_${crypto.randomBytes(5).toString('hex')}`,
        sessionId,
        se.trackId,
        se.timestampSec,
        se.speedKmh,
        se.pixelSpeedPxPerSec,
        se.speedLimitKmh,
        se.isOverspeed ? 1 : 0,
        findEvidenceFrame(se.timestampSec),
        nowIso
      );
    }

    const insertZoneEvt = db.prepare(
      `INSERT INTO zone_events
       (id, session_id, zone_type, zone_label, track_id, object_class, timestamp_sec, evidence_path, created_at)
       VALUES (?, ?, 'blind_zone', ?, ?, ?, ?, ?, ?)`
    );
    for (const ze of zoneEvents) {
      insertZoneEvt.run(
        `zon_${crypto.randomBytes(5).toString('hex')}`,
        sessionId,
        ze.zoneLabel,
        ze.trackId,
        ze.objectClass,
        ze.timestampSec,
        findEvidenceFrame(ze.timestampSec),
        nowIso
      );
    }

    const insertRiskEvt = db.prepare(
      `INSERT INTO risk_events
       (id, session_id, category, severity, timestamp_sec, title, reason, involved_track_ids_json, measurements_json, rule_status, confidence, evidence_path, review_status, review_note, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', NULL, ?)`
    );
    const insertIncident = db.prepare(
      `INSERT INTO incidents
       (id, session_id, event_id, timestamp_sec, severity, title, reason, involved_track_ids_json, evidence_path, review_status, review_note, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', NULL, ?, ?)`
    );

    for (const rc of riskCandidates) {
      const eventId = `evt_${crypto.randomBytes(6).toString('hex')}`;
      const evidencePath = findEvidenceFrame(rc.timestampSec);
      insertRiskEvt.run(
        eventId,
        sessionId,
        rc.category,
        rc.severity,
        rc.timestampSec,
        rc.title,
        rc.reason,
        JSON.stringify(rc.involvedTrackIds),
        JSON.stringify(rc.measurements),
        rc.ruleStatus,
        rc.confidence,
        evidencePath,
        nowIso
      );
      if (rc.promoteToIncident) {
        insertIncident.run(
          `inc_${crypto.randomBytes(6).toString('hex')}`,
          sessionId,
          eventId,
          rc.timestampSec,
          rc.severity,
          rc.title,
          rc.reason,
          JSON.stringify(rc.involvedTrackIds),
          evidencePath,
          nowIso,
          nowIso
        );
      }
      const row = db.prepare('SELECT * FROM risk_events WHERE id = ?').get(eventId) as Record<string, unknown>;
      wsHub.broadcast(sessionId, {
        type: 'event',
        sessionId,
        event: mapEventRow(row),
      });
    }

    const speedQuality = {
      acceptedSamples: speedResult.quality.acceptedSamples,
      rejectedSamples: speedResult.quality.rejectedSamples,
      stationarySamples: speedResult.quality.stationarySamples,
      rejectionCounts: speedResult.quality.rejectionCounts,
      calibrationMode: speedResult.calibrationMode,
      calibrationValid: speedResult.isCalibrated,
      calibrationReason: speedResult.calibrationReason,
      isMovingCamera: isMovingCamera || denseResult.cameraMotion.isLikelyMoving,
      confidence: !speedResult.isCalibrated
        ? 'unavailable'
        : speedResult.calibrationMode === 'homography_4pt' && speedResult.quality.acceptedSamples >= 3
        ? 'high'
        : speedResult.quality.acceptedSamples > 0
        ? 'medium'
        : 'low',
    };

    updateSessionState(sessionId, {
      status: 'completed',
      progress: 100,
      currentStage: 'Local CV analysis completed',
      currentTimestampSec: video.durationSec,
      completedAt: new Date().toISOString(),
      isCalibrated: speedResult.isCalibrated,
      engineType: 'local_cv',
      modelVersion: detectedModelVersion,
      trackerType: 'bytetrack',
      speedQuality,
      processingCoverage: denseResult.coverage,
      cameraMotion: denseResult.cameraMotion,
    });

    try {
      db.exec('PRAGMA wal_checkpoint(PASSIVE);');
    } catch {
      // ignore non-critical checkpoint failure
    }

    const metrics = computeSessionMetrics(sessionId);
    wsHub.broadcast(sessionId, {
      type: 'completed',
      sessionId,
      status: 'completed',
      progress: 100,
      stage: 'Local CV analysis completed',
      metrics,
    });
  } catch (err: unknown) {
    const message =
      err instanceof LocalCvError
        ? `[${err.category}] ${err.message}`
        : err instanceof Error
        ? err.message
        : 'Unexpected local CV processing error.';
    updateSessionState(sessionId, {
      status: 'failed',
      currentStage: 'Local CV processing failed',
      errorMessage: message,
    });
    wsHub.broadcast(sessionId, {
      type: 'error',
      sessionId,
      status: 'failed',
      stage: 'Local CV processing failed',
      error: message,
    });
  }
}

export function cleanupVideoFrames(sessionId: string): void {
  try {
    const files = fs.readdirSync(PATHS.frames);
    for (const f of files) {
      if (f.startsWith(`${sessionId}_`)) {
        fs.unlinkSync(resolveSafeNestedPath(PATHS.frames, f));
      }
    }
  } catch {
    // ignore cleanup errors
  }
}
