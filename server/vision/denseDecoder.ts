import { spawn } from 'node:child_process';
import type {
  CameraMotionDiagnostics,
  ProcessingCoverageDiagnostics,
} from '../../src/types/api.ts';
import {
  estimateGlobalCameraMotion,
  summarizeCameraMotion,
  type GlobalCameraMotionEstimate,
} from './opticalFlow.ts';

export interface DenseDecodeConfig {
  analysisFps: number;             // target dense stream FPS (e.g. 4..10)
  maxDetectorIntervalSec: number;  // maximum gap between detector calls (e.g. 0.5..1.0)
  flowWidth: number;               // grayscale flow buffer width (default 160)
  flowHeight: number;              // grayscale flow buffer height (default 90)
  maxDecodedFrames?: number;       // safety ceiling for RAM (default 400)
  cameraMode?: 'roadside' | 'in_vehicle';
}

export interface DecodedFrameMeta {
  frameIndex: number;
  timestampSec: number;
  isDetectorTarget: boolean;
  motionScore: number; // global/local change magnitude vs previous frame
  globalMotion: GlobalCameraMotionEstimate | null;
}

export interface DenseDecodeResult {
  frames: DecodedFrameMeta[];
  detectorTimestamps: number[];
  coverage: ProcessingCoverageDiagnostics;
  cameraMotion: CameraMotionDiagnostics;
}

/**
 * Computes gap stats (min, median, max) over a sorted timestamp list.
 */
export function computeIntervalStats(timestamps: number[]): {
  minGapSec: number;
  medianGapSec: number;
  maxGapSec: number;
} {
  if (timestamps.length < 2) {
    return { minGapSec: 0, medianGapSec: 0, maxGapSec: 0 };
  }
  const gaps: number[] = [];
  for (let i = 1; i < timestamps.length; i++) {
    gaps.push(Number(Math.max(0, timestamps[i] - timestamps[i - 1]).toFixed(3)));
  }
  gaps.sort((a, b) => a - b);
  const mid = Math.floor(gaps.length / 2);
  return {
    minGapSec: gaps[0],
    medianGapSec: gaps.length % 2 === 0 ? Number(((gaps[mid - 1] + gaps[mid]) / 2).toFixed(3)) : gaps[mid],
    maxGapSec: gaps[gaps.length - 1],
  };
}

/**
 * Continuously decodes video via FFmpeg into bounded raw grayscale frames at a
 * configurable analysisFps (independent of source FPS), applies backpressure,
 * preserves presentation timestamps, estimates frame-to-frame global camera motion,
 * and schedules dense detector keyframes obeying maxDetectorIntervalSec.
 */
