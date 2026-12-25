import { getDb, mapConfigRow, mapDetectionRow, mapSessionRow } from '../database/db.ts';
import { validateCalibration } from '../analytics/speed.ts';
import { computeBlindZoneOccupants } from '../analytics/zones.ts';
import type { ObjectClass, RiskSeverity, SessionMetrics, VehicleSpeedSummary } from '../../src/types/api.ts';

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
  const calValidation = config
    ? validateCalibration(config.calibration, Number(videoRow?.width || 960), Number(videoRow?.height || 540))
    : { valid: false, mode: 'uncalibrated' as const, reason: 'CALIBRATION REQUIRED — physical speed (km/h) is disabled.' };
  const calibrationMode = calValidation.mode;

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
      `SELECT timestamp_sec, COUNT(*) as active_objects, AVG(speed_kmh) as avg_spd, MAX(speed_kmh) as max_spd, AVG(pixel_speed_px_per_sec) as avg_px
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
    avgSpeedKmh: session.isCalibrated && row.avg_spd !== null ? Number(Number(row.avg_spd).toFixed(1)) : null,
    maxSpeedKmh: session.isCalibrated && row.max_spd !== null ? Number(Number(row.max_spd).toFixed(1)) : null,
    avgPixelSpeed: row.avg_px !== null ? Number(Number(row.avg_px).toFixed(1)) : null,
    speedLimitKmh,
    activeObjects: Number(row.active_objects),
  }));

  // Per-vehicle speed summary from actual tracked detections
  const allDetRows = db
    .prepare('SELECT * FROM detections WHERE session_id = ? ORDER BY timestamp_sec ASC')
    .all(sessionId) as Array<Record<string, unknown>>;
  const allDets = allDetRows.map(mapDetectionRow);

  const byTrack = new Map<number, typeof allDets>();
  for (const d of allDets) {
    const arr = byTrack.get(d.trackId) || [];
    arr.push(d);
    byTrack.set(d.trackId, arr);
  }

  const vehicleSpeedHistory: VehicleSpeedSummary[] = [];
  for (const [trackId, list] of byTrack.entries()) {
    const validKmh = list.map((x) => x.speedKmh).filter((v): v is number => v !== null);
    const validPx = list.map((x) => x.pixelSpeedPxPerSec).filter((v): v is number => v !== null);
    if (!validPx.length && !validKmh.length) continue;

    const dur = Math.max(0, list[list.length - 1].timestampSec - list[0].timestampSec);
    const sampleCount = session.isCalibrated ? validKmh.length : validPx.length;
    const measurementConfidence: VehicleSpeedSummary['measurementConfidence'] =
      calibrationMode === 'homography_4pt' && sampleCount >= 3 && dur >= 1.5
        ? 'high'
        : calibrationMode !== 'uncalibrated' && sampleCount >= 2 && dur >= 0.8
        ? 'medium'
        : sampleCount >= 2
        ? 'low'
        : 'low';

    vehicleSpeedHistory.push({
      trackId,
      objectClass: list[0].objectClass,
      currentSpeedKmh: session.isCalibrated && validKmh.length ? validKmh[validKmh.length - 1] : null,
      avgSpeedKmh:
        session.isCalibrated && validKmh.length
          ? Number((validKmh.reduce((a, b) => a + b, 0) / validKmh.length).toFixed(1))
          : null,
      maxSpeedKmh: session.isCalibrated && validKmh.length ? Math.max(...validKmh) : null,
      avgPixelSpeed: validPx.length
        ? Number((validPx.reduce((a, b) => a + b, 0) / validPx.length).toFixed(1))
        : null,
      sampleCount,
      durationSec: Number(dur.toFixed(1)),
      measurementConfidence,
    });
  }
  vehicleSpeedHistory.sort((a, b) =>
    session.isCalibrated
      ? (b.maxSpeedKmh ?? 0) - (a.maxSpeedKmh ?? 0)
      : (b.avgPixelSpeed ?? 0) - (a.avgPixelSpeed ?? 0)
  );

  // Latest frame average speed
  const latestWithSpeed = [...speedSeries].reverse().find((s) =>
    session.isCalibrated ? s.avgSpeedKmh !== null : s.avgPixelSpeed !== null
  );
  const currentSpeedKmh = session.isCalibrated ? (latestWithSpeed?.avgSpeedKmh ?? null) : null;

  const measurementConfidence: SessionMetrics['measurementConfidence'] = !session.isCalibrated
    ? 'unavailable'
    : calibrationMode === 'homography_4pt' && vehicleSpeedHistory.some((v) => v.measurementConfidence === 'high')
    ? 'high'
    : calibrationMode !== 'uncalibrated' && vehicleSpeedHistory.length > 0
    ? 'medium'
    : 'low';

  // Rich blind-zone occupants with enter/exit & dwell duration
  const blindZoneOccupants = config
    ? computeBlindZoneOccupants(allDets, config.cameraMode, config.cameraView, config.blindZones)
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
    isCalibrated: session.isCalibrated,
    calibrationMode,
    measurementConfidence,
    speedLimitKmh,
    uniqueTrackedObjects,
    totalFrameDetections: Number(detStatsRow.total || 0),
    avgConfidence: detStatsRow.avg_conf !== null ? Number(Number(detStatsRow.avg_conf).toFixed(3)) : null,
    currentSpeedKmh,
    avgSpeedKmh: session.isCalibrated && detStatsRow.avg_spd !== null ? Number(Number(detStatsRow.avg_spd).toFixed(1)) : null,
    maxSpeedKmh: session.isCalibrated && detStatsRow.max_spd !== null ? Number(Number(detStatsRow.max_spd).toFixed(1)) : null,
    avgPixelSpeed: detStatsRow.avg_px !== null ? Number(Number(detStatsRow.avg_px).toFixed(1)) : null,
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
  };
}
