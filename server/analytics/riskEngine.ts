import type { EventCategory, ObjectClass, RiskSeverity } from '../../src/types/api.ts';
import type { DetectionWithSpeed, SpeedEventCandidate } from './speed.ts';
import type { CrossingEventCandidate } from './trajectory.ts';
import type { ZoneOccupancyCandidate } from './zones.ts';

export type LifecycleStage = 'observed_cue' | 'risk_candidate' | 'evidence_review';

export interface RiskEventCandidate {
  category: EventCategory;
  severity: RiskSeverity;
  timestampSec: number;
  title: string;
  reason: string;
  involvedTrackIds: number[];
  measurements: Record<string, number | string | boolean | null>;
  ruleStatus: string;
  confidence: number | null;
  promoteToIncident: boolean;
}

const VULNERABLE_CLASSES = new Set<ObjectClass>(['person', 'bicycle', 'motorcycle']);

export interface ImageSpaceGeometry {
  frameWidth: number;
  frameHeight: number;
  aspectRatio: number;
  centerDistPx: number;
  edgeGapPx: number;
  /** Center distance normalized by frame diagonal (aspect-ratio safe). */
  centerDistDiagRatio: number;
  /** Edge gap normalized by shorter frame side (aspect-ratio safe). */
  edgeGapShortSideRatio: number;
  /** Horizontal gap as fraction of frame width. */
  dxWidthRatio: number;
  /** Vertical gap as fraction of frame height. */
  dyHeightRatio: number;
}

/**
 * Computes aspect-ratio-corrected image-space distance between two normalized bounding boxes.
 * Never treats Euclidean distance in [0..1] space as a percentage of frame width.
 */
export function computeImageSpaceGeometry(
  a: { bbox: DetectionWithSpeed['bbox']; centerX: number; centerY: number },
  b: { bbox: DetectionWithSpeed['bbox']; centerX: number; centerY: number },
  frameWidth = 960,
  frameHeight = 540
): ImageSpaceGeometry {
  const safeW = Math.max(1, Number.isFinite(frameWidth) ? frameWidth : 960);
  const safeH = Math.max(1, Number.isFinite(frameHeight) ? frameHeight : 540);
  const shortSide = Math.min(safeW, safeH);
  const diag = Math.hypot(safeW, safeH);

  const dxCenterPx = (a.centerX - b.centerX) * safeW;
  const dyCenterPx = (a.centerY - b.centerY) * safeH;
  const centerDistPx = Math.hypot(dxCenterPx, dyCenterPx);

  const dxGapNorm = Math.max(0, Math.max(a.bbox.xmin - b.bbox.xmax, b.bbox.xmin - a.bbox.xmax));
  const dyGapNorm = Math.max(0, Math.max(a.bbox.ymin - b.bbox.ymax, b.bbox.ymin - a.bbox.ymax));
  const edgeGapPx = Math.hypot(dxGapNorm * safeW, dyGapNorm * safeH);

  return {
    frameWidth: safeW,
    frameHeight: safeH,
    aspectRatio: Number((safeW / safeH).toFixed(3)),
    centerDistPx: Number(centerDistPx.toFixed(1)),
    edgeGapPx: Number(edgeGapPx.toFixed(1)),
    centerDistDiagRatio: Number((centerDistPx / diag).toFixed(4)),
    edgeGapShortSideRatio: Number((edgeGapPx / shortSide).toFixed(4)),
    dxWidthRatio: Number(dxGapNorm.toFixed(4)),
    dyHeightRatio: Number(dyGapNorm.toFixed(4)),
  };
}

function bboxOverlapRatioMinArea(
  a: DetectionWithSpeed['bbox'],
  b: DetectionWithSpeed['bbox']
): number {
  const ix = Math.max(0, Math.min(a.xmax, b.xmax) - Math.max(a.xmin, b.xmin));
  const iy = Math.max(0, Math.min(a.ymax, b.ymax) - Math.max(a.ymin, b.ymin));
  const inter = ix * iy;
  if (inter <= 0) return 0;
  const areaA = Math.max(1e-6, (a.xmax - a.xmin) * (a.ymax - a.ymin));
  const areaB = Math.max(1e-6, (b.xmax - b.xmin) * (b.ymax - b.ymin));
  return inter / Math.min(areaA, areaB);
}

