import fs from 'node:fs';
import { GoogleGenAI } from '@google/genai';
import type { BoundingBox, CameraMode, CameraView, ObjectClass } from '../../src/types/api.ts';

export interface RawFrameDetection {
  objectClass: ObjectClass;
  confidence: number;
  bbox: BoundingBox;
  sourceLabel?: string;
}

export interface FrameIncidentCue {
  detected: boolean;
  cueType: 'fallen_vehicle' | 'fallen_person' | 'collision_impact' | 'roadside_rescue' | 'none';
  severity: 'high' | 'medium';
  confidence: number;
  summary: string;
}

export interface FrameAnalysisResult {
  detections: RawFrameDetection[];
  incidentCue: FrameIncidentCue | null;
  isOutroOrOverlayCard?: boolean;
  sceneBrightness?: 'normal' | 'dimmed' | 'dark';
  inferenceLatencyMs?: number;
  retryCount?: number;
}

const VALID_CLASSES = new Set<ObjectClass>([
  'car',
  'motorcycle',
  'bus',
  'truck',
  'bicycle',
  'person',
]);

const VALID_CUE_TYPES = new Set<FrameIncidentCue['cueType']>([
  'fallen_vehicle',
  'fallen_person',
  'collision_impact',
  'roadside_rescue',
]);

export const GEMINI_MODEL = 'gemini-3.5-flash-lite';

export type GeminiErrorCategory =
  | 'not_configured'
  | 'invalid_credentials'
  | 'quota_rate_limit'
  | 'network_timeout'
  | 'model_not_found'
  | 'invalid_response'
  | 'unknown';

export class GeminiVisionError extends Error {
  public readonly category: GeminiErrorCategory;
  public readonly retryable: boolean;
  public readonly statusCode: number;

  constructor(
    category: GeminiErrorCategory,
    message: string,
    opts?: { retryable?: boolean; statusCode?: number }
  ) {
    super(redactSecrets(message));
    this.name = 'GeminiVisionError';
    this.category = category;
    this.retryable = opts?.retryable ?? (category === 'quota_rate_limit' || category === 'network_timeout');
    this.statusCode =
      opts?.statusCode ??
      (category === 'not_configured'
        ? 503
        : category === 'invalid_credentials'
        ? 401
        : category === 'quota_rate_limit'
        ? 429
        : category === 'network_timeout'
        ? 504
        : category === 'model_not_found'
        ? 404
        : 502);
  }
}

