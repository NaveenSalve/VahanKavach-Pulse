import type {
  BlindZoneOccupant,
  BlindZonePolygon,
  CameraMode,
  CameraView,
  NormalizedPoint,
  ObjectClass,
} from '../../src/types/api.ts';
import type { DetectionWithSpeed } from './speed.ts';

export interface ZoneOccupancyCandidate {
  zoneId: string;
  zoneLabel: 'left' | 'right' | 'rear';
  trackId: number;
  objectClass: ObjectClass;
  timestampSec: number;
  confidence: number;
}

export function isBlindZoneSupported(cameraMode: CameraMode, cameraView: CameraView): boolean {
  return (
    cameraMode === 'in_vehicle' &&
    (cameraView === 'side_left' || cameraView === 'side_right' || cameraView === 'rear')
  );
}

/**
 * Validates that a blind-zone polygon has at least 3 finite vertices within [0, 1]
 * and non-degenerate area (rejects collinear or tiny accidental polygons).
 */
export function isValidBlindZonePolygon(
  points: unknown
): { valid: boolean; reason?: string; area?: number } {
  if (!Array.isArray(points) || points.length < 3) {
    return { valid: false, reason: 'Blind-zone polygon must contain at least 3 vertices.' };
  }
  if (points.length > 12) {
    return { valid: false, reason: 'Blind-zone polygon cannot exceed 12 vertices.' };
  }
  const pts: NormalizedPoint[] = [];
  for (const raw of points) {
    if (!raw || typeof raw !== 'object') {
      return { valid: false, reason: 'Blind-zone vertex must be an {x, y} object.' };
    }
    const x = Number((raw as { x?: unknown }).x);
    const y = Number((raw as { y?: unknown }).y);
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
      return { valid: false, reason: 'Blind-zone coordinates must be finite numbers.' };
    }
    if (x < 0 || x > 1 || y < 0 || y > 1) {
      return { valid: false, reason: 'Blind-zone coordinates must be normalized within [0, 1].' };
    }
    pts.push({ x, y });
  }
  // Shoelace area
  let area2 = 0;
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % pts.length];
    area2 += a.x * b.y - b.x * a.y;
  }
  const area = Math.abs(area2) / 2;
  if (area < 0.002) {
    return {
      valid: false,
      area: Number(area.toFixed(5)),
      reason: 'Blind-zone polygon area is degenerate or too small (must cover >= 0.2% of frame).',
    };
  }
  return { valid: true, area: Number(area.toFixed(5)) };
}

/**
 * Standard ray-casting point-in-polygon check on normalized coordinates.
 */
function pointInPolygon(pt: NormalizedPoint, polygon: NormalizedPoint[]): boolean {
  if (polygon.length < 3) return false;
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const xi = polygon[i].x;
    const yi = polygon[i].y;
    const xj = polygon[j].x;
    const yj = polygon[j].y;

    const intersect =
      yi > pt.y !== yj > pt.y && pt.x < ((xj - xi) * (pt.y - yi)) / (yj - yi + 1e-9) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

/**
 * Tracks object entering, dwelling inside (triggering warning at >= 1.0s), and exiting configured blind zones.
 */
export function computeBlindZoneOccupants(
  detections: DetectionWithSpeed[],
  cameraMode: CameraMode,
  cameraView: CameraView,
  blindZones: BlindZonePolygon[]
): BlindZoneOccupant[] {
  if (!isBlindZoneSupported(cameraMode, cameraView) || !blindZones.length) return [];

  const validZones = blindZones.filter((z) => isValidBlindZonePolygon(z.points).valid);
  if (!validZones.length) return [];

  const maxTimestamp = detections.reduce((m, d) => Math.max(m, d.timestampSec), 0);
  const grouped = new Map<string, BlindZoneOccupant>();

  for (const det of [...detections].sort((a, b) => a.timestampSec - b.timestampSec)) {
    const groundPt: NormalizedPoint = {
      x: (det.bbox.xmin + det.bbox.xmax) / 2,
      y: det.bbox.ymax,
    };
    const centerPt: NormalizedPoint = { x: det.centerX, y: det.centerY };

    for (const zone of validZones) {
      if (pointInPolygon(groundPt, zone.points) || pointInPolygon(centerPt, zone.points)) {
        const key = `${zone.id}:${det.trackId}`;
        const existing = grouped.get(key);
        if (!existing) {
          grouped.set(key, {
            zoneId: zone.id,
            zoneLabel: zone.label,
            trackId: det.trackId,
            objectClass: det.objectClass,
            enteredAtSec: Number(det.timestampSec.toFixed(2)),
            lastSeenAtSec: Number(det.timestampSec.toFixed(2)),
            dwellSec: 0,
            status: 'entering',
            confidence: det.confidence,
          });
        } else {
          existing.lastSeenAtSec = Number(det.timestampSec.toFixed(2));
          existing.dwellSec = Number(Math.max(0, existing.lastSeenAtSec - existing.enteredAtSec).toFixed(1));
          existing.confidence = Math.max(existing.confidence, det.confidence);
        }
      }
    }
  }

  const out: BlindZoneOccupant[] = [];
  for (const occ of grouped.values()) {
    const activeNearEnd = maxTimestamp - occ.lastSeenAtSec <= 2.2;
    occ.status = !activeNearEnd
      ? 'exited'
      : occ.dwellSec >= 1.0
      ? 'dwelling_warning'
      : 'entering';
    out.push(occ);
  }
  return out.sort((a, b) => b.lastSeenAtSec - a.lastSeenAtSec);
}

/**
 * Evaluates configured blind-zone polygons ONLY for in-vehicle side/rear camera views.
 * Never claims blind-zone monitoring from roadside CCTV or front dashcam footage.
 */
export function detectBlindZoneOccupancy(
  detections: DetectionWithSpeed[],
  cameraMode: CameraMode,
  cameraView: CameraView,
  blindZones: BlindZonePolygon[]
): ZoneOccupancyCandidate[] {
  const occupants = computeBlindZoneOccupants(detections, cameraMode, cameraView, blindZones);
  return occupants.map((o) => ({
    zoneId: o.zoneId,
    zoneLabel: o.zoneLabel,
    trackId: o.trackId,
    objectClass: o.objectClass,
    timestampSec: o.enteredAtSec,
    confidence: o.confidence,
  }));
}
