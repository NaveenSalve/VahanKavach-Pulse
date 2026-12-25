import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import express, { type Request, type Response } from 'express';
import multer from 'multer';
import {
  ALLOWED_EXTENSIONS,
  isAllowedMimeType,
  MAX_SAMPLE_FRAMES,
  MAX_UPLOAD_BYTES,
  MAX_UPLOAD_MB,
  PATHS,
  resolveConfinedPath,
  resolveSafeNestedPath,
} from '../config.ts';
import { validateCalibration } from '../analytics/speed.ts';
import { isValidBlindZonePolygon } from '../analytics/zones.ts';
import { GEMINI_MODEL, isGeminiConfigured } from '../vision/detector.ts';
import {
  checkLocalWorkerHealth,
  DEFAULT_RTDETR_MODEL,
  SUPPORTED_CV_CLASSES,
} from '../vision/localDetectorClient.ts';
import { compareTrackersOnFrames } from '../vision/trackerComparison.ts';
import {
  getDb,
  mapConfigRow,
  mapDetectionRow,
  mapEventRow,
  mapIncidentRow,
  mapSessionRow,
  mapVideoRow,
} from '../database/db.ts';
import { deleteFileIfExists, extractFrameJpeg, hasSufficientDiskSpace, probeVideo } from '../vision/media.ts';
import { buildTrajectoryHeatmap } from '../analytics/heatmap.ts';
import { computeSessionMetrics } from '../services/metrics.ts';
import { runAnalysisPipeline } from '../services/pipeline.ts';
import {
  resolveBundledFramePath,
  resolveBundledVideoPath,
  seedDefaultVideos,
} from '../services/defaultLibrary.ts';
import {
  buildReportPayload,
  generateCsvReport,
  generatePdfReport,
} from '../services/reportGenerator.ts';
import {
  cancelActiveSosForIncident,
  cancelSosSimulation,
  getLatestSosForIncident,
  listSosLog,
  SosStateError,
  startSosSimulation,
} from '../incidents/sosSimulator.ts';
import type {
  BlindZonePolygon,
  CalibrationConfig,
  CameraMode,
  CameraView,
  CrossingLineConfig,
  ObjectClass,
  ReviewStatus,
  TrackSummary,
} from '../../src/types/api.ts';

export const apiRouter = express.Router();

// Configure multer disk storage with strict extension & size limits
const storage = multer.diskStorage({
  destination: (_req, _file, cb) => {
    fs.mkdirSync(PATHS.videos, { recursive: true });
    cb(null, PATHS.videos);
  },
  filename: (_req, file, cb) => {
    const ext = path.extname(file.originalname || '').toLowerCase();
    const safeExt = ALLOWED_EXTENSIONS.has(ext) ? ext : '.bin';
    const storedName = `vid_${Date.now()}_${crypto.randomBytes(6).toString('hex')}${safeExt}`;
    cb(null, storedName);
  },
});

const upload = multer({
  storage,
  limits: { fileSize: MAX_UPLOAD_BYTES },
  fileFilter: (_req, file, cb) => {
    const ext = path.extname(file.originalname || '').toLowerCase();
    if (!ALLOWED_EXTENSIONS.has(ext)) {
      cb(new Error('Unsupported video format. Allowed formats: MP4, AVI, MOV, M4V, WEBM, MKV.'));
      return;
    }
    if (!isAllowedMimeType(file.mimetype)) {
      cb(new Error(`Unsupported MIME type (${file.mimetype}). Allowed formats: MP4, AVI, MOV, M4V, WEBM, MKV.`));
      return;
    }
    cb(null, true);
  },
});

// 1. Health & capabilities (Gemini-free local CV engine is primary)
apiRouter.get('/health', async (_req: Request, res: Response) => {
  const localCv = await checkLocalWorkerHealth(900);
  const legacyGeminiConfigured = isGeminiConfigured();
  res.json({
    ok: true,
    engine: `FFmpeg Dense Decode + Local RT-DETR (${localCv.model}) + ByteTrack (MIT)`,
    engineType: 'local_cv',
    geminiRequired: false,
    localCvReady: localCv.available,
    localCvStatus: localCv.status,
    localCvWorkerUrl: localCv.workerUrl,
    localCvModel: localCv.model,
    localCvDevice: localCv.device,
    localCvPrecision: localCv.precision,
    localCvError: localCv.error,
    trackerEngine: 'ByteTrack (MIT) + IoU Baseline',
    denseDecoderAvailable: true,
    // Legacy compatibility fields (NOT required for core processing)
    model: GEMINI_MODEL,
    geminiConfigured: legacyGeminiConfigured,
    geminiStatus: legacyGeminiConfigured ? 'configured' : 'unavailable',
    maxUploadMb: MAX_UPLOAD_MB,
    allowedFormats: ['MP4', 'AVI', 'MOV', 'M4V', 'WEBM', 'MKV'],
  });
});

