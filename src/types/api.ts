export type CameraMode = 'roadside' | 'in_vehicle';

export type CameraView =
  | 'junction_cctv'
  | 'highway_cctv'
  | 'road_surveillance'
  | 'dashcam_front'
  | 'side_left'
  | 'side_right'
  | 'rear';

export type SessionStatus =
  | 'idle'
  | 'uploading'
  | 'queued'
  | 'processing'
  | 'completed'
  | 'failed';

export type ObjectClass =
  | 'car'
  | 'motorcycle'
  | 'bus'
  | 'truck'
  | 'bicycle'
  | 'person';

export type EventCategory =
  | 'overspeed'
  | 'near_miss'
  | 'pedestrian_crossing'
  | 'zone_crossing'
  | 'incident_candidate'
  | 'blind_zone';

export type RiskSeverity = 'low' | 'medium' | 'high';

export type ReviewStatus = 'pending' | 'confirmed' | 'rejected';

export interface NormalizedPoint {
  x: number; // 0..1 relative to frame width
  y: number; // 0..1 relative to frame height
}

export interface CalibrationConfig {
  enabled: boolean;
  mode?: 'homography_4pt' | 'linear_2pt';
  pointA: NormalizedPoint;
  pointB: NormalizedPoint;
  distanceMeters: number;
  // Optional 4-point road-plane perspective homography (TL, TR, BR, BL)
  quadPoints?: NormalizedPoint[];
  widthMeters?: number;
  lengthMeters?: number;
}

export interface CrossingLineConfig {
  enabled: boolean;
  name: string;
  pointA: NormalizedPoint;
  pointB: NormalizedPoint;
}

export interface BlindZonePolygon {
  id: string;
  label: 'left' | 'right' | 'rear';
  points: NormalizedPoint[]; // normalized 0..1 polygon vertices
}

export interface CameraConfig {
  id: string;
  videoId: string;
  cameraMode: CameraMode;
  cameraView: CameraView;
  speedLimitKmh: number;
  calibration: CalibrationConfig;
  crossingLine: CrossingLineConfig;
  blindZones: BlindZonePolygon[];
  sampleFrames: number;
  analysisFps?: number;
  maxDetectorIntervalSec?: number;
  trackerType?: 'bytetrack' | 'iou_centroid';
  createdAt: string;
}

export interface VideoFileRecord {
  id: string;
  originalName: string;
  storedName: string;
  mimeType: string;
  sizeBytes: number;
  durationSec: number;
  width: number;
  height: number;
  fps: number;
  codec: string;
  streamUrl: string;
  thumbnailUrl: string | null;
  fileAvailable?: boolean;
  createdAt: string;
}

export interface BoundingBox {
  ymin: number; // 0..1
  xmin: number; // 0..1
  ymax: number; // 0..1
  xmax: number; // 0..1
}

export type PositionStatus = 'observed' | 'motion_propagated' | 'interpolated';

export interface DetectionRecord {
  id: number;
  sessionId: string;
  frameIndex: number;
  timestampSec: number;
  trackId: number;
  objectClass: ObjectClass;
  confidence: number; // 0..1
  bbox: BoundingBox;
  centerX: number; // 0..1
  centerY: number; // 0..1
  speedKmh: number | null;
  pixelSpeedPxPerSec: number | null;
  sourceLabel?: string;
  isInterpolated?: boolean;
  positionStatus?: PositionStatus;
  associationConfidence?: number | null;
  detectorLatencyMs?: number | null;
  modelVersion?: string | null;
  cameraMotionConfidence?: number | null;
  speedRejectedReason?: string | null;
}

export interface TrackSummary {
  trackId: number;
  objectClass: ObjectClass;
  firstTimestampSec: number;
  lastTimestampSec: number;
  frameCount: number;
  avgConfidence: number;
  maxSpeedKmh: number | null;
  avgPixelSpeed: number | null;
  points: Array<{ x: number; y: number; t: number; positionStatus?: PositionStatus }>;
  acceptedSpeedSamples?: number;
  rejectedSpeedSamples?: number;
  stationarySamples?: number;
  speedRejectionCounts?: Record<string, number>;
  lastSpeedRejectionReason?: string | null;
  continuityScore?: number | null;
  uncertainAssociations?: number;
  avgAssociationConfidence?: number | null;
  propagatedCount?: number;
}

