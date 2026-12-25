import { execFile } from 'node:child_process';
import fs from 'node:fs';
import { promisify } from 'node:util';
import { PATHS, resolveSafeNestedPath } from '../config.ts';

const execFileAsync = promisify(execFile);

export interface VideoMetadata {
  durationSec: number;
  width: number;
  height: number;
  fps: number;
  codec: string;
}

function parseFrameRate(raw?: string): number {
  if (!raw || raw === '0/0') return 0;
  const parts = raw.split('/');
  if (parts.length === 2) {
    const num = Number(parts[0]);
    const den = Number(parts[1]);
    if (Number.isFinite(num) && Number.isFinite(den) && den > 0) {
      return Number((num / den).toFixed(2));
    }
  }
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Number(n.toFixed(2)) : 0;
}

/**
 * Validates a video file using ffprobe (no shell invocation).
 */
export async function probeVideo(filePath: string): Promise<VideoMetadata> {
  if (!fs.existsSync(filePath)) {
    throw new Error('Uploaded video file could not be found on disk.');
  }
  const stat = fs.statSync(filePath);
  if (stat.size === 0) {
    throw new Error('Uploaded video file is empty (0 bytes).');
  }

  let stdout = '';
  try {
    const res = await execFileAsync(
      'ffprobe',
      [
        '-v', 'error',
        '-select_streams', 'v:0',
        '-show_entries', 'stream=codec_name,width,height,r_frame_rate,avg_frame_rate,duration',
        '-show_entries', 'format=duration,format_name',
        '-of', 'json',
        filePath,
      ],
      { timeout: 15000 }
    );
    stdout = res.stdout;
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : 'Unable to probe video';
    throw new Error(`Invalid or corrupted video file. ffprobe failed: ${message}`);
  }

  let parsed: {
    streams?: Array<{
      codec_name?: string;
      width?: number;
      height?: number;
      r_frame_rate?: string;
      avg_frame_rate?: string;
      duration?: string;
    }>;
    format?: {
      duration?: string;
      format_name?: string;
    };
  };
  try {
    parsed = JSON.parse(stdout);
  } catch {
    throw new Error('Unable to parse video stream metadata.');
  }

  const stream = parsed.streams?.[0];
  if (!stream) {
    throw new Error('No readable video stream found in this file.');
  }

  const width = Number(stream.width || 0);
  const height = Number(stream.height || 0);
  if (width <= 0 || height <= 0) {
    throw new Error('Video stream has invalid dimensions.');
  }

  const durationSec = Number(stream.duration || parsed.format?.duration || 0);
  if (!Number.isFinite(durationSec) || durationSec <= 0.1) {
    throw new Error('Video duration is zero or too short to analyze.');
  }

  const fps = parseFrameRate(stream.avg_frame_rate) || parseFrameRate(stream.r_frame_rate) || 25;
  const codec = String(stream.codec_name || 'unknown');

  return {
    durationSec: Number(durationSec.toFixed(2)),
    width,
    height,
    fps,
    codec,
  };
}

/**
 * Extracts a single JPEG frame at timestampSec into data/frames/<outputFilename>.
 */
export async function extractFrameJpeg(
  videoPath: string,
  timestampSec: number,
  outputFilename: string,
  maxWidth = 960
): Promise<string> {
  const outPath = resolveSafeNestedPath(PATHS.frames, outputFilename);
  const safeTs = Math.max(0, Number(timestampSec.toFixed(3)));
  await execFileAsync(
    'ffmpeg',
    [
      '-y',
      '-ss', String(safeTs),
      '-i', videoPath,
      '-frames:v', '1',
      '-vf', `scale='min(${maxWidth},iw)':-2`,
      '-q:v', '3',
      outPath,
    ],
    { timeout: 20000 }
  );
  if (!fs.existsSync(outPath) || fs.statSync(outPath).size === 0) {
    throw new Error(`Failed to extract frame at ${safeTs}s.`);
  }
  return outputFilename;
}

/**
 * Checks whether disk space allows another upload (requires at least 100 MB free if statfs available).
 */
export function hasSufficientDiskSpace(): boolean {
  try {
    if (typeof fs.statfsSync === 'function') {
      const stats = fs.statfsSync(PATHS.root);
      const freeBytes = Number(stats.bavail) * Number(stats.bsize);
      return freeBytes > 100 * 1024 * 1024;
    }
  } catch {
    // ignore if unsupported
  }
  return true;
}

export function deleteFileIfExists(filePath: string): void {
  try {
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
  } catch {
    // best-effort cleanup
  }
}