function isEgoCameraLabel(label?: string): boolean {
  if (!label) return false;
  return /\b(ego|rider'?s?\s+(arm|hand|motorcycle|bike|handlebar|dashboard)|own\s+(motorcycle|bike|scooter)|camera\s+bike|dashboard|handlebar)\b/i.test(
    label
  );
}

function isRescueOrAftermathLabel(label?: string): boolean {
  if (!label) return false;
  return /\b(fallen|lying|collapsed|crash|wreck|damaged|bystander|helper|rescu|assisting|lifting|aid)\b/i.test(
    label
  );
}

/**
 * Returns true when a person box is riding/seated on a motorcycle or bicycle box
 * (so we never emit false near-miss or collision alerts between a rider and their own bike).
 */
function isRiderOnTwoWheeler(a: DetectionWithSpeed, b: DetectionWithSpeed): boolean {
  const person = a.objectClass === 'person' ? a : b.objectClass === 'person' ? b : null;
  const bike =
    a.objectClass === 'motorcycle' || a.objectClass === 'bicycle'
      ? a
      : b.objectClass === 'motorcycle' || b.objectClass === 'bicycle'
      ? b
      : null;
  if (!person || !bike) return false;

  const lbl = (person.sourceLabel || '').toLowerCase();
  const isFallenOrHelper = /\b(fallen|lying|collapsed|bystander|pedestrian|helper|rescu|walk|stand)\b/.test(lbl);
  if (isFallenOrHelper) return false;

  const overlapRatio = bboxOverlapRatioMinArea(person.bbox, bike.bbox);
  const bikeW = Math.max(0.01, bike.bbox.xmax - bike.bbox.xmin);
  const horizOffset = Math.abs(person.centerX - bike.centerX);
  const isStacked =
    horizOffset <= bikeW * 0.65 &&
    person.bbox.ymax >= bike.bbox.ymin - 0.02 &&
    person.bbox.ymax <= bike.bbox.ymax + 0.02 &&
    person.bbox.ymin <= bike.centerY + 0.03;

  return (
    overlapRatio >= 0.42 ||
    (isStacked && overlapRatio >= 0.15) ||
    (/\b(rider|passenger)\b/.test(lbl) && overlapRatio >= 0.1)
  );
}

export interface VisualIncidentCueInput {
  timestampSec: number;
  cueType: 'fallen_vehicle' | 'fallen_person' | 'collision_impact' | 'roadside_rescue';
  severity: 'high' | 'medium';
  confidence: number;
  summary: string;
  isDimmedOrOutro?: boolean;
  frameQualityReason?: string | null;
}

const CUE_LABELS: Record<VisualIncidentCueInput['cueType'], string> = {
  fallen_vehicle: 'Fallen Vehicle Cue',
  fallen_person: 'Fallen Rider / Pedestrian Cue',
  collision_impact: 'Collision / Impact Cue',
  roadside_rescue: 'Roadside Rescue / Aftermath',
};

const EPISODE_WINDOW_SEC = 30;

interface CueEpisode {
  primaryCue: VisualIncidentCueInput;
  lastTimestampSec: number;
  cueTypes: Set<VisualIncidentCueInput['cueType']>;
  evidenceTimestamps: number[];
  maxConfidence: number;
  corroboratedImpact: boolean;
}

function isTimestampNear(ts: number, list: number[], toleranceSec = 0.6): boolean {
  return list.some((t) => Math.abs(t - ts) <= toleranceSec);
}

/**
 * Independent risk analysis engine.
 * Lifecycle separation:
 *   Observed Cue -> Risk Candidate -> Evidence Review -> Operator Confirmed / Rejected -> SOS Simulation
 * Guarantees:
 * - Aspect-ratio-corrected image-space distances (never mislabels normalized Euclidean distance as % width).
 * - Proximity alone NEVER produces a high-severity incident_candidate.
 * - Rescue-crowd / aftermath windows suppress false vehicle-person collision alerts.
 * - Dimmed/outro/overlay frames lower certainty and never promote to incident_candidate.
 * - Fallen vehicle alone stays a Risk Candidate (not automatically confirmed as a collision).
 * - Episode-window deduplication merges ongoing aftermath frames instead of repeating alerts.
 */
