import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Eye,
  EyeOff,
  Maximize2,
  Pause,
  Play,
  Upload,
  Volume2,
  VolumeX,
} from 'lucide-react';
import type {
  AnalysisSession,
  DetectionRecord,
  ObjectClass,
  RiskSeverity,
  SafetyEvent,
} from '../../types/api';
import { formatMmSs } from '../../services/api';

interface VideoAnalysisPlayerProps {
  session: AnalysisSession | null;
  detections: DetectionRecord[];
  events: SafetyEvent[];
  overallRisk: RiskSeverity | 'none';
  seekRequest: { timestampSec: number; nonce: number } | null;
  onUploadClick: () => void;
  onModeLabelClick?: () => void;
}

const CLASS_COLORS: Record<ObjectClass, string> = {
  person: '#22c55e', // green
  motorcycle: '#38bdf8', // electric blue
  bicycle: '#2dd4bf', // teal
  car: '#ef4444', // red (high visibility like reference)
  bus: '#f59e0b', // amber
  truck: '#f97316', // orange
};

const CLASS_LABELS: Record<ObjectClass, string> = {
  person: 'Person',
  motorcycle: 'Bike',
  bicycle: 'Bicycle',
  car: 'Car',
  bus: 'Bus',
  truck: 'Truck',
};

const BUNDLED_VIDEO_URLS: Record<string, string> = {
  'ua_detrac_48bedf6f.mp4': '/assets/aistudio/ua_detrac_48bedf6f.mp4',
  'scooter_accident_cctv.mp4':
    '/assets/aistudio/SaveInta.com_AQPl4xqMkJcwmu_KkKFQC6CrnxJrWu5_e0yJTKEaibm2IwGSIa_hCsR9PVWaiDW9gyTBC5cHho-lBkdVzhlYMS7r_lWNHB4VoTZ0wb7uueALhg_5fd7c58a.mp4',
  'junction_two_wheeler_crash.mp4':
    '/assets/aistudio/WhatsApp_Video_2026-12-25_at_6.44.04_PM_9495c50d.mp4',
};

const BUNDLED_THUMB_URLS: Record<string, string> = {
  'ua_detrac_48bedf6f.mp4': '/assets/frames/vid_3cd301ad62d2_thumb.jpg',
  'scooter_accident_cctv.mp4': '/assets/frames/vid_dd459e2516f8_thumb.jpg',
  'junction_two_wheeler_crash.mp4': '/assets/frames/vid_069dc6a705f4_thumb.jpg',
};