// 1a. Detailed local CV engine status & license summary
apiRouter.get('/cv/status', async (_req: Request, res: Response) => {
  const status = await checkLocalWorkerHealth(1500);
  res.json({
    ...status,
    geminiRequired: false,
    denseDecoder: 'FFmpeg continuous rawvideo (grayscale flow + timestamp tracking)',
    supportedClasses: SUPPORTED_CV_CLASSES,
    licenses: {
      detector: 'RT-DETR (Apache-2.0) — https://github.com/lyuwenyu/RT-DETR',
      tracker: 'ByteTrack (MIT) — https://github.com/FoundationVision/ByteTrack',
      opticalFlow: 'OpenCV / SAD block matching (Apache-2.0) — https://github.com/opencv/opencv',
    },
  });
});

// 1c. Compare legacy IoU+Centroid vs ByteTrack on identical persisted detections of any session
apiRouter.post('/analysis/compare-trackers/:sessionId', (req: Request, res: Response) => {
  const db = getDb();
  const sessionId = String(req.params.sessionId);
  const exists = db.prepare('SELECT id FROM analysis_sessions WHERE id = ?').get(sessionId);
  if (!exists) {
    res.status(404).json({ error: 'Analysis session not found.' });
    return;
  }
  const rows = db
    .prepare(
      `SELECT frame_index, timestamp_sec, object_class, confidence, ymin, xmin, ymax, xmax, source_label
       FROM detections
       WHERE session_id = ? AND COALESCE(is_interpolated, 0) = 0 AND COALESCE(position_status, 'observed') = 'observed'
       ORDER BY timestamp_sec ASC, frame_index ASC`
    )
    .all(sessionId) as Array<Record<string, unknown>>;

  const frameMap = new Map<
    string,
    {
      frameIndex: number;
      timestampSec: number;
      detections: Array<{
        objectClass: ObjectClass;
        confidence: number;
        bbox: { ymin: number; xmin: number; ymax: number; xmax: number };
        sourceLabel?: string;
      }>;
    }
  >();

  for (const r of rows) {
    const key = `${r.frame_index}:${r.timestamp_sec}`;
    const entry = frameMap.get(key) || {
      frameIndex: Number(r.frame_index),
      timestampSec: Number(r.timestamp_sec),
      detections: [],
    };
    entry.detections.push({
      objectClass: String(r.object_class) as ObjectClass,
      confidence: Number(r.confidence),
      bbox: {
        ymin: Number(r.ymin),
        xmin: Number(r.xmin),
        ymax: Number(r.ymax),
        xmax: Number(r.xmax),
      },
      sourceLabel: r.source_label ? String(r.source_label) : undefined,
    });
    frameMap.set(key, entry);
  }

  res.json({
    sessionId,
    ...compareTrackersOnFrames(Array.from(frameMap.values())),
  });
});

// 1b. Import / restore bundled default offline videos into local server storage & SQLite
apiRouter.post('/videos/import-defaults', async (_req: Request, res: Response) => {
  try {
    const summary = await seedDefaultVideos();
    const db = getDb();
    const rows = db
      .prepare('SELECT * FROM video_files ORDER BY created_at DESC LIMIT 30')
      .all() as Array<Record<string, unknown>>;
    res.json({ ...summary, videos: rows.map(mapVideoRow) });
  } catch (err: unknown) {
    res.status(500).json({ error: err instanceof Error ? err.message : 'Unable to import default videos.' });
  }
});

