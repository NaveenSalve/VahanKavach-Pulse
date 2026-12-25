import crypto from 'node:crypto';
import fs from 'node:fs';
import { MAX_SAMPLE_FRAMES, PATHS, resolveConfinedPath, resolveSafeNestedPath } from '../config.ts';
import { getDb, mapConfigRow, mapEventRow, mapVideoRow } from '../database/db.ts';
import { extractFrameJpeg } from '../vision/media.ts';
import { detectObjectsInFrame } from '../vision/detector.ts';
import { MultiObjectTracker, type TrackedDetection } from '../vision/tracker.ts';
import { computeSpeeds, validateCalibration } from '../analytics/speed.ts';
import { detectLineCrossings } from '../analytics/trajectory.ts';
import { detectBlindZoneOccupancy, isBlindZoneSupported } from '../analytics/zones.ts';
import { evaluateRiskEvents, type VisualIncidentCueInput } from '../analytics/riskEngine.ts';
import { computeSessionMetrics } from './metrics.ts';
import { wsHub } from './wsHub.ts';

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
  if (fields.completedAt !== undefined) {
    updates.push('completed_at = ?');
    values.push(fields.completedAt);
  }

  values.push(sessionId);
  db.prepare(`UPDATE analysis_sessions SET ${updates.join(', ')} WHERE id = ?`).run(...values);
}

/**
 * Computes evenly spaced timestamps across a video clip for responsive frame analysis.
 */
function buildSampleTimestamps(durationSec: number, sampleFrames: number): number[] {
  const count = Math.max(3, Math.min(MAX_SAMPLE_FRAMES, Math.round(sampleFrames || 8)));
  if (durationSec <= 1.2) {
    return [Number((durationSec * 0.25).toFixed(2)), Number((durationSec * 0.75).toFixed(2))];
  }
  const margin = Math.min(0.4, durationSec * 0.05);
  const start = margin;
  const end = Math.max(start + 0.2, durationSec - margin);
  const step = count > 1 ? (end - start) / (count - 1) : 0;
  const out: number[] = [];
  for (let i = 0; i < count; i++) {
    out.push(Number((start + step * i).toFixed(2)));
  }
  return out;
}

/**
 * Executes the real end-to-end video analysis pipeline asynchronously in the background.
 * Never fabricates detections or falls back to fake data on error.
 */