export interface VehicleSpeedSummary {
  trackId: number;
  objectClass: ObjectClass;
  currentSpeedKmh: number | null;
  avgSpeedKmh: number | null;
  maxSpeedKmh: number | null;
  avgPixelSpeed: number | null;
  sampleCount: number;
  stationarySamples?: number;
  durationSec: number;
  measurementConfidence: 'high' | 'medium' | 'low';
  rejectedSamples?: number;
  lastRejectionReason?: string | null;
}

export interface BlindZoneOccupant {
  zoneId: string;
  zoneLabel: 'left' | 'right' | 'rear';
  trackId: number;
  objectClass: ObjectClass;
  enteredAtSec: number;
  lastSeenAtSec: number;
  dwellSec: number;
  status: 'entering' | 'dwelling_warning' | 'exited';
  confidence: number;
}

export interface SafetyEvent {
  id: string;
  sessionId: string;
  category: EventCategory;
  severity: RiskSeverity;
  timestampSec: number;
  title: string;
  reason: string;
  involvedTrackIds: number[];
  measurements: Record<string, number | string | boolean | null>;
  ruleStatus: string;
  confidence: number | null;
  evidenceUrl: string | null;
  reviewStatus: ReviewStatus;
  reviewNote: string | null;
  createdAt: string;
}

export interface IncidentRecord {
  id: string;
  sessionId: string;
  eventId: string;
  timestampSec: number;
  severity: RiskSeverity;
  title: string;
  reason: string;
  involvedTrackIds: number[];
  evidenceUrl: string | null;
  reviewStatus: ReviewStatus;
  reviewNote: string | null;
  sosSimulation: SOSSimulationRecord | null;
  createdAt: string;
  updatedAt: string;
}

export interface SOSSimulationRecord {
  id: string;
  incidentId: string;
  sessionId: string;
  state: 'idle' | 'countdown' | 'cancelled' | 'sent_simulated';
  countdownSeconds: number;
  startedAt: string | null;
  endsAt: string | null;
  cancelledAt: string | null;
  sentAt: string | null;
  simulatedPayload: string | null;
  updatedAt: string;
}

export interface SpeedQualityDiagnostics {
  acceptedSamples: number;
  rejectedSamples: number;
  stationarySamples: number;
  observedSamples?: number;
  interpolatedSamples?: number;
  rejectionCounts: Record<string, number>;
  calibrationMode?: 'homography_4pt' | 'linear_2pt' | 'uncalibrated';
  calibrationValid?: boolean;
  calibrationReason?: string;
  isMovingCamera?: boolean;
  confidence?: 'high' | 'medium' | 'low' | 'unavailable';
}

export interface ProcessingCoverageDiagnostics {
  sourceFps: number;
  analysisFps: number;
  effectiveFps: number;
  decodedFrames: number;
  detectorFrames: number;
  propagatedFrames: number;
  droppedFrames: number;
  missedFrames: number;
  maxDetectorIntervalSec: number;
  observedMaxGapSec: number;
  observedMedianGapSec: number;
  coveragePct: number;
  timestampDiscontinuities: number;
  totalDecodeMs: number;
  totalFlowMs: number;
  totalDetectorMs: number;
  avgDetectorLatencyMs: number | null;
  detectorFps: number | null;
  endToEndFps: number | null;
  backpressureApplied: boolean;
  gapWarning: string | null;
}

export interface CameraMotionDiagnostics {
  method: string;
  avgGlobalShiftNorm: number;
  maxGlobalShiftNorm: number;
  avgInlierRatio: number;
  avgConfidence: number;
  unstableFrames: number;
  totalPairs: number;
  isLikelyMoving: boolean;
  stabilizationNote: string;
}

export interface LocalCvWorkerStatus {
  available: boolean;
  status: 'starting' | 'ready' | 'degraded' | 'unavailable' | 'loading' | 'error';
  workerUrl: string;
  model: string;
  modelLicense: string;
  tracker: string;
  trackerLicense: string;
  device: string;
  cudaAvailable: boolean;
  precision: string;
  gpuName: string | null;
  gpuMemoryMb: number | null;
  modelLoadTimeMs?: number | null;
  inferenceCount?: number;
  warnings?: string[];
  classes: ObjectClass[];
  error: string | null;
  checkedAt: string;
}

