import type {
  AnalysisSession,
  BlindZoneOccupant,
  BoundingBox,
  DetectionRecord,
  EventCategory,
  HeatmapData,
  HeatmapFlowVector,
  IncidentRecord,
  ObjectClass,
  ReviewStatus,
  RiskSeverity,
  SafetyEvent,
  SessionMetrics,
  SOSSimulationRecord,
  VehicleSpeedSummary,
} from '../types/api';

export const DEMO_SEED = 20261225;
export const DEMO_FRAME_W = 960;
export const DEMO_FRAME_H = 540;
export const DEMO_DURATION_SEC = 36;
export const DEMO_DT_SEC = 0.25;

export type DemoScenarioId =
  | 'junction_uncalibrated'
  | 'highway_calibrated'
  | 'junction_crash_sim'
  | 'pov_crash_sim'
  | 'side_blind_zone';

export interface DemoScenarioMeta {
  id: DemoScenarioId;
  label: string;
  cameraMode: 'roadside' | 'in_vehicle';
  cameraView: 'junction_cctv' | 'highway_cctv' | 'side_left' | 'dashcam_front';
  calibrated: boolean;
  speedLimitKmh: number;
  description: string;
}

export const DEMO_SCENARIOS: DemoScenarioMeta[] = [
  {
    id: 'junction_uncalibrated',
    label: 'Roadside — 4-Way Junction (Uncalibrated)',
    cameraMode: 'roadside',
    cameraView: 'junction_cctv',
    calibrated: false,
    speedLimitKmh: 60,
    description: 'Urban junction simulation with displacement (px/s), crossings, near-miss candidates, and heatmap.',
  },
  {
    id: 'highway_calibrated',
    label: 'Roadside — Calibrated Highway (km/h)',
    cameraMode: 'roadside',
    cameraView: 'highway_cctv',
    calibrated: true,
    speedLimitKmh: 60,
    description: 'Simulated 4-point road-plane calibration showing live km/h speed graph, dashed limit line, and overspeed events.',
  },
  {
    id: 'junction_crash_sim',
    label: 'Roadside — T-Junction Two-Wheeler Crash & Rescue',
    cameraMode: 'roadside',
    cameraView: 'junction_cctv',
    calibrated: true,
    speedLimitKmh: 50,
    description: 'Simulated T-junction scooter collision around 00:08 with fallen bike, bystander rescue convergence, and incident candidate.',
  },
  {
    id: 'pov_crash_sim',
    label: 'In-Vehicle — Motorcycle POV Dashcam Crash',
    cameraMode: 'in_vehicle',
    cameraView: 'dashcam_front',
    calibrated: true,
    speedLimitKmh: 60,
    description: 'Simulated rider POV corridor with lane weaving, cross-traffic car conflict at 00:14, fallen motorcycle, and rescue alert.',
  },
  {
    id: 'side_blind_zone',
    label: 'In-Vehicle — Side Left Camera (Blind Zone)',
    cameraMode: 'in_vehicle',
    cameraView: 'side_left',
    calibrated: false,
    speedLimitKmh: 60,
    description: 'Side-mounted camera simulation where vehicles enter the configured left blind-zone polygon with dwell warnings.',
  },
];

function createRng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export interface DemoObjectSpec {
  trackId: number;
  objectClass: ObjectClass;
  startTimeSec: number;
  endTimeSec: number;
  startX: number;
  startY: number;
  endX: number;
  endY: number;
  widthNorm: number;
  heightNorm: number;
  baseConfidence: number;
  curveAmp?: number;
  speedBurst?: number; // sinusoidal speed variation
  label: string;
}

export interface DemoObjectState {
  trackId: number;
  objectClass: ObjectClass;
  label: string;
  active: boolean;
  confidence: number;
  bbox: BoundingBox;
  centerX: number;
  centerY: number;
  vxNormPerSec: number;
  vyNormPerSec: number;
  pixelSpeedPxPerSec: number | null;
  simSpeedKmh: number | null;
  directionDeg: number;
  inBlindZone: boolean;
  positionHistory: Array<{ x: number; y: number; t: number }>;
}

export interface DemoEventReviewMap {
  [eventId: string]: {
    status: ReviewStatus;
    note: string | null;
  };
}

export interface DemoSosMap {
  [incidentId: string]: SOSSimulationRecord;
}

export interface DemoSnapshot {
  scenario: DemoScenarioMeta;
  simTimeSec: number;
  durationSec: number;
  objects: DemoObjectState[];
  activeObjects: DemoObjectState[];
  detectionsAtCurrentTime: DetectionRecord[];
  allTrackedPoints: Array<{ x: number; y: number; t: number; objectClass: ObjectClass; trackId: number }>;
  metrics: SessionMetrics;
  events: SafetyEvent[];
  incidents: IncidentRecord[];
  heatmap: HeatmapData;
  blindZonePolygon: Array<{ x: number; y: number }> | null;
  impactEvent: { x: number; y: number; timestampSec: number; label: string } | null;
  syntheticSession: AnalysisSession;
  isCalibratedScenario: boolean;
}

const SIDE_LEFT_POLYGON = [
  { x: 0.14, y: 0.42 },
  { x: 0.62, y: 0.36 },
  { x: 0.68, y: 0.92 },
  { x: 0.10, y: 0.94 },
];

function pointInPolygon(pt: { x: number; y: number }, poly: Array<{ x: number; y: number }>): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const xi = poly[i].x, yi = poly[i].y;
    const xj = poly[j].x, yj = poly[j].y;
    const intersect = yi > pt.y !== yj > pt.y && pt.x < ((xj - xi) * (pt.y - yi)) / (yj - yi + 1e-9) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