export async function runDenseTemporalDecode(
  videoPath: string,
  durationSec: number,
  sourceFps: number,
  config: DenseDecodeConfig,
  onFramePair?: (meta: DecodedFrameMeta, prevGray: Uint8Array | null, currGray: Uint8Array) => Promise<void> | void
): Promise<DenseDecodeResult> {
  const analysisFps = Math.max(1, Math.min(15, Number(config.analysisFps || 4)));
  const maxDetectorIntervalSec = Math.max(0.25, Math.min(2.0, Number(config.maxDetectorIntervalSec || 0.75)));
  const w = Math.max(64, Math.min(320, Math.round(config.flowWidth || 160)));
  const h = Math.max(48, Math.min(180, Math.round(config.flowHeight || 90)));
  const frameBytes = w * h;
  const maxFrames = Math.max(4, Math.min(600, Math.round(config.maxDecodedFrames || 360)));

  const startMs = Date.now();
  let totalFlowMs = 0;
  let droppedFrames = 0;
  let timestampDiscontinuities = 0;
  let backpressureApplied = false;

  const frames: DecodedFrameMeta[] = [];
  const detectorTimestamps: number[] = [];
  const motionEstimates: GlobalCameraMotionEstimate[] = [];

  await new Promise<void>((resolve, reject) => {
    const child = spawn(
      'ffmpeg',
      [
        '-hide_banner',
        '-loglevel', 'error',
        '-i', videoPath,
        '-vf', `fps=${analysisFps.toFixed(3)},scale=${w}:${h},format=gray`,
        '-f', 'rawvideo',
        'pipe:1',
      ],
      { stdio: ['ignore', 'pipe', 'pipe'] }
    );

    let stderrBuf = '';
    child.stderr.on('data', (chunk: Buffer) => {
      if (stderrBuf.length < 1024) stderrBuf += chunk.toString('utf8');
    });

    let pendingChunks: Buffer[] = [];
    let pendingLen = 0;
    let prevGray: Uint8Array | null = null;
    let lastDetectorTs = -Infinity;
    let lastFrameTs = -1;
    let frameIndex = 0;
    let finished = false;
    let processingChain = Promise.resolve();

    const processFrame = async (grayCopy: Uint8Array, idx: number, ts: number) => {
      if (lastFrameTs >= 0 && ts - lastFrameTs > (1.5 / analysisFps)) {
        timestampDiscontinuities++;
      }
      lastFrameTs = ts;

      let globalMotion: GlobalCameraMotionEstimate | null = null;
      let motionScore = 0;
      if (prevGray) {
        const tf0 = Date.now();
        globalMotion = estimateGlobalCameraMotion(prevGray, grayCopy, w, h, 5);
        totalFlowMs += Date.now() - tf0;
        motionEstimates.push(globalMotion);

        // Quick mean abs frame difference (captures local moving vehicles even if camera is static)
        let diff = 0;
        const step = 4;
        let samples = 0;
        for (let i = 0; i < frameBytes; i += step) {
          diff += Math.abs(grayCopy[i] - prevGray[i]);
          samples++;
        }
        motionScore = samples > 0 ? Number((diff / samples).toFixed(2)) : 0;
      }

      const elapsedSinceDet = ts - lastDetectorTs;
      const highLocalChange = motionScore >= 14.0 && elapsedSinceDet >= Math.max(0.25, maxDetectorIntervalSec * 0.45);
      const isDetectorTarget =
        idx === 0 || elapsedSinceDet >= maxDetectorIntervalSec - 1e-3 || highLocalChange;

      if (isDetectorTarget) {
        lastDetectorTs = ts;
        detectorTimestamps.push(ts);
      }

      const meta: DecodedFrameMeta = {
        frameIndex: idx,
        timestampSec: ts,
        isDetectorTarget,
        motionScore,
        globalMotion,
      };
      frames.push(meta);

      if (onFramePair) {
        await onFramePair(meta, prevGray, grayCopy);
      }
      prevGray = grayCopy;
    };

    child.stdout.on('data', (chunk: Buffer) => {
      pendingChunks.push(chunk);
      pendingLen += chunk.length;

      if (pendingLen >= frameBytes) {
        // Apply backpressure while draining complete frames sequentially
        child.stdout.pause();
        backpressureApplied = true;
        const merged = pendingChunks.length === 1 ? pendingChunks[0] : Buffer.concat(pendingChunks, pendingLen);
        let offset = 0;
        while (offset + frameBytes <= merged.length) {
          if (frameIndex >= maxFrames) {
            droppedFrames++;
            offset += frameBytes;
            continue;
          }
          const slice = new Uint8Array(frameBytes);
          merged.copy(slice, 0, offset, offset + frameBytes);
          const idx = frameIndex++;
          const ts = Number(Math.min(durationSec, idx / analysisFps).toFixed(3));
          processingChain = processingChain.then(() => processFrame(slice, idx, ts));
          offset += frameBytes;
        }
        const rem = merged.subarray(offset);
        pendingChunks = rem.length > 0 ? [Buffer.from(rem)] : [];
        pendingLen = rem.length;

        processingChain = processingChain.then(() => {
          if (!finished && !child.stdout.destroyed) {
            child.stdout.resume();
          }
        });
      }
    });

    child.on('error', (err) => {
      finished = true;
      reject(err);
    });

    child.on('close', (code) => {
      finished = true;
      processingChain
        .then(() => {
          if (code !== 0 && frames.length === 0) {
            reject(new Error(`FFmpeg dense decode failed (exit ${code}): ${stderrBuf.trim()}`));
          } else {
            resolve();
          }
        })
        .catch(reject);
    });
  });

  const totalDecodeMs = Date.now() - startMs;
  const expectedFrames = Math.max(1, Math.floor(durationSec * analysisFps));
  const missedFrames = Math.max(0, expectedFrames - frames.length);
  const detGaps = computeIntervalStats(detectorTimestamps);
  const coveragePct = Number(Math.min(100, (frames.length / expectedFrames) * 100).toFixed(1));
  const gapWarning =
    detGaps.maxGapSec > maxDetectorIntervalSec * 1.35
      ? `Observed max detector gap (${detGaps.maxGapSec}s) exceeded configured ceiling (${maxDetectorIntervalSec}s).`
      : droppedFrames > 0
      ? `Analysis hit frame cap: ${droppedFrames} frames dropped (reduced coverage).`
      : null;

  const coverage: ProcessingCoverageDiagnostics = {
    sourceFps,
    analysisFps,
    effectiveFps: totalDecodeMs > 0 ? Number(((frames.length / totalDecodeMs) * 1000).toFixed(2)) : 0,
    decodedFrames: frames.length,
    detectorFrames: detectorTimestamps.length,
    propagatedFrames: Math.max(0, frames.length - detectorTimestamps.length),
    droppedFrames,
    missedFrames,
    maxDetectorIntervalSec,
    observedMaxGapSec: detGaps.maxGapSec,
    observedMedianGapSec: detGaps.medianGapSec,
    coveragePct,
    timestampDiscontinuities,
    totalDecodeMs,
    totalFlowMs,
    totalDetectorMs: 0,
    avgDetectorLatencyMs: null,
    detectorFps: null,
    endToEndFps: null,
    backpressureApplied,
    gapWarning,
  };

  const cameraMotion = summarizeCameraMotion(motionEstimates, config.cameraMode || 'roadside');
  return { frames, detectorTimestamps, coverage, cameraMotion };
}