export function VideoAnalysisPlayer({
  session,
  detections,
  events,
  overallRisk,
  seekRequest,
  onUploadClick,
}: VideoAnalysisPlayerProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  const [isPlaying, setIsPlaying] = useState(false);
  const [isMuted, setIsMuted] = useState(true);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [playbackRate, setPlaybackRate] = useState(1);
  const [showOverlay, setShowOverlay] = useState(true);

  const [videoError, setVideoError] = useState(false);
  const [useStaticFallback, setUseStaticFallback] = useState(false);

  const primaryVideoUrl = session?.video?.streamUrl || null;
  const fallbackVideoUrl = session?.video?.originalName
    ? BUNDLED_VIDEO_URLS[session.video.originalName] || null
    : null;
  const videoUrl = useStaticFallback && fallbackVideoUrl ? fallbackVideoUrl : primaryVideoUrl || fallbackVideoUrl;
  const posterUrl =
    (useStaticFallback && session?.video?.originalName
      ? BUNDLED_THUMB_URLS[session.video.originalName]
      : undefined) ||
    session?.video?.thumbnailUrl ||
    (session?.video?.originalName ? BUNDLED_THUMB_URLS[session.video.originalName] : undefined);
  const fileMissing = Boolean(
    session?.video && session.video.fileAvailable === false && !fallbackVideoUrl
  );
  const canPlayVideo = Boolean(videoUrl && !fileMissing && !videoError);

  useEffect(() => {
    setVideoError(false);
    setUseStaticFallback(false);
    setIsPlaying(false);
    setCurrentTime(0);
    setDuration(session?.video?.durationSec || 0);
  }, [primaryVideoUrl, session?.video?.durationSec]);

  // Group detections by sampled timestamp so overlay finds nearest analyzed frame immediately
  const frameBuckets = useMemo(() => {
    const map = new Map<number, DetectionRecord[]>();
    for (const d of detections) {
      const ts = Number(d.timestampSec.toFixed(2));
      const list = map.get(ts) || [];
      list.push(d);
      map.set(ts, list);
    }
    return Array.from(map.entries()).sort((a, b) => a[0] - b[0]);
  }, [detections]);

  // Apply external seek requests (e.g. clicking an event in Event Timeline)
  useEffect(() => {
    if (!seekRequest || !videoRef.current) return;
    videoRef.current.currentTime = Math.max(0, Math.min(duration || 99999, seekRequest.timestampSec));
    setCurrentTime(seekRequest.timestampSec);
  }, [seekRequest, duration]);

  useEffect(() => {
    if (videoRef.current) {
      videoRef.current.playbackRate = playbackRate;
    }
  }, [playbackRate]);

  const [canvasSize, setCanvasSize] = useState({ width: 0, height: 0 });
  const [videoNaturalSize, setVideoNaturalSize] = useState({ width: 0, height: 0 });

  // Draw synchronized bounding boxes, tracking IDs, calibration lines, crossing lines, and blind zones
  useEffect(() => {
    const canvas = canvasRef.current;
    const video = videoRef.current;
    if (!canvas) return;

    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const cw = canvas.width;
    const ch = canvas.height;
    ctx.clearRect(0, 0, cw, ch);

    if (!showOverlay || !session || cw <= 0 || ch <= 0) return;

    // Match the exact rendered rect of <video className="object-contain" />
    const natW = video?.videoWidth || videoNaturalSize.width || session.video?.width || 16;
    const natH = video?.videoHeight || videoNaturalSize.height || session.video?.height || 9;
    const videoAspect = natW / Math.max(1, natH);
    const boxAspect = cw / Math.max(1, ch);
    let width = cw;
    let height = ch;
    let offsetX = 0;
    let offsetY = 0;
    if (videoAspect > boxAspect) {
      height = cw / videoAspect;
      offsetY = (ch - height) / 2;
    } else {
      width = ch * videoAspect;
      offsetX = (cw - width) / 2;
    }

    const px = (nx: number) => offsetX + nx * width;
    const py = (ny: number) => offsetY + ny * height;

    const config = session.config;

    // Draw configured blind-zone polygons (only for in_vehicle side/rear)
    if (
      config &&
      config.cameraMode === 'in_vehicle' &&
      (config.cameraView === 'side_left' ||
        config.cameraView === 'side_right' ||
        config.cameraView === 'rear')
    ) {
      for (const zone of config.blindZones) {
        if (zone.points.length < 3) continue;
        ctx.save();
        ctx.beginPath();
        ctx.moveTo(px(zone.points[0].x), py(zone.points[0].y));
        for (let i = 1; i < zone.points.length; i++) {
          ctx.lineTo(px(zone.points[i].x), py(zone.points[i].y));
        }
        ctx.closePath();
        ctx.fillStyle = 'rgba(239, 68, 68, 0.16)';
        ctx.strokeStyle = 'rgba(248, 113, 113, 0.85)';
        ctx.lineWidth = 2;
        ctx.setLineDash([6, 4]);
        ctx.fill();
        ctx.stroke();
        ctx.restore();
      }
    }

    // Draw configured crossing line
    if (config?.crossingLine.enabled) {
      const { pointA, pointB, name } = config.crossingLine;
      ctx.save();
      ctx.beginPath();
      ctx.moveTo(px(pointA.x), py(pointA.y));
      ctx.lineTo(px(pointB.x), py(pointB.y));
      ctx.strokeStyle = '#38bdf8';
      ctx.lineWidth = 2.5;
      ctx.setLineDash([8, 5]);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.fillStyle = '#0ea5e9';
      ctx.font = '600 11px "JetBrains Mono", monospace';
      ctx.fillText(name || 'Crossing Line', px(pointA.x) + 6, Math.max(offsetY + 14, py(pointA.y) - 6));
      ctx.restore();
    }

    // Draw calibration reference line when enabled
    if (config?.calibration.enabled) {
      const { pointA, pointB, distanceMeters } = config.calibration;
      ctx.save();
      ctx.beginPath();
      ctx.moveTo(px(pointA.x), py(pointA.y));
      ctx.lineTo(px(pointB.x), py(pointB.y));
      ctx.strokeStyle = '#22d3ee';
      ctx.lineWidth = 2;
      ctx.stroke();
      for (const p of [pointA, pointB]) {
        ctx.beginPath();
        ctx.arc(px(p.x), py(p.y), 4.5, 0, Math.PI * 2);
        ctx.fillStyle = '#22d3ee';
        ctx.fill();
      }
      const midX = px((pointA.x + pointB.x) / 2);
      const midY = py((pointA.y + pointB.y) / 2);
      ctx.fillStyle = 'rgba(4, 11, 26, 0.85)';
      ctx.fillRect(midX - 32, midY - 18, 64, 16);
      ctx.fillStyle = '#67e8f9';
      ctx.font = '600 10px "JetBrains Mono", monospace';
      ctx.fillText(`REF ${distanceMeters}m`, midX - 27, midY - 6);
      ctx.restore();
    }

    if (frameBuckets.length === 0) return;

    // Pick closest analyzed frame bucket
    let bestBucket = frameBuckets[0];
    let minDiff = Math.abs(bestBucket[0] - currentTime);
    for (const bucket of frameBuckets) {
      const diff = Math.abs(bucket[0] - currentTime);
      if (diff < minDiff) {
        minDiff = diff;
        bestBucket = bucket;
      }
    }

    const activeDets = bestBucket[1];
    // Soften boxes when playback is far from the nearest sampled frame so stale overlays don't look frozen/wrong
    const isSynced = minDiff <= 1.6;
    const boxAlpha = isSynced ? 1 : Math.max(0.28, 1 - (minDiff - 1.6) * 0.28);

    // Check if the current sampled frame contains a real visual incident cue
    const activeCue = events.find(
      (ev) =>
        ev.category === 'incident_candidate' &&
        Math.abs(ev.timestampSec - bestBucket[0]) <= 0.4 &&
        ev.ruleStatus === 'Visual Frame Incident Cue'
    );
    if (activeCue && isSynced) {
      ctx.save();
      ctx.strokeStyle = 'rgba(239, 68, 68, 0.85)';
      ctx.lineWidth = 3;
      ctx.setLineDash([10, 6]);
      ctx.strokeRect(offsetX + 3, offsetY + 3, width - 6, height - 6);
      ctx.restore();
    }

    for (const det of activeDets) {
      const color = CLASS_COLORS[det.objectClass] || '#38bdf8';
      const posStatus = det.positionStatus || (det.isInterpolated ? 'interpolated' : 'observed');
      const isInterp = posStatus === 'interpolated';
      const isPropagated = posStatus === 'motion_propagated';
      const isObserved = posStatus === 'observed';
      const x = px(det.bbox.xmin);
      const y = py(det.bbox.ymin);
      const w = (det.bbox.xmax - det.bbox.xmin) * width;
      const h = (det.bbox.ymax - det.bbox.ymin) * height;

      ctx.save();
      ctx.globalAlpha = isInterp ? boxAlpha * 0.55 : isPropagated ? boxAlpha * 0.78 : boxAlpha;
      ctx.strokeStyle = isPropagated ? '#22d3ee' : color;
      ctx.lineWidth = isSynced && isObserved ? 2.5 : 1.75;
      if (isPropagated) ctx.setLineDash([2, 3]);
      else if (!isSynced || isInterp) ctx.setLineDash([5, 4]);
      ctx.shadowColor = isPropagated ? '#22d3ee' : color;
      ctx.shadowBlur = isSynced && isObserved ? 6 : 0;
      ctx.strokeRect(x, y, w, h);
      ctx.shadowBlur = 0;
      ctx.setLineDash([]);

      // Subtle fill tint inside box
      ctx.fillStyle = `${color}${isObserved ? '18' : '0c'}`;
      ctx.fillRect(x, y, w, h);

      // Label tag (use concise source hint for fallen bikes/vehicles when relevant)
      const isFallen = det.sourceLabel && /\bfallen\b/i.test(det.sourceLabel);
      const speedText =
        isObserved && session.isCalibrated && det.speedKmh !== null
          ? ` · ${det.speedKmh.toFixed(0)} km/h`
          : '';
      const estTag = isPropagated ? ' · flow est.' : isInterp ? ' · interp.' : '';
      const label = `${isFallen ? 'Fallen ' : ''}${CLASS_LABELS[det.objectClass]} #${String(det.trackId).padStart(2, '0')} (${Math.round(
        det.confidence * 100
      )}%)${speedText}${estTag}`;
      ctx.font = '600 11px "DM Sans", sans-serif';
      const metrics = ctx.measureText(label);
      const tagW = metrics.width + 10;
      const tagH = 19;
      const tagY = Math.max(offsetY, y - tagH);

      ctx.fillStyle = isFallen ? '#ef4444' : isPropagated ? '#0e7490' : color;
      ctx.fillRect(x, tagY, tagW, tagH);
      ctx.fillStyle =
        !isFallen && !isPropagated && (det.objectClass === 'bus' || det.objectClass === 'person')
          ? '#04101f'
          : '#ffffff';
      ctx.fillText(label, x + 5, tagY + 13.5);
      ctx.restore();
    }
  }, [currentTime, frameBuckets, events, session, showOverlay, canvasSize, videoNaturalSize]);

  // Keep canvas internal resolution crisp relative to video wrapper
  useEffect(() => {
    const canvas = canvasRef.current;
    const wrap = canvas?.parentElement;
    if (!canvas || !wrap) return;
    const syncSize = () => {
      const rect = wrap.getBoundingClientRect();
      const nw = Math.round(rect.width);
      const nh = Math.round(rect.height);
      if (nw > 0 && nh > 0) {
        canvas.width = nw;
        canvas.height = nh;
        setCanvasSize({ width: nw, height: nh });
      }
    };
    syncSize();
    const ro = new ResizeObserver(syncSize);
    ro.observe(wrap);
    window.addEventListener('resize', syncSize);
    return () => {
      ro.disconnect();
      window.removeEventListener('resize', syncSize);
    };
  }, [videoUrl]);

  const togglePlay = () => {
    const v = videoRef.current;
    if (!v || !canPlayVideo) return;
    if (v.paused) {
      void v.play().catch(() => {
        setIsPlaying(false);
      });
      setIsPlaying(true);
    } else {
      v.pause();
      setIsPlaying(false);
    }
  };

  const toggleFullscreen = () => {
    const el = containerRef.current;
    if (!el) return;
    if (document.fullscreenElement) {
      void document.exitFullscreen();
    } else {
      void el.requestFullscreen?.();
    }
  };

  const handleSeek = (val: number) => {
    setCurrentTime(val);
    if (videoRef.current) {
      videoRef.current.currentTime = val;
    }
  };

  const riskBadgeStyle =
    overallRisk === 'high'
      ? 'bg-red-950/85 border-red-500/80 text-red-100'
      : overallRisk === 'medium'
      ? 'bg-amber-950/85 border-amber-500/80 text-amber-100'
      : overallRisk === 'low'
      ? 'bg-emerald-950/85 border-emerald-500/75 text-emerald-100'
      : 'bg-slate-900/85 border-cyan-500/40 text-slate-200';

  const modeTitle = session?.config
    ? session.config.cameraMode === 'roadside'
      ? 'Roadside Mode'
      : 'In-Vehicle Mode'
    : 'Awaiting Upload';

  return (
    <div ref={containerRef} className="vk-panel flex flex-col overflow-hidden h-full">
      {/* Top Bar */}
      <div className="flex items-center justify-between gap-3 px-4 py-2.5 border-b border-sky-500/25 bg-[#061226]/90">
        <div className="flex items-center gap-2.5 min-w-0">
          <span
            className={`w-2.5 h-2.5 rounded-full shrink-0 ${
              session?.status === 'processing'
                ? 'bg-amber-400'
                : session?.status === 'completed'
                ? 'bg-emerald-400'
                : session?.status === 'failed'
                ? 'bg-red-500'
                : 'bg-slate-500'
            }`}
          />
          <h2 className="font-display font-semibold text-sm sm:text-base text-white truncate">
            {session?.video
              ? `Video Analysis — ${session.video.originalName}`
              : 'Video Analysis — Prerecorded Upload Feed'}
          </h2>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          {session && (
            <button
              type="button"
              onClick={() => setShowOverlay((s) => !s)}
              className="flex items-center gap-1.5 px-2.5 py-1 text-xs font-medium rounded-md border border-sky-500/35 bg-sky-950/50 text-sky-200 hover:bg-sky-900/60 transition-colors whitespace-nowrap"
              title="Toggle detection bounding box overlays"
            >
              {showOverlay ? <Eye className="w-3.5 h-3.5" /> : <EyeOff className="w-3.5 h-3.5" />}
              <span>{showOverlay ? 'Annotated' : 'Original'}</span>
            </button>
          )}
          <span className="px-2.5 py-1 text-xs font-medium rounded-md border border-sky-500/35 bg-[#0b1f3f] text-slate-100 whitespace-nowrap">
            {modeTitle}
          </span>
        </div>
      </div>

      {/* Video Stage */}
      <div className="relative flex-1 min-h-[300px] max-h-[460px] bg-[#020814] flex items-center justify-center overflow-hidden">
        {!videoUrl ? (
          <div className="flex flex-col items-center justify-center text-center px-6 py-10 max-w-md">
            <div className="w-14 h-14 rounded-xl bg-sky-500/15 border border-sky-400/40 flex items-center justify-center mb-4">
              <Upload className="w-7 h-7 text-cyan-300" />
            </div>
            <h3 className="font-display text-lg font-semibold text-white mb-1.5">
              No video analyzed yet
            </h3>
            <p className="text-sm text-slate-400 mb-5 leading-relaxed">
              Upload a prerecorded roadside CCTV or in-vehicle MP4, AVI, or MOV video to run real
              object detection, tracking, heatmap, and safety risk analysis.
            </p>
            <button
              type="button"
              onClick={onUploadClick}
              className="px-5 py-2.5 rounded-lg bg-gradient-to-r from-blue-600 to-cyan-500 text-white text-sm font-semibold hover:from-blue-500 hover:to-cyan-400 transition-colors shadow-[0_0_20px_rgba(14,165,233,0.35)]"
            >
              Upload Video for Analysis
            </button>
          </div>
        ) : (
          <>
            {canPlayVideo ? (
              <video
                ref={videoRef}
                src={videoUrl!}
                poster={posterUrl}
                muted={isMuted}
                playsInline
                onLoadedMetadata={(e) => {
                  const v = e.currentTarget;
                  setDuration(Number.isFinite(v.duration) ? v.duration : session?.video?.durationSec || 0);
                  if (v.videoWidth > 0 && v.videoHeight > 0) {
                    setVideoNaturalSize({ width: v.videoWidth, height: v.videoHeight });
                  }
                  setCurrentTime(0);
                }}
                onError={() => {
                  if (!useStaticFallback && fallbackVideoUrl && videoUrl !== fallbackVideoUrl) {
                    setUseStaticFallback(true);
                    return;
                  }
                  setVideoError(true);
                  setIsPlaying(false);
                }}
                onTimeUpdate={(e) => setCurrentTime(e.currentTarget.currentTime)}
                onPlay={() => setIsPlaying(true)}
                onPause={() => setIsPlaying(false)}
                onEnded={() => setIsPlaying(false)}
                onClick={togglePlay}
                className="w-full h-full max-h-[460px] object-contain bg-black cursor-pointer"
              />
            ) : (
              <div className="relative w-full h-full max-h-[460px] flex items-center justify-center bg-black">
                {posterUrl ? (
                  <img
                    src={posterUrl}
                    alt={session?.video?.originalName || 'Archived frame preview'}
                    className="w-full h-full max-h-[460px] object-contain opacity-65"
                  />
                ) : null}
                <div className="absolute inset-x-4 bottom-4 px-4 py-3 rounded-lg bg-amber-950/90 border border-amber-500/60 text-amber-100 text-xs flex flex-wrap items-center justify-between gap-3">
                  <span>
                    Source video file is unavailable on disk. Archived analytics and detections remain accessible.
                  </span>
                  <button
                    type="button"
                    onClick={onUploadClick}
                    className="px-3 py-1 rounded bg-sky-600/80 hover:bg-sky-500 text-white font-semibold whitespace-nowrap transition-colors"
                  >
                    Upload Video
                  </button>
                </div>
              </div>
            )}
            <canvas
              ref={canvasRef}
              className="absolute inset-0 w-full h-full pointer-events-none"
            />

            {/* Top-left Risk Level Indicator (only reflects actual session state) */}
            <div
              className={`absolute top-3 left-3 flex items-center gap-2 px-3 py-1.5 rounded-lg border text-xs font-semibold backdrop-blur-sm ${riskBadgeStyle}`}
            >
              <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
              <span>
                {overallRisk === 'none'
                  ? session?.status === 'processing'
                    ? 'Processing Frames…'
                    : 'Risk Level: Low / None'
                  : `Risk Level: ${overallRisk.charAt(0).toUpperCase() + overallRisk.slice(1)}`}
              </span>
            </div>

            {/* Top-right Analyzed Frame Sync Indicator */}
            {frameBuckets.length > 0 && showOverlay && (() => {
              let best = frameBuckets[0];
              let minD = Math.abs(best[0] - currentTime);
              for (const b of frameBuckets) {
                const d = Math.abs(b[0] - currentTime);
                if (d < minD) {
                  minD = d;
                  best = b;
                }
              }
              const synced = minD <= 1.6;
              const counts: Partial<Record<ObjectClass, number>> = {};
              for (const det of best[1]) {
                counts[det.objectClass] = (counts[det.objectClass] || 0) + 1;
              }
              const summary = (Object.entries(counts) as Array<[ObjectClass, number]>)
                .map(([cls, n]) => `${CLASS_LABELS[cls]}:${n}`)
                .join(' · ');
              return (
                <button
                  type="button"
                  onClick={() => handleSeek(best[0])}
                  title="Jump directly to this analyzed frame timestamp"
                  className={`absolute top-3 right-3 px-2.5 py-1 rounded-lg border text-[11px] font-mono backdrop-blur-sm transition-colors ${
                    synced
                      ? 'bg-[#041126]/85 border-cyan-500/55 text-cyan-200 hover:bg-[#082046]'
                      : 'bg-amber-950/80 border-amber-500/55 text-amber-200 hover:bg-amber-900/80'
                  }`}
                >
                  {synced ? '● ' : '○ '}Frame {formatMmSs(best[0])} ({summary || '0'})
                </button>
              );
            })()}

            {/* Processing overlay progress */}
            {(session?.status === 'queued' || session?.status === 'processing') && (
              <div className="absolute bottom-3 left-3 right-3 px-3.5 py-2 rounded-lg bg-[#051126]/90 border border-cyan-500/45 backdrop-blur-sm flex items-center justify-between gap-3">
                <div className="min-w-0">
                  <div className="text-xs font-semibold text-cyan-300 truncate">
                    {session.currentStage}
                  </div>
                  <div className="text-[11px] text-slate-400 tabular-nums">
                    Frames analyzed: {session.framesProcessed} / {session.framesTotal || '?'}
                  </div>
                </div>
                <span className="font-mono text-sm font-semibold text-white tabular-nums shrink-0">
                  {session.progress}%
                </span>
              </div>
            )}

            {session?.status === 'failed' && (() => {
              const msg = session.errorMessage || 'Unable to process uploaded video.';
              const isWorkerMissing = /worker_unavailable|model_not_loaded|rt-detr|127\.0\.0\.1:8765/i.test(msg);
              return (
                <div className="absolute inset-x-4 bottom-4 px-4 py-3 rounded-lg bg-red-950/95 border border-red-500/75 text-red-100 text-xs space-y-1.5 backdrop-blur-sm">
                  <div className="font-semibold text-red-200">
                    {isWorkerMissing
                      ? 'Local RT-DETR Worker Required for New Video Analysis'
                      : 'Video Analysis Failed'}
                  </div>
                  <div className="text-red-100/90 leading-relaxed">{msg}</div>
                  {isWorkerMissing && (
                    <div className="text-[11px] text-amber-200 pt-1">
                      Download &amp; run the local CV worker from{' '}
                      <a
                        href="https://github.com/NaveenSalve/VahanKavach-Pulse"
                        target="_blank"
                        rel="noreferrer"
                        className="underline text-cyan-300 hover:text-cyan-200"
                      >
                        GitHub (VahanKavach-Pulse)
                      </a>
                      : run <span className="font-mono">.\cv_worker\setup.ps1</span> then{' '}
                      <span className="font-mono">.\cv_worker\start_worker.ps1</span> (Windows). You can also switch the session dropdown above to view the 3 pre-analyzed default videos.
                    </div>
                  )}
                </div>
              );
            })()}
          </>
        )}
      </div>

      {/* Transport Controls */}
      <div className="flex items-center gap-3 px-4 py-2.5 border-t border-sky-500/25 bg-[#061226]/95">
        <button
          type="button"
          disabled={!canPlayVideo}
          onClick={togglePlay}
          aria-label={isPlaying ? 'Pause video' : 'Play video'}
          className="w-8 h-8 rounded-md flex items-center justify-center text-white hover:bg-sky-500/20 disabled:opacity-40 transition-colors shrink-0"
        >
          {isPlaying ? <Pause className="w-4 h-4 fill-current" /> : <Play className="w-4 h-4 fill-current" />}
        </button>

        <button
          type="button"
          disabled={!canPlayVideo}
          onClick={() => setIsMuted((m) => !m)}
          aria-label={isMuted ? 'Unmute video' : 'Mute video'}
          className="w-8 h-8 rounded-md flex items-center justify-center text-slate-200 hover:bg-sky-500/20 disabled:opacity-40 transition-colors shrink-0"
        >
          {isMuted ? <VolumeX className="w-4 h-4" /> : <Volume2 className="w-4 h-4" />}
        </button>

        {/* Seek bar with real event tick markers */}
        <div className="relative flex-1 flex items-center">
          <input
            type="range"
            min={0}
            max={Math.max(0.1, duration || session?.video?.durationSec || 1)}
            step={0.05}
            value={Math.min(currentTime, duration || session?.video?.durationSec || 1)}
            disabled={!canPlayVideo}
            onChange={(e) => handleSeek(Number(e.target.value))}
            aria-label="Video timeline seek"
            className="vk-slider w-full disabled:opacity-40"
          />
          {duration > 0 &&
            events.map((ev) => {
              const pct = Math.max(0, Math.min(100, (ev.timestampSec / duration) * 100));
              const dotColor =
                ev.severity === 'high'
                  ? 'bg-red-500'
                  : ev.severity === 'medium'
                  ? 'bg-amber-400'
                  : 'bg-cyan-400';
              return (
                <button
                  key={ev.id}
                  type="button"
                  onClick={() => handleSeek(ev.timestampSec)}
                  title={`${ev.title} (${formatMmSs(ev.timestampSec)})`}
                  style={{ left: `${pct}%` }}
                  className={`absolute -top-1.5 w-2 h-2 rounded-full -translate-x-1/2 ${dotColor} ring-1 ring-black cursor-pointer`}
                />
              );
            })}
        </div>

        <span className="font-mono text-xs text-slate-200 tabular-nums whitespace-nowrap shrink-0">
          {formatMmSs(currentTime)} / {formatMmSs(duration || session?.video?.durationSec || 0)}
        </span>

        <select
          value={playbackRate}
          disabled={!canPlayVideo}
          onChange={(e) => setPlaybackRate(Number(e.target.value))}
          aria-label="Playback speed"
          className="px-2 py-1 text-xs font-mono rounded-md bg-[#0b1f3f] border border-sky-500/35 text-white focus:outline-none focus:border-cyan-400 disabled:opacity-40 shrink-0"
        >
          <option value={0.5}>0.5x</option>
          <option value={1}>1.0x</option>
          <option value={1.5}>1.5x</option>
          <option value={2}>2.0x</option>
        </select>

        <button
          type="button"
          disabled={!canPlayVideo}
          onClick={toggleFullscreen}
          aria-label="Toggle fullscreen"
          className="w-8 h-8 rounded-md flex items-center justify-center text-slate-200 hover:bg-sky-500/20 disabled:opacity-40 transition-colors shrink-0"
        >
          <Maximize2 className="w-4 h-4" />
        </button>
      </div>
    </div>
  );
}