function buildJunctionRoster(seed: number): DemoObjectSpec[] {
  const rng = createRng(seed);
  const jitter = (mag: number) => (rng() - 0.5) * 2 * mag;
  const roster: DemoObjectSpec[] = [
    { trackId: 101, objectClass: 'car', startTimeSec: 0, endTimeSec: 18, startX: 0.22, startY: 0.92, endX: 0.36, endY: 0.24, widthNorm: 0.088, heightNorm: 0.135, baseConfidence: 0.92, label: 'Car 101' },
    { trackId: 102, objectClass: 'car', startTimeSec: 1, endTimeSec: 19, startX: 0.88, startY: 0.56, endX: 0.08, endY: 0.48, widthNorm: 0.095, heightNorm: 0.105, baseConfidence: 0.89, speedBurst: 0.06, label: 'Car 102' },
    { trackId: 103, objectClass: 'car', startTimeSec: 4, endTimeSec: 23, startX: 0.54, startY: 0.24, endX: 0.62, endY: 0.94, widthNorm: 0.085, heightNorm: 0.13, baseConfidence: 0.91, label: 'Car 103' },
    { trackId: 104, objectClass: 'car', startTimeSec: 9, endTimeSec: 28, startX: 0.12, startY: 0.64, endX: 0.92, endY: 0.62, widthNorm: 0.095, heightNorm: 0.105, baseConfidence: 0.87, curveAmp: 0.02, speedBurst: 0.05, label: 'Car 104' },
    { trackId: 105, objectClass: 'car', startTimeSec: 14, endTimeSec: 34, startX: 0.43, startY: 0.94, endX: 0.31, endY: 0.26, widthNorm: 0.084, heightNorm: 0.132, baseConfidence: 0.9, label: 'Car 105' },
    { trackId: 106, objectClass: 'car', startTimeSec: 18, endTimeSec: 36, startX: 0.9, startY: 0.44, endX: 0.1, endY: 0.4, widthNorm: 0.082, heightNorm: 0.092, baseConfidence: 0.86, label: 'Car 106' },
    { trackId: 107, objectClass: 'car', startTimeSec: 22, endTimeSec: 36, startX: 0.27, startY: 0.28, endX: 0.72, endY: 0.86, widthNorm: 0.09, heightNorm: 0.125, baseConfidence: 0.88, curveAmp: -0.025, label: 'Car 107' },
    { trackId: 201, objectClass: 'motorcycle', startTimeSec: 0, endTimeSec: 15, startX: 0.66, startY: 0.9, endX: 0.42, endY: 0.28, widthNorm: 0.046, heightNorm: 0.105, baseConfidence: 0.86, curveAmp: 0.018, speedBurst: 0.08, label: 'Bike 201' },
    { trackId: 202, objectClass: 'motorcycle', startTimeSec: 6, endTimeSec: 22, startX: 0.18, startY: 0.56, endX: 0.88, endY: 0.52, widthNorm: 0.052, heightNorm: 0.088, baseConfidence: 0.84, label: 'Bike 202' },
    { trackId: 203, objectClass: 'motorcycle', startTimeSec: 15, endTimeSec: 30, startX: 0.56, startY: 0.92, endX: 0.44, endY: 0.3, widthNorm: 0.046, heightNorm: 0.105, baseConfidence: 0.85, label: 'Bike 203' },
    { trackId: 204, objectClass: 'motorcycle', startTimeSec: 24, endTimeSec: 36, startX: 0.84, startY: 0.66, endX: 0.2, endY: 0.58, widthNorm: 0.05, heightNorm: 0.088, baseConfidence: 0.83, label: 'Bike 204' },
    { trackId: 301, objectClass: 'bus', startTimeSec: 3, endTimeSec: 22, startX: 0.94, startY: 0.66, endX: 0.16, endY: 0.46, widthNorm: 0.17, heightNorm: 0.16, baseConfidence: 0.94, label: 'Bus 301' },
    { trackId: 302, objectClass: 'bus', startTimeSec: 20, endTimeSec: 36, startX: 0.08, startY: 0.38, endX: 0.86, endY: 0.44, widthNorm: 0.16, heightNorm: 0.145, baseConfidence: 0.93, label: 'Bus 302' },
    { trackId: 401, objectClass: 'truck', startTimeSec: 8, endTimeSec: 26, startX: 0.88, startY: 0.36, endX: 0.14, endY: 0.34, widthNorm: 0.135, heightNorm: 0.135, baseConfidence: 0.9, label: 'Truck 401' },
    { trackId: 402, objectClass: 'truck', startTimeSec: 25, endTimeSec: 36, startX: 0.12, startY: 0.72, endX: 0.76, endY: 0.68, widthNorm: 0.14, heightNorm: 0.145, baseConfidence: 0.89, label: 'Truck 402' },
    { trackId: 501, objectClass: 'person', startTimeSec: 2, endTimeSec: 20, startX: 0.14, startY: 0.76, endX: 0.64, endY: 0.75, widthNorm: 0.032, heightNorm: 0.095, baseConfidence: 0.87, label: 'Person 501' },
    { trackId: 502, objectClass: 'person', startTimeSec: 12, endTimeSec: 29, startX: 0.78, startY: 0.64, endX: 0.34, endY: 0.65, widthNorm: 0.031, heightNorm: 0.092, baseConfidence: 0.85, label: 'Person 502' },
    { trackId: 503, objectClass: 'person', startTimeSec: 23, endTimeSec: 36, startX: 0.24, startY: 0.79, endX: 0.66, endY: 0.77, widthNorm: 0.033, heightNorm: 0.096, baseConfidence: 0.86, label: 'Person 503' },
  ];
  return roster.map((r) => ({ ...r, baseConfidence: Number(Math.max(0.75, Math.min(0.97, r.baseConfidence + jitter(0.02))).toFixed(3)) }));
}

function buildHighwayRoster(): DemoObjectSpec[] {
  return [
    { trackId: 601, objectClass: 'car', startTimeSec: 0, endTimeSec: 12, startX: 0.06, startY: 0.42, endX: 0.96, endY: 0.42, widthNorm: 0.095, heightNorm: 0.105, baseConfidence: 0.93, speedBurst: 0.08, label: 'Car 601' },
    { trackId: 602, objectClass: 'motorcycle', startTimeSec: 1, endTimeSec: 10, startX: 0.08, startY: 0.56, endX: 0.95, endY: 0.54, widthNorm: 0.056, heightNorm: 0.09, baseConfidence: 0.91, speedBurst: 0.09, label: 'Bike 602' },
    { trackId: 603, objectClass: 'bus', startTimeSec: 2, endTimeSec: 19, startX: 0.94, startY: 0.74, endX: 0.06, endY: 0.74, widthNorm: 0.17, heightNorm: 0.145, baseConfidence: 0.94, label: 'Bus 603' },
    { trackId: 604, objectClass: 'car', startTimeSec: 6, endTimeSec: 16, startX: 0.05, startY: 0.54, endX: 0.96, endY: 0.55, widthNorm: 0.092, heightNorm: 0.102, baseConfidence: 0.9, speedBurst: 0.07, label: 'Car 604' },
    { trackId: 605, objectClass: 'truck', startTimeSec: 9, endTimeSec: 28, startX: 0.95, startY: 0.30, endX: 0.05, endY: 0.30, widthNorm: 0.14, heightNorm: 0.135, baseConfidence: 0.92, label: 'Truck 605' },
    { trackId: 606, objectClass: 'motorcycle', startTimeSec: 12, endTimeSec: 21, startX: 0.06, startY: 0.44, endX: 0.95, endY: 0.46, widthNorm: 0.055, heightNorm: 0.09, baseConfidence: 0.89, speedBurst: 0.1, label: 'Bike 606' },
    { trackId: 607, objectClass: 'car', startTimeSec: 17, endTimeSec: 27, startX: 0.94, startY: 0.68, endX: 0.06, endY: 0.66, widthNorm: 0.096, heightNorm: 0.105, baseConfidence: 0.92, speedBurst: 0.08, label: 'Car 607' },
    { trackId: 608, objectClass: 'car', startTimeSec: 22, endTimeSec: 34, startX: 0.06, startY: 0.42, endX: 0.96, endY: 0.42, widthNorm: 0.094, heightNorm: 0.104, baseConfidence: 0.91, label: 'Car 608' },
    { trackId: 609, objectClass: 'motorcycle', startTimeSec: 24, endTimeSec: 35, startX: 0.08, startY: 0.58, endX: 0.96, endY: 0.52, widthNorm: 0.055, heightNorm: 0.088, baseConfidence: 0.88, speedBurst: 0.07, label: 'Bike 609' },
    { trackId: 610, objectClass: 'bus', startTimeSec: 26, endTimeSec: 36, startX: 0.94, startY: 0.72, endX: 0.25, endY: 0.72, widthNorm: 0.165, heightNorm: 0.145, baseConfidence: 0.93, label: 'Bus 610' },
  ];
}

function buildSideBlindZoneRoster(): DemoObjectSpec[] {
  return [
    { trackId: 701, objectClass: 'motorcycle', startTimeSec: 0, endTimeSec: 11, startX: 0.94, startY: 0.66, endX: 0.06, endY: 0.62, widthNorm: 0.075, heightNorm: 0.14, baseConfidence: 0.91, label: 'Bike 701' },
    { trackId: 702, objectClass: 'car', startTimeSec: 4, endTimeSec: 16, startX: 0.96, startY: 0.54, endX: 0.04, endY: 0.56, widthNorm: 0.135, heightNorm: 0.155, baseConfidence: 0.93, label: 'Car 702' },
    { trackId: 703, objectClass: 'motorcycle', startTimeSec: 11, endTimeSec: 22, startX: 0.06, startY: 0.74, endX: 0.94, endY: 0.68, widthNorm: 0.076, heightNorm: 0.145, baseConfidence: 0.9, label: 'Bike 703' },
    { trackId: 704, objectClass: 'person', startTimeSec: 16, endTimeSec: 28, startX: 0.88, startY: 0.78, endX: 0.20, endY: 0.74, widthNorm: 0.045, heightNorm: 0.16, baseConfidence: 0.89, label: 'Person 704' },
    { trackId: 705, objectClass: 'truck', startTimeSec: 21, endTimeSec: 34, startX: 0.96, startY: 0.48, endX: 0.05, endY: 0.48, widthNorm: 0.175, heightNorm: 0.18, baseConfidence: 0.94, label: 'Truck 705' },
    { trackId: 706, objectClass: 'car', startTimeSec: 27, endTimeSec: 36, startX: 0.08, startY: 0.62, endX: 0.92, endY: 0.62, widthNorm: 0.13, heightNorm: 0.15, baseConfidence: 0.92, label: 'Car 706' },
  ];
}