// 2. Upload & validate video with ffprobe
apiRouter.post('/videos/upload', (req: Request, res: Response) => {
  if (!hasSufficientDiskSpace()) {
    res.status(507).json({ error: 'Insufficient disk space on server to accept video upload.' });
    return;
  }

  upload.single('video')(req, res, async (err: unknown) => {
    if (err) {
      if (err instanceof multer.MulterError && err.code === 'LIMIT_FILE_SIZE') {
        res.status(413).json({ error: `File exceeds maximum upload limit of ${MAX_UPLOAD_MB} MB.` });
        return;
      }
      const message = err instanceof Error ? err.message : 'Upload failed.';
      res.status(400).json({ error: message });
      return;
    }

    const file = req.file;
    if (!file) {
      res.status(400).json({ error: 'No video file was provided in the "video" field.' });
      return;
    }

    const storedPath = resolveConfinedPath(PATHS.videos, file.filename);
    try {
      const meta = await probeVideo(storedPath);
      const videoId = `vid_${crypto.randomBytes(6).toString('hex')}`;

      // Extract a poster thumbnail at ~0.5s (or midpoint for very short videos)
      let thumbFile: string | null = null;
      try {
        const ts = Math.min(0.5, meta.durationSec * 0.5);
        thumbFile = await extractFrameJpeg(storedPath, ts, `${videoId}_thumb.jpg`, 800);
      } catch {
        thumbFile = null;
      }

      const nowIso = new Date().toISOString();
      const db = getDb();
      db.prepare(
        `INSERT INTO video_files
         (id, original_name, stored_name, mime_type, size_bytes, duration_sec, width, height, fps, codec, thumbnail_path, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        videoId,
        path.basename(file.originalname || file.filename).slice(0, 200),
        file.filename,
        file.mimetype || 'video/mp4',
        file.size,
        meta.durationSec,
        meta.width,
        meta.height,
        meta.fps,
        meta.codec,
        thumbFile,
        nowIso
      );
      try {
        db.exec('PRAGMA wal_checkpoint(PASSIVE);');
      } catch {
        // non-critical
      }

      const row = db
        .prepare('SELECT * FROM video_files WHERE id = ?')
        .get(videoId) as Record<string, unknown>;
      res.status(201).json(mapVideoRow(row));
    } catch (probeErr: unknown) {
      deleteFileIfExists(storedPath);
      const message = probeErr instanceof Error ? probeErr.message : 'Invalid video file.';
      res.status(422).json({ error: message });
    }
  });
});

// 3. List recent videos
apiRouter.get('/videos', (_req: Request, res: Response) => {
  const db = getDb();
  const rows = db
    .prepare('SELECT * FROM video_files ORDER BY created_at DESC LIMIT 30')
    .all() as Array<Record<string, unknown>>;
  res.json(rows.map(mapVideoRow));
});

// 4. Get video metadata
apiRouter.get('/videos/:videoId', (req: Request, res: Response) => {
  const db = getDb();
  const row = db
    .prepare('SELECT * FROM video_files WHERE id = ?')
    .get(String(req.params.videoId)) as Record<string, unknown> | undefined;
  if (!row) {
    res.status(404).json({ error: 'Video not found.' });
    return;
  }
  res.json(mapVideoRow(row));
});

// 5. Stream uploaded video with HTTP Range support for smooth HTML5 seeking
apiRouter.get('/videos/:videoId/stream', (req: Request, res: Response) => {
  const db = getDb();
  const row = db
    .prepare('SELECT * FROM video_files WHERE id = ?')
    .get(String(req.params.videoId)) as Record<string, unknown> | undefined;
  if (!row) {
    res.status(404).json({ error: 'Video not found.' });
    return;
  }
  const video = mapVideoRow(row);
  let videoPath: string;
  try {
    videoPath = resolveConfinedPath(PATHS.videos, video.storedName);
  } catch {
    res.status(400).json({ error: 'Invalid video path.' });
    return;
  }
  if (!fs.existsSync(videoPath)) {
    const bundled = resolveBundledVideoPath(video.originalName);
    if (bundled) {
      videoPath = bundled;
    } else {
      res.status(404).json({ error: 'Video file missing on disk.' });
      return;
    }
  }

  const stat = fs.statSync(videoPath);
  const fileSize = stat.size;
  const contentType = video.mimeType.startsWith('video/') ? video.mimeType : 'video/mp4';
  const range = req.headers.range;

  if (range) {
    const match = range.match(/bytes=(\d*)-(\d*)/);
    if (!match) {
      res.status(416).end();
      return;
    }
    const start = match[1] ? Number.parseInt(match[1], 10) : 0;
    const end = match[2] ? Math.min(fileSize - 1, Number.parseInt(match[2], 10)) : fileSize - 1;
    if (start >= fileSize || end < start) {
      res.status(416).set('Content-Range', `bytes */${fileSize}`).end();
      return;
    }
    res.writeHead(206, {
      'Content-Range': `bytes ${start}-${end}/${fileSize}`,
      'Accept-Ranges': 'bytes',
      'Content-Length': end - start + 1,
      'Content-Type': contentType,
    });
    fs.createReadStream(videoPath, { start, end }).pipe(res);
  } else {
    res.writeHead(200, {
      'Content-Length': fileSize,
      'Content-Type': contentType,
      'Accept-Ranges': 'bytes',
    });
    fs.createReadStream(videoPath).pipe(res);
  }
});

// 6. Serve extracted frame / evidence thumbnail safely
apiRouter.get('/media/frames/:filename', (req: Request, res: Response) => {
  const filename = String(req.params.filename || '');
  if (!/^[a-zA-Z0-9._-]+\.jpg$/i.test(filename)) {
    res.status(400).json({ error: 'Invalid image filename.' });
    return;
  }
  let imgPath: string;
  try {
    imgPath = resolveSafeNestedPath(PATHS.frames, filename);
  } catch {
    res.status(400).json({ error: 'Invalid image path.' });
    return;
  }
  if (!fs.existsSync(imgPath)) {
    const bundled = resolveBundledFramePath(filename);
    if (bundled) {
      imgPath = bundled;
    } else {
      res.status(404).json({ error: 'Frame image not found.' });
      return;
    }
  }
  res.setHeader('Content-Type', 'image/jpeg');
  res.setHeader('Cache-Control', 'public, max-age=3600');
  fs.createReadStream(imgPath).pipe(res);
});

// 7. List analysis sessions
apiRouter.get('/analysis', (_req: Request, res: Response) => {
  const db = getDb();
  const rows = db
    .prepare('SELECT * FROM analysis_sessions ORDER BY created_at DESC LIMIT 40')
    .all() as Array<Record<string, unknown>>;

  const enriched = rows.map((row) => {
    const s = mapSessionRow(row);
    const vRow = db.prepare('SELECT * FROM video_files WHERE id = ?').get(s.videoId) as
      | Record<string, unknown>
      | undefined;
    const cRow = db.prepare('SELECT * FROM camera_configs WHERE id = ?').get(s.configId) as
      | Record<string, unknown>
      | undefined;
    return {
      ...s,
      video: vRow ? mapVideoRow(vRow) : undefined,
      config: cRow ? mapConfigRow(cRow) : undefined,
    };
  });

  res.json(enriched);
});

// 8. Start background video analysis
apiRouter.post('/analysis/start', (req: Request, res: Response) => {
  const body = (req.body || {}) as {
    videoId?: string;
    cameraMode?: CameraMode;
    cameraView?: CameraView;
    speedLimitKmh?: number;
    sampleFrames?: number;
    analysisFps?: number;
    maxDetectorIntervalSec?: number;
    calibration?: Partial<CalibrationConfig>;
    crossingLine?: Partial<CrossingLineConfig>;
    blindZones?: BlindZonePolygon[];
  };

  const videoId = String(body.videoId || '').trim();
  if (!videoId) {
    res.status(400).json({ error: 'videoId is required.' });
    return;
  }

  const db = getDb();
  const videoRow = db
    .prepare('SELECT * FROM video_files WHERE id = ?')
    .get(videoId) as Record<string, unknown> | undefined;
  if (!videoRow) {
    res.status(404).json({ error: 'Referenced video does not exist.' });
    return;
  }

  const cameraMode: CameraMode = body.cameraMode === 'in_vehicle' ? 'in_vehicle' : 'roadside';
  const validViews = new Set<CameraView>([
    'junction_cctv',
    'highway_cctv',
    'road_surveillance',
    'dashcam_front',
    'side_left',
    'side_right',
    'rear',
  ]);
  const defaultView: CameraView = cameraMode === 'roadside' ? 'junction_cctv' : 'dashcam_front';
  const cameraView: CameraView =
    body.cameraView && validViews.has(body.cameraView) ? body.cameraView : defaultView;

  const speedLimitKmh = Math.max(10, Math.min(200, Number(body.speedLimitKmh || 60)));
  const sampleFrames = Math.max(3, Math.min(MAX_SAMPLE_FRAMES, Math.round(Number(body.sampleFrames || 8))));

  const clampPt = (p?: { x?: number; y?: number }, fallback = { x: 0, y: 0 }) => ({
    x: Math.max(0, Math.min(1, Number.isFinite(Number(p?.x)) ? Number(p?.x) : fallback.x)),
    y: Math.max(0, Math.min(1, Number.isFinite(Number(p?.y)) ? Number(p?.y) : fallback.y)),
  });

  const quadPoints = Array.isArray(body.calibration?.quadPoints) && body.calibration!.quadPoints.length === 4
    ? body.calibration!.quadPoints.map((p) => clampPt(p))
    : undefined;
  const widthMeters = body.calibration?.widthMeters !== undefined
    ? Math.max(1, Math.min(200, Number(body.calibration.widthMeters)))
    : undefined;
  const lengthMeters = body.calibration?.lengthMeters !== undefined
    ? Math.max(1, Math.min(500, Number(body.calibration.lengthMeters)))
    : undefined;

  const requestedMode =
    body.calibration?.mode === 'homography_4pt' || body.calibration?.mode === 'linear_2pt'
      ? body.calibration.mode
      : quadPoints
      ? 'homography_4pt'
      : 'linear_2pt';

  const calibration: CalibrationConfig = {
    enabled: Boolean(body.calibration?.enabled),
    mode: requestedMode,
    pointA: clampPt(body.calibration?.pointA, { x: 0.25, y: 0.7 }),
    pointB: clampPt(body.calibration?.pointB, { x: 0.75, y: 0.7 }),
    distanceMeters: Math.max(1, Math.min(500, Number(body.calibration?.distanceMeters || 10))),
    quadPoints,
    widthMeters,
    lengthMeters,
  };

  if (calibration.enabled) {
    if (cameraMode === 'in_vehicle') {
      res.status(400).json({
        error:
          'Stationary road-plane calibration cannot be used in In-Vehicle (moving camera) mode because camera ego-motion invalidates fixed-plane km/h speed estimation.',
      });
      return;
    }
    const check = validateCalibration(
      calibration,
      Number(videoRow.width || 960),
      Number(videoRow.height || 540)
    );
    if (!check.valid) {
      res.status(400).json({ error: check.reason });
      return;
    }
  }

  const crossingLine: CrossingLineConfig = {
    enabled: Boolean(body.crossingLine?.enabled),
    name: String(body.crossingLine?.name || 'Crosswalk / Stop Line').slice(0, 60),
    pointA: clampPt(body.crossingLine?.pointA, { x: 0.1, y: 0.72 }),
    pointB: clampPt(body.crossingLine?.pointB, { x: 0.9, y: 0.72 }),
  };

  const blindZones: BlindZonePolygon[] = [];
  if (Array.isArray(body.blindZones)) {
    for (let idx = 0; idx < Math.min(4, body.blindZones.length); idx++) {
      const z = body.blindZones[idx];
      const check = isValidBlindZonePolygon(z?.points);
      if (!check.valid) {
        res.status(400).json({
          error: `Invalid blind zone #${idx + 1}: ${check.reason || 'Malformed polygon.'}`,
        });
        return;
      }
      blindZones.push({
        id: String(z.id || `zone_${idx}`).slice(0, 32),
        label: z.label === 'right' || z.label === 'rear' ? z.label : 'left',
        points: z.points.slice(0, 12).map((p) => ({ x: Number(p.x), y: Number(p.y) })),
      });
    }
  }

  const configId = `cfg_${crypto.randomBytes(6).toString('hex')}`;
  const sessionId = `VKP-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}-${crypto
    .randomBytes(2)
    .toString('hex')
    .toUpperCase()}`;
  const nowIso = new Date().toISOString();

  db.prepare(
    `INSERT INTO camera_configs
     (id, video_id, camera_mode, camera_view, speed_limit_kmh, calibration_json, crossing_line_json, blind_zones_json, sample_frames, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    configId,
    videoId,
    cameraMode,
    cameraView,
    speedLimitKmh,
    JSON.stringify(calibration),
    JSON.stringify(crossingLine),
    JSON.stringify(blindZones),
    sampleFrames,
    nowIso
  );

  const analysisFps = Math.max(1, Math.min(15, Number(body.analysisFps || 4)));
  const maxDetectorIntervalSec = Math.max(
    0.25,
    Math.min(2.0, Number(body.maxDetectorIntervalSec || 0.75))
  );

  db.prepare(
    `INSERT INTO analysis_sessions
     (id, video_id, config_id, status, progress, current_stage, current_timestamp_sec, frames_processed, frames_total, is_calibrated, error_message, engine_label, engine_type, model_version, tracker_type, limitations_json, reference_frame_path, created_at, updated_at, completed_at)
     VALUES (?, ?, ?, 'queued', 0, 'Queued for local CV processing', 0, 0, ?, ?, NULL, ?, 'local_cv', ?, 'bytetrack', '[]', NULL, ?, ?, NULL)`
  ).run(
    sessionId,
    videoId,
    configId,
    sampleFrames,
    calibration.enabled ? 1 : 0,
    `FFmpeg Dense Decode + Local RT-DETR (${DEFAULT_RTDETR_MODEL}) + ByteTrack`,
    DEFAULT_RTDETR_MODEL,
    nowIso,
    nowIso
  );

  // Fire background local CV processing without blocking HTTP response
  setImmediate(() => {
    void runAnalysisPipeline(sessionId, { analysisFps, maxDetectorIntervalSec });
  });

  const sessionRow = db
    .prepare('SELECT * FROM analysis_sessions WHERE id = ?')
    .get(sessionId) as Record<string, unknown>;
  const configRow = db
    .prepare('SELECT * FROM camera_configs WHERE id = ?')
    .get(configId) as Record<string, unknown>;

  res.status(202).json({
    ...mapSessionRow(sessionRow),
    video: mapVideoRow(videoRow),
    config: mapConfigRow(configRow),
  });
});

// 9. Get session details
apiRouter.get('/analysis/:sessionId', (req: Request, res: Response) => {
  const db = getDb();
  const row = db
    .prepare('SELECT * FROM analysis_sessions WHERE id = ?')
    .get(String(req.params.sessionId)) as Record<string, unknown> | undefined;
  if (!row) {
    res.status(404).json({ error: 'Analysis session not found.' });
    return;
  }
  const s = mapSessionRow(row);
  const vRow = db.prepare('SELECT * FROM video_files WHERE id = ?').get(s.videoId) as
    | Record<string, unknown>
    | undefined;
  const cRow = db.prepare('SELECT * FROM camera_configs WHERE id = ?').get(s.configId) as
    | Record<string, unknown>
    | undefined;

  res.json({
    ...s,
    video: vRow ? mapVideoRow(vRow) : undefined,
    config: cRow ? mapConfigRow(cRow) : undefined,
  });
});

// 10. Get session metrics
apiRouter.get('/analysis/:sessionId/metrics', (req: Request, res: Response) => {
  try {
    const metrics = computeSessionMetrics(String(req.params.sessionId));
    res.json(metrics);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : 'Unable to compute metrics.';
    res.status(404).json({ error: msg });
  }
});

// 11. Get session detections (for synchronized canvas overlays over HTML5 video)
apiRouter.get('/analysis/:sessionId/detections', (req: Request, res: Response) => {
  const db = getDb();
  const sessionId = String(req.params.sessionId);
  const rows = db
    .prepare('SELECT * FROM detections WHERE session_id = ? ORDER BY timestamp_sec ASC, track_id ASC')
    .all(sessionId) as Array<Record<string, unknown>>;
  res.json(rows.map(mapDetectionRow));
});

// 12. Get session events
apiRouter.get('/analysis/:sessionId/events', (req: Request, res: Response) => {
  const db = getDb();
  const rows = db
    .prepare('SELECT * FROM risk_events WHERE session_id = ? ORDER BY timestamp_sec ASC')
    .all(String(req.params.sessionId)) as Array<Record<string, unknown>>;
  res.json(rows.map(mapEventRow));
});

// 13. Get session tracks
apiRouter.get('/analysis/:sessionId/tracks', (req: Request, res: Response) => {
  const db = getDb();
  const rows = db
    .prepare('SELECT * FROM tracks WHERE session_id = ? ORDER BY track_id ASC')
    .all(String(req.params.sessionId)) as Array<Record<string, unknown>>;

  const tracks: TrackSummary[] = rows.map((r) => {
    let rejectionCounts: Record<string, number> = {};
    try {
      rejectionCounts = JSON.parse(String(r.speed_rejection_counts_json || '{}'));
    } catch {
      rejectionCounts = {};
    }
    return {
      trackId: Number(r.track_id),
      objectClass: String(r.object_class) as ObjectClass,
      firstTimestampSec: Number(r.first_timestamp_sec),
      lastTimestampSec: Number(r.last_timestamp_sec),
      frameCount: Number(r.frame_count),
      avgConfidence: Number(r.avg_confidence),
      maxSpeedKmh: r.max_speed_kmh === null || r.max_speed_kmh === undefined ? null : Number(r.max_speed_kmh),
      avgPixelSpeed: r.avg_pixel_speed === null || r.avg_pixel_speed === undefined ? null : Number(r.avg_pixel_speed),
      points: JSON.parse(String(r.points_json || '[]')),
      acceptedSpeedSamples: Number(r.accepted_speed_samples || 0),
      rejectedSpeedSamples: Number(r.rejected_speed_samples || 0),
      stationarySamples: Number(r.stationary_samples || 0),
      speedRejectionCounts: rejectionCounts,
      lastSpeedRejectionReason: r.last_speed_rejection_reason ? String(r.last_speed_rejection_reason) : null,
      continuityScore:
        r.continuity_score === null || r.continuity_score === undefined ? null : Number(r.continuity_score),
      uncertainAssociations: Number(r.uncertain_associations || 0),
      avgAssociationConfidence:
        r.avg_association_confidence === null || r.avg_association_confidence === undefined
          ? null
          : Number(r.avg_association_confidence),
      propagatedCount: Number(r.propagated_count || 0),
    };
  });

  res.json(tracks);
});

// 14. Get original video for session (Range-enabled stream)
apiRouter.get('/analysis/:sessionId/video', (req: Request, res: Response) => {
  const db = getDb();
  const row = db
    .prepare('SELECT video_id FROM analysis_sessions WHERE id = ?')
    .get(String(req.params.sessionId)) as { video_id?: string } | undefined;
  if (!row?.video_id) {
    res.status(404).json({ error: 'Analysis session not found.' });
    return;
  }
  res.redirect(307, `/api/videos/${row.video_id}/stream`);
});

// 15. Get real trajectory heatmap generated from tracked coordinates
apiRouter.get('/analysis/:sessionId/heatmap', (req: Request, res: Response) => {
  const db = getDb();
  const sessionId = String(req.params.sessionId);
  const category = String(req.query.category || 'all');

  const sessionRow = db
    .prepare(
      `SELECT s.reference_frame_path, v.width AS ref_width, v.height AS ref_height
       FROM analysis_sessions s
       JOIN video_files v ON v.id = s.video_id
       WHERE s.id = ?`
    )
    .get(sessionId) as
    | { reference_frame_path?: string | null; ref_width?: number; ref_height?: number }
    | undefined;
  if (!sessionRow) {
    res.status(404).json({ error: 'Analysis session not found.' });
    return;
  }

  const detRows = db
    .prepare(
      'SELECT center_x, center_y, object_class, track_id, timestamp_sec, is_interpolated FROM detections WHERE session_id = ? ORDER BY timestamp_sec ASC'
    )
    .all(sessionId) as Array<{
    center_x: number;
    center_y: number;
    object_class: string;
    track_id: number;
    timestamp_sec: number;
    is_interpolated?: number;
  }>;

  const pts = detRows.map((d) => ({
    x: Number(d.center_x),
    y: Number(d.center_y),
    objectClass: String(d.object_class),
    trackId: Number(d.track_id),
    timestampSec: Number(d.timestamp_sec),
    isInterpolated: Boolean(d.is_interpolated),
  }));

  const refUrl = sessionRow.reference_frame_path
    ? `/api/media/frames/${sessionRow.reference_frame_path}`
    : null;
  const refWidth = Number(sessionRow.ref_width || 0) || undefined;
  const refHeight = Number(sessionRow.ref_height || 0) || undefined;

  const payload = buildTrajectoryHeatmap(
    sessionId,
    pts,
    category,
    refUrl,
    64,
    36,
    refWidth,
    refHeight
  );
  res.json({
    ...payload,
    referenceWidth: refWidth,
    referenceHeight: refHeight,
  });
});

// 16. Review an event (and sync matching incident if promoted)
apiRouter.post('/events/:eventId/review', (req: Request, res: Response) => {
  const db = getDb();
  const eventId = String(req.params.eventId);
  const body = (req.body || {}) as { status?: ReviewStatus; note?: string };
  const status = body.status;
  if (status !== 'pending' && status !== 'confirmed' && status !== 'rejected') {
    res.status(400).json({ error: 'status must be pending, confirmed, or rejected.' });
    return;
  }
  const note = body.note ? String(body.note).slice(0, 500) : null;

  const existing = db
    .prepare('SELECT * FROM risk_events WHERE id = ?')
    .get(eventId) as Record<string, unknown> | undefined;
  if (!existing) {
    res.status(404).json({ error: 'Event not found.' });
    return;
  }

  db.prepare('UPDATE risk_events SET review_status = ?, review_note = ? WHERE id = ?').run(
    status,
    note,
    eventId
  );

  // Sync or promote linked incident
  const nowIso = new Date().toISOString();
  const existingInc = db
    .prepare('SELECT id FROM incidents WHERE event_id = ?')
    .get(eventId) as { id?: string } | undefined;

  let sosCancelled = false;
  if (existingInc?.id) {
    db.prepare(
      'UPDATE incidents SET review_status = ?, review_note = ?, updated_at = ? WHERE id = ?'
    ).run(status, note, nowIso, existingInc.id);
    if (status !== 'confirmed') {
      const cancelled = cancelActiveSosForIncident(existingInc.id, 'operator_revoked_confirmation');
      sosCancelled = Boolean(cancelled);
    }
  } else if (status === 'confirmed') {
    const newIncId = `inc_${crypto.randomBytes(6).toString('hex')}`;
    db.prepare(
      `INSERT INTO incidents
       (id, session_id, event_id, timestamp_sec, severity, title, reason, involved_track_ids_json, evidence_path, review_status, review_note, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'confirmed', ?, ?, ?)`
    ).run(
      newIncId,
      String(existing.session_id),
      eventId,
      Number(existing.timestamp_sec),
      String(existing.severity),
      String(existing.title),
      String(existing.reason),
      String(existing.involved_track_ids_json),
      existing.evidence_path ? String(existing.evidence_path) : null,
      note,
      nowIso,
      nowIso
    );
  }

  const updated = db
    .prepare('SELECT * FROM risk_events WHERE id = ?')
    .get(eventId) as Record<string, unknown>;
  res.json({ ...mapEventRow(updated), sosCancelled });
});

// 17. List incidents (optional ?sessionId=)
apiRouter.get('/incidents', (req: Request, res: Response) => {
  const db = getDb();
  const sessionId = req.query.sessionId ? String(req.query.sessionId) : null;
  const rows = sessionId
    ? (db
        .prepare('SELECT * FROM incidents WHERE session_id = ? ORDER BY created_at DESC')
        .all(sessionId) as Array<Record<string, unknown>>)
    : (db
        .prepare('SELECT * FROM incidents ORDER BY created_at DESC LIMIT 100')
        .all() as Array<Record<string, unknown>>);

  res.json(rows.map((r) => mapIncidentRow(r, getLatestSosForIncident(String(r.id)))));
});

// 18. Start / Cancel simulated SOS countdown + persistent SOS log
apiRouter.get('/sos/log', (req: Request, res: Response) => {
  const sessionId = req.query.sessionId ? String(req.query.sessionId) : undefined;
  res.json(listSosLog(sessionId));
});

apiRouter.post('/incidents/:incidentId/sos/start', (req: Request, res: Response) => {
  try {
    const sos = startSosSimulation(String(req.params.incidentId));
    res.json(sos);
  } catch (err: unknown) {
    const status = err instanceof SosStateError ? err.statusCode : 500;
    const msg = err instanceof Error ? err.message : 'Unable to start SOS simulation.';
    res.status(status).json({ error: msg });
  }
});

apiRouter.post('/incidents/:incidentId/sos/cancel', (req: Request, res: Response) => {
  try {
    const sos = cancelSosSimulation(String(req.params.incidentId));
    res.json(sos);
  } catch (err: unknown) {
    const status = err instanceof SosStateError ? err.statusCode : 500;
    const msg = err instanceof Error ? err.message : 'Unable to cancel SOS simulation.';
    res.status(status).json({ error: msg });
  }
});

// 19. Report JSON / CSV / PDF
apiRouter.get('/reports/:sessionId', async (req: Request, res: Response) => {
  const sessionId = String(req.params.sessionId);
  const format = String(req.query.format || 'json').toLowerCase();

  let payload;
  try {
    payload = buildReportPayload(sessionId);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : 'Report unavailable.';
    res.status(404).json({ error: msg });
    return;
  }

  if (format === 'csv') {
    const csv = generateCsvReport(payload);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="vahankavach-${sessionId}.csv"`);
    res.send(csv);
    return;
  }

  if (format === 'pdf') {
    try {
      const pdfBuf = await generatePdfReport(payload);
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', `attachment; filename="vahankavach-${sessionId}.pdf"`);
      res.send(pdfBuf);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'PDF generation failed.';
      res.status(500).json({ error: msg });
    }
    return;
  }

  res.json(payload);
});
