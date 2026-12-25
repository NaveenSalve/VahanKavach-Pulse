import type { EventCategory, ObjectClass, RiskSeverity } from '../../src/types/api.ts';
import type { DetectionWithSpeed, SpeedEventCandidate } from './speed.ts';
import type { CrossingEventCandidate } from './trajectory.ts';
import type { ZoneOccupancyCandidate } from './zones.ts';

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

function bboxDistanceNormalized(
  a: DetectionWithSpeed['bbox'],
  b: DetectionWithSpeed['bbox']
): number {
  const dx = Math.max(0, Math.max(a.xmin - b.xmax, b.xmin - a.xmax));
  const dy = Math.max(0, Math.max(a.ymin - b.ymax, b.ymin - a.ymax));
  return Math.hypot(dx, dy);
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

  return overlapRatio >= 0.42 || (isStacked && overlapRatio >= 0.15) || /\b(rider|passenger)\b/.test(lbl) && overlapRatio >= 0.1;
}

export interface VisualIncidentCueInput {
  timestampSec: number;
  cueType: 'fallen_vehicle' | 'fallen_person' | 'collision_impact' | 'roadside_rescue';
  severity: 'high' | 'medium';
  confidence: number;
  summary: string;
}

const CUE_LABELS: Record<VisualIncidentCueInput['cueType'], string> = {
  fallen_vehicle: 'Fallen Vehicle Detected',
  fallen_person: 'Fallen Rider / Pedestrian',
  collision_impact: 'Collision / Impact Cue',
  roadside_rescue: 'Roadside Rescue / Aftermath',
};

/**
 * Independent risk analysis engine.
 * Rules:
 * - Never classifies bounding-box overlap as a confirmed accident.
 * - Excludes rider-on-own-two-wheeler and ego-camera foreground detections.
 * - Does not output time-to-collision (TTC) without validated 3D geometry (labels TTC unavailable).
 * - Flags near-miss candidates and incident candidates strictly from proximity, VRU involvement,
 *   relative convergence across frames, calibrated overspeed, configured blind-zone occupancy,
 *   and grounded frame-level visual incident cues (fallen vehicle/person, impact, rescue).
 */