function buildJunctionCrashRoster(): DemoObjectSpec[] {
  return [
    // Two scooters approaching T-junction and colliding at t=8s around (0.48, 0.56)
    { trackId: 801, objectClass: 'motorcycle', startTimeSec: 0, endTimeSec: 8, startX: 0.16, startY: 0.34, endX: 0.47, endY: 0.56, widthNorm: 0.052, heightNorm: 0.092, baseConfidence: 0.93, label: 'Scooter 801' },
    { trackId: 802, objectClass: 'motorcycle', startTimeSec: 1, endTimeSec: 8, startX: 0.72, startY: 0.76, endX: 0.49, endY: 0.56, widthNorm: 0.052, heightNorm: 0.092, baseConfidence: 0.92, label: 'Scooter 802' },
    // Fallen scooter remains on asphalt (stationary post-impact)
    { trackId: 803, objectClass: 'motorcycle', startTimeSec: 8, endTimeSec: 36, startX: 0.48, startY: 0.56, endX: 0.48, endY: 0.56, widthNorm: 0.072, heightNorm: 0.068, baseConfidence: 0.91, label: 'Fallen Bike 803' },
    // Bystanders rushing in from sidewalks to help
    { trackId: 804, objectClass: 'person', startTimeSec: 10, endTimeSec: 36, startX: 0.18, startY: 0.76, endX: 0.43, endY: 0.58, widthNorm: 0.032, heightNorm: 0.096, baseConfidence: 0.89, label: 'Rescuer 804' },
    { trackId: 805, objectClass: 'person', startTimeSec: 11, endTimeSec: 36, startX: 0.76, startY: 0.42, endX: 0.54, endY: 0.55, widthNorm: 0.032, heightNorm: 0.095, baseConfidence: 0.9, label: 'Rescuer 805' },
    { trackId: 806, objectClass: 'person', startTimeSec: 14, endTimeSec: 36, startX: 0.62, startY: 0.82, endX: 0.51, endY: 0.61, widthNorm: 0.032, heightNorm: 0.094, baseConfidence: 0.88, label: 'Helper 806' },
    // Passing vehicles on roadway
    { trackId: 807, objectClass: 'car', startTimeSec: 0, endTimeSec: 12, startX: 0.94, startY: 0.44, endX: 0.06, endY: 0.38, widthNorm: 0.095, heightNorm: 0.11, baseConfidence: 0.92, label: 'Car 807' },
    { trackId: 808, objectClass: 'truck', startTimeSec: 15, endTimeSec: 30, startX: 0.94, startY: 0.34, endX: 0.10, endY: 0.32, widthNorm: 0.135, heightNorm: 0.135, baseConfidence: 0.91, label: 'Truck 808' },
    { trackId: 809, objectClass: 'car', startTimeSec: 21, endTimeSec: 35, startX: 0.12, startY: 0.80, endX: 0.88, endY: 0.76, widthNorm: 0.098, heightNorm: 0.112, baseConfidence: 0.9, label: 'Car 809' },
  ];
}

function buildPovCrashRoster(): DemoObjectSpec[] {
  return [
    // Lead bike weaving ahead down center corridor
    { trackId: 901, objectClass: 'motorcycle', startTimeSec: 0, endTimeSec: 14, startX: 0.52, startY: 0.44, endX: 0.50, endY: 0.52, widthNorm: 0.056, heightNorm: 0.115, baseConfidence: 0.92, curveAmp: 0.06, label: 'Lead Bike 901' },
    // Cross-traffic white car turning across lanes right at t=14s
    { trackId: 902, objectClass: 'car', startTimeSec: 9, endTimeSec: 22, startX: 0.86, startY: 0.50, endX: 0.52, endY: 0.50, widthNorm: 0.13, heightNorm: 0.115, baseConfidence: 0.94, label: 'Cross Car 902' },
    // Left-lane car passing earlier
    { trackId: 903, objectClass: 'car', startTimeSec: 1, endTimeSec: 12, startX: 0.22, startY: 0.72, endX: 0.30, endY: 0.36, widthNorm: 0.12, heightNorm: 0.125, baseConfidence: 0.9, label: 'Car 903' },
    // Bus on right lane earlier
    { trackId: 904, objectClass: 'bus', startTimeSec: 2, endTimeSec: 11, startX: 0.84, startY: 0.58, endX: 0.78, endY: 0.34, widthNorm: 0.17, heightNorm: 0.17, baseConfidence: 0.93, label: 'Bus 904' },
    // Fallen bike post-impact
    { trackId: 905, objectClass: 'motorcycle', startTimeSec: 14, endTimeSec: 36, startX: 0.47, startY: 0.57, endX: 0.47, endY: 0.57, widthNorm: 0.095, heightNorm: 0.085, baseConfidence: 0.93, label: 'Fallen Bike 905' },
    // Rider standing & helpers arriving
    { trackId: 906, objectClass: 'person', startTimeSec: 15, endTimeSec: 36, startX: 0.62, startY: 0.56, endX: 0.54, endY: 0.56, widthNorm: 0.038, heightNorm: 0.125, baseConfidence: 0.9, label: 'Rider 906' },
    { trackId: 907, objectClass: 'person', startTimeSec: 18, endTimeSec: 36, startX: 0.80, startY: 0.74, endX: 0.56, endY: 0.60, widthNorm: 0.038, heightNorm: 0.125, baseConfidence: 0.89, label: 'Helper 907' },
    { trackId: 908, objectClass: 'car', startTimeSec: 15, endTimeSec: 36, startX: 0.24, startY: 0.64, endX: 0.24, endY: 0.64, widthNorm: 0.125, heightNorm: 0.12, baseConfidence: 0.91, label: 'Stopped Car 908' },
  ];
}

const ROSTERS: Record<DemoScenarioId, DemoObjectSpec[]> = {
  junction_uncalibrated: buildJunctionRoster(DEMO_SEED),
  highway_calibrated: buildHighwayRoster(),
  junction_crash_sim: buildJunctionCrashRoster(),
  pov_crash_sim: buildPovCrashRoster(),
  side_blind_zone: buildSideBlindZoneRoster(),
};

export const DEMO_ROSTER: DemoObjectSpec[] = ROSTERS.junction_uncalibrated;

function sampleObjectPosition(spec: DemoObjectSpec, t: number): { x: number; y: number } {
  const span = Math.max(0.01, spec.endTimeSec - spec.startTimeSec);
  const rawU = Math.max(0, Math.min(1, (t - spec.startTimeSec) / span));
  const burst = spec.speedBurst ? Math.sin(rawU * Math.PI * 2) * spec.speedBurst : 0;
  const u = Math.max(0, Math.min(1, rawU + burst * rawU * (1 - rawU) * 2.2));
  const curve = spec.curveAmp ? Math.sin(u * Math.PI) * spec.curveAmp : 0;
  return {
    x: Number((spec.startX + (spec.endX - spec.startX) * u + curve).toFixed(4)),
    y: Number((spec.startY + (spec.endY - spec.startY) * u).toFixed(4)),
  };
}