export function redactSecrets(input: string): string {
  return String(input || '')
    .replace(/AIza[0-9A-Za-z_-]{12,}/g, '[REDACTED_API_KEY]')
    .replace(/Bearer\s+[A-Za-z0-9._~+/-]+=*/gi, 'Bearer [REDACTED]')
    .replace(/([?&](?:key|api_key|apiKey)=)[^&\s"']+/gi, '$1[REDACTED]')
    .replace(/(x-goog-api-key\s*[:=]\s*)[^\s"',}]+/gi, '$1[REDACTED]');
}

export function isGeminiConfigured(): boolean {
  const key = process.env.GEMINI_API_KEY;
  return typeof key === 'string' && key.trim().length > 0;
}

export function classifyGeminiError(err: unknown): GeminiVisionError {
  if (err instanceof GeminiVisionError) return err;
  const rawName = err instanceof Error ? err.name : '';
  const rawMsg = err instanceof Error ? err.message : String(err || 'Unknown Gemini error');
  const safeMsg = redactSecrets(rawMsg).slice(0, 320);

  if (
    /GEMINI_API_KEY is not configured|missing.*api.?key/i.test(safeMsg)
  ) {
    return new GeminiVisionError(
      'not_configured',
      'GEMINI_API_KEY is not configured on the server. Add it in server secrets to enable live vision detection.',
      { retryable: false, statusCode: 503 }
    );
  }
  if (
    /\b(401|403)\b|api[_\s-]?key[_\s-]?(?:not[_\s-]?valid|invalid|expired)|invalid.*credential|unauthenticated|permission[_\s-]?denied/i.test(
      safeMsg
    )
  ) {
    return new GeminiVisionError(
      'invalid_credentials',
      `Gemini API credentials were rejected: ${safeMsg}`,
      { retryable: false, statusCode: 401 }
    );
  }
  if (/\b429\b|rate[_\s-]?limit|quota|resource_exhausted/i.test(safeMsg)) {
    return new GeminiVisionError(
      'quota_rate_limit',
      `Gemini API quota or rate limit exceeded: ${safeMsg}`,
      { retryable: true, statusCode: 429 }
    );
  }
  if (
    rawName === 'AbortError' ||
    /abort|timed?\s*out|timeout|ETIMEDOUT|ECONNRESET|ECONNREFUSED|ENOTFOUND|fetch failed|network/i.test(safeMsg)
  ) {
    return new GeminiVisionError(
      'network_timeout',
      `Gemini API request timed out or encountered a network error: ${safeMsg}`,
      { retryable: true, statusCode: 504 }
    );
  }
  if (/\b404\b|model.*not found|unsupported model/i.test(safeMsg)) {
    return new GeminiVisionError(
      'model_not_found',
      `Configured Gemini model (${GEMINI_MODEL}) was not found or is unavailable: ${safeMsg}`,
      { retryable: false, statusCode: 404 }
    );
  }
  if (/invalid JSON|JSON\.parse|unexpected token|malformed response/i.test(safeMsg)) {
    return new GeminiVisionError(
      'invalid_response',
      `Gemini returned an invalid structured response: ${safeMsg}`,
      { retryable: false, statusCode: 502 }
    );
  }
  if (/\b(502|503|504)\b|overloaded|unavailable/i.test(safeMsg)) {
    return new GeminiVisionError(
      'unknown',
      `Gemini service temporarily unavailable: ${safeMsg}`,
      { retryable: true, statusCode: 503 }
    );
  }
  return new GeminiVisionError('unknown', `Gemini vision request failed: ${safeMsg}`, {
    retryable: false,
    statusCode: 502,
  });
}

let sharedAi: GoogleGenAI | null = null;
let cachedApiKey: string | null = null;

function getAiClient(): GoogleGenAI {
  const apiKey = (process.env.GEMINI_API_KEY || '').trim();
  if (!apiKey) {
    throw new GeminiVisionError(
      'not_configured',
      'GEMINI_API_KEY is not configured on the server. Add it in server secrets to enable live vision detection.',
      { retryable: false, statusCode: 503 }
    );
  }
  if (!sharedAi || cachedApiKey !== apiKey) {
    sharedAi = new GoogleGenAI({
      apiKey,
      httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
    });
    cachedApiKey = apiKey;
  }
  return sharedAi;
}

function normalizeBox(raw: {
  ymin?: number;
  xmin?: number;
  ymax?: number;
  xmax?: number;
}): BoundingBox | null {
  let ymin = Number(raw.ymin);
  let xmin = Number(raw.xmin);
  let ymax = Number(raw.ymax);
  let xmax = Number(raw.xmax);
  if (![ymin, xmin, ymax, xmax].every(Number.isFinite)) return null;

  // Support either 0..1000 normalized coordinates or 0..1 coordinates
  const maxVal = Math.max(ymin, xmin, ymax, xmax);
  if (maxVal > 1.5) {
    ymin /= 1000;
    xmin /= 1000;
    ymax /= 1000;
    xmax /= 1000;
  }

  ymin = Math.max(0, Math.min(1, ymin));
  xmin = Math.max(0, Math.min(1, xmin));
  ymax = Math.max(0, Math.min(1, ymax));
  xmax = Math.max(0, Math.min(1, xmax));

  if (ymax <= ymin + 0.015 || xmax <= xmin + 0.015) return null;
  return {
    ymin: Number(ymin.toFixed(4)),
    xmin: Number(xmin.toFixed(4)),
    ymax: Number(ymax.toFixed(4)),
    xmax: Number(xmax.toFixed(4)),
  };
}

/**
 * Detects real vehicles, two-wheelers, bicycles, pedestrians AND visible crash/fall cues
 * in a JPEG frame using Gemini Vision via the server-side Interactions API.
 * Never fabricates detections or incident cues.
 */
export async function detectObjectsInFrame(
  framePath: string,
  cameraMode: CameraMode,
  cameraView: CameraView
): Promise<FrameAnalysisResult> {
  const ai = getAiClient();
  const base64Data = fs.readFileSync(framePath).toString('base64');

  const prompt = [
    `Analyze this single road traffic video frame (${cameraMode} mode, view: ${cameraView}).`,
    `1) Detect up to 16 most prominent clearly visible road users strictly INSIDE the active video content area (IGNORE blurred/black letterbox bars at top/bottom or left/right edges).`,
    `   Allowed classes: "car", "motorcycle", "bus", "truck", "bicycle", "person".`,
    `   - Return tight bounding boxes normalized on a 0 to 1000 scale as integer ymin, xmin, ymax, xmax.`,
    `   - Do not invent objects not visible in the frame.`,
    `   - Classify accurately: cars/vans/SUVs/taxis/auto-rickshaws -> "car", buses -> "bus", trucks/pickups/cargo vans -> "truck", scooters/motorbikes/mopeds (including fallen sideways on the road) -> "motorcycle", pedal cycles -> "bicycle".`,
    `   - IMPORTANT: Treat a moving rider seated ON a motorcycle/scooter/bicycle as ONE combined "motorcycle" (or "bicycle") box — do NOT emit a separate overlapping "person" box for the seated rider or pillion passenger!`,
    `   - Only label "person" for actual pedestrians walking/standing off a vehicle, fallen riders lying on the road surface, or bystanders helping/rescuing.`,
    `   - IMPORTANT for POV/dashcam videos: Do NOT detect the camera operator's own ego motorcycle handlebar, dashboard, tank, hands, or arm.`,
    `   - Add a short descriptive "label" (e.g. "white sedan", "scooter", "fallen scooter", "city bus", "pickup truck", "pedestrian", "bystander helping").`,
    `   - Include realistic confidence between 0.45 and 0.99.`,
    `2) Check carefully for REAL visible road safety incident cues in this exact frame:`,
    `   - "fallen_vehicle": a motorcycle, scooter, bicycle, or vehicle lying on its side/overturned on the roadway.`,
    `   - "fallen_person": a rider/pedestrian lying, collapsed, or knocked down on the road.`,
    `   - "collision_impact": two or more vehicles visibly colliding, crashed together, or debris from an impact.`,
    `   - "roadside_rescue": bystanders urgently helping a fallen rider or lifting a crashed scooter/bike off the road.`,
    `   - "none": normal traffic flow (even if crowded). Do NOT flag normal traffic, parked scooters on the shoulder, or stopped cars at intersections.`,
    `   Set incidentCue.detected = true ONLY if there is clear visual evidence of one of those cues in this frame.`,
    `3) Frame quality check: set "isOutroOrOverlayCard" = true if this frame is a social-media end card, dimmed replay overlay, logo screen, title card, or heavy text overlay (NOT a clean live traffic frame). Set "sceneBrightness" to "normal", "dimmed", or "dark".`,
  ].join('\n');

  let interaction: Awaited<ReturnType<typeof ai.interactions.create>> | null = null;
  let lastErr: unknown = null;
  const maxAttempts = 3;
  const callStartedAt = Date.now();
  let retryCount = 0;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 35000);
    try {
      interaction = await ai.interactions.create(
        {
          model: GEMINI_MODEL,
          input: [
            {
              type: 'image',
              mime_type: 'image/jpeg',
              data: base64Data,
            },
            {
              type: 'text',
              text: prompt,
            },
          ],
          generation_config: {
            thinking_level: 'minimal',
          },
          response_format: {
            type: 'text',
            mime_type: 'application/json',
            schema: {
              type: 'object',
              properties: {
                detections: {
                  type: 'array',
                  items: {
                    type: 'object',
                    properties: {
                      objectClass: {
                        type: 'string',
                        enum: ['car', 'motorcycle', 'bus', 'truck', 'bicycle', 'person'],
                      },
                      label: { type: 'string' },
                      confidence: { type: 'number' },
                      ymin: { type: 'number' },
                      xmin: { type: 'number' },
                      ymax: { type: 'number' },
                      xmax: { type: 'number' },
                    },
                    required: ['objectClass', 'confidence', 'ymin', 'xmin', 'ymax', 'xmax'],
                  },
                },
                incidentCue: {
                  type: 'object',
                  properties: {
                    detected: { type: 'boolean' },
                    cueType: {
                      type: 'string',
                      enum: ['fallen_vehicle', 'fallen_person', 'collision_impact', 'roadside_rescue', 'none'],
                    },
                    severity: { type: 'string', enum: ['high', 'medium'] },
                    confidence: { type: 'number' },
                    summary: { type: 'string' },
                  },
                  required: ['detected', 'cueType', 'severity', 'confidence', 'summary'],
                },
                isOutroOrOverlayCard: { type: 'boolean' },
                sceneBrightness: { type: 'string', enum: ['normal', 'dimmed', 'dark'] },
              },
              required: ['detections', 'incidentCue'],
            },
          },
          store: false,
        },
        { signal: controller.signal }
      );
      lastErr = null;
      break;
    } catch (err: unknown) {
      const classified = classifyGeminiError(err);
      lastErr = classified;
      if (classified.retryable && attempt < maxAttempts) {
        retryCount++;
        const rawMsg = err instanceof Error ? err.message : String(err);
        const match = rawMsg.match(/retry in\s+(\d+(?:\.\d+)?)\s*s/i);
        const waitSec =
          classified.category === 'quota_rate_limit'
            ? match
              ? Math.min(45, Math.ceil(Number(match[1])) + 2)
              : attempt * 12
            : attempt * 3;
        await new Promise((r) => setTimeout(r, waitSec * 1000));
        continue;
      }
      throw classified;
    } finally {
      clearTimeout(timer);
    }
  }

  const inferenceLatencyMs = Date.now() - callStartedAt;
  if (!interaction) {
    throw classifyGeminiError(lastErr || new Error('Object detection failed.'));
  }

  const text = interaction.output_text?.trim();
  if (!text) {
    return { detections: [], incidentCue: null, inferenceLatencyMs, retryCount };
  }

  let parsed: {
    detections?: Array<{
      objectClass?: string;
      label?: string;
      confidence?: number;
      ymin?: number;
      xmin?: number;
      ymax?: number;
      xmax?: number;
    }>;
    incidentCue?: {
      detected?: boolean;
      cueType?: string;
      severity?: string;
      confidence?: number;
      summary?: string;
    };
    isOutroOrOverlayCard?: boolean;
    sceneBrightness?: string;
  };
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new GeminiVisionError(
      'invalid_response',
      'Gemini Vision returned an invalid JSON response that could not be parsed.',
      { retryable: false, statusCode: 502 }
    );
  }

  const detections: RawFrameDetection[] = [];
  for (const item of parsed.detections || []) {
    const cls = String(item.objectClass || '').toLowerCase() as ObjectClass;
    if (!VALID_CLASSES.has(cls)) continue;
    const bbox = normalizeBox(item);
    if (!bbox) continue;
    const conf = Number(item.confidence);
    const clampedConf = Number.isFinite(conf)
      ? Math.max(0.1, Math.min(0.99, conf > 1 ? conf / 100 : conf))
      : 0.6;
    const cleanLabel = item.label ? String(item.label).slice(0, 40) : undefined;
    if (
      cleanLabel &&
      /\b(ego|rider'?s?\s+(arm|hand|motorcycle|bike|handlebar|dashboard)|own\s+(motorcycle|bike|scooter)|camera\s+bike|dashboard|handlebar)\b/i.test(
        cleanLabel
      )
    ) {
      continue;
    }
    detections.push({
      objectClass: cls,
      confidence: Number(clampedConf.toFixed(3)),
      bbox,
      sourceLabel: cleanLabel,
    });
  }

  let incidentCue: FrameIncidentCue | null = null;
  const rawCue = parsed.incidentCue;
  if (rawCue && rawCue.detected) {
    const cueType = String(rawCue.cueType || 'none') as FrameIncidentCue['cueType'];
    const conf = Number(rawCue.confidence);
    const clampedConf = Number.isFinite(conf)
      ? Math.max(0.3, Math.min(0.99, conf > 1 ? conf / 100 : conf))
      : 0.7;
    if (VALID_CUE_TYPES.has(cueType) && clampedConf >= 0.55) {
      incidentCue = {
        detected: true,
        cueType,
        severity: rawCue.severity === 'medium' && cueType === 'roadside_rescue' ? 'medium' : 'high',
        confidence: Number(clampedConf.toFixed(3)),
        summary: String(rawCue.summary || 'Visible road incident cue detected in frame.').slice(0, 220),
      };
    }
  }

  const isOutroOrOverlayCard = Boolean(parsed.isOutroOrOverlayCard);
  const rawBright = String(parsed.sceneBrightness || 'normal').toLowerCase();
  const sceneBrightness: 'normal' | 'dimmed' | 'dark' =
    rawBright === 'dark' || rawBright === 'dimmed' ? rawBright : 'normal';

  return {
    detections,
    incidentCue,
    isOutroOrOverlayCard,
    sceneBrightness,
    inferenceLatencyMs,
    retryCount,
  };
}