export interface AnalysisSession {
  id: string;
  videoId: string;
  configId: string;
  status: SessionStatus;
  progress: number; // 0..100
  currentStage: string;
  currentTimestampSec: number;
  framesProcessed: number;
  framesTotal: number;
  isCalibrated: boolean;
  errorMessage: string | null;
  engineLabel: string;
  engineType?: 'local_cv' | 'legacy_gemini';
  modelVersion?: string | null;
  trackerType?: 'bytetrack' | 'iou_centroid';
  limitations: string[];
  speedQuality?: SpeedQualityDiagnostics | null;
  processingCoverage?: ProcessingCoverageDiagnostics | null;
  cameraMotion?: CameraMotionDiagnostics | null;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
  video?: VideoFileRecord;
  config?: CameraConfig;
}

export interface SessionMetrics {
  sessionId: string;
  status: SessionStatus;
  engineType?: 'local_cv' | 'legacy_gemini';
  modelVersion?: string | null;
  trackerType?: 'bytetrack' | 'iou_centroid';
  isCalibrated: boolean;
  calibrationMode?: 'homography_4pt' | 'linear_2pt' | 'uncalibrated';
  measurementConfidence?: 'high' | 'medium' | 'low' | 'unavailable';
  speedLimitKmh: number;
  uniqueTrackedObjects: number;
  totalFrameDetections: number;
  observedDetections?: number;
  propagatedDetections?: number;
  interpolatedDetections?: number;
  avgConfidence: number | null; // 0..1
  currentSpeedKmh?: number | null;
  avgSpeedKmh: number | null;
  maxSpeedKmh: number | null;
  avgPixelSpeed: number | null;
  stationarySamples?: number;
  vehicleSpeedHistory?: VehicleSpeedSummary[];
  overspeedCount: number;
  crossingCount: number;
  pedestrianCrossingCount: number;
  blindZoneCount: number;
  blindZoneOccupants?: BlindZoneOccupant[];
  riskEventCount: number;
  incidentCandidateCount: number;
  overallRiskLevel: RiskSeverity | 'none';
  categoryCounts: Record<ObjectClass, { uniqueTracks: number; frameDetections: number }>;
  speedSeries: Array<{
    timestampSec: number;
    label: string;
    avgSpeedKmh: number | null;
    maxSpeedKmh: number | null;
    avgPixelSpeed: number | null;
    speedLimitKmh: number;
    activeObjects: number;
  }>;
  activeBlindZones: Array<'left' | 'right' | 'rear'>;
  sampleFrameTimestamps: number[];
  calibrationStatusReason?: string;
  speedQuality?: SpeedQualityDiagnostics;
  processingCoverage?: ProcessingCoverageDiagnostics | null;
  cameraMotion?: CameraMotionDiagnostics | null;
}

export interface HeatmapFlowVector {
  x: number; // normalized 0..1
  y: number; // normalized 0..1
  dx: number; // normalized direction vector
  dy: number;
  count: number;
}

export interface HeatmapData {
  sessionId: string;
  category: string;
  gridWidth: number;
  gridHeight: number;
  maxValue: number;
  pointCount: number;
  observedPointCount?: number;
  interpolatedPointCount?: number;
  trackCount?: number;
  referenceWidth?: number;
  referenceHeight?: number;
  values: number[]; // flattened gridHeight * gridWidth normalized 0..1
  flowVectors?: HeatmapFlowVector[];
  referenceFrameUrl: string | null;
}

export interface AnalysisReportPayload {
  session: AnalysisSession;
  video: VideoFileRecord;
  config: CameraConfig;
  metrics: SessionMetrics;
  events: SafetyEvent[];
  incidents: IncidentRecord[];
  tracks: TrackSummary[];
  generatedAt: string;
  disclaimer: string;
}

export interface WsProgressMessage {
  type: 'status' | 'progress' | 'event' | 'metrics' | 'completed' | 'error' | 'sos';
  sessionId: string;
  status?: SessionStatus;
  progress?: number;
  stage?: string;
  currentTimestampSec?: number;
  framesProcessed?: number;
  framesTotal?: number;
  event?: SafetyEvent;
  metrics?: SessionMetrics;
  sos?: SOSSimulationRecord;
  error?: string;
  timestamp: string;
}
