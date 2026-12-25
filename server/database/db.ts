import { DatabaseSync } from 'node:sqlite';
import { PATHS, ensureStorageDirs } from '../config.ts';
import type {
  AnalysisSession,
  CameraConfig,
  DetectionRecord,
  IncidentRecord,
  ObjectClass,
  SafetyEvent,
  SOSSimulationRecord,
  VideoFileRecord,
} from '../../src/types/api.ts';

let dbInstance: DatabaseSync | null = null;

export function getDb(): DatabaseSync {
  if (dbInstance) return dbInstance;
  ensureStorageDirs();
  const db = new DatabaseSync(PATHS.db);
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA synchronous = NORMAL;');
  db.exec('PRAGMA wal_autocheckpoint = 100;');

  db.exec(`
    CREATE TABLE IF NOT EXISTS video_files (
      id TEXT PRIMARY KEY,
      original_name TEXT NOT NULL,
      stored_name TEXT NOT NULL,
      mime_type TEXT NOT NULL,
      size_bytes INTEGER NOT NULL,
      duration_sec REAL NOT NULL,
      width INTEGER NOT NULL,
      height INTEGER NOT NULL,
      fps REAL NOT NULL,
      codec TEXT NOT NULL,
      thumbnail_path TEXT,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS camera_configs (
      id TEXT PRIMARY KEY,
      video_id TEXT NOT NULL,
      camera_mode TEXT NOT NULL,
      camera_view TEXT NOT NULL,
      speed_limit_kmh REAL NOT NULL,
      calibration_json TEXT NOT NULL,
      crossing_line_json TEXT NOT NULL,
      blind_zones_json TEXT NOT NULL,
      sample_frames INTEGER NOT NULL DEFAULT 8,
      created_at TEXT NOT NULL,
      FOREIGN KEY (video_id) REFERENCES video_files(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS analysis_sessions (
      id TEXT PRIMARY KEY,
      video_id TEXT NOT NULL,
      config_id TEXT NOT NULL,
      status TEXT NOT NULL,
      progress INTEGER NOT NULL DEFAULT 0,
      current_stage TEXT NOT NULL DEFAULT 'Queued',
      current_timestamp_sec REAL NOT NULL DEFAULT 0,
      frames_processed INTEGER NOT NULL DEFAULT 0,
      frames_total INTEGER NOT NULL DEFAULT 0,
      is_calibrated INTEGER NOT NULL DEFAULT 0,
      error_message TEXT,
      engine_label TEXT NOT NULL,
      limitations_json TEXT NOT NULL DEFAULT '[]',
      reference_frame_path TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      completed_at TEXT,
      FOREIGN KEY (video_id) REFERENCES video_files(id) ON DELETE CASCADE,
      FOREIGN KEY (config_id) REFERENCES camera_configs(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS tracks (
      session_id TEXT NOT NULL,
      track_id INTEGER NOT NULL,
      object_class TEXT NOT NULL,
      first_timestamp_sec REAL NOT NULL,
      last_timestamp_sec REAL NOT NULL,
      frame_count INTEGER NOT NULL,
      avg_confidence REAL NOT NULL,
      max_speed_kmh REAL,
      avg_pixel_speed REAL,
      points_json TEXT NOT NULL,
      PRIMARY KEY (session_id, track_id),
      FOREIGN KEY (session_id) REFERENCES analysis_sessions(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS detections (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL,
      frame_index INTEGER NOT NULL,
      timestamp_sec REAL NOT NULL,
      track_id INTEGER NOT NULL,
      object_class TEXT NOT NULL,
      confidence REAL NOT NULL,
      ymin REAL NOT NULL,
      xmin REAL NOT NULL,
      ymax REAL NOT NULL,
      xmax REAL NOT NULL,
      center_x REAL NOT NULL,
      center_y REAL NOT NULL,
      speed_kmh REAL,
      pixel_speed_px_per_sec REAL,
      source_label TEXT,
      FOREIGN KEY (session_id) REFERENCES analysis_sessions(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_detections_session_ts ON detections(session_id, timestamp_sec);

    CREATE TABLE IF NOT EXISTS speed_events (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      track_id INTEGER NOT NULL,
      timestamp_sec REAL NOT NULL,
      speed_kmh REAL,
      pixel_speed_px_per_sec REAL,
      speed_limit_kmh REAL NOT NULL,
      is_overspeed INTEGER NOT NULL,
      evidence_path TEXT,
      created_at TEXT NOT NULL,
      FOREIGN KEY (session_id) REFERENCES analysis_sessions(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS zone_events (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      zone_type TEXT NOT NULL,
      zone_label TEXT NOT NULL,
      track_id INTEGER NOT NULL,
      object_class TEXT NOT NULL,
      timestamp_sec REAL NOT NULL,
      evidence_path TEXT,
      created_at TEXT NOT NULL,
      FOREIGN KEY (session_id) REFERENCES analysis_sessions(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS risk_events (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      category TEXT NOT NULL,
      severity TEXT NOT NULL,
      timestamp_sec REAL NOT NULL,
      title TEXT NOT NULL,
      reason TEXT NOT NULL,
      involved_track_ids_json TEXT NOT NULL,
      measurements_json TEXT NOT NULL,
      rule_status TEXT NOT NULL,
      confidence REAL,
      evidence_path TEXT,
      review_status TEXT NOT NULL DEFAULT 'pending',
      review_note TEXT,
      created_at TEXT NOT NULL,
      FOREIGN KEY (session_id) REFERENCES analysis_sessions(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_risk_events_session ON risk_events(session_id, timestamp_sec);

    CREATE TABLE IF NOT EXISTS incidents (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      event_id TEXT NOT NULL,
      timestamp_sec REAL NOT NULL,
      severity TEXT NOT NULL,
      title TEXT NOT NULL,
      reason TEXT NOT NULL,
      involved_track_ids_json TEXT NOT NULL,
      evidence_path TEXT,
      review_status TEXT NOT NULL DEFAULT 'pending',
      review_note TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (session_id) REFERENCES analysis_sessions(id) ON DELETE CASCADE,
      FOREIGN KEY (event_id) REFERENCES risk_events(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS sos_simulations (
      id TEXT PRIMARY KEY,
      incident_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      state TEXT NOT NULL,
      countdown_seconds INTEGER NOT NULL DEFAULT 10,
      started_at TEXT,
      ends_at TEXT,
      cancelled_at TEXT,
      sent_at TEXT,
      simulated_payload TEXT,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (incident_id) REFERENCES incidents(id) ON DELETE CASCADE,
      FOREIGN KEY (session_id) REFERENCES analysis_sessions(id) ON DELETE CASCADE
    );
  `);

  dbInstance = db;
  return db;
}

