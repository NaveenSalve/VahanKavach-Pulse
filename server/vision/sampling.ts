import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { MAX_SAMPLE_FRAMES } from '../config.ts';

const execFileAsync = promisify(execFile);

export interface MotionSamplePoint {
  timestampSec: number;
  motionDelta: number; // mean abs luminance diff (0..255) on 16x16 grayscale scan
}

export interface AdaptiveSamplingPlan {
  mode: 'adaptive' | 'uniform_fallback' | 'uniform';
  timestamps: number[];
  scanDurationMs: number;
  scanFrameCount: number;
  anchorCount: number;
  motionPeakCount: number;
  reason: string;
}

/**
 * Baseline evenly spaced sampling across the active clip duration.
 */
export function buildUniformSampleTimestamps(durationSec: number, sampleFrames: number): number[] {
  const count = Math.max(3, Math.min(MAX_SAMPLE_FRAMES, Math.round(sampleFrames || 8)));
  if (durationSec <= 1.2) {
    return [Number((durationSec * 0.25).toFixed(2)), Number((durationSec * 0.75).toFixed(2))];
  }
  const margin = Math.min(0.4, durationSec * 0.05);
  const start = margin;
  const end = Math.max(start + 0.2, durationSec - margin);
  const step = count > 1 ? (end - start) / (count - 1) : 0;
  const out: number[] = [];
  for (let i = 0; i < count; i++) {
    out.push(Number((start + step * i).toFixed(2)));
  }
  return out;
}

/**
 * Cheap FFmpeg-only 16x16 grayscale scan to detect temporal change spikes
 * without invoking Gemini Vision on every frame.
 */
export async function measureMotionProfile(
  videoPath: string,
  durationSec: number,
  maxScanFrames = 120
): Promise<{ samples: MotionSamplePoint[]; scanDurationMs: number; scanFrameCount: number }> {
  const startedAt = Date.now();
  const safeDuration = Math.max(0.5, durationSec);
  const targetFps = Math.max(0.5, Math.min(2.0, maxScanFrames / safeDuration));
  const frameBytes = 16 * 16;

  const { stdout } = await execFileAsync(
    'ffmpeg',
    [
      '-hide_banner',
      '-loglevel',
      'error',
      '-i',
      videoPath,
      '-vf',
      `fps=${targetFps.toFixed(3)},scale=16:16,format=gray`,
      '-frames:v',
      String(maxScanFrames),
      '-f',
      'rawvideo',
      'pipe:1',
    ],
    {
      encoding: 'buffer',
      maxBuffer: Math.max(64 * 1024, (maxScanFrames + 4) * frameBytes),
      timeout: 15000,
    }
  );

  const scanFrameCount = Math.floor((stdout?.length || 0) / frameBytes);
  const samples: MotionSamplePoint[] = [];
  if (scanFrameCount < 2) {
    return {
      samples,
      scanDurationMs: Date.now() - startedAt,
      scanFrameCount,
    };
  }

  for (let f = 1; f < scanFrameCount; f++) {
    const prevOffset = (f - 1) * frameBytes;
    const currOffset = f * frameBytes;
    let absDiffSum = 0;
    for (let i = 0; i < frameBytes; i++) {
      absDiffSum += Math.abs(stdout[currOffset + i] - stdout[prevOffset + i]);
    }
    const ts = Math.min(safeDuration - 0.1, Number((f / targetFps).toFixed(2)));
    if (ts >= 0) {
      samples.push({
        timestampSec: ts,
        motionDelta: Number((absDiffSum / frameBytes).toFixed(2)),
      });
    }
  }

  return {
    samples,
    scanDurationMs: Date.now() - startedAt,
    scanFrameCount,
  };
}

/**
 * Combines evenly spaced anchor frames (~55% of budget) with the strongest
 * temporal-change timestamps (~45% of budget) under a minimum gap floor.
 * Preserves strictly original timestamps (never fabricates or interpolates frames).
 */
