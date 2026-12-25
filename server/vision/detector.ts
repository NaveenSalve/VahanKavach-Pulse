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

let sharedAi: GoogleGenAI | null = null;

function getAiClient(): GoogleGenAI {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new Error(
      'GEMINI_API_KEY is not configured on the server. Add it in Settings > Secrets to enable frame object detection.'
    );
  }
  if (!sharedAi) {
    sharedAi = new GoogleGenAI({
      apiKey,
      httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
    });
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
    `1) Detect up to 16 most prominent clearly visible road users (prioritize foreground/closest vehicles, buses, motorcycles, bicycles, and pedestrians).`,
    `   Allowed classes: "car", "motorcycle", "bus", "truck", "bicycle", "person".`,
    `   - Return bounding boxes normalized on a 0 to 1000 scale as integer ymin, xmin, ymax, xmax.`,
    `   - Do not invent objects not visible in the frame.`,
    `   - Scooters/motorbikes -> "motorcycle" (even if fallen sideways on the road). Auto-rickshaws/vans -> "car" with optional label.`,
    `   - Include realistic confidence between 0.45 and 0.99.`,
    `2) Check carefully for REAL visible road safety incident cues in this exact frame:`,
    `   - "fallen_vehicle": a motorcycle, scooter, bicycle, or vehicle lying on its side/overturned on the roadway.`,
    `   - "fallen_person": a rider/pedestrian lying, collapsed, or knocked down on the road.`,
    `   - "collision_impact": two or more vehicles visibly colliding, crashed together, or debris from an impact.`,
    `   - "roadside_rescue": bystanders urgently helping a fallen rider or lifting a crashed scooter/bike off the road.`,
    `   - "none": normal traffic flow (even if crowded). Do NOT flag normal traffic, parked scooters on the shoulder, or stopped cars at intersections.`,
    `   Set incidentCue.detected = true ONLY if there is clear visual evidence of one of those cues in this frame.`,
  ].join('\n');

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 30000);
  let interaction;
  try {
    interaction = await ai.interactions.create(
      {
        model: 'gemini-3.5-flash-lite',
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
            },
            required: ['detections', 'incidentCue'],
          },
        },
        store: false,
      },
      { signal: controller.signal }
    );
  } finally {
    clearTimeout(timer);
  }

  const text = interaction.output_text?.trim();
  if (!text) {
    return { detections: [], incidentCue: null };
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
  };
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error('Object detection returned invalid JSON response.');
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
    detections.push({
      objectClass: cls,
      confidence: Number(clampedConf.toFixed(3)),
      bbox,
      sourceLabel: item.label ? String(item.label).slice(0, 40) : undefined,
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

  return { detections, incidentCue };
}