export async function runAnalysisPipeline(sessionId: string): Promise<void> {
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

  const limitations: string[] = [
    'Analysis runs on prerecorded video uploads, not a live CCTV stream.',
    `Sampled frame inference (${Math.max(3, Math.min(MAX_SAMPLE_FRAMES, config.sampleFrames || 8))} frames across ${video.durationSec}s) may miss brief sub-second events between samples.`,
    'Bounding-box overlap is never treated as a confirmed collision; operator review is required.',
    'Time-to-Collision (TTC) is unavailable without validated 3D camera geometry and depth.',
  ];

  const calValidation = validateCalibration(config.calibration, video.width, video.height);
  const validCal = calValidation.valid;
  if (!validCal) {
    limitations.push(
      `CALIBRATION REQUIRED: ${calValidation.reason} Only relative pixel displacement (px/s) is reported.`
    );
  } else {
    limitations.push(
      `${calValidation.reason} Assumes flat road plane and stationary camera angle; perspective foreshortening limits accuracy.`
    );
  }

  if (!isBlindZoneSupported(config.cameraMode, config.cameraView)) {
    limitations.push(
      'Blind-zone monitoring is disabled because it requires In-Vehicle mode with a side_left, side_right, or rear camera view and configured zone polygons.'
    );
  }

  try {
    updateSessionState(sessionId, {
      status: 'processing',
      progress: 5,
      currentStage: 'Sampling frames with FFmpeg',
      isCalibrated: validCal,
      limitations,
      errorMessage: null,
    });
    wsHub.broadcast(sessionId, {
      type: 'status',
      sessionId,
      status: 'processing',
      progress: 5,
      stage: 'Sampling frames with FFmpeg',
    });

    const timestamps = buildSampleTimestamps(video.durationSec, config.sampleFrames);
    updateSessionState(sessionId, { framesTotal: timestamps.length });

    const extractedFrames: Array<{ frameIndex: number; ts: number; filename: string; fullPath: string }> = [];
    for (let i = 0; i < timestamps.length; i++) {
      const ts = timestamps[i];
      const fname = `${sessionId}_f${String(extractedFrames.length).padStart(2, '0')}.jpg`;
      try {
        await extractFrameJpeg(videoPath, ts, fname, 960);
        extractedFrames.push({
          frameIndex: extractedFrames.length,
          ts,
          filename: fname,
          fullPath: resolveSafeNestedPath(PATHS.frames, fname),
        });
      } catch {
        // Container duration can slightly exceed video stream EOF; skip trailing out-of-range sample
      }
    }
    if (extractedFrames.length < 2) {
      throw new Error('Could not extract enough readable video frames from this file.');
    }
    updateSessionState(sessionId, { framesTotal: extractedFrames.length });

    const referenceFramePath = extractedFrames[Math.floor(extractedFrames.length / 2)]?.filename || extractedFrames[0]?.filename || null;
    updateSessionState(sessionId, {
      progress: 18,
      currentStage: 'Running object detection & tracking',
      referenceFramePath,
    });

    const tracker = new MultiObjectTracker();
    const allTracked: TrackedDetection[] = [];
    const perFrameResults = new Array<Awaited<ReturnType<typeof detectObjectsInFrame>>>(
      extractedFrames.length
    );

    // Run independent frame detections with bounded concurrency (2) to stay polite to rate limits
    const concurrency = Math.min(2, extractedFrames.length);
    let nextIdx = 0;
    let completedCount = 0;

    const worker = async () => {
      while (nextIdx < extractedFrames.length) {
        const currentIdx = nextIdx++;
        const frame = extractedFrames[currentIdx];
        const analysisResult = await detectObjectsInFrame(
          frame.fullPath,
          config.cameraMode,
          config.cameraView
        );
        perFrameResults[currentIdx] = analysisResult;
        completedCount++;

        const progress = 18 + Math.round((completedCount / extractedFrames.length) * 58);
        updateSessionState(sessionId, {
          progress,
          currentStage: `Detected frame ${completedCount} / ${extractedFrames.length} (${frame.ts.toFixed(1)}s)`,
          currentTimestampSec: frame.ts,
          framesProcessed: completedCount,
        });

        wsHub.broadcast(sessionId, {
          type: 'progress',
          sessionId,
          status: 'processing',
          progress,
          stage: `Detected frame ${completedCount} / ${extractedFrames.length} at ${frame.ts.toFixed(1)}s (${analysisResult.detections.length} objects)`,
          currentTimestampSec: frame.ts,
          framesProcessed: completedCount,
          framesTotal: extractedFrames.length,
        });
      }
    };

    await Promise.all(Array.from({ length: concurrency }, () => worker()));

    // Associate tracking IDs strictly in chronological frame order & collect real visual incident cues
    const visualIncidentCues: VisualIncidentCueInput[] = [];
    for (let i = 0; i < extractedFrames.length; i++) {
      const frame = extractedFrames[i];
      const result = perFrameResults[i];
      const tracked = tracker.update(frame.frameIndex, frame.ts, result?.detections || []);
      allTracked.push(...tracked);
      if (result?.incidentCue && result.incidentCue.detected && result.incidentCue.cueType !== 'none') {
        visualIncidentCues.push({
          timestampSec: frame.ts,
          cueType: result.incidentCue.cueType,
          severity: result.incidentCue.severity,
          confidence: result.incidentCue.confidence,
          summary: result.incidentCue.summary,
        });
      }
    }

    // Analytics stage
    updateSessionState(sessionId, {
      progress: 82,
      currentStage: 'Computing speed, crossings, blind zones & risk candidates',
    });
    wsHub.broadcast(sessionId, {
      type: 'progress',
      sessionId,
      status: 'processing',
      progress: 82,
      stage: 'Computing speed, crossings, blind zones & risk candidates',
    });

    const speedResult = computeSpeeds(
      allTracked,
      config.calibration,
      config.speedLimitKmh,
      video.width,
      video.height
    );

    const crossingEvents = detectLineCrossings(speedResult.detectionsWithSpeed, config.crossingLine);
    const zoneEvents = detectBlindZoneOccupancy(
      speedResult.detectionsWithSpeed,
      config.cameraMode,
      config.cameraView,
      config.blindZones
    );

    const riskCandidates = evaluateRiskEvents({
      detections: speedResult.detectionsWithSpeed,
      speedEvents: speedResult.speedEvents,
      crossingEvents,
      zoneEvents,
      visualIncidentCues,
      isCalibrated: speedResult.isCalibrated,
      speedLimitKmh: config.speedLimitKmh,
    });

    // Helper: pick closest extracted frame filename for event evidence thumbnail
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

    // Persist tracks, detections, speed_events, zone_events, risk_events, incidents in SQLite
    const nowIso = new Date().toISOString();

    const insertDet = db.prepare(
      `INSERT INTO detections
       (session_id, frame_index, timestamp_sec, track_id, object_class, confidence, ymin, xmin, ymax, xmax, center_x, center_y, speed_kmh, pixel_speed_px_per_sec, source_label)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );

    for (const d of speedResult.detectionsWithSpeed) {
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
        d.sourceLabel || null
      );
    }

    // Aggregate tracks
    const trackMap = new Map<number, typeof speedResult.detectionsWithSpeed>();
    for (const d of speedResult.detectionsWithSpeed) {
      const arr = trackMap.get(d.trackId) || [];
      arr.push(d);
      trackMap.set(d.trackId, arr);
    }

    const insertTrack = db.prepare(
      `INSERT INTO tracks
       (session_id, track_id, object_class, first_timestamp_sec, last_timestamp_sec, frame_count, avg_confidence, max_speed_kmh, avg_pixel_speed, points_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );

    for (const [trackId, list] of trackMap.entries()) {
      list.sort((a, b) => a.timestampSec - b.timestampSec);
      const avgConf = list.reduce((acc, x) => acc + x.confidence, 0) / list.length;
      const validSpeeds = list.map((x) => x.speedKmh).filter((v): v is number => v !== null);
      const maxSpd = validSpeeds.length ? Math.max(...validSpeeds) : null;
      const validPx = list.map((x) => x.pixelSpeedPxPerSec).filter((v): v is number => v !== null);
      const avgPx = validPx.length ? validPx.reduce((a, b) => a + b, 0) / validPx.length : null;
      const pts = list.map((x) => ({ x: x.centerX, y: x.centerY, t: x.timestampSec }));

      insertTrack.run(
        sessionId,
        trackId,
        list[0].objectClass,
        list[0].timestampSec,
        list[list.length - 1].timestampSec,
        list.length,
        Number(avgConf.toFixed(3)),
        maxSpd !== null ? Number(maxSpd.toFixed(1)) : null,
        avgPx !== null ? Number(avgPx.toFixed(1)) : null,
        JSON.stringify(pts)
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
        const incidentId = `inc_${crypto.randomBytes(6).toString('hex')}`;
        insertIncident.run(
          incidentId,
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

    const doneIso = new Date().toISOString();
    updateSessionState(sessionId, {
      status: 'completed',
      progress: 100,
      currentStage: 'Analysis completed',
      currentTimestampSec: video.durationSec,
      completedAt: doneIso,
      isCalibrated: speedResult.isCalibrated,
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
      stage: 'Analysis completed',
      metrics,
    });
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : 'Unexpected video processing error.';
    updateSessionState(sessionId, {
      status: 'failed',
      currentStage: 'Processing failed',
      errorMessage: message,
    });
    wsHub.broadcast(sessionId, {
      type: 'error',
      sessionId,
      status: 'failed',
      stage: 'Processing failed',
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