export function evaluateRiskEvents(params: {
  detections: DetectionWithSpeed[];
  speedEvents: SpeedEventCandidate[];
  crossingEvents: CrossingEventCandidate[];
  zoneEvents: ZoneOccupancyCandidate[];
  visualIncidentCues?: VisualIncidentCueInput[];
  isCalibrated: boolean;
  speedLimitKmh: number;
  frameWidth?: number;
  frameHeight?: number;
  dimmedTimestamps?: number[];
  isMovingCamera?: boolean;
}): RiskEventCandidate[] {
  const {
    detections,
    speedEvents,
    crossingEvents,
    zoneEvents,
    visualIncidentCues = [],
    isCalibrated,
    speedLimitKmh,
    frameWidth = 960,
    frameHeight = 540,
    dimmedTimestamps = [],
    isMovingCamera = false,
  } = params;

  const candidates: RiskEventCandidate[] = [];
  const rescueWindows: Array<{ start: number; end: number }> = [];

  // Track continuity map (how many distinct frames each trackId was observed in, & uncertainty count)
  const trackFrameCounts = new Map<number, number>();
  const trackUncertain = new Map<number, number>();
  const frameHasRescueObjects = new Set<number>();

  const frameRescueCounts = new Map<number, number>();
  for (const d of detections) {
    if (d.isInterpolated) continue;
    trackFrameCounts.set(d.trackId, (trackFrameCounts.get(d.trackId) || 0) + 1);
    if ((d as { uncertainAssociation?: boolean }).uncertainAssociation) {
      trackUncertain.set(d.trackId, (trackUncertain.get(d.trackId) || 0) + 1);
    }
    if (isRescueOrAftermathLabel(d.sourceLabel)) {
      frameRescueCounts.set(d.frameIndex, (frameRescueCounts.get(d.frameIndex) || 0) + 1);
    }
  }
  for (const [fIdx, cnt] of frameRescueCounts.entries()) {
    if (cnt >= 2) frameHasRescueObjects.add(fIdx);
  }

  // 0. Real visual incident cues with outro filtering & episode-window deduplication
  const sortedCues = [...visualIncidentCues].sort((a, b) => a.timestampSec - b.timestampSec);
  const episodes: CueEpisode[] = [];

  for (const cue of sortedCues) {
    const isDimmed = Boolean(cue.isDimmedOrOutro) || isTimestampNear(cue.timestampSec, dimmedTimestamps);

    if (!isDimmed && (cue.cueType === 'roadside_rescue' || cue.cueType === 'fallen_vehicle' || cue.cueType === 'fallen_person')) {
      rescueWindows.push({ start: cue.timestampSec - 2.0, end: cue.timestampSec + 25.0 });
    }

    // Dimmed / outro / overlay cards are retained strictly as low-severity uncertain observations
    if (isDimmed) {
      candidates.push({
        category: 'near_miss',
        severity: 'low',
        timestampSec: cue.timestampSec,
        title: `Uncertain Frame Cue (Dimmed / Overlay) — ${CUE_LABELS[cue.cueType]}`,
        reason: `${cue.summary} (${cue.frameQualityReason || 'Frame flagged as dimmed/outro overlay — excluded from incident promotion.'})`,
        involvedTrackIds: [],
        measurements: {
          cueType: cue.cueType,
          visualConfidence: cue.confidence,
          lifecycleStage: 'observed_cue' as LifecycleStage,
          isDimmedOrOutro: true,
          ttc: 'Unavailable (low-certainty overlay/dimmed frame)',
        },
        ruleStatus: 'Suppressed — Dimmed / Overlay Frame',
        confidence: Math.min(0.45, cue.confidence),
        promoteToIncident: false,
      });
      continue;
    }

    // Merge into an active episode within EPISODE_WINDOW_SEC to prevent duplicate aftermath spam
    const activeEp = episodes.find(
      (ep) => cue.timestampSec - ep.lastTimestampSec <= EPISODE_WINDOW_SEC
    );
    if (activeEp) {
      activeEp.lastTimestampSec = cue.timestampSec;
      activeEp.cueTypes.add(cue.cueType);
      activeEp.evidenceTimestamps.push(cue.timestampSec);
      activeEp.maxConfidence = Math.max(activeEp.maxConfidence, cue.confidence);
      if (cue.cueType === 'collision_impact') {
        activeEp.corroboratedImpact = true;
        // Prefer collision_impact as headline if discovered inside same episode
        if (activeEp.primaryCue.cueType !== 'collision_impact') {
          activeEp.primaryCue = cue;
        }
      }
      continue;
    }

    episodes.push({
      primaryCue: cue,
      lastTimestampSec: cue.timestampSec,
      cueTypes: new Set([cue.cueType]),
      evidenceTimestamps: [cue.timestampSec],
      maxConfidence: cue.confidence,
      corroboratedImpact: cue.cueType === 'collision_impact',
    });
  }

  // Emit one structured candidate per episode
  for (const ep of episodes) {
    const cue = ep.primaryCue;
    const isRescueOnly = ep.cueTypes.size === 1 && ep.cueTypes.has('roadside_rescue');
    const isFallenVehicleOnly = ep.cueTypes.size === 1 && ep.cueTypes.has('fallen_vehicle');
    const evidenceFramesCount = ep.evidenceTimestamps.length;

    const frameTracks = detections
      .filter(
        (d) =>
          !d.isInterpolated &&
          Math.abs(d.timestampSec - cue.timestampSec) < 0.45 &&
          !isEgoCameraLabel(d.sourceLabel)
      )
      .slice(0, 6)
      .map((d) => d.trackId);

    const hasMultipleEvidence = evidenceFramesCount >= 2 || ep.cueTypes.size >= 2;
    const severity: RiskSeverity = isRescueOnly
      ? 'medium'
      : ep.corroboratedImpact && hasMultipleEvidence
      ? 'high'
      : cue.cueType === 'fallen_person' && hasMultipleEvidence
      ? 'high'
      : 'medium';

    const lifecycleStage: LifecycleStage = isRescueOnly
      ? 'observed_cue'
      : hasMultipleEvidence || ep.corroboratedImpact
      ? 'evidence_review'
      : 'risk_candidate';

    const title = isRescueOnly
      ? `Observed Cue — ${CUE_LABELS[cue.cueType]}`
      : isFallenVehicleOnly
      ? `Risk Candidate — Fallen Vehicle (Unconfirmed Collision)`
      : `Candidate Incident — ${CUE_LABELS[cue.cueType]}`;

    const reasonSuffix = isFallenVehicleOnly
      ? ' (Single fallen-vehicle cue — NOT automatically confirmed as a collision; requires operator review.)'
      : isRescueOnly
      ? ' (Post-incident rescue/aftermath observation — requires operator review before linking.)'
      : ' (Visual evidence cue — NOT a confirmed accident; requires human operator review.)';

    candidates.push({
      category: isRescueOnly ? 'near_miss' : 'incident_candidate',
      severity,
      timestampSec: cue.timestampSec,
      title,
      reason: `${cue.summary}${reasonSuffix}`,
      involvedTrackIds: Array.from(new Set(frameTracks)),
      measurements: {
        cueType: cue.cueType,
        corroboratingCues: Array.from(ep.cueTypes).join(', '),
        evidenceFrameCount: evidenceFramesCount,
        visualConfidence: Number(ep.maxConfidence.toFixed(3)),
        lifecycleStage,
        isMovingCamera,
        ttc: 'Unavailable (monocular sampled frame cue)',
      },
      ruleStatus:
        evidenceFramesCount > 1
          ? `Visual Cue Episode (${evidenceFramesCount} frames merged)`
          : 'Visual Frame Incident Cue',
      confidence: Number(ep.maxConfidence.toFixed(3)),
      promoteToIncident: !isRescueOnly,
    });
  }

  // 1. Overspeed events (only emitted when calibrated AND stationary camera)
  if (isCalibrated && !isMovingCamera) {
    for (const se of speedEvents) {
      if (!se.isOverspeed || se.speedKmh === null) continue;
      const ratio = se.speedKmh / Math.max(1, speedLimitKmh);
      const severity: RiskSeverity = ratio >= 1.25 ? 'high' : 'medium';
      candidates.push({
        category: 'overspeed',
        severity,
        timestampSec: se.timestampSec,
        title: `Overspeed Event — ${se.speedKmh} km/h (Limit: ${speedLimitKmh})`,
        reason: `Calibrated displacement for ${se.objectClass} Track #${se.trackId} exceeded configured speed limit (${speedLimitKmh} km/h).`,
        involvedTrackIds: [se.trackId],
        measurements: {
          speedKmh: se.speedKmh,
          speedLimitKmh,
          pixelSpeedPxPerSec: se.pixelSpeedPxPerSec,
          lifecycleStage: 'risk_candidate' as LifecycleStage,
          ttc: 'Unavailable (requires validated 3D camera geometry)',
        },
        ruleStatus: 'Calibrated Speed Rule',
        confidence: null,
        promoteToIncident: severity === 'high',
      });
    }
  }

  // 2. Virtual line crossings
  for (const ce of crossingEvents) {
    candidates.push({
      category: ce.isPedestrian ? 'pedestrian_crossing' : 'zone_crossing',
      severity: ce.isPedestrian ? 'medium' : 'low',
      timestampSec: ce.timestampSec,
      title: ce.isPedestrian
        ? `Pedestrian Crossing — Track #${ce.trackId}`
        : `Line Crossing — ${ce.objectClass} #${ce.trackId}`,
      reason: `Tracked object trajectory intersected configured line "${ce.lineName}".`,
      involvedTrackIds: [ce.trackId],
      measurements: {
        lineName: ce.lineName,
        objectClass: ce.objectClass,
        lifecycleStage: 'observed_cue' as LifecycleStage,
      },
      ruleStatus: 'Virtual Line Intersection',
      confidence: null,
      promoteToIncident: false,
    });
  }

  // 3. Blind-zone occupancy events (in-vehicle side/rear only)
  for (const ze of zoneEvents) {
    candidates.push({
      category: 'blind_zone',
      severity: VULNERABLE_CLASSES.has(ze.objectClass) ? 'high' : 'medium',
      timestampSec: ze.timestampSec,
      title: `Blind-Zone Occupancy (${ze.zoneLabel} side) — ${ze.objectClass}`,
      reason: `Ground contact point of ${ze.objectClass} Track #${ze.trackId} entered configured ${ze.zoneLabel} blind-zone polygon.`,
      involvedTrackIds: [ze.trackId],
      measurements: {
        zone: ze.zoneLabel,
        objectClass: ze.objectClass,
        lifecycleStage: 'risk_candidate' as LifecycleStage,
        ttc: 'Unavailable (monocular side/rear camera)',
      },
      ruleStatus: 'Configured Polygon Occupancy',
      confidence: ze.confidence,
      promoteToIncident: false, // occupancy alert alone stays in review timeline, not auto-incident
    });
  }

  // 4. Aspect-ratio-corrected proximity & convergence checks
  //    RULE: Proximity alone NEVER promotes to a high-severity incident_candidate.
  const byFrame = new Map<number, DetectionWithSpeed[]>();
  for (const d of detections) {
    if (d.isInterpolated) continue;
    const arr = byFrame.get(d.frameIndex) || [];
    arr.push(d);
    byFrame.set(d.frameIndex, arr);
  }

  const pairPrevDist = new Map<string, number>();
  const emittedPairs = new Set<string>();
  const frameIndices = Array.from(byFrame.keys()).sort((a, b) => a - b);

  // Build quick lookup for abrupt calibrated deceleration per track/timestamp
  const prevSpeedByTrack = new Map<number, { ts: number; kmh: number }>();
  const abruptDecelKeys = new Set<string>();
  if (isCalibrated && !isMovingCamera) {
    const sortedForDecel = [...detections]
      .filter((d) => !d.isInterpolated && d.speedKmh !== null)
      .sort((a, b) => a.timestampSec - b.timestampSec);
    for (const d of sortedForDecel) {
      const prev = prevSpeedByTrack.get(d.trackId);
      if (prev && d.timestampSec > prev.ts) {
        const dt = d.timestampSec - prev.ts;
        const decelMps2 = (prev.kmh - (d.speedKmh ?? 0)) / 3.6 / dt;
        if (dt <= 3.0 && decelMps2 >= 6.0 && prev.kmh >= 20) {
          abruptDecelKeys.add(`${d.frameIndex}:${d.trackId}`);
        }
      }
      prevSpeedByTrack.set(d.trackId, { ts: d.timestampSec, kmh: d.speedKmh ?? 0 });
    }
  }

  const isInRescueWindow = (frameIndex: number, ts: number): boolean => {
    if (frameHasRescueObjects.has(frameIndex)) return true;
    return rescueWindows.some((w) => ts >= w.start && ts <= w.end);
  };

  for (const frameIndex of frameIndices) {
    const frameDets = byFrame.get(frameIndex) || [];
    const frameTs = frameDets[0]?.timestampSec ?? 0;
    const suppressedDim = isTimestampNear(frameTs, dimmedTimestamps);
    if (suppressedDim) continue;

    const rescueContext = isInRescueWindow(frameIndex, frameTs);

    for (let i = 0; i < frameDets.length; i++) {
      for (let j = i + 1; j < frameDets.length; j++) {
        const a = frameDets[i];
        const b = frameDets[j];
        if (isEgoCameraLabel(a.sourceLabel) || isEgoCameraLabel(b.sourceLabel)) continue;
        if (isRiderOnTwoWheeler(a, b)) continue;

        const bothPeople = a.objectClass === 'person' && b.objectClass === 'person';
        if (bothPeople) continue;

        // Suppress false collision proximity alerts caused by helpers/bystanders crowding a fallen vehicle
        if (
          rescueContext &&
          (a.objectClass === 'person' || b.objectClass === 'person' || isRescueOrAftermathLabel(a.sourceLabel) || isRescueOrAftermathLabel(b.sourceLabel))
        ) {
          continue;
        }

        const idLo = Math.min(a.trackId, b.trackId);
        const idHi = Math.max(a.trackId, b.trackId);
        const pairKey = `${idLo}-${idHi}`;

        const geom = computeImageSpaceGeometry(a, b, frameWidth, frameHeight);
        const prevRatio = pairPrevDist.get(pairKey);
        pairPrevDist.set(pairKey, geom.centerDistDiagRatio);

        const aVuln = VULNERABLE_CLASSES.has(a.objectClass);
        const bVuln = VULNERABLE_CLASSES.has(b.objectClass);
        const involvesVRU = aVuln !== bVuln || (a.objectClass === 'motorcycle' && b.objectClass === 'person');

        const isConverging = prevRatio !== undefined && geom.centerDistDiagRatio < prevRatio - 0.018;
        // Thresholds expressed in aspect-ratio-safe frame-diagonal ratio & short-side gap ratio
        const closeDiagThreshold = involvesVRU ? 0.115 : 0.075;
        const tightEdgeThreshold = involvesVRU ? 0.025 : 0.015;

        if (geom.centerDistDiagRatio > closeDiagThreshold || emittedPairs.has(pairKey)) continue;
        if (!isConverging && geom.edgeGapShortSideRatio > tightEdgeThreshold) continue;

        // Track continuity check: suppress noisy single-frame ID-switch proximity triggers
        const aFrames = trackFrameCounts.get(a.trackId) || 1;
        const bFrames = trackFrameCounts.get(b.trackId) || 1;
        const hasContinuity = aFrames >= 2 && bFrames >= 2;
        const uncertainTrack = (trackUncertain.get(a.trackId) || 0) > 0 || (trackUncertain.get(b.trackId) || 0) > 0;

        // Require corroborating physical deceleration OR active visual cue on same frame for incident_candidate
        const hasAbruptDecel =
          abruptDecelKeys.has(`${frameIndex}:${a.trackId}`) ||
          abruptDecelKeys.has(`${frameIndex}:${b.trackId}`);
        const hasSameFrameCue = sortedCues.some(
          (c) => !c.isDimmedOrOutro && Math.abs(c.timestampSec - a.timestampSec) <= 1.0 && c.cueType !== 'roadside_rescue'
        );

        const corroborated =
          hasContinuity && !uncertainTrack && (hasAbruptDecel || hasSameFrameCue) && isConverging;

        // Proximity alone NEVER produces high severity or incident_candidate promotion!
        const severity: RiskSeverity = corroborated
          ? 'high'
          : involvesVRU && isConverging && hasContinuity && geom.edgeGapShortSideRatio < 0.02
          ? 'medium'
          : 'low';

        if (severity === 'low') continue;

        emittedPairs.add(pairKey);
        const avgConf = Number(((a.confidence + b.confidence) / 2).toFixed(2));
        const pctDiag = (geom.centerDistDiagRatio * 100).toFixed(1);
        const pctShortEdge = (geom.edgeGapShortSideRatio * 100).toFixed(1);

        candidates.push({
          category: corroborated ? 'incident_candidate' : 'near_miss',
          severity,
          timestampSec: a.timestampSec,
          title: corroborated
            ? `Candidate Incident — ${a.objectClass} #${a.trackId} & ${b.objectClass} #${b.trackId}`
            : `Near-Miss Candidate — ${a.objectClass} #${a.trackId} & ${b.objectClass} #${b.trackId}`,
          reason: corroborated
            ? `Corroborated converging proximity (${pctDiag}% of frame diagonal; ${geom.edgeGapPx} px gap) with ${hasAbruptDecel ? 'abrupt deceleration' : 'frame-level visual incident cue'}. Bounding-box overlap is NOT a confirmed collision; requires operator review.`
            : `Aspect-ratio-corrected close proximity (${pctDiag}% of frame diagonal; ${pctShortEdge}% of short side / ${geom.edgeGapPx} px gap) between ${a.objectClass} and ${b.objectClass}${isConverging ? ' with converging motion' : ''}. Proximity alone is not promoted to an incident.`,
          involvedTrackIds: [a.trackId, b.trackId],
          measurements: {
            centerDistPx: geom.centerDistPx,
            edgeGapPx: geom.edgeGapPx,
            centerDistDiagRatio: geom.centerDistDiagRatio,
            edgeGapShortSideRatio: geom.edgeGapShortSideRatio,
            aspectRatio: geom.aspectRatio,
            frameWidth: geom.frameWidth,
            frameHeight: geom.frameHeight,
            converging: isConverging,
            vruInvolved: involvesVRU,
            abruptDecel: hasAbruptDecel,
            hasContinuity,
            uncertainTrack,
            lifecycleStage: (corroborated ? 'evidence_review' : 'risk_candidate') as LifecycleStage,
            ttc: 'Unavailable (requires calibrated 3D depth & trajectory)',
          },
          ruleStatus: corroborated
            ? 'Corroborated Convergence + Evidence Rule'
            : 'Aspect-Corrected Proximity Rule (Non-Incident)',
          confidence: avgConf,
          promoteToIncident: corroborated,
        });
      }
    }
  }

  candidates.sort((a, b) => a.timestampSec - b.timestampSec);
  const nonNearMiss = candidates.filter((c) => c.category !== 'near_miss');
  const nearMisses = candidates
    .filter((c) => c.category === 'near_miss')
    .sort(
      (a, b) =>
        Number(a.measurements.edgeGapShortSideRatio ?? 1) -
        Number(b.measurements.edgeGapShortSideRatio ?? 1)
    )
    .slice(0, 10);

  return [...nonNearMiss, ...nearMisses].sort((a, b) => a.timestampSec - b.timestampSec);
}