export function mapVideoRow(row: Record<string, unknown>): VideoFileRecord {
  const id = String(row.id);
  const thumb = row.thumbnail_path ? `/api/media/frames/${String(row.thumbnail_path)}` : null;
  return {
    id,
    originalName: String(row.original_name),
    storedName: String(row.stored_name),
    mimeType: String(row.mime_type),
    sizeBytes: Number(row.size_bytes),
    durationSec: Number(row.duration_sec),
    width: Number(row.width),
    height: Number(row.height),
    fps: Number(row.fps),
    codec: String(row.codec),
    streamUrl: `/api/videos/${id}/stream`,
    thumbnailUrl: thumb,
    createdAt: String(row.created_at),
  };
}

export function mapConfigRow(row: Record<string, unknown>): CameraConfig {
  return {
    id: String(row.id),
    videoId: String(row.video_id),
    cameraMode: String(row.camera_mode) as CameraConfig['cameraMode'],
    cameraView: String(row.camera_view) as CameraConfig['cameraView'],
    speedLimitKmh: Number(row.speed_limit_kmh),
    calibration: JSON.parse(String(row.calibration_json)),
    crossingLine: JSON.parse(String(row.crossing_line_json)),
    blindZones: JSON.parse(String(row.blind_zones_json)),
    sampleFrames: Number(row.sample_frames || 8),
    createdAt: String(row.created_at),
  };
}

