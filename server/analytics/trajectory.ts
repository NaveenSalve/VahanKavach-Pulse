import type { CrossingLineConfig, NormalizedPoint, ObjectClass } from '../../src/types/api.ts';
import type { DetectionWithSpeed } from './speed.ts';

export interface CrossingEventCandidate {
  trackId: number;
  objectClass: ObjectClass;
  timestampSec: number;
  lineName: string;
  isPedestrian: boolean;
}

function orientation(a: NormalizedPoint, b: NormalizedPoint, c: NormalizedPoint): number {
  return (b.y - a.y) * (c.x - b.x) - (b.x - a.x) * (c.y - b.y);
}

function segmentsIntersect(
  p1: NormalizedPoint,
  p2: NormalizedPoint,
  q1: NormalizedPoint,
  q2: NormalizedPoint
): boolean {
  const o1 = orientation(p1, p2, q1);
  const o2 = orientation(p1, p2, q2);
  const o3 = orientation(q1, q2, p1);
  const o4 = orientation(q1, q2, p2);
  return o1 * o2 < 0 && o3 * o4 < 0;
}

/**
 * Detects tracked objects whose movement segment between consecutive frames crosses the configured virtual line.
 */
export function detectLineCrossings(
  detections: DetectionWithSpeed[],
  crossingLine: CrossingLineConfig
): CrossingEventCandidate[] {
  if (!crossingLine.enabled) return [];
  const lineLen = Math.hypot(
    crossingLine.pointB.x - crossingLine.pointA.x,
    crossingLine.pointB.y - crossingLine.pointA.y
  );
  if (lineLen < 0.05) return [];

  const byTrack = new Map<number, DetectionWithSpeed[]>();
  for (const d of detections) {
    const arr = byTrack.get(d.trackId) || [];
    arr.push(d);
    byTrack.set(d.trackId, arr);
  }

  const events: CrossingEventCandidate[] = [];
  for (const [trackId, list] of byTrack.entries()) {
    list.sort((a, b) => a.timestampSec - b.timestampSec);
    for (let i = 1; i < list.length; i++) {
      const prev = list[i - 1];
      const curr = list[i];
      const p1 = { x: prev.centerX, y: prev.centerY };
      const p2 = { x: curr.centerX, y: curr.centerY };
      if (segmentsIntersect(p1, p2, crossingLine.pointA, crossingLine.pointB)) {
        events.push({
          trackId,
          objectClass: curr.objectClass,
          timestampSec: curr.timestampSec,
          lineName: crossingLine.name || 'Virtual Crossing Line',
          isPedestrian: curr.objectClass === 'person',
        });
        break; // one crossing event per track per line to avoid duplicate chatter
      }
    }
  }

  return events;
}