export function selectAdaptiveTimestamps(
  motionSamples: MotionSamplePoint[],
  durationSec: number,
  sampleFrames: number
): { timestamps: number[]; anchorCount: number; motionPeakCount: number } {
  const budget = Math.max(3, Math.min(MAX_SAMPLE_FRAMES, Math.round(sampleFrames || 8)));
  if (durationSec <= 1.2 || motionSamples.length < 3) {
    const uniform = buildUniformSampleTimestamps(durationSec, budget);
    return { timestamps: uniform, anchorCount: uniform.length, motionPeakCount: 0 };
  }

  const minGap = Math.max(0.55, Math.min(2.2, (durationSec / budget) * 0.42));
  const anchorBudget = Math.max(2, Math.ceil(budget * 0.55));
  const anchors = buildUniformSampleTimestamps(durationSec, anchorBudget);
  const selected: number[] = [...anchors];

  const isTooClose = (ts: number) => selected.some((existing) => Math.abs(existing - ts) < minGap);

  // Rank motion spikes descending, ignoring near-flat noise (< 2.0 mean luma delta)
  const margin = Math.min(0.4, durationSec * 0.05);
  const ranked = [...motionSamples]
    .filter((s) => s.timestampSec >= margin && s.timestampSec <= durationSec - margin && s.motionDelta >= 2.0)
    .sort((a, b) => b.motionDelta - a.motionDelta);

  let motionPeakCount = 0;
  for (const cand of ranked) {
    if (selected.length >= budget) break;
    if (!isTooClose(cand.timestampSec)) {
      selected.push(Number(cand.timestampSec.toFixed(2)));
      motionPeakCount++;
    }
  }

  // If budget remains (e.g., calm/static scene), fill evenly using relaxed gap
  if (selected.length < budget) {
    const candidates = buildUniformSampleTimestamps(durationSec, budget * 2);
    for (const c of candidates) {
      if (selected.length >= budget) break;
      if (!selected.some((e) => Math.abs(e - c) < Math.max(0.4, minGap * 0.65))) {
        selected.push(c);
      }
    }
  }

  const uniqueSorted = Array.from(new Set(selected))
    .map((t) => Number(Math.max(0, Math.min(durationSec, t)).toFixed(2)))
    .sort((a, b) => a - b)
    .slice(0, budget);

  return {
    timestamps: uniqueSorted,
    anchorCount: anchors.length,
    motionPeakCount,
  };
}

/**
 * Computes motion-aware sample timestamps using only FFmpeg (zero AI API calls),
 * falling back cleanly to uniform sampling if the scan fails.
 */
export async function computeAdaptiveSampleTimestamps(
  videoPath: string,
  durationSec: number,
  sampleFrames: number
): Promise<AdaptiveSamplingPlan> {
  const budget = Math.max(3, Math.min(MAX_SAMPLE_FRAMES, Math.round(sampleFrames || 8)));
  if (durationSec <= 2.0) {
    const timestamps = buildUniformSampleTimestamps(durationSec, budget);
    return {
      mode: 'uniform',
      timestamps,
      scanDurationMs: 0,
      scanFrameCount: 0,
      anchorCount: timestamps.length,
      motionPeakCount: 0,
      reason: 'Short clip (<= 2.0s); uniform sampling used.',
    };
  }

  try {
    const profile = await measureMotionProfile(videoPath, durationSec);
    if (profile.samples.length < 3) {
      const timestamps = buildUniformSampleTimestamps(durationSec, budget);
      return {
        mode: 'uniform_fallback',
        timestamps,
        scanDurationMs: profile.scanDurationMs,
        scanFrameCount: profile.scanFrameCount,
        anchorCount: timestamps.length,
        motionPeakCount: 0,
        reason: 'Insufficient low-res scan frames; fell back to uniform sampling.',
      };
    }
    const sel = selectAdaptiveTimestamps(profile.samples, durationSec, budget);
    return {
      mode: 'adaptive',
      timestamps: sel.timestamps,
      scanDurationMs: profile.scanDurationMs,
      scanFrameCount: profile.scanFrameCount,
      anchorCount: sel.anchorCount,
      motionPeakCount: sel.motionPeakCount,
      reason: `FFmpeg 16x16 motion scan (${profile.scanFrameCount} frames in ${profile.scanDurationMs}ms) selected ${sel.anchorCount} uniform anchors + ${sel.motionPeakCount} high-change timestamps.`,
    };
  } catch {
    const timestamps = buildUniformSampleTimestamps(durationSec, budget);
    return {
      mode: 'uniform_fallback',
      timestamps,
      scanDurationMs: 0,
      scanFrameCount: 0,
      anchorCount: timestamps.length,
      motionPeakCount: 0,
      reason: 'Motion scan unavailable; fell back cleanly to uniform sampling.',
    };
  }
}