export function mapSessionRow(row: Record<string, unknown>): AnalysisSession {
  return {
    id: String(row.id),
    videoId: String(row.video_id),
    configId: String(row.config_id),
    status: String(row.status) as AnalysisSession['status'],
    progress: Number(row.progress),
    currentStage: String(row.current_stage),
    currentTimestampSec: Number(row.current_timestamp_sec),
    framesProcessed: Number(row.frames_processed),
    framesTotal: Number(row.frames_total),
    isCalibrated: Boolean(row.is_calibrated),
    errorMessage: row.error_message ? String(row.error_message) : null,
    engineLabel: String(row.engine_label),
    limitations: JSON.parse(String(row.limitations_json || '[]')),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    completedAt: row.completed_at ? String(row.completed_at) : null,
  };
}

export function mapDetectionRow(row: Record<string, unknown>): DetectionRecord {
  return {
    id: Number(row.id),
    sessionId: String(row.session_id),
    frameIndex: Number(row.frame_index),
    timestampSec: Number(row.timestamp_sec),
    trackId: Number(row.track_id),
    objectClass: String(row.object_class) as ObjectClass,
    confidence: Number(row.confidence),
    bbox: {
      ymin: Number(row.ymin),
      xmin: Number(row.xmin),
      ymax: Number(row.ymax),
      xmax: Number(row.xmax),
    },
    centerX: Number(row.center_x),
    centerY: Number(row.center_y),
    speedKmh: row.speed_kmh === null || row.speed_kmh === undefined ? null : Number(row.speed_kmh),
    pixelSpeedPxPerSec:
      row.pixel_speed_px_per_sec === null || row.pixel_speed_px_per_sec === undefined
        ? null
        : Number(row.pixel_speed_px_per_sec),
    sourceLabel: row.source_label ? String(row.source_label) : undefined,
  };
}

export function mapEventRow(row: Record<string, unknown>): SafetyEvent {
  return {
    id: String(row.id),
    sessionId: String(row.session_id),
    category: String(row.category) as SafetyEvent['category'],
    severity: String(row.severity) as SafetyEvent['severity'],
    timestampSec: Number(row.timestamp_sec),
    title: String(row.title),
    reason: String(row.reason),
    involvedTrackIds: JSON.parse(String(row.involved_track_ids_json || '[]')),
    measurements: JSON.parse(String(row.measurements_json || '{}')),
    ruleStatus: String(row.rule_status),
    confidence: row.confidence === null || row.confidence === undefined ? null : Number(row.confidence),
    evidenceUrl: row.evidence_path ? `/api/media/frames/${String(row.evidence_path)}` : null,
    reviewStatus: String(row.review_status) as SafetyEvent['reviewStatus'],
    reviewNote: row.review_note ? String(row.review_note) : null,
    createdAt: String(row.created_at),
  };
}

export function mapSosRow(row: Record<string, unknown>): SOSSimulationRecord {
  return {
    id: String(row.id),
    incidentId: String(row.incident_id),
    sessionId: String(row.session_id),
    state: String(row.state) as SOSSimulationRecord['state'],
    countdownSeconds: Number(row.countdown_seconds),
    startedAt: row.started_at ? String(row.started_at) : null,
    endsAt: row.ends_at ? String(row.ends_at) : null,
    cancelledAt: row.cancelled_at ? String(row.cancelled_at) : null,
    sentAt: row.sent_at ? String(row.sent_at) : null,
    simulatedPayload: row.simulated_payload ? String(row.simulated_payload) : null,
    updatedAt: String(row.updated_at),
  };
}

export function mapIncidentRow(row: Record<string, unknown>, sos: SOSSimulationRecord | null): IncidentRecord {
  return {
    id: String(row.id),
    sessionId: String(row.session_id),
    eventId: String(row.event_id),
    timestampSec: Number(row.timestamp_sec),
    severity: String(row.severity) as IncidentRecord['severity'],
    title: String(row.title),
    reason: String(row.reason),
    involvedTrackIds: JSON.parse(String(row.involved_track_ids_json || '[]')),
    evidenceUrl: row.evidence_path ? `/api/media/frames/${String(row.evidence_path)}` : null,
    reviewStatus: String(row.review_status) as IncidentRecord['reviewStatus'],
    reviewNote: row.review_note ? String(row.review_note) : null,
    sosSimulation: sos,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}
