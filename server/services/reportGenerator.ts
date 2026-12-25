import fs from 'node:fs';
import PDFDocument from 'pdfkit';
import { PATHS, resolveSafeNestedPath } from '../config.ts';
import {
  getDb,
  mapConfigRow,
  mapEventRow,
  mapIncidentRow,
  mapSessionRow,
  mapVideoRow,
} from '../database/db.ts';
import { getLatestSosForIncident } from '../incidents/sosSimulator.ts';
import { computeSessionMetrics } from './metrics.ts';
import type { AnalysisReportPayload, ObjectClass, TrackSummary } from '../../src/types/api.ts';

export function buildReportPayload(sessionId: string): AnalysisReportPayload {
  const db = getDb();
  const sessionRow = db
    .prepare('SELECT * FROM analysis_sessions WHERE id = ?')
    .get(sessionId) as Record<string, unknown> | undefined;
  if (!sessionRow) {
    throw new Error('Analysis session not found.');
  }
  const session = mapSessionRow(sessionRow);

  const videoRow = db
    .prepare('SELECT * FROM video_files WHERE id = ?')
    .get(session.videoId) as Record<string, unknown> | undefined;
  const configRow = db
    .prepare('SELECT * FROM camera_configs WHERE id = ?')
    .get(session.configId) as Record<string, unknown> | undefined;

  if (!videoRow || !configRow) {
    throw new Error('Session video or camera configuration missing.');
  }

  const video = mapVideoRow(videoRow);
  const config = mapConfigRow(configRow);
  const metrics = computeSessionMetrics(sessionId);

  const eventRows = db
    .prepare('SELECT * FROM risk_events WHERE session_id = ? ORDER BY timestamp_sec ASC')
    .all(sessionId) as Array<Record<string, unknown>>;
  const events = eventRows.map(mapEventRow);

  const incidentRows = db
    .prepare('SELECT * FROM incidents WHERE session_id = ? ORDER BY timestamp_sec ASC')
    .all(sessionId) as Array<Record<string, unknown>>;
  const incidents = incidentRows.map((row) =>
    mapIncidentRow(row, getLatestSosForIncident(String(row.id)))
  );

  const trackRows = db
    .prepare('SELECT * FROM tracks WHERE session_id = ? ORDER BY track_id ASC')
    .all(sessionId) as Array<Record<string, unknown>>;

  const tracks: TrackSummary[] = trackRows.map((r) => {
    let speedRejectionCounts: Record<string, number> = {};
    try {
      speedRejectionCounts = JSON.parse(String(r.speed_rejection_counts_json || '{}'));
    } catch {
      speedRejectionCounts = {};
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
      speedRejectionCounts,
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

  return {
    session: { ...session, video, config },
    video,
    config,
    metrics,
    events,
    incidents,
    tracks,
    generatedAt: new Date().toISOString(),
    disclaimer:
      'Generated strictly from stored video analysis results. All SOS records are SIMULATION ONLY — no real emergency message was sent.',
  };
}

function csvCell(val: unknown): string {
  const s = val === null || val === undefined ? '' : String(val);
  if (/[",\n\r]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

export function generateCsvReport(payload: AnalysisReportPayload): string {
  const lines: string[] = [];
  lines.push('SECTION,KEY,VALUE');
  lines.push(['Session', 'Session ID', payload.session.id].map(csvCell).join(','));
  lines.push(['Session', 'Status', payload.session.status].map(csvCell).join(','));
  lines.push(['Session', 'Engine', payload.session.engineLabel].map(csvCell).join(','));
  lines.push(['Session', 'Engine Type', payload.session.engineType || 'legacy_gemini'].map(csvCell).join(','));
  lines.push(['Session', 'Tracker', payload.session.trackerType || 'iou_centroid'].map(csvCell).join(','));
  if (payload.session.processingCoverage) {
    const pc = payload.session.processingCoverage;
    lines.push(['Coverage', 'Analysis FPS', pc.analysisFps].map(csvCell).join(','));
    lines.push(['Coverage', 'Decoded Frames', pc.decodedFrames].map(csvCell).join(','));
    lines.push(['Coverage', 'Coverage (%)', pc.coveragePct].map(csvCell).join(','));
    lines.push(['Coverage', 'Dropped Frames', pc.droppedFrames].map(csvCell).join(','));
    lines.push(['Coverage', 'Max Detector Gap (s)', pc.observedMaxGapSec].map(csvCell).join(','));
  }
  lines.push(['Video', 'Filename', payload.video.originalName].map(csvCell).join(','));
  lines.push(['Video', 'Resolution', `${payload.video.width}x${payload.video.height}`].map(csvCell).join(','));
  lines.push(['Video', 'Duration (s)', payload.video.durationSec].map(csvCell).join(','));
  lines.push(['Video', 'FPS', payload.video.fps].map(csvCell).join(','));
  lines.push(['Video', 'Codec', payload.video.codec].map(csvCell).join(','));
  lines.push(['Camera', 'Mode', payload.config.cameraMode].map(csvCell).join(','));
  lines.push(['Camera', 'View', payload.config.cameraView].map(csvCell).join(','));
  lines.push(['Camera', 'Speed Limit (km/h)', payload.config.speedLimitKmh].map(csvCell).join(','));
  const isMovingCam =
    payload.config.cameraMode === 'in_vehicle' || Boolean(payload.metrics.speedQuality?.isMovingCamera);
  const sq = payload.metrics.speedQuality;
  lines.push(
    [
      'Calibration',
      'Calibrated',
      isMovingCam
        ? 'No (Moving Camera — disabled)'
        : payload.metrics.isCalibrated
        ? `Yes (${payload.config.calibration.mode === 'homography_4pt' ? '4-pt homography' : '2-pt linear'})`
        : 'No (Uncalibrated)',
    ]
      .map(csvCell)
      .join(',')
  );
  if (sq) {
    lines.push(['SpeedQuality', 'Confidence', sq.confidence].map(csvCell).join(','));
    lines.push(['SpeedQuality', 'Accepted Samples', sq.acceptedSamples].map(csvCell).join(','));
    lines.push(['SpeedQuality', 'Rejected Samples', sq.rejectedSamples].map(csvCell).join(','));
    lines.push(['SpeedQuality', 'Stationary Samples', sq.stationarySamples].map(csvCell).join(','));
    lines.push(['SpeedQuality', 'Calibration Reason', sq.calibrationReason].map(csvCell).join(','));
  }
  lines.push(['Metrics', 'Unique Tracked Objects', payload.metrics.uniqueTrackedObjects].map(csvCell).join(','));
  lines.push(['Metrics', 'Total Frame Detections', payload.metrics.totalFrameDetections].map(csvCell).join(','));
  lines.push(
    ['Metrics', 'Avg Confidence (%)', payload.metrics.avgConfidence !== null ? (payload.metrics.avgConfidence * 100).toFixed(1) : 'N/A']
      .map(csvCell)
      .join(',')
  );
  lines.push(
    ['Metrics', 'Avg Speed (km/h)', payload.metrics.avgSpeedKmh !== null ? payload.metrics.avgSpeedKmh : 'Unavailable (Uncalibrated)']
      .map(csvCell)
      .join(',')
  );
  lines.push(['Metrics', 'Avg Pixel Displacement (px/s)', payload.metrics.avgPixelSpeed ?? 'N/A'].map(csvCell).join(','));
  lines.push(['Metrics', 'Overspeed Events', payload.metrics.overspeedCount].map(csvCell).join(','));
  lines.push(['Metrics', 'Line Crossings', payload.metrics.crossingCount].map(csvCell).join(','));
  lines.push(['Metrics', 'Pedestrian Crossings', payload.metrics.pedestrianCrossingCount].map(csvCell).join(','));
  lines.push(['Metrics', 'Blind-Zone Events', payload.metrics.blindZoneCount].map(csvCell).join(','));
  lines.push(['Metrics', 'Risk Events', payload.metrics.riskEventCount].map(csvCell).join(','));
  lines.push(['Metrics', 'Candidate Incidents', payload.metrics.incidentCandidateCount].map(csvCell).join(','));

  lines.push('');
  lines.push('CATEGORY,UNIQUE_TRACKS,FRAME_DETECTIONS');
  for (const [cls, counts] of Object.entries(payload.metrics.categoryCounts)) {
    lines.push([cls, counts.uniqueTracks, counts.frameDetections].map(csvCell).join(','));
  }

  lines.push('');
  lines.push('EVENT_ID,TIMESTAMP_SEC,CATEGORY,SEVERITY,TITLE,TRACK_IDS,RULE_STATUS,REVIEW_STATUS,REASON');
  for (const ev of payload.events) {
    lines.push(
      [
        ev.id,
        ev.timestampSec.toFixed(2),
        ev.category,
        ev.severity,
        ev.title,
        ev.involvedTrackIds.join(';'),
        ev.ruleStatus,
        ev.reviewStatus,
        ev.reason,
      ]
        .map(csvCell)
        .join(',')
    );
  }

  lines.push('');
  lines.push('INCIDENT_ID,TIMESTAMP_SEC,SEVERITY,REVIEW_STATUS,SOS_STATE,TITLE');
  for (const inc of payload.incidents) {
    lines.push(
      [
        inc.id,
        inc.timestampSec.toFixed(2),
        inc.severity,
        inc.reviewStatus,
        inc.sosSimulation?.state || 'none',
        inc.title,
      ]
        .map(csvCell)
        .join(',')
    );
  }

  lines.push('');
  lines.push('LIMITATIONS');
  for (const lim of payload.session.limitations) {
    lines.push(csvCell(lim));
  }

  return lines.join('\n');
}

export async function generatePdfReport(payload: AnalysisReportPayload): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ margin: 40, size: 'A4' });
    const chunks: Buffer[] = [];
    doc.on('data', (chunk: Buffer) => chunks.push(chunk));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    // Header
    doc.fillColor('#0B1E3F').fontSize(20).font('Helvetica-Bold').text('VahanKavach-Pulse Analysis Report');
    doc
      .fillColor('#475569')
      .fontSize(9.5)
      .font('Helvetica')
      .text('See the Risk. Warn in Time. Support a Faster Response.  |  IIT Madras CoERS Road Safety Hackathon');
    doc.moveDown(0.5);
    doc.strokeColor('#0EA5E9').lineWidth(1.5).moveTo(40, doc.y).lineTo(555, doc.y).stroke();
    doc.moveDown(0.8);

    // Session & Video metadata
    doc.fillColor('#0F172A').fontSize(12).font('Helvetica-Bold').text('1. Session & Video Metadata');
    doc.moveDown(0.3);
    doc.fontSize(9.5).font('Helvetica').fillColor('#1E293B');
    const pdfMovingCam =
      payload.config.cameraMode === 'in_vehicle' || Boolean(payload.metrics.speedQuality?.isMovingCamera);
    const calSummary = pdfMovingCam
      ? 'MOVING CAMERA — Stationary homography & km/h disabled'
      : payload.metrics.isCalibrated
      ? payload.config.calibration.mode === 'homography_4pt'
        ? `Calibrated (4-pt homography: ${payload.config.calibration.widthMeters ?? '?'}m x ${payload.config.calibration.lengthMeters ?? '?'}m)`
        : `Calibrated (2-pt linear: ${payload.config.calibration.distanceMeters} m ref)`
      : 'Uncalibrated (km/h unavailable)';
    const metaPairs: Array<[string, string]> = [
      ['Session ID', payload.session.id],
      ['Status', payload.session.status],
      ['Generated At', new Date(payload.generatedAt).toUTCString()],
      ['Source File', payload.video.originalName],
      ['Resolution / FPS / Codec', `${payload.video.width}x${payload.video.height}  |  ${payload.video.fps} fps  |  ${payload.video.codec}`],
      ['Duration', `${payload.video.durationSec.toFixed(2)} seconds`],
      ['Camera Mode / View', `${payload.config.cameraMode}  /  ${payload.config.cameraView}`],
      ['Calibration Status', calSummary],
      ['Configured Speed Limit', `${payload.config.speedLimitKmh} km/h`],
    ];
    for (const [k, v] of metaPairs) {
      doc.font('Helvetica-Bold').text(`${k}: `, { continued: true }).font('Helvetica').text(v);
    }

    doc.moveDown(0.8);
    doc.fillColor('#0F172A').fontSize(12).font('Helvetica-Bold').text('2. Summary Metrics');
    doc.moveDown(0.3);
    doc.fontSize(9.5).font('Helvetica').fillColor('#1E293B');
    doc.text(`Unique Tracked Objects: ${payload.metrics.uniqueTrackedObjects}`);
    doc.text(`Total Frame Detections: ${payload.metrics.totalFrameDetections}`);
    doc.text(
      `Average Detection Confidence: ${
        payload.metrics.avgConfidence !== null ? `${(payload.metrics.avgConfidence * 100).toFixed(1)}%` : 'N/A'
      }`
    );
    doc.text(
      `Average Speed: ${
        payload.metrics.avgSpeedKmh !== null
          ? `${payload.metrics.avgSpeedKmh} km/h (Max: ${payload.metrics.maxSpeedKmh ?? 'N/A'} km/h)`
          : `Unavailable (Uncalibrated)  |  Avg pixel displacement: ${payload.metrics.avgPixelSpeed ?? 'N/A'} px/s`
      }`
    );
    doc.text(
      `Overspeed Events: ${payload.metrics.overspeedCount}  |  Line Crossings: ${payload.metrics.crossingCount} (Pedestrians: ${payload.metrics.pedestrianCrossingCount})  |  Blind-Zone Events: ${payload.metrics.blindZoneCount}`
    );
    doc.text(
      `Risk Events: ${payload.metrics.riskEventCount}  |  Incident Candidates: ${payload.metrics.incidentCandidateCount}`
    );
    if (payload.metrics.speedQuality) {
      const sq = payload.metrics.speedQuality;
      doc.text(
        `Speed Quality: ${(sq.confidence || 'unavailable').toUpperCase()}  |  Accepted: ${sq.acceptedSamples}  |  Rejected: ${sq.rejectedSamples}  |  Stationary: ${sq.stationarySamples}`
      );
    }

    doc.moveDown(0.8);
    doc.fillColor('#0F172A').fontSize(12).font('Helvetica-Bold').text('3. Vehicle & Pedestrian Distribution');
    doc.moveDown(0.3);
    doc.fontSize(9.5).font('Helvetica').fillColor('#1E293B');
    for (const [cls, counts] of Object.entries(payload.metrics.categoryCounts)) {
      doc.text(
        `${cls.charAt(0).toUpperCase() + cls.slice(1)}:  ${counts.uniqueTracks} unique tracks  /  ${counts.frameDetections} frame detections`
      );
    }

    doc.moveDown(0.8);
    doc.fillColor('#0F172A').fontSize(12).font('Helvetica-Bold').text('4. Detected Risk & Safety Events');
    doc.moveDown(0.3);
    if (!payload.events.length) {
      doc.fontSize(9.5).font('Helvetica-Oblique').fillColor('#475569').text('No risk or crossing events were generated for this session.');
    } else {
      for (const ev of payload.events.slice(0, 20)) {
        if (doc.y > 700) doc.addPage();
        doc
          .fontSize(9.5)
          .font('Helvetica-Bold')
          .fillColor(ev.severity === 'high' ? '#B91C1C' : ev.severity === 'medium' ? '#B45309' : '#0369A1')
          .text(`[${ev.severity.toUpperCase()}] ${ev.timestampSec.toFixed(1)}s — ${ev.title}`);
        doc
          .fontSize(8.5)
          .font('Helvetica')
          .fillColor('#334155')
          .text(`Tracks: ${ev.involvedTrackIds.join(', ')}  |  Rule: ${ev.ruleStatus}  |  Review: ${ev.reviewStatus}`);
        doc.text(ev.reason);

        // Embed real evidence frame thumbnail if present on disk
        if (ev.evidenceUrl) {
          const fname = ev.evidenceUrl.split('/').pop();
          if (fname) {
            try {
              const imgPath = resolveSafeNestedPath(PATHS.frames, fname);
              if (fs.existsSync(imgPath)) {
                if (doc.y > 670) doc.addPage();
                doc.moveDown(0.2);
                doc.image(imgPath, { width: 150 });
              }
            } catch {
              // ignore missing thumbnail
            }
          }
        }
        doc.moveDown(0.5);
      }
    }

    if (doc.y > 680) doc.addPage();
    doc.moveDown(0.4);
    doc.fillColor('#0F172A').fontSize(12).font('Helvetica-Bold').text('5. Limitations & Safety Disclaimer');
    doc.moveDown(0.25);
    doc.fontSize(8.5).font('Helvetica').fillColor('#475569');
    for (const lim of payload.session.limitations) {
      doc.text(`• ${lim}`);
    }
    doc.moveDown(0.3);
    doc.font('Helvetica-Bold').fillColor('#B91C1C').text(payload.disclaimer);

    doc.end();
  });
}