function formatMmSs(sec: number): string {
  const clamped = Math.max(0, Math.floor(sec));
  return `${String(Math.floor(clamped / 60)).padStart(2, '0')}:${String(clamped % 60).padStart(2, '0')}`;
}

export function buildDemoEvidenceSvg(
  title: string,
  timestampSec: number,
  severity: RiskSeverity,
  involvedIds: number[]
): string {
  const accent =
    severity === 'high' ? '#ef4444' : severity === 'medium' ? '#f59e0b' : '#38bdf8';
  const safeTitle = title.replace(/[<>&"]/g, '').slice(0, 32);
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="240" height="140" viewBox="0 0 240 140">
    <rect width="240" height="140" fill="#061226"/>
    <path d="M0 98 L240 98 M0 42 L240 42 M120 0 L120 140" stroke="#1e3a5f" stroke-width="2" stroke-dasharray="8 6"/>
    <rect x="64" y="48" width="44" height="36" fill="none" stroke="${accent}" stroke-width="2.5"/>
    <circle cx="146" cy="70" r="16" fill="none" stroke="#22d3ee" stroke-width="2"/>
    <line x1="108" y1="66" x2="130" y2="69" stroke="${accent}" stroke-width="2" stroke-dasharray="4 3"/>
    <rect x="0" y="0" width="240" height="22" fill="rgba(4,11,26,0.9)"/>
    <text x="8" y="15" font-family="monospace" font-size="10" fill="#fcd34d" font-weight="bold">DEMO SIM · ${formatMmSs(timestampSec)} · IDs ${involvedIds.join(',')}</text>
    <rect x="0" y="114" width="240" height="26" fill="rgba(4,11,26,0.92)"/>
    <text x="8" y="131" font-family="sans-serif" font-size="10" fill="#f8fafc">${safeTitle}</text>
  </svg>`;
  return `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`;
}

function buildDemoHeatmap(
  points: Array<{ x: number; y: number; t: number; objectClass: ObjectClass; trackId: number }>,
  category: string,
  gridWidth = 64,
  gridHeight = 36
): HeatmapData {
  const filtered =
    !category || category === 'all'
      ? points
      : category === 'two_wheelers'
      ? points.filter((p) => p.objectClass === 'motorcycle' || p.objectClass === 'bicycle')
      : category === 'heavy'
      ? points.filter((p) => p.objectClass === 'bus' || p.objectClass === 'truck')
      : points.filter((p) => p.objectClass === category);

  const grid = new Array<number>(gridWidth * gridHeight).fill(0);
  const radius = 4;
  const sigma = 2.1;
  const twoSigmaSq = 2 * sigma * sigma;

  for (const pt of filtered) {
    const gx = Math.round(Math.max(0, Math.min(1, pt.x)) * (gridWidth - 1));
    const gy = Math.round(Math.max(0, Math.min(1, pt.y)) * (gridHeight - 1));
    for (let dy = -radius; dy <= radius; dy++) {
      const ny = gy + dy;
      if (ny < 0 || ny >= gridHeight) continue;
      for (let dx = -radius; dx <= radius; dx++) {
        const nx = gx + dx;
        if (nx < 0 || nx >= gridWidth) continue;
        grid[ny * gridWidth + nx] += Math.exp(-(dx * dx + dy * dy) / twoSigmaSq);
      }
    }
  }

  let maxValue = 0;
  for (const v of grid) if (v > maxValue) maxValue = v;

  // Directional flow vectors on a 12x7 grid from consecutive points per trackId
  const fw = 12;
  const fh = 7;
  const accum = new Map<string, { sx: number; sy: number; count: number; cx: number; cy: number }>();
  const byTrack = new Map<number, typeof filtered>();
  for (const p of filtered) {
    const arr = byTrack.get(p.trackId) || [];
    arr.push(p);
    byTrack.set(p.trackId, arr);
  }
  for (const arr of byTrack.values()) {
    arr.sort((a, b) => a.t - b.t);
    for (let i = 1; i < arr.length; i++) {
      const a = arr[i - 1];
      const b = arr[i];
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const mag = Math.hypot(dx, dy);
      if (mag < 0.008) continue;
      const cxIdx = Math.min(fw - 1, Math.max(0, Math.floor(a.x * fw)));
      const cyIdx = Math.min(fh - 1, Math.max(0, Math.floor(a.y * fh)));
      const key = `${cxIdx}_${cyIdx}`;
      const cell = accum.get(key) || {
        sx: 0,
        sy: 0,
        count: 0,
        cx: (cxIdx + 0.5) / fw,
        cy: (cyIdx + 0.5) / fh,
      };
      cell.sx += dx / mag;
      cell.sy += dy / mag;
      cell.count += 1;
      accum.set(key, cell);
    }
  }
  const flowVectors: HeatmapFlowVector[] = [];
  for (const cell of accum.values()) {
    const mag = Math.hypot(cell.sx, cell.sy);
    if (mag < 0.15) continue;
    flowVectors.push({
      x: Number(cell.cx.toFixed(4)),
      y: Number(cell.cy.toFixed(4)),
      dx: Number((cell.sx / mag).toFixed(4)),
      dy: Number((cell.sy / mag).toFixed(4)),
      count: cell.count,
    });
  }

  return {
    sessionId: 'DEMO-SIM-20261225',
    category: category || 'all',
    gridWidth,
    gridHeight,
    maxValue: Number(maxValue.toFixed(3)),
    pointCount: filtered.length,
    values: maxValue > 0 ? grid.map((v) => Number((v / maxValue).toFixed(4))) : grid,
    flowVectors,
    referenceFrameUrl: null,
  };
}

function bboxEdgeDist(a: BoundingBox, b: BoundingBox): number {
  const dx = Math.max(0, Math.max(a.xmin - b.xmax, b.xmin - a.xmax));
  const dy = Math.max(0, Math.max(a.ymin - b.ymax, b.ymin - a.ymax));
  return Math.hypot(dx, dy);
}

/**
 * Evaluates the ENTIRE deterministic demo simulation state for a chosen scenario and playback timestamp.
 */
export function computeDemoSnapshot(params: {
  scenarioId?: DemoScenarioId;
  simTimeSec: number;
  heatmapCategory: string;
  reviews: DemoEventReviewMap;
  sosMap: DemoSosMap;
  historyClearedAtSec?: number;
  calibratedScenario?: boolean;
  speedLimitKmh?: number;
}): DemoSnapshot {
  const scenarioId = params.scenarioId || 'junction_uncalibrated';
  const scenario =
    DEMO_SCENARIOS.find((s) => s.id === scenarioId) || DEMO_SCENARIOS[0];
  const roster = ROSTERS[scenarioId];

  const {
    simTimeSec,
    heatmapCategory,
    reviews,
    sosMap,
    historyClearedAtSec = 0,
    speedLimitKmh = scenario.speedLimitKmh,
  } = params;

  const isCalibrated = params.calibratedScenario ?? scenario.calibrated;
  const blindZonePolygon = scenarioId === 'side_blind_zone' ? SIDE_LEFT_POLYGON : null;

  const clampedT = Math.max(0, Math.min(DEMO_DURATION_SEC, simTimeSec));
  const startT = Math.max(0, Math.min(clampedT, historyClearedAtSec));

  const stepTimestamps: number[] = [];
  for (let t = startT; t <= clampedT + 1e-6; t += 0.75) {
    stepTimestamps.push(Number(Math.min(t, clampedT).toFixed(2)));
  }
  if (stepTimestamps.length === 0 || Math.abs(stepTimestamps[stepTimestamps.length - 1] - clampedT) > 0.05) {
    stepTimestamps.push(Number(clampedT.toFixed(2)));
  }

  const objects: DemoObjectState[] = [];
  const allTrackedPoints: DemoSnapshot['allTrackedPoints'] = [];

  for (const spec of roster) {
    if (clampedT < spec.startTimeSec) continue;

    const history: Array<{ x: number; y: number; t: number }> = [];
    for (const ts of stepTimestamps) {
      if (ts < spec.startTimeSec || ts > spec.endTimeSec) continue;
      const pos = sampleObjectPosition(spec, ts);
      history.push({ x: pos.x, y: pos.y, t: ts });
      allTrackedPoints.push({
        x: pos.x,
        y: pos.y,
        t: ts,
        objectClass: spec.objectClass,
        trackId: spec.trackId,
      });
    }

    if (history.length === 0 && clampedT >= spec.startTimeSec && clampedT <= spec.endTimeSec) {
      const pos = sampleObjectPosition(spec, clampedT);
      history.push({ x: pos.x, y: pos.y, t: Number(clampedT.toFixed(2)) });
      allTrackedPoints.push({
        x: pos.x,
        y: pos.y,
        t: Number(clampedT.toFixed(2)),
        objectClass: spec.objectClass,
        trackId: spec.trackId,
      });
    }

    const active = clampedT >= spec.startTimeSec && clampedT <= spec.endTimeSec;
    const evalT = active ? clampedT : spec.endTimeSec;
    const latestPos = sampleObjectPosition(spec, evalT);

    const prevT = Math.max(spec.startTimeSec, evalT - DEMO_DT_SEC);
    const prevSample = sampleObjectPosition(spec, prevT);
    const dt = evalT - prevT;
    let vx = 0;
    let vy = 0;
    let pixelSpeed: number | null = null;
    if (dt > 0.02) {
      vx = (latestPos.x - prevSample.x) / dt;
      vy = (latestPos.y - prevSample.y) / dt;
      pixelSpeed = Number(Math.hypot(vx * DEMO_FRAME_W, vy * DEMO_FRAME_H).toFixed(1));
    }

    const simSpeedKmh = isCalibrated && pixelSpeed !== null ? Number((pixelSpeed * 0.72).toFixed(1)) : null;

    const bbox: BoundingBox = {
      xmin: Number(Math.max(0, latestPos.x - spec.widthNorm / 2).toFixed(4)),
      xmax: Number(Math.min(1, latestPos.x + spec.widthNorm / 2).toFixed(4)),
      ymin: Number(Math.max(0, latestPos.y - spec.heightNorm / 2).toFixed(4)),
      ymax: Number(Math.min(1, latestPos.y + spec.heightNorm / 2).toFixed(4)),
    };

    const inBlindZone = Boolean(
      active &&
        blindZonePolygon &&
        pointInPolygon({ x: latestPos.x, y: Math.min(1, bbox.ymax) }, blindZonePolygon)
    );

    objects.push({
      trackId: spec.trackId,
      objectClass: spec.objectClass,
      label: spec.label,
      active,
      confidence: spec.baseConfidence,
      bbox,
      centerX: latestPos.x,
      centerY: latestPos.y,
      vxNormPerSec: Number(vx.toFixed(4)),
      vyNormPerSec: Number(vy.toFixed(4)),
      pixelSpeedPxPerSec: pixelSpeed,
      simSpeedKmh,
      directionDeg: Number(((Math.atan2(vy, vx) * 180) / Math.PI).toFixed(1)),
      inBlindZone,
      positionHistory: history,
    });
  }

  const activeObjects = objects.filter((o) => o.active);
  const activeBlindZones: Array<'left' | 'right' | 'rear'> =
    blindZonePolygon && activeObjects.some((o) => o.inBlindZone) ? ['left'] : [];

  const detectionsAtCurrentTime: DetectionRecord[] = activeObjects.map((obj, idx) => ({
    id: idx + 1,
    sessionId: `DEMO-${scenarioId.toUpperCase()}`,
    frameIndex: Math.floor(clampedT),
    timestampSec: clampedT,
    trackId: obj.trackId,
    objectClass: obj.objectClass,
    confidence: obj.confidence,
    bbox: obj.bbox,
    centerX: obj.centerX,
    centerY: obj.centerY,
    speedKmh: obj.simSpeedKmh,
    pixelSpeedPxPerSec: obj.pixelSpeedPxPerSec,
    sourceLabel: 'DEMO SIMULATED',
  }));

  // Derive deterministic events across [startT..clampedT]
  const events: SafetyEvent[] = [];
  const emittedPairs = new Set<string>();
  const emittedCrossings = new Set<number>();
  const emittedZones = new Set<number>();
  const emittedOverspeed = new Set<number>();
  const emittedBlind = new Set<number>();

  const zoneBox = { xmin: 0.38, xmax: 0.64, ymin: 0.44, ymax: 0.66 };

  for (let ts = startT; ts <= clampedT + 1e-6; ts += 0.5) {
    const tRounded = Number(Math.min(ts, clampedT).toFixed(2));
    const alive = roster
      .filter((s) => tRounded >= s.startTimeSec && tRounded <= s.endTimeSec)
      .map((s) => {
        const p = sampleObjectPosition(s, tRounded);
        const pPrev = sampleObjectPosition(s, Math.max(s.startTimeSec, tRounded - 0.5));
        const pxSpd =
          tRounded > s.startTimeSec
            ? Math.hypot((p.x - pPrev.x) * DEMO_FRAME_W, (p.y - pPrev.y) * DEMO_FRAME_H) / 0.5
            : 0;
        const bbox: BoundingBox = {
          xmin: Math.max(0, p.x - s.widthNorm / 2),
          xmax: Math.min(1, p.x + s.widthNorm / 2),
          ymin: Math.max(0, p.y - s.heightNorm / 2),
          ymax: Math.min(1, p.y + s.heightNorm / 2),
        };
        return { spec: s, pos: p, pxSpd, bbox };
      });

    for (const a of alive) {
      // Blind-zone occupancy event (side-left scenario)
      if (
        blindZonePolygon &&
        !emittedBlind.has(a.spec.trackId) &&
        pointInPolygon({ x: a.pos.x, y: a.bbox.ymax }, blindZonePolygon)
      ) {
        emittedBlind.add(a.spec.trackId);
        const isVru = a.spec.objectClass === 'motorcycle' || a.spec.objectClass === 'person';
        const id = `demo_bz_${a.spec.trackId}`;
        const rev = reviews[id];
        const title = `Blind-Zone Entry (Left) — ${a.spec.label}`;
        events.push({
          id,
          sessionId: `DEMO-${scenarioId.toUpperCase()}`,
          category: isVru ? 'incident_candidate' : 'blind_zone',
          severity: isVru ? 'high' : 'medium',
          timestampSec: tRounded,
          title,
          reason: `[SIMULATED] ${a.spec.label} entered the configured side-left blind-zone polygon.`,
          involvedTrackIds: [a.spec.trackId],
          measurements: { zone: 'left', displacementPxPerSec: Number(a.pxSpd.toFixed(1)) },
          ruleStatus: 'Simulated Blind-Zone Polygon',
          confidence: a.spec.baseConfidence,
          evidenceUrl: buildDemoEvidenceSvg(title, tRounded, isVru ? 'high' : 'medium', [a.spec.trackId]),
          reviewStatus: rev?.status || 'pending',
          reviewNote: rev?.note || null,
          createdAt: new Date(DEMO_SEED + tRounded * 1000).toISOString(),
        });
      }

      // Pedestrian crossings
      if (a.spec.objectClass === 'person' && !emittedCrossings.has(a.spec.trackId) && Math.abs(a.pos.x - 0.42) < 0.04) {
        emittedCrossings.add(a.spec.trackId);
        const id = `demo_ped_${a.spec.trackId}`;
        const rev = reviews[id];
        const title = `Pedestrian Crossing — ${a.spec.label}`;
        events.push({
          id,
          sessionId: `DEMO-${scenarioId.toUpperCase()}`,
          category: 'pedestrian_crossing',
          severity: 'medium',
          timestampSec: tRounded,
          title,
          reason: `[SIMULATED] Pedestrian track #${a.spec.trackId} crossed foreground crosswalk corridor.`,
          involvedTrackIds: [a.spec.trackId],
          measurements: { simulatedDisplacementPxPerSec: Number(a.pxSpd.toFixed(1)) },
          ruleStatus: 'Simulated Crossing Rule',
          confidence: a.spec.baseConfidence,
          evidenceUrl: buildDemoEvidenceSvg(title, tRounded, 'medium', [a.spec.trackId]),
          reviewStatus: rev?.status || 'pending',
          reviewNote: rev?.note || null,
          createdAt: new Date(DEMO_SEED + tRounded * 1000).toISOString(),
        });
      }

      // Heavy vehicle zone occupancy
      if (
        !blindZonePolygon &&
        (a.spec.objectClass === 'bus' || a.spec.objectClass === 'truck') &&
        !emittedZones.has(a.spec.trackId) &&
        a.pos.x >= zoneBox.xmin &&
        a.pos.x <= zoneBox.xmax &&
        a.pos.y >= zoneBox.ymin &&
        a.pos.y <= zoneBox.ymax
      ) {
        emittedZones.add(a.spec.trackId);
        const id = `demo_zone_${a.spec.trackId}`;
        const rev = reviews[id];
        const title = `Zone Occupancy — ${a.spec.label}`;
        events.push({
          id,
          sessionId: `DEMO-${scenarioId.toUpperCase()}`,
          category: 'zone_crossing',
          severity: 'low',
          timestampSec: tRounded,
          title,
          reason: `[SIMULATED] Heavy vehicle track #${a.spec.trackId} occupied central conflict box.`,
          involvedTrackIds: [a.spec.trackId],
          measurements: { zone: 'Center Conflict Box' },
          ruleStatus: 'Simulated Zone Occupancy',
          confidence: a.spec.baseConfidence,
          evidenceUrl: buildDemoEvidenceSvg(title, tRounded, 'low', [a.spec.trackId]),
          reviewStatus: rev?.status || 'pending',
          reviewNote: rev?.note || null,
          createdAt: new Date(DEMO_SEED + tRounded * 1000).toISOString(),
        });
      }

      // Overspeed events strictly when calibrated scenario is active
      if (isCalibrated && !emittedOverspeed.has(a.spec.trackId) && a.pxSpd > 0) {
        const simKmh = a.pxSpd * 0.72;
        if (simKmh > speedLimitKmh) {
          emittedOverspeed.add(a.spec.trackId);
          const id = `demo_spd_${a.spec.trackId}`;
          const rev = reviews[id];
          const isHigh = simKmh > speedLimitKmh * 1.25;
          const title = `Overspeed Candidate — ${simKmh.toFixed(0)} km/h (Limit: ${speedLimitKmh})`;
          events.push({
            id,
            sessionId: `DEMO-${scenarioId.toUpperCase()}`,
            category: isHigh ? 'incident_candidate' : 'overspeed',
            severity: isHigh ? 'high' : 'medium',
            timestampSec: tRounded,
            title,
            reason: `[SIMULATED CALIBRATED SCENARIO] Synthetic track #${a.spec.trackId} exceeded ${speedLimitKmh} km/h limit.`,
            involvedTrackIds: [a.spec.trackId],
            measurements: { simulatedKmh: Number(simKmh.toFixed(1)), limitKmh: speedLimitKmh },
            ruleStatus: 'Simulated Calibrated Rule',
            confidence: a.spec.baseConfidence,
            evidenceUrl: buildDemoEvidenceSvg(title, tRounded, isHigh ? 'high' : 'medium', [a.spec.trackId]),
            reviewStatus: rev?.status || 'pending',
            reviewNote: rev?.note || null,
            createdAt: new Date(DEMO_SEED + tRounded * 1000).toISOString(),
          });
        }
      }
    }

    // Proximity near-miss / distinct candidate incidents
    for (let i = 0; i < alive.length; i++) {
      for (let j = i + 1; j < alive.length; j++) {
        const a = alive[i];
        const b = alive[j];
        const lo = Math.min(a.spec.trackId, b.spec.trackId);
        const hi = Math.max(a.spec.trackId, b.spec.trackId);
        const key = `${lo}-${hi}`;
        if (emittedPairs.has(key)) continue;

        const cDist = Math.hypot(a.pos.x - b.pos.x, a.pos.y - b.pos.y);
        const eDist = bboxEdgeDist(a.bbox, b.bbox);
        const involvesVRU =
          a.spec.objectClass === 'motorcycle' ||
          b.spec.objectClass === 'motorcycle' ||
          a.spec.objectClass === 'person' ||
          b.spec.objectClass === 'person';

        if (cDist > (involvesVRU ? 0.14 : 0.11)) continue;
        emittedPairs.add(key);

        const isIncident = involvesVRU && eDist < 0.015;
        const category: EventCategory = isIncident ? 'incident_candidate' : 'near_miss';
        const severity: RiskSeverity = isIncident ? 'high' : 'medium';
        const id = `demo_${isIncident ? 'inc' : 'nm'}_${lo}_${hi}`;
        const rev = reviews[id];
        const title = isIncident
          ? `Candidate Incident — ${a.spec.label} & ${b.spec.label}`
          : `Near-Miss Candidate — ${a.spec.label} & ${b.spec.label}`;

        events.push({
          id,
          sessionId: `DEMO-${scenarioId.toUpperCase()}`,
          category,
          severity,
          timestampSec: tRounded,
          title,
          reason: isIncident
            ? `[SIMULATED] Close VRU proximity (edge gap ${(eDist * 100).toFixed(1)}%). NOT a confirmed collision; requires operator review.`
            : `[SIMULATED] Synthetic proximity conflict between tracks #${lo} and #${hi}.`,
          involvedTrackIds: [lo, hi],
          measurements: { normalizedCenterDist: Number(cDist.toFixed(3)), normalizedEdgeGap: Number(eDist.toFixed(3)) },
          ruleStatus: isIncident ? 'Simulated Incident Candidate Rule' : 'Simulated Proximity Rule',
          confidence: Number(((a.spec.baseConfidence + b.spec.baseConfidence) / 2).toFixed(2)),
          evidenceUrl: buildDemoEvidenceSvg(title, tRounded, severity, [lo, hi]),
          reviewStatus: rev?.status || 'pending',
          reviewNote: rev?.note || null,
          createdAt: new Date(DEMO_SEED + tRounded * 1000).toISOString(),
        });
      }
    }
  }

  // Explicit crash/rescue incident events for crash simulation scenarios
  let impactEvent: DemoSnapshot['impactEvent'] = null;
  if (scenarioId === 'junction_crash_sim') {
    if (clampedT >= 8 && startT <= 8) {
      impactEvent = { x: 0.48, y: 0.56, timestampSec: 8, label: 'COLLISION IMPACT — SCOOTER #801 & #802' };
      const id = 'demo_jcrash_impact';
      const rev = reviews[id];
      events.push({
        id,
        sessionId: 'DEMO-JUNCTION_CRASH_SIM',
        category: 'incident_candidate',
        severity: 'high',
        timestampSec: 8,
        title: 'Candidate Incident — Two-Wheeler Collision & Fallen Scooter',
        reason: '[SIMULATED] Scooters #801 and #802 intersected at T-junction center with sudden stop. Review evidence and confirm before SOS.',
        involvedTrackIds: [801, 802, 803],
        measurements: { impactSpeedKmh: 44.2, zone: 'T-Junction Center' },
        ruleStatus: 'Simulated Collision Cue',
        confidence: 0.93,
        evidenceUrl: buildDemoEvidenceSvg('Two-Wheeler Collision (Sim)', 8, 'high', [801, 802]),
        reviewStatus: rev?.status || 'pending',
        reviewNote: rev?.note || null,
        createdAt: new Date(DEMO_SEED + 8000).toISOString(),
      });
    }
    if (clampedT >= 12 && startT <= 12) {
      const id = 'demo_jcrash_rescue';
      const rev = reviews[id];
      events.push({
        id,
        sessionId: 'DEMO-JUNCTION_CRASH_SIM',
        category: 'incident_candidate',
        severity: 'high',
        timestampSec: 12,
        title: 'Candidate Incident — Roadside Rescue / Bystanders Assisting',
        reason: '[SIMULATED] Pedestrians #804 and #805 converged on fallen scooter #803 on active roadway.',
        involvedTrackIds: [803, 804, 805],
        measurements: { bystandersCount: 2, dwellSec: 4.0 },
        ruleStatus: 'Simulated Rescue Cue',
        confidence: 0.9,
        evidenceUrl: buildDemoEvidenceSvg('Roadside Rescue (Sim)', 12, 'high', [803, 804, 805]),
        reviewStatus: rev?.status || 'pending',
        reviewNote: rev?.note || null,
        createdAt: new Date(DEMO_SEED + 12000).toISOString(),
      });
    }
  } else if (scenarioId === 'pov_crash_sim') {
    if (clampedT >= 14 && startT <= 14) {
      impactEvent = { x: 0.49, y: 0.54, timestampSec: 14, label: 'POV COLLISION — CROSS CAR #902 & BIKE #901' };
      const id = 'demo_pov_impact';
      const rev = reviews[id];
      events.push({
        id,
        sessionId: 'DEMO-POV_CRASH_SIM',
        category: 'incident_candidate',
        severity: 'high',
        timestampSec: 14,
        title: 'Candidate Incident — Cross-Traffic Impact Ahead (POV)',
        reason: '[SIMULATED] White car #902 crossed in front of motorcycle #901 causing fallen vehicle #905.',
        involvedTrackIds: [901, 902, 905],
        measurements: { closingSpeedKmh: 52.8, cameraView: 'dashcam_front' },
        ruleStatus: 'Simulated POV Collision Cue',
        confidence: 0.94,
        evidenceUrl: buildDemoEvidenceSvg('POV Cross-Traffic Crash (Sim)', 14, 'high', [901, 902]),
        reviewStatus: rev?.status || 'pending',
        reviewNote: rev?.note || null,
        createdAt: new Date(DEMO_SEED + 14000).toISOString(),
      });
    }
    if (clampedT >= 18 && startT <= 18) {
      const id = 'demo_pov_rescue';
      const rev = reviews[id];
      events.push({
        id,
        sessionId: 'DEMO-POV_CRASH_SIM',
        category: 'incident_candidate',
        severity: 'medium',
        timestampSec: 18,
        title: 'Candidate Incident — Stopped Traffic & Rider Rescue',
        reason: '[SIMULATED] Rider #906 and helper #907 clearing fallen bike #905 while car #908 stopped.',
        involvedTrackIds: [905, 906, 907, 908],
        measurements: { stoppedVehicles: 1, bystandersCount: 2 },
        ruleStatus: 'Simulated Rescue Cue',
        confidence: 0.89,
        evidenceUrl: buildDemoEvidenceSvg('POV Rescue Aftermath (Sim)', 18, 'medium', [905, 906]),
        reviewStatus: rev?.status || 'pending',
        reviewNote: rev?.note || null,
        createdAt: new Date(DEMO_SEED + 18000).toISOString(),
      });
    }
  }

  events.sort((a, b) => b.timestampSec - a.timestampSec);

  const incidents: IncidentRecord[] = events
    .filter((ev) => ev.category === 'incident_candidate' || ev.reviewStatus === 'confirmed')
    .map((ev) => {
      const incId = `inc_${ev.id}`;
      return {
        id: incId,
        sessionId: `DEMO-${scenarioId.toUpperCase()}`,
        eventId: ev.id,
        timestampSec: ev.timestampSec,
        severity: ev.severity,
        title: ev.title,
        reason: ev.reason,
        involvedTrackIds: ev.involvedTrackIds,
        evidenceUrl: ev.evidenceUrl,
        reviewStatus: ev.reviewStatus,
        reviewNote: ev.reviewNote,
        sosSimulation: sosMap[incId] || null,
        createdAt: ev.createdAt,
        updatedAt: ev.createdAt,
      };
    });

  const categoryCounts: SessionMetrics['categoryCounts'] = {
    car: { uniqueTracks: 0, frameDetections: 0 },
    motorcycle: { uniqueTracks: 0, frameDetections: 0 },
    bus: { uniqueTracks: 0, frameDetections: 0 },
    truck: { uniqueTracks: 0, frameDetections: 0 },
    bicycle: { uniqueTracks: 0, frameDetections: 0 },
    person: { uniqueTracks: 0, frameDetections: 0 },
  };
  for (const obj of objects) {
    categoryCounts[obj.objectClass].uniqueTracks += 1;
    categoryCounts[obj.objectClass].frameDetections += obj.positionHistory.length;
  }

  const speedSeries: SessionMetrics['speedSeries'] = stepTimestamps.slice(-18).map((ts) => {
    const alive = roster.filter((s) => ts >= s.startTimeSec && ts <= s.endTimeSec);
    const pxSpeeds: number[] = [];
    for (const s of alive) {
      const prevTs = Math.max(s.startTimeSec, ts - 0.5);
      if (ts - prevTs < 0.05) continue;
      const p1 = sampleObjectPosition(s, prevTs);
      const p2 = sampleObjectPosition(s, ts);
      pxSpeeds.push(Math.hypot((p2.x - p1.x) * DEMO_FRAME_W, (p2.y - p1.y) * DEMO_FRAME_H) / (ts - prevTs));
    }
    const avgPx = pxSpeeds.length ? pxSpeeds.reduce((a, b) => a + b, 0) / pxSpeeds.length : null;
    return {
      timestampSec: ts,
      label: formatMmSs(ts),
      avgSpeedKmh: isCalibrated && avgPx !== null ? Number((avgPx * 0.72).toFixed(1)) : null,
      maxSpeedKmh: isCalibrated && pxSpeeds.length ? Number((Math.max(...pxSpeeds) * 0.72).toFixed(1)) : null,
      avgPixelSpeed: avgPx !== null ? Number(avgPx.toFixed(1)) : null,
      speedLimitKmh,
      activeObjects: alive.length,
    };
  });

  const activePxSpeeds = activeObjects.map((o) => o.pixelSpeedPxPerSec).filter((v): v is number => v !== null);
  const avgPixelSpeed = activePxSpeeds.length
    ? Number((activePxSpeeds.reduce((a, b) => a + b, 0) / activePxSpeeds.length).toFixed(1))
    : null;

  const avgConfidence = objects.length
    ? Number((objects.reduce((acc, o) => acc + o.confidence, 0) / objects.length).toFixed(3))
    : null;

  const riskEventCount = events.filter(
    (e) => e.category === 'near_miss' || e.category === 'overspeed' || e.category === 'blind_zone' || e.category === 'incident_candidate'
  ).length;

  const overallRiskLevel: RiskSeverity | 'none' =
    incidents.length > 0 || activeBlindZones.length > 0
      ? 'high'
      : riskEventCount > 0
      ? 'medium'
      : activeObjects.length > 0
      ? 'low'
      : 'none';

  const vehicleSpeedHistory: VehicleSpeedSummary[] = objects
    .map((obj) => {
      const pts = obj.positionHistory;
      const sampleSpeedsPx: number[] = [];
      for (let i = 1; i < pts.length; i++) {
        const dt = pts[i].t - pts[i - 1].t;
        if (dt < 0.05) continue;
        const px = Math.hypot((pts[i].x - pts[i - 1].x) * DEMO_FRAME_W, (pts[i].y - pts[i - 1].y) * DEMO_FRAME_H);
        sampleSpeedsPx.push(px / dt);
      }
      const avgPx = sampleSpeedsPx.length
        ? sampleSpeedsPx.reduce((a, b) => a + b, 0) / sampleSpeedsPx.length
        : obj.pixelSpeedPxPerSec;
      const maxPx = sampleSpeedsPx.length ? Math.max(...sampleSpeedsPx) : obj.pixelSpeedPxPerSec;
      const durationSec = pts.length >= 2 ? Number((pts[pts.length - 1].t - pts[0].t).toFixed(2)) : 0;
      const conf: VehicleSpeedSummary['measurementConfidence'] =
        pts.length >= 4 && durationSec >= 2 ? 'high' : pts.length >= 2 ? 'medium' : 'low';
      return {
        trackId: obj.trackId,
        objectClass: obj.objectClass,
        currentSpeedKmh: isCalibrated ? obj.simSpeedKmh : null,
        avgSpeedKmh: isCalibrated && avgPx !== null ? Number((avgPx * 0.72).toFixed(1)) : null,
        maxSpeedKmh: isCalibrated && maxPx !== null ? Number((maxPx * 0.72).toFixed(1)) : null,
        avgPixelSpeed: avgPx !== null ? Number(avgPx.toFixed(1)) : null,
        sampleCount: sampleSpeedsPx.length,
        durationSec,
        measurementConfidence: conf,
      };
    })
    .sort((a, b) => (b.maxSpeedKmh ?? b.avgPixelSpeed ?? 0) - (a.maxSpeedKmh ?? a.avgPixelSpeed ?? 0))
    .slice(0, 12);

  const blindZoneOccupants: BlindZoneOccupant[] = [];
  if (blindZonePolygon) {
    const bzTracker = new Map<number, { entered: number; last: number; cls: ObjectClass; conf: number }>();
    for (const spec of roster) {
      if (clampedT < spec.startTimeSec) continue;
      for (const ts of stepTimestamps) {
        if (ts < spec.startTimeSec || ts > spec.endTimeSec) continue;
        const p = sampleObjectPosition(spec, ts);
        const ymax = Math.min(1, p.y + spec.heightNorm / 2);
        if (pointInPolygon({ x: p.x, y: ymax }, blindZonePolygon)) {
          const rec = bzTracker.get(spec.trackId);
          if (!rec) {
            bzTracker.set(spec.trackId, { entered: ts, last: ts, cls: spec.objectClass, conf: spec.baseConfidence });
          } else {
            rec.last = ts;
          }
        }
      }
    }
    for (const [trackId, rec] of bzTracker.entries()) {
      const dwellSec = Number(Math.max(0, rec.last - rec.entered).toFixed(2));
      const isCurrentlyActive = activeObjects.some((o) => o.trackId === trackId && o.inBlindZone);
      blindZoneOccupants.push({
        zoneId: 'demo_left',
        zoneLabel: 'left',
        trackId,
        objectClass: rec.cls,
        enteredAtSec: rec.entered,
        lastSeenAtSec: rec.last,
        dwellSec,
        status: !isCurrentlyActive ? 'exited' : dwellSec >= 1.0 ? 'dwelling_warning' : 'entering',
        confidence: rec.conf,
      });
    }
    blindZoneOccupants.sort((a, b) => b.lastSeenAtSec - a.lastSeenAtSec);
  }

  const currentSpeedKmh =
    isCalibrated && activeObjects.length
      ? Number(
          (
            activeObjects
              .map((o) => o.simSpeedKmh)
              .filter((v): v is number => v !== null)
              .reduce((a, b) => a + b, 0) /
            Math.max(1, activeObjects.filter((o) => o.simSpeedKmh !== null).length)
          ).toFixed(1)
        )
      : null;

  const metrics: SessionMetrics = {
    sessionId: `DEMO-${scenarioId.toUpperCase()}`,
    status: 'completed',
    isCalibrated,
    calibrationMode: isCalibrated ? 'homography_4pt' : 'uncalibrated',
    measurementConfidence: isCalibrated ? (activeObjects.length >= 2 ? 'high' : 'medium') : 'unavailable',
    speedLimitKmh,
    uniqueTrackedObjects: objects.length,
    totalFrameDetections: allTrackedPoints.length,
    avgConfidence,
    currentSpeedKmh,
    avgSpeedKmh: isCalibrated && avgPixelSpeed !== null ? Number((avgPixelSpeed * 0.72).toFixed(1)) : null,
    maxSpeedKmh: isCalibrated && activePxSpeeds.length ? Number((Math.max(...activePxSpeeds) * 0.72).toFixed(1)) : null,
    avgPixelSpeed,
    vehicleSpeedHistory,
    overspeedCount: events.filter((e) => e.category === 'overspeed').length,
    crossingCount: events.filter((e) => e.category === 'pedestrian_crossing' || e.category === 'zone_crossing').length,
    pedestrianCrossingCount: events.filter((e) => e.category === 'pedestrian_crossing').length,
    blindZoneCount: events.filter((e) => e.category === 'blind_zone').length,
    blindZoneOccupants,
    riskEventCount,
    incidentCandidateCount: incidents.length,
    overallRiskLevel,
    categoryCounts,
    speedSeries,
    activeBlindZones,
    sampleFrameTimestamps: stepTimestamps,
  };

  const syntheticSession: AnalysisSession = {
    id: `DEMO-${scenarioId.toUpperCase()}`,
    videoId: 'demo',
    configId: 'demo_cfg',
    status: 'completed',
    progress: Math.round((clampedT / DEMO_DURATION_SEC) * 100),
    currentStage: scenario.label,
    currentTimestampSec: clampedT,
    framesProcessed: stepTimestamps.length,
    framesTotal: DEMO_DURATION_SEC,
    isCalibrated,
    errorMessage: null,
    engineLabel: 'DEMO SIMULATION ENGINE (Synthetic)',
    limitations: [scenario.description],
    createdAt: new Date(DEMO_SEED).toISOString(),
    updatedAt: new Date(DEMO_SEED + clampedT * 1000).toISOString(),
    completedAt: null,
    config: {
      id: 'demo_cfg',
      videoId: 'demo',
      cameraMode: scenario.cameraMode,
      cameraView: scenario.cameraView,
      speedLimitKmh,
      calibration: { enabled: isCalibrated, pointA: { x: 0.2, y: 0.7 }, pointB: { x: 0.8, y: 0.7 }, distanceMeters: 20 },
      crossingLine: { enabled: true, name: 'Crosswalk', pointA: { x: 0.14, y: 0.74 }, pointB: { x: 0.74, y: 0.74 } },
      blindZones: blindZonePolygon ? [{ id: 'demo_left', label: 'left', points: blindZonePolygon }] : [],
      sampleFrames: DEMO_DURATION_SEC,
      createdAt: new Date(DEMO_SEED).toISOString(),
    },
  };

  return {
    scenario,
    simTimeSec: clampedT,
    durationSec: DEMO_DURATION_SEC,
    objects,
    activeObjects,
    detectionsAtCurrentTime,
    allTrackedPoints,
    metrics,
    events,
    incidents,
    heatmap: buildDemoHeatmap(allTrackedPoints, heatmapCategory),
    blindZonePolygon,
    impactEvent,
    syntheticSession,
    isCalibratedScenario: isCalibrated,
  };
}
