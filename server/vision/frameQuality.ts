import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export interface FrameQualityInfo {
  meanLuma: number | null;
  stdLuma: number | null;
  isDimmedOverlay: boolean;
  reason: string | null;
}

/**
 * Computes average and standard deviation luminance (0-255) on a 16x16 grayscale
 * downsample using the system FFmpeg binary (zero extra npm dependencies).
 */
export async function measureFrameLuminance(
  framePath: string
): Promise<{ meanLuma: number; stdLuma: number } | null> {
  try {
    const { stdout } = await execFileAsync(
      'ffmpeg',
      [
        '-hide_banner',
        '-loglevel',
        'error',
        '-i',
        framePath,
        '-vf',
        'scale=16:16,format=gray',
        '-frames:v',
        '1',
        '-f',
        'rawvideo',
        'pipe:1',
      ],
      { encoding: 'buffer', maxBuffer: 64 * 1024, timeout: 5000 }
    );
    if (!stdout || stdout.length === 0) return null;
    const n = stdout.length;
    let sum = 0;
    for (let i = 0; i < n; i++) sum += stdout[i];
    const mean = sum / n;
    let varSum = 0;
    for (let i = 0; i < n; i++) {
      const d = stdout[i] - mean;
      varSum += d * d;
    }
    const std = Math.sqrt(varSum / n);
    return {
      meanLuma: Number(mean.toFixed(1)),
      stdLuma: Number(std.toFixed(1)),
    };
  } catch {
    return null;
  }
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

/**
 * Evaluates frame brightness relative to the session median to flag dimmed fade-out
 * or overlay/outro cards generically without hardcoded timestamps or video names.
 */
export function classifyFrameLuminance(
  samples: Array<{ key: string; meanLuma: number | null; stdLuma: number | null }>
): { medianLuma: number | null; byKey: Map<string, FrameQualityInfo> } {
  const validMeans = samples
    .map((s) => s.meanLuma)
    .filter((v): v is number => v !== null && Number.isFinite(v));
  const medianLuma = validMeans.length >= 3 ? Number(median(validMeans).toFixed(1)) : null;
  const byKey = new Map<string, FrameQualityInfo>();

  for (const s of samples) {
    if (s.meanLuma === null || !Number.isFinite(s.meanLuma)) {
      byKey.set(s.key, {
        meanLuma: null,
        stdLuma: null,
        isDimmedOverlay: false,
        reason: null,
      });
      continue;
    }
    const absDark = s.meanLuma < 42;
    const sharpDrop = medianLuma !== null && medianLuma > 68 && s.meanLuma < medianLuma * 0.58;
    const flatFade = s.stdLuma !== null && s.stdLuma < 14 && s.meanLuma < 75;
    const isDimmed = absDark || sharpDrop || flatFade;
    const reason = sharpDrop
      ? `Dimmed frame (${s.meanLuma} vs session median ${medianLuma} luma) — possible fade/outro overlay`
      : absDark
      ? `Very dark frame (${s.meanLuma} luma) — reduced visual certainty`
      : flatFade
      ? `Low-contrast overlay/fade frame (std ${s.stdLuma}, mean ${s.meanLuma})`
      : null;

    byKey.set(s.key, {
      meanLuma: s.meanLuma,
      stdLuma: s.stdLuma,
      isDimmedOverlay: isDimmed,
      reason,
    });
  }

  return { medianLuma, byKey };
}

export async function analyzeSessionFrameQuality(
  frames: Array<{ filename: string; fullPath: string }>
): Promise<{ medianLuma: number | null; byFilename: Map<string, FrameQualityInfo> }> {
  const measured = await Promise.all(
    frames.map(async (f) => {
      const m = await measureFrameLuminance(f.fullPath);
      return {
        key: f.filename,
        meanLuma: m?.meanLuma ?? null,
        stdLuma: m?.stdLuma ?? null,
      };
    })
  );
  const { medianLuma, byKey } = classifyFrameLuminance(measured);
  return { medianLuma, byFilename: byKey };
}