export function evaluateRiskEvents(params: {
  detections: DetectionWithSpeed[];
  speedEvents: SpeedEventCandidate[];
  crossingEvents: CrossingEventCandidate[];
  zoneEvents: ZoneOccupancyCandidate[];
  visualIncidentCues?: VisualIncidentCueInput[];
  isCalibrated: boolean;
  speedLimitKmh: number;
}): RiskEventCandidate[] {
  const {
    detections,
    speedEvents,
    crossingEvents,
    zoneEvents,
    visualIncidentCues = [],
    isCalibrated,
    speedLimitKmh,
  } = params;
  const candidates: RiskEventCandidate[] = [];

  // 0. Real visual incident cues (e.g., single-vehicle scooter fall, fallen rider, impact, rescue)
  const emittedCueTimes = new Map<string, number>();
  for (const cue of [...visualIncidentCues].sort((a, b) => a.timestampSec - b.timestampSec)) {
    const lastTime = emittedCueTimes.get(cue.cueType);
    // Deduplicate same cue type within 12 seconds so one stationary aftermath isn't repeated
    if (lastTime !== undefined && cue.timestampSec - lastTime < 12) continue;
    emittedCueTimes.set(cue.cueType, cue.timestampSec);

    const frameTracks = detections
      .filter((d) => Math.abs(d.timestampSec - cue.timestampSec) < 0.35 && !isEgoCameraLabel(d.sourceLabel))
      .slice(0, 6)
      .map((d) => d.trackId);

    candidates.push({
      category: 'incident_candidate',
      severity: cue.severity,
      timestampSec: cue.timestampSec,
      title: `Candidate Incident — ${CUE_LABELS[cue.cueType]}`,
      reason: `${cue.summary} (Visual frame cue — requires human operator review before confirming.)`,
      involvedTrackIds: Array.from(new Set(frameTracks)),
      measurements: {
        cueType: cue.cueType,
        visualConfidence: cue.confidence,
        ttc: 'Unavailable (single-frame visual cue)',
      },
      ruleStatus: 'Visual Frame Incident Cue',
      confidence: cue.confidence,
      promoteToIncident: true,
    });
  }

  // 1. Overspeed events (only emitted when calibrated)
  if (isCalibrated) {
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
        ttc: 'Unavailable (monocular side/rear camera)',
      },
      ruleStatus: 'Configured Polygon Occupancy',
      confidence: ze.confidence,
      promoteToIncident: VULNERABLE_CLASSES.has(ze.objectClass),
    });
  }

  // 4. Proximity & convergence near-miss / candidate incident checks
  const byFrame = new Map<number, DetectionWithSpeed[]>();
  for (const d of detections) {
    const arr = byFrame.get(d.frameIndex) || [];
    arr.push(d);
    byFrame.set(d.frameIndex, arr);
  }

  const pairPrevDist = new Map<string, number>();
  const emittedPairs = new Set<string>();
  const frameIndices = Array.from(byFrame.keys()).sort((a, b) => a - b);

  for (const frameIndex of frameIndices) {
    const frameDets = byFrame.get(frameIndex) || [];
    for (let i = 0; i < frameDets.length; i++) {
      for (let j = i + 1; j < frameDets.length; j++) {
        const a = frameDets[i];
        const b = frameDets[j];
        if (isEgoCameraLabel(a.sourceLabel) || isEgoCameraLabel(b.sourceLabel)) continue;
        if (isRiderOnTwoWheeler(a, b)) continue;

        const idLo = Math.min(a.trackId, b.trackId);
        const idHi = Math.max(a.trackId, b.trackId);
        const pairKey = `${idLo}-${idHi}`;

        const aVuln = VULNERABLE_CLASSES.has(a.objectClass);
        const bVuln = VULNERABLE_CLASSES.has(b.objectClass);
        // Prioritize vulnerable road user + motor vehicle conflicts, or very close vehicle-vehicle pairs
        const bothPeople = a.objectClass === 'person' && b.objectClass === 'person';
        if (bothPeople) continue;

        const centerDist = Math.hypot(a.centerX - b.centerX, a.centerY - b.centerY);
        const edgeDist = bboxDistanceNormalized(a.bbox, b.bbox);
        const prevCenterDist = pairPrevDist.get(pairKey);
        pairPrevDist.set(pairKey, centerDist);

        const isConverging = prevCenterDist !== undefined && centerDist < prevCenterDist - 0.02;
        const involvesVRU = aVuln !== bVuln || (a.objectClass === 'motorcycle' && b.objectClass === 'person');
        const closeThreshold = involvesVRU ? 0.13 : 0.085;

        if (centerDist > closeThreshold || emittedPairs.has(pairKey)) continue;
        // Require either very tight gap or active convergence to avoid flagging parked/adjacent queued cars
        if (!isConverging && edgeDist > 0.02) continue;

        const severity: RiskSeverity =
          edgeDist < 0.012 && involvesVRU && isConverging
            ? 'high'
            : involvesVRU && (edgeDist < 0.025 || isConverging)
            ? 'medium'
            : isConverging && edgeDist < 0.015
            ? 'medium'
            : 'low';

        if (severity === 'low') continue;

        emittedPairs.add(pairKey);
        const isIncidentCandidate = severity === 'high';
        const avgConf = Number(((a.confidence + b.confidence) / 2).toFixed(2));

        candidates.push({
          category: isIncidentCandidate ? 'incident_candidate' : 'near_miss',
          severity,
          timestampSec: a.timestampSec,
          title: isIncidentCandidate
            ? `Candidate Incident — ${a.objectClass} #${a.trackId} & ${b.objectClass} #${b.trackId}`
            : `Near-Miss Candidate — ${a.objectClass} #${a.trackId} & ${b.objectClass} #${b.trackId}`,
          reason: isIncidentCandidate
            ? `Converging close proximity between vulnerable road user and vehicle. Bounding-box overlap is NOT a confirmed collision; requires operator review.`
            : `Close normalized proximity (${(centerDist * 100).toFixed(1)}% of frame width) detected between ${a.objectClass} and ${b.objectClass}${isConverging ? ' with converging motion across sampled frames' : ''}.`,
          involvedTrackIds: [a.trackId, b.trackId],
          measurements: {
            normalizedCenterDistance: Number(centerDist.toFixed(3)),
            normalizedEdgeGap: Number(edgeDist.toFixed(3)),
            converging: isConverging,
            vruInvolved: involvesVRU,
            ttc: 'Unavailable (requires calibrated 3D depth & trajectory)',
          },
          ruleStatus: isIncidentCandidate ? 'Convergence + Proximity Candidate Rule' : 'Proximity Conflict Rule',
          confidence: avgConf,
          promoteToIncident: isIncidentCandidate,
        });
      }
    }
  }

  candidates.sort((a, b) => a.timestampSec - b.timestampSec);
  // Keep all high/overspeed/crossing/blind-zone events, cap routine near-miss noise cleanly
  const nonNearMiss = candidates.filter((c) => c.category !== 'near_miss');
  const nearMisses = candidates
    .filter((c) => c.category === 'near_miss')
    .sort((a, b) => Number(a.measurements.normalizedEdgeGap ?? 1) - Number(b.measurements.normalizedEdgeGap ?? 1))
    .slice(0, 12);

  return [...nonNearMiss, ...nearMisses].sort((a, b) => a.timestampSec - b.timestampSec);
}
