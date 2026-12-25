import { getDb, mapConfigRow, mapDetectionRow, mapSessionRow } from '../database/db.ts';
import { computeSpeeds, validateCalibration } from '../analytics/speed.ts';
import { computeBlindZoneOccupants } from '../analytics/zones.ts';
import type {
  ObjectClass,
  RiskSeverity,
  SessionMetrics,
  SpeedQualityDiagnostics,
  VehicleSpeedSummary,
} from '../../src/types/api.ts';

const CLASSES: ObjectClass[] = ['car', 'motorcycle', 'bus', 'truck', 'bicycle', 'person'];

function formatMmSs(sec: number): string {
  const clamped = Math.max(0, Math.floor(sec));
  const m = Math.floor(clamped / 60);
  const s = clamped % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

/**
 * Computes real session metrics strictly from persisted SQLite rows.
 * Never conflates total frame detections with unique tracked objects.
 */
export function computeSessionMetrics(sessionId: string): SessionMetrics {
  const db = getDb();
  const sessionRow = db
    .prepare('SELECT * FROM analysis_sessions WHERE id = ?')
    .get(sessionId) as Record<string, unknown> | undefined;

  if (!sessionRow) {
    throw new Error('Analysis session not found.');
  }

  const session = mapSessionRow(sessionRow);
  const configRow = db
    .prepare('SELECT * FROM camera_configs WHERE id = ?')
    .get(session.configId) as Record<string, unknown> | undefined;
  const config = configRow ? mapConfigRow(configRow) : null;
  const videoRow = db
    .prepare('SELECT width, height FROM video_files WHERE id = ?')
    .get(session.videoId) as { width?: number; height?: number } | undefined;
  const speedLimitKmh = config ? config.speedLimitKmh : 60;
  const isMovingCamera = config?.cameraMode === 'in_vehicle';
  const frameW = Number(videoRow?.width || 960);
  const frameH = Number(videoRow?.height || 540);
  const rawCalValidation = config
    ? validateCalibration(config.calibration, frameW, frameH)
    : { valid: false, mode: 'uncalibrated' as const, reason: 'CALIBRATION REQUIRED — physical speed (km/h) is disabled.' };
  const calValidation = isMovingCamera
    ? {
        valid: false,
        mode: 'uncalibrated' as const,
        reason:
          'MOVING CAMERA — stationary road-plane calibration and physical speed (km/h) are disabled in In-Vehicle mode.',
      }
    : rawCalValidation;
  const calibrationMode = calValidation.mode;
  const effectiveCalibrated = session.isCalibrated && calValidation.valid && !isMovingCamera;

  const categoryCounts: SessionMetrics['categoryCounts'] = {
    car: { uniqueTracks: 0, frameDetections: 0 },
    motorcycle: { uniqueTracks: 0, frameDetections: 0 },
    bus: { uniqueTracks: 0, frameDetections: 0 },
    truck: { uniqueTracks: 0, frameDetections: 0 },
    bicycle: { uniqueTracks: 0, frameDetections: 0 },
    person: { uniqueTracks: 0, frameDetections: 0 },
  };

  const trackClassRows = db
    .prepare('SELECT object_class, COUNT(*) as cnt FROM tracks WHERE session_id = ? GROUP BY object_class')
    .all(sessionId) as Array<{ object_class: string; cnt: number }>;

  let uniqueTrackedObjects = 0;
  for (const r of trackClassRows) {
    const cls = r.object_class as ObjectClass;
    if (CLASSES.includes(cls)) {
      categoryCounts[cls].uniqueTracks = Number(r.cnt);
    }
    uniqueTrackedObjects += Number(r.cnt);
  }

  const detStatsRow = db
    .prepare(
      'SELECT COUNT(*) as total, AVG(confidence) as avg_conf, AVG(speed_kmh) as avg_spd, MAX(speed_kmh) as max_spd, AVG(pixel_speed_px_per_sec) as avg_px FROM detections WHERE session_id = ?'
    )
    .get(sessionId) as {
    total: number;
    avg_conf: number | null;
    avg_spd: number | null;
    max_spd: number | null;
    avg_px: number | null;
  };

  const detClassRows = db
    .prepare('SELECT object_class, COUNT(*) as cnt FROM detections WHERE session_id = ? GROUP BY object_class')
    .all(sessionId) as Array<{ object_class: string; cnt: number }>;

  for (const r of detClassRows) {
    const cls = r.object_class as ObjectClass;
    if (CLASSES.includes(cls)) {
      categoryCounts[cls].frameDetections = Number(r.cnt);
    }
  }

  // Event counts
  const eventCounts = db
    .prepare(
      'SELECT category, severity, COUNT(*) as cnt FROM risk_events WHERE session_id = ? GROUP BY category, severity'
    )
    .all(sessionId) as Array<{ category: string; severity: string; cnt: number }>;

  let overspeedCount = 0;
  let crossingCount = 0;
  let pedestrianCrossingCount = 0;
  let blindZoneCount = 0;
  let riskEventCount = 0;
  let hasHigh = false;
  let hasMedium = false;
  let hasLow = false;

  for (const ec of eventCounts) {
    const n = Number(ec.cnt);
    if (ec.category === 'overspeed') overspeedCount += n;
    if (ec.category === 'zone_crossing') crossingCount += n;
    if (ec.category === 'pedestrian_crossing') {
      crossingCount += n;
      pedestrianCrossingCount += n;
    }
    if (ec.category === 'blind_zone') blindZoneCount += n;
    if (ec.category === 'near_miss' || ec.category === 'incident_candidate' || ec.category === 'overspeed' || ec.category === 'blind_zone') {
      riskEventCount += n;
    }
    if (ec.severity === 'high' && n > 0) hasHigh = true;
    if (ec.severity === 'medium' && n > 0) hasMedium = true;
    if (ec.severity === 'low' && n > 0) hasLow = true;
  }

  const incidentCountRow = db
    .prepare('SELECT COUNT(*) as cnt FROM incidents WHERE session_id = ?')
    .get(sessionId) as { cnt: number };

  // Speed series grouped by sampled frame timestamp
  const seriesRows = db
    .prepare(
      `SELECT timestamp_sec,
              COUNT(CASE WHEN COALESCE(is_interpolated, 0) = 0 THEN 1 END) as active_objects,
              AVG(CASE WHEN COALESCE(is_interpolated, 0) = 0 AND speed_kmh > 0 THEN speed_kmh END) as avg_spd,
              MAX(CASE WHEN COALESCE(is_interpolated, 0) = 0 AND speed_kmh > 0 THEN speed_kmh END) as max_spd,
              AVG(CASE WHEN COALESCE(is_interpolated, 0) = 0 AND pixel_speed_px_per_sec > 0 THEN pixel_speed_px_per_sec END) as avg_px
       FROM detections
       WHERE session_id = ?
       GROUP BY frame_index, timestamp_sec
       ORDER BY timestamp_sec ASC`
    )
    .all(sessionId) as Array<{
    timestamp_sec: number;
    active_objects: number;
    avg_spd: number | null;
    max_spd: number | null;
    avg_px: number | null;
  }>;

  const speedSeries = seriesRows.map((row) => ({
    timestampSec: Number(Number(row.timestamp_sec).toFixed(2)),
    label: formatMmSs(Number(row.timestamp_sec)),
    avgSpeedKmh: effectiveCalibrated && row.avg_spd !== null ? Number(Number(row.avg_spd).toFixed(1)) : null,
    maxSpeedKmh: effectiveCalibrated && row.max_spd !== null ? Number(Number(row.max_spd).toFixed(1)) : null,
    avgPixelSpeed: row.avg_px !== null ? Number(Number(row.avg_px).toFixed(1)) : null,
    speedLimitKmh,
    activeObjects: Number(row.active_objects),
  }));

  // Per-vehicle speed summary from actual observed tracked detections
  const allDetRows = db
    .prepare('SELECT * FROM detections WHERE session_id = ? ORDER BY timestamp_sec ASC')
    .all(sessionId) as Array<Record<string, unknown>>;
  const allDets = allDetRows.map(mapDetectionRow);
  const observedDets = allDets.filter(
    (d) => !d.isInterpolated && d.positionStatus !== 'motion_propagated' && d.positionStatus !== 'interpolated'
  );
  const propagatedDetections = allDets.filter((d) => d.positionStatus === 'motion_propagated').length;
  const interpolatedDetections = allDets.filter(
    (d) => d.isInterpolated || d.positionStatus === 'interpolated'
  ).length;
  const stationarySamplesGlobal = observedDets.filter(
    (d) => d.pixelSpeedPxPerSec === 0 || d.speedRejectedReason === 'stationary_below_threshold'
  ).length;

  const byTrack = new Map<number, typeof observedDets>();
  for (const d of observedDets) {
    const arr = byTrack.get(d.trackId) || [];
    arr.push(d);
    byTrack.set(d.trackId, arr);
  }

  const vehicleSpeedHistory: VehicleSpeedSummary[] = [];
  for (const [trackId, list] of byTrack.entries()) {
    const movingKmh = list.map((x) => x.speedKmh).filter((v): v is number => v !== null && v > 0);
    const movingPx = list.map((x) => x.pixelSpeedPxPerSec).filter((v): v is number => v !== null && v > 0);
    const stationaryCount = list.filter(
      (x) => x.pixelSpeedPxPerSec === 0 || x.speedRejectedReason === 'stationary_below_threshold'
    ).length;
    if (!movingPx.length && !movingKmh.length && stationaryCount === 0) continue;

    const dur = Math.max(0, list[list.length - 1].timestampSec - list[0].timestampSec);
    const sampleCount = effectiveCalibrated ? movingKmh.length : movingPx.length;
    const measurementConfidence: VehicleSpeedSummary['measurementConfidence'] =
      calibrationMode === 'homography_4pt' && sampleCount >= 3 && dur >= 1.5
        ? 'high'
        : calibrationMode !== 'uncalibrated' && sampleCount >= 2 && dur >= 0.8
        ? 'medium'
        : 'low';

    vehicleSpeedHistory.push({
      trackId,
      objectClass: list[0].objectClass,
      currentSpeedKmh: effectiveCalibrated && movingKmh.length ? movingKmh[movingKmh.length - 1] : null,
      avgSpeedKmh:
        effectiveCalibrated && movingKmh.length
          ? Number((movingKmh.reduce((a, b) => a + b, 0) / movingKmh.length).toFixed(1))
          : null,
      maxSpeedKmh: effectiveCalibrated && movingKmh.length ? Math.max(...movingKmh) : null,
      avgPixelSpeed: movingPx.length
        ? Number((movingPx.reduce((a, b) => a + b, 0) / movingPx.length).toFixed(1))
        : null,
      sampleCount,
      stationarySamples: stationaryCount,
      durationSec: Number(dur.toFixed(1)),
      measurementConfidence,
    });
  }
  vehicleSpeedHistory.sort((a, b) =>
    effectiveCalibrated
      ? (b.maxSpeedKmh ?? 0) - (a.maxSpeedKmh ?? 0)
      : (b.avgPixelSpeed ?? 0) - (a.avgPixelSpeed ?? 0)
  );

  // Moving-only global averages (exclude 0 px/s stationary jitter samples)
  const movingGlobalKmh = observedDets
    .map((x) => x.speedKmh)
    .filter((v): v is number => v !== null && v > 0);
  const movingGlobalPx = observedDets
    .map((x) => x.pixelSpeedPxPerSec)
    .filter((v): v is number => v !== null && v > 0);

  // Latest frame average speed
  const latestWithSpeed = [...speedSeries].reverse().find((s) =>
    effectiveCalibrated ? s.avgSpeedKmh !== null : s.avgPixelSpeed !== null
  );
  const currentSpeedKmh = effectiveCalibrated ? (latestWithSpeed?.avgSpeedKmh ?? null) : null;

  const measurementConfidence: SessionMetrics['measurementConfidence'] = !effectiveCalibrated
    ? 'unavailable'
    : calibrationMode === 'homography_4pt' && vehicleSpeedHistory.some((v) => v.measurementConfidence === 'high')
    ? 'high'
    : calibrationMode !== 'uncalibrated' && vehicleSpeedHistory.length > 0
    ? 'medium'
    : 'low';

  // Use persisted speedQuality if present; otherwise compute read-only diagnostics without mutating legacy rows
  let speedQuality: SpeedQualityDiagnostics;
  if (session.speedQuality && typeof session.speedQuality.acceptedSamples === 'number') {
    speedQuality = session.speedQuality;
  } else {
    const recomputed = config
      ? computeSpeeds(
          observedDets.map((d) => ({
            frameIndex: d.frameIndex,
            timestampSec: d.timestampSec,
            trackId: d.trackId,
            objectClass: d.objectClass,
            confidence: d.confidence,
            bbox: d.bbox,
            centerX: d.centerX,
            centerY: d.centerY,
            sourceLabel: d.sourceLabel,
            isInterpolated: false,
          })),
          config.calibration,
          speedLimitKmh,
          frameW,
          frameH,
          { isMovingCamera }
        )
      : null;
    speedQuality = {
      acceptedSamples: recomputed?.quality.acceptedSamples ?? movingGlobalPx.length,
      rejectedSamples: recomputed?.quality.rejectedSamples ?? 0,
      stationarySamples: recomputed?.quality.stationarySamples ?? stationarySamplesGlobal,
      rejectionCounts: recomputed?.quality.rejectionCounts ?? {},
      calibrationMode,
      calibrationValid: effectiveCalibrated,
      calibrationReason: calValidation.reason,
      isMovingCamera,
      confidence: measurementConfidence,
    };
  }

  // Rich blind-zone occupants with enter/exit & dwell duration (observed detections only)
  const blindZoneOccupants = config
    ? computeBlindZoneOccupants(observedDets, config.cameraMode, config.cameraView, config.blindZones)
    : [];

  const zoneRows = db
    .prepare('SELECT DISTINCT zone_label FROM zone_events WHERE session_id = ?')
    .all(sessionId) as Array<{ zone_label: string }>;

  const activeBlindZones = zoneRows
    .map((r) => r.zone_label)
    .filter((z): z is 'left' | 'right' | 'rear' => z === 'left' || z === 'right' || z === 'rear');

  const overallRiskLevel: RiskSeverity | 'none' = hasHigh
    ? 'high'
    : hasMedium
    ? 'medium'
    : hasLow
    ? 'low'
    : 'none';

  return {
    sessionId,
    status: session.status,
    engineType: session.engineType,
    modelVersion: session.modelVersion,
    trackerType: session.trackerType,
    isCalibrated: effectiveCalibrated,
    calibrationMode,
    measurementConfidence,
    speedLimitKmh,
    uniqueTrackedObjects,
    totalFrameDetections: Number(detStatsRow.total || 0),
    observedDetections: observedDets.length,
    propagatedDetections,
    interpolatedDetections,
    stationarySamples: speedQuality.stationarySamples,
    avgConfidence: detStatsRow.avg_conf !== null ? Number(Number(detStatsRow.avg_conf).toFixed(3)) : null,
    currentSpeedKmh,
    avgSpeedKmh:
      effectiveCalibrated && movingGlobalKmh.length
        ? Number((movingGlobalKmh.reduce((a, b) => a + b, 0) / movingGlobalKmh.length).toFixed(1))
        : null,
    maxSpeedKmh: effectiveCalibrated && movingGlobalKmh.length ? Math.max(...movingGlobalKmh) : null,
    avgPixelSpeed: movingGlobalPx.length
      ? Number((movingGlobalPx.reduce((a, b) => a + b, 0) / movingGlobalPx.length).toFixed(1))
      : null,
    speedQuality,
    vehicleSpeedHistory: vehicleSpeedHistory.slice(0, 12),
    overspeedCount,
    crossingCount,
    pedestrianCrossingCount,
    blindZoneCount,
    blindZoneOccupants: blindZoneOccupants.slice(0, 10),
    riskEventCount,
    incidentCandidateCount: Number(incidentCountRow.cnt || 0),
    overallRiskLevel,
    categoryCounts,
    speedSeries,
    activeBlindZones,
    sampleFrameTimestamps: seriesRows.map((r) => Number(Number(r.timestamp_sec).toFixed(2))),
    calibrationStatusReason: calValidation.reason,
    processingCoverage: session.processingCoverage || null,
    cameraMotion: session.cameraMotion || null,
  };
}
