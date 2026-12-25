import { useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  CheckCircle2,
  Crosshair,
  Download,
  ExternalLink,
  Film,
  Loader2,
  Play,
  RefreshCw,
  RotateCcw,
  UploadCloud,
} from 'lucide-react';
import type {
  AnalysisSession,
  BlindZonePolygon,
  CameraMode,
  CameraView,
  NormalizedPoint,
  VideoFileRecord,
} from '../types/api';
import { api, formatMmSs, type HealthInfo } from '../services/api';

interface UploadAnalysisPageProps {
  onSessionStarted: (session: AnalysisSession) => void;
  defaultSpeedLimit: number;
  recentVideos: VideoFileRecord[];
  onVideosUpdated: () => void;
  onViewPreAnalyzed?: () => void;
}

type DrawTool = 'none' | 'calibration' | 'crossing' | 'blindzone';

const ROADSIDE_VIEWS: Array<{ value: CameraView; label: string }> = [
  { value: 'junction_cctv', label: 'Junction CCTV' },
  { value: 'highway_cctv', label: 'Highway Camera' },
  { value: 'road_surveillance', label: 'Road Surveillance' },
];

const IN_VEHICLE_VIEWS: Array<{ value: CameraView; label: string }> = [
  { value: 'dashcam_front', label: 'Front Dashcam' },
  { value: 'side_left', label: 'Side Left Camera' },
  { value: 'side_right', label: 'Side Right Camera' },
  { value: 'rear', label: 'Rear Camera' },
];

export function UploadAnalysisPage({
  onSessionStarted,
  defaultSpeedLimit,
  recentVideos,
  onVideosUpdated,
  onViewPreAnalyzed,
}: UploadAnalysisPageProps) {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  const [isDragging, setIsDragging] = useState(false);
  const [uploadPct, setUploadPct] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [health, setHealth] = useState<HealthInfo | null>(null);
  const [checkingHealth, setCheckingHealth] = useState(false);
  const firstAvailableVideo =
    recentVideos.find((v) => v.fileAvailable !== false) || recentVideos[0] || null;
  const [uploadedVideo, setUploadedVideo] = useState<VideoFileRecord | null>(firstAvailableVideo);

  const refreshHealth = async () => {
    setCheckingHealth(true);
    try {
      const h = await api.health();
      setHealth(h);
    } catch {
      setHealth(null);
    } finally {
      setCheckingHealth(false);
    }
  };

  useEffect(() => {
    void refreshHealth();
  }, []);

  // Configuration state
  const [cameraMode, setCameraMode] = useState<CameraMode>('roadside');
  const [cameraView, setCameraView] = useState<CameraView>('junction_cctv');
  const [speedLimitKmh, setSpeedLimitKmh] = useState<number>(defaultSpeedLimit);
  const [sampleFrames, setSampleFrames] = useState<number>(6);

  const recommendSampleFrames = (durationSec: number) => {
    if (durationSec > 25) return 12;
    if (durationSec > 12) return 10;
    return 6;
  };

  useEffect(() => {
    if (!uploadedVideo && recentVideos.length > 0) {
      const preferred = recentVideos.find((v) => v.fileAvailable !== false) || recentVideos[0];
      setUploadedVideo(preferred);
      setSampleFrames(recommendSampleFrames(preferred.durationSec));
    }
  }, [recentVideos, uploadedVideo]);

  const [calEnabled, setCalEnabled] = useState(false);
  const [calMode, setCalMode] = useState<'homography_4pt' | 'linear_2pt'>('homography_4pt');
  const [calDistance, setCalDistance] = useState(10);
  const [calWidthMeters, setCalWidthMeters] = useState(7);
  const [calLengthMeters, setCalLengthMeters] = useState(20);
  const [calPoints, setCalPoints] = useState<NormalizedPoint[]>([]);
  const [quadPoints, setQuadPoints] = useState<NormalizedPoint[]>([]);

  const [crossEnabled, setCrossEnabled] = useState(false);
  const [crossName, setCrossName] = useState('Crosswalk Line');
  const [crossPoints, setCrossPoints] = useState<NormalizedPoint[]>([]);

  const [zonePoints, setZonePoints] = useState<NormalizedPoint[]>([]);
  const [activeTool, setActiveTool] = useState<DrawTool>('none');
  const [starting, setStarting] = useState(false);

  const blindZoneAllowed =
    cameraMode === 'in_vehicle' &&
    (cameraView === 'side_left' || cameraView === 'side_right' || cameraView === 'rear');

  const handleModeChange = (mode: CameraMode) => {
    setCameraMode(mode);
    setCameraView(mode === 'roadside' ? 'junction_cctv' : 'dashcam_front');
    if (mode === 'roadside' && activeTool === 'blindzone') setActiveTool('none');
    if (mode === 'in_vehicle') {
      setCalEnabled(false);
      if (activeTool === 'calibration') setActiveTool('none');
    }
  };

  const handleFile = async (file: File) => {
    setError(null);
    const ext = file.name.split('.').pop()?.toLowerCase() || '';
    if (!['mp4', 'avi', 'mov', 'm4v', 'webm', 'mkv'].includes(ext)) {
      setError('Unsupported file format. Please upload an MP4, AVI, MOV, M4V, WEBM, or MKV video.');
      return;
    }
    setUploadPct(0);
    try {
      const record = await api.uploadVideo(file, (pct) => setUploadPct(pct));
      setUploadedVideo(record);
      setSampleFrames(recommendSampleFrames(record.durationSec));
      setUploadPct(null);
      onVideosUpdated();
    } catch (err: unknown) {
      setUploadPct(null);
      setError(err instanceof Error ? err.message : 'Video upload failed.');
    }
  };

  // Compute rendered rect of <img className="object-contain" /> inside the 16:9 container
  const getImageRect = (canvas: HTMLCanvasElement) => {
    const cw = canvas.width;
    const ch = canvas.height;
    const natW = uploadedVideo?.width || cw;
    const natH = uploadedVideo?.height || ch;
    const imgAspect = natW / Math.max(1, natH);
    const boxAspect = cw / Math.max(1, ch);
    let width = cw;
    let height = ch;
    let offsetX = 0;
    let offsetY = 0;
    if (imgAspect > boxAspect) {
      height = cw / imgAspect;
      offsetY = (ch - height) / 2;
    } else {
      width = ch * imgAspect;
      offsetX = (cw - width) / 2;
    }
    return { offsetX, offsetY, width, height };
  };

  // Client-side convexity & area preview matching backend validateCalibration()
  const quadValidation = (() => {
    if (!calEnabled || calMode !== 'homography_4pt') {
      return { valid: true, message: '' };
    }
    if (quadPoints.length < 4) {
      return { valid: false, message: `Place ${4 - quadPoints.length} more corner(s): TL → TR → BR → BL` };
    }
    if (!Number.isFinite(calWidthMeters) || !Number.isFinite(calLengthMeters) || calWidthMeters < 1 || calLengthMeters < 1) {
      return { valid: false, message: 'Width and length must each be at least 1 meter.' };
    }
    const vw = uploadedVideo?.width || 960;
    const vh = uploadedVideo?.height || 540;
    const pts = quadPoints.map((p) => ({ x: p.x * vw, y: p.y * vh }));
    let sign = 0;
    for (let i = 0; i < 4; i++) {
      const a = pts[i];
      const b = pts[(i + 1) % 4];
      const c = pts[(i + 2) % 4];
      const cross = (b.x - a.x) * (c.y - b.y) - (b.y - a.y) * (c.x - b.x);
      if (Math.abs(cross) < 1e-3) {
        return { valid: false, message: 'Invalid quad: points are collinear. Click TL → TR → BR → BL.' };
      }
      const s = cross > 0 ? 1 : -1;
      if (sign === 0) sign = s;
      else if (sign !== s) {
        return { valid: false, message: 'Invalid quad: self-intersecting / concave ordering. Click TL → TR → BR → BL.' };
      }
    }
    let area = 0;
    for (let i = 0; i < 4; i++) {
      const j = (i + 1) % 4;
      area += pts[i].x * pts[j].y - pts[j].x * pts[i].y;
    }
    area = Math.abs(area) / 2;
    if (area < 600) {
      return { valid: false, message: `Invalid quad: area too small (${Math.round(area)} px²).` };
    }
    return { valid: true, message: `Valid 4-pt plane: ${calWidthMeters}m × ${calLengthMeters}m (${Math.round(area)} px²)` };
  })();

  // Draw interactive calibration / crossing / blind-zone overlays mapped to the exact rendered frame rect
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const w = canvas.width;
    const h = canvas.height;
    ctx.clearRect(0, 0, w, h);

    const rect = getImageRect(canvas);
    const px = (nx: number) => rect.offsetX + nx * rect.width;
    const py = (ny: number) => rect.offsetY + ny * rect.height;

    // Blind zone polygon
    if (blindZoneAllowed && zonePoints.length > 0) {
      ctx.save();
      ctx.beginPath();
      ctx.moveTo(px(zonePoints[0].x), py(zonePoints[0].y));
      for (let i = 1; i < zonePoints.length; i++) {
        ctx.lineTo(px(zonePoints[i].x), py(zonePoints[i].y));
      }
      if (zonePoints.length >= 3) ctx.closePath();
      ctx.fillStyle = 'rgba(239,68,68,0.22)';
      ctx.strokeStyle = '#f87171';
      ctx.lineWidth = 2.5;
      ctx.fill();
      ctx.stroke();
      for (const p of zonePoints) {
        ctx.beginPath();
        ctx.arc(px(p.x), py(p.y), 4.5, 0, Math.PI * 2);
        ctx.fillStyle = '#fecaca';
        ctx.fill();
      }
      ctx.restore();
    }

    // Crossing line
    if (crossPoints.length > 0) {
      ctx.save();
      ctx.strokeStyle = '#38bdf8';
      ctx.lineWidth = 3;
      ctx.setLineDash([7, 5]);
      if (crossPoints.length >= 2) {
        ctx.beginPath();
        ctx.moveTo(px(crossPoints[0].x), py(crossPoints[0].y));
        ctx.lineTo(px(crossPoints[1].x), py(crossPoints[1].y));
        ctx.stroke();
      }
      ctx.setLineDash([]);
      for (const p of crossPoints) {
        ctx.beginPath();
        ctx.arc(px(p.x), py(p.y), 5, 0, Math.PI * 2);
        ctx.fillStyle = '#38bdf8';
        ctx.fill();
      }
      ctx.restore();
    }

    // Calibration overlay (4-point road-plane homography OR 2-point linear ref)
    if (calMode === 'homography_4pt' && quadPoints.length > 0) {
      const okColor = quadPoints.length < 4 || quadValidation.valid ? '#22d3ee' : '#f87171';
      const fillCol = quadPoints.length < 4 || quadValidation.valid ? 'rgba(34, 211, 238, 0.18)' : 'rgba(248, 113, 113, 0.18)';
      ctx.save();
      ctx.beginPath();
      ctx.moveTo(px(quadPoints[0].x), py(quadPoints[0].y));
      for (let i = 1; i < quadPoints.length; i++) {
        ctx.lineTo(px(quadPoints[i].x), py(quadPoints[i].y));
      }
      if (quadPoints.length === 4) ctx.closePath();
      ctx.fillStyle = fillCol;
      ctx.strokeStyle = okColor;
      ctx.lineWidth = 2.5;
      if (quadPoints.length >= 3) ctx.fill();
      ctx.stroke();
      const labels = ['TL', 'TR', 'BR', 'BL'];
      quadPoints.forEach((p, idx) => {
        ctx.beginPath();
        ctx.arc(px(p.x), py(p.y), 6, 0, Math.PI * 2);
        ctx.fillStyle = okColor;
        ctx.fill();
        ctx.strokeStyle = '#04101f';
        ctx.lineWidth = 1.5;
        ctx.stroke();
        ctx.fillStyle = '#ffffff';
        ctx.font = 'bold 12px JetBrains Mono, monospace';
        ctx.fillText(labels[idx] || String(idx + 1), px(p.x) + 8, py(p.y) - 6);
      });
      if (quadPoints.length === 4) {
        const cx = px(quadPoints.reduce((s, p) => s + p.x, 0) / 4);
        const cy = py(quadPoints.reduce((s, p) => s + p.y, 0) / 4);
        const tag = `${calWidthMeters}m × ${calLengthMeters}m`;
        ctx.font = 'bold 12px JetBrains Mono, monospace';
        const tw = ctx.measureText(tag).width + 12;
        ctx.fillStyle = 'rgba(4,11,26,0.88)';
        ctx.fillRect(cx - tw / 2, cy - 11, tw, 22);
        ctx.fillStyle = okColor;
        ctx.fillText(tag, cx - tw / 2 + 6, cy + 4);
      }
      ctx.restore();
    } else if (calPoints.length > 0) {
      ctx.save();
      ctx.strokeStyle = '#22d3ee';
      ctx.lineWidth = 3;
      if (calPoints.length >= 2) {
        ctx.beginPath();
        ctx.moveTo(px(calPoints[0].x), py(calPoints[0].y));
        ctx.lineTo(px(calPoints[1].x), py(calPoints[1].y));
        ctx.stroke();
      }
      for (const p of calPoints) {
        ctx.beginPath();
        ctx.arc(px(p.x), py(p.y), 5.5, 0, Math.PI * 2);
        ctx.fillStyle = '#22d3ee';
        ctx.fill();
        ctx.strokeStyle = '#04101f';
        ctx.lineWidth = 1.5;
        ctx.stroke();
      }
      ctx.restore();
    }
  }, [calMode, calPoints, quadPoints, crossPoints, zonePoints, blindZoneAllowed, uploadedVideo, calWidthMeters, calLengthMeters, quadValidation.valid]);

  const handleCanvasClick = (e: React.MouseEvent<HTMLCanvasElement>) => {
    if (activeTool === 'none' || !canvasRef.current) return;
    const canvas = canvasRef.current;
    const domRect = canvas.getBoundingClientRect();
    const imgRect = getImageRect(canvas);
    const sx = ((e.clientX - domRect.left) / domRect.width) * canvas.width;
    const sy = ((e.clientY - domRect.top) / domRect.height) * canvas.height;
    const pt: NormalizedPoint = {
      x: Number(Math.max(0, Math.min(1, (sx - imgRect.offsetX) / Math.max(1, imgRect.width))).toFixed(4)),
      y: Number(Math.max(0, Math.min(1, (sy - imgRect.offsetY) / Math.max(1, imgRect.height))).toFixed(4)),
    };

    if (activeTool === 'calibration') {
      setCalEnabled(true);
      if (calMode === 'homography_4pt') {
        setQuadPoints((prev) => (prev.length >= 4 ? [pt] : [...prev, pt]));
      } else {
        setCalPoints((prev) => (prev.length >= 2 ? [pt] : [...prev, pt]));
      }
    } else if (activeTool === 'crossing') {
      setCrossEnabled(true);
      setCrossPoints((prev) => (prev.length >= 2 ? [pt] : [...prev, pt]));
    } else if (activeTool === 'blindzone' && blindZoneAllowed) {
      setZonePoints((prev) => (prev.length >= 8 ? prev : [...prev, pt]));
    }
  };

  const handleStart = async () => {
    if (!uploadedVideo) {
      setError('Upload or select a validated video first.');
      return;
    }
    setError(null);
    if (calEnabled && calMode === 'homography_4pt' && !quadValidation.valid) {
      setError(quadValidation.message || 'Invalid 4-point road-plane calibration.');
      return;
    }
    if (calEnabled && calMode === 'linear_2pt' && calPoints.length < 2) {
      setError('Place 2 reference points on the video frame for calibrated speed, or disable calibration.');
      return;
    }
    if (crossEnabled && crossPoints.length < 2) {
      setError('Place 2 points for the virtual crossing line, or disable crossing analysis.');
      return;
    }

    const blindZones: BlindZonePolygon[] =
      blindZoneAllowed && zonePoints.length >= 3
        ? [
            {
              id: `bz_${cameraView}`,
              label:
                cameraView === 'side_right' ? 'right' : cameraView === 'rear' ? 'rear' : 'left',
              points: zonePoints,
            },
          ]
        : [];

    setStarting(true);
    try {
      const session = await api.startAnalysis({
        videoId: uploadedVideo.id,
        cameraMode,
        cameraView,
        speedLimitKmh,
        sampleFrames,
        calibration: {
          enabled:
            calEnabled &&
            (calMode === 'homography_4pt' ? quadPoints.length === 4 : calPoints.length === 2),
          mode: calMode,
          pointA: calPoints[0] || { x: 0.25, y: 0.7 },
          pointB: calPoints[1] || { x: 0.75, y: 0.7 },
          distanceMeters: calDistance,
          quadPoints: calMode === 'homography_4pt' && quadPoints.length === 4 ? quadPoints : undefined,
          widthMeters: calMode === 'homography_4pt' ? calWidthMeters : undefined,
          lengthMeters: calMode === 'homography_4pt' ? calLengthMeters : undefined,
        },
        crossingLine: {
          enabled: crossEnabled && crossPoints.length === 2,
          name: crossName,
          pointA: crossPoints[0] || { x: 0.1, y: 0.72 },
          pointB: crossPoints[1] || { x: 0.9, y: 0.72 },
        },
        blindZones,
      });
      onSessionStarted(session);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Unable to start analysis.');
    } finally {
      setStarting(false);
    }
  };

  const viewOptions = cameraMode === 'roadside' ? ROADSIDE_VIEWS : IN_VEHICLE_VIEWS;

  return (
    <div className="space-y-4">
      <div className="flex items-end justify-between gap-4">
        <div>
          <h1 className="font-display text-2xl font-bold text-white">New Video Analysis</h1>
          <p className="text-sm text-slate-400">
            Upload prerecorded roadside CCTV or in-vehicle video footage (MP4, AVI, MOV) and
            configure camera geometry before starting detection.
          </p>
        </div>
      </div>

      {health && !health.localCvReady && (
        <div className="vk-panel p-4 border-amber-500/55 bg-amber-950/35 space-y-2.5">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="flex items-start gap-2.5 min-w-0">
              <AlertTriangle className="w-5 h-5 text-amber-400 shrink-0 mt-0.5" />
              <div className="space-y-1 min-w-0">
                <div className="font-display text-sm font-semibold text-amber-100">
                  Local RT-DETR Analysis Software Not Running ({health.localCvStatus || 'unavailable'})
                </div>
                <p className="text-xs text-amber-200/90 leading-relaxed">
                  {health.localCvError ||
                    'Video upload works, but running new live AI detection requires the local Python RT-DETR worker on your computer (127.0.0.1:8765). No Gemini or cloud API key is needed.'}
                </p>
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-2 shrink-0">
              <button
                type="button"
                onClick={() => void refreshHealth()}
                disabled={checkingHealth}
                className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-[#061226] hover:bg-sky-900/60 border border-amber-400/40 text-xs font-medium text-amber-100 transition-colors disabled:opacity-50"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${checkingHealth ? 'animate-spin' : ''}`} />
                <span>Re-check</span>
              </button>
              {onViewPreAnalyzed && (
                <button
                  type="button"
                  onClick={onViewPreAnalyzed}
                  className="px-3 py-1.5 rounded-lg bg-sky-600/80 hover:bg-sky-500 text-xs font-semibold text-white transition-colors"
                >
                  Open Pre-Analyzed Videos
                </button>
              )}
            </div>
          </div>

          <div className="rounded-lg bg-[#040d1d]/90 border border-sky-500/25 p-3 text-[11px] font-mono text-slate-200 space-y-1.5">
            <div className="flex flex-wrap items-center gap-2 text-cyan-300 font-sans font-semibold">
              <Download className="w-3.5 h-3.5" />
              <span>To run live detection on new videos, download & start the local worker:</span>
            </div>
            <div className="text-slate-300 break-all">
              Windows: <span className="text-emerald-300">powershell -ExecutionPolicy Bypass -File .\cv_worker\setup.ps1</span>
              {' '}then{' '}
              <span className="text-emerald-300">.\cv_worker\start_worker.ps1</span>
            </div>
            <div className="text-slate-300 break-all">
              Linux/macOS: <span className="text-emerald-300">./cv_worker/setup.sh &amp;&amp; ./cv_worker/start_worker.sh</span>
            </div>
            <div className="flex flex-wrap items-center gap-4 pt-1 font-sans">
              <a
                href="https://github.com/NaveenSalve/VahanKavach-Pulse"
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-1 text-cyan-300 hover:text-cyan-200 underline"
              >
                <ExternalLink className="w-3 h-3" />
                VahanKavach-Pulse GitHub Repo
              </a>
              <a
                href="https://github.com/lyuwenyu/RT-DETR"
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-1 text-sky-300 hover:text-sky-200 underline"
              >
                <ExternalLink className="w-3 h-3" />
                RT-DETR Open-Source Detector (Apache-2.0)
              </a>
            </div>
          </div>
        </div>
      )}

      {error && (
        <div className="flex items-start gap-2.5 px-4 py-3 rounded-lg bg-red-950/75 border border-red-500/65 text-red-100 text-sm">
          <AlertCircle className="w-4 h-4 text-red-400 shrink-0 mt-0.5" />
          <div className="space-y-1">
            <div>{error}</div>
            <div className="text-xs text-red-200/85">
              You can still view the 3 pre-analyzed default road videos on the Dashboard without installing the local worker.
            </div>
          </div>
        </div>
      )}

      <div className="grid grid-cols-1 xl:grid-cols-12 gap-4 items-start">
        {/* Left: Upload + Interactive Frame Calibration Canvas */}
        <div className="xl:col-span-7 space-y-4">
          <div
            onDragOver={(e) => {
              e.preventDefault();
              setIsDragging(true);
            }}
            onDragLeave={() => setIsDragging(false)}
            onDrop={(e) => {
              e.preventDefault();
              setIsDragging(false);
              const f = e.dataTransfer.files?.[0];
              if (f) void handleFile(f);
            }}
            onClick={() => fileInputRef.current?.click()}
            className={`vk-panel p-6 border-2 border-dashed cursor-pointer text-center transition-colors ${
              isDragging
                ? 'border-cyan-400 bg-sky-900/30'
                : 'border-sky-500/40 hover:border-cyan-400/70'
            }`}
          >
            <input
              ref={fileInputRef}
              type="file"
              accept=".mp4,.avi,.mov,.m4v,.webm,.mkv,video/*"
              className="hidden"
              onChange={(e) => {
                const f = e.target.files?.[0];
                e.currentTarget.value = '';
                if (f) void handleFile(f);
              }}
            />
            {uploadPct !== null ? (
              <Loader2 className="w-10 h-10 text-cyan-400 mx-auto mb-2.5 animate-spin" />
            ) : (
              <UploadCloud className="w-10 h-10 text-cyan-400 mx-auto mb-2.5" />
            )}
            <div className="font-display text-base font-semibold text-white">
              {uploadPct !== null
                ? uploadPct < 100
                  ? 'Uploading video to server…'
                  : 'Validating video stream & generating thumbnail…'
                : 'Drag & drop road video here, or click to browse'}
            </div>
            <div className="text-xs text-slate-400 mt-1">
              Supported: MP4, AVI, MOV, M4V, WEBM, MKV · Pre-analyzed default library below works immediately without uploading
            </div>
            {uploadPct !== null && (
              <div className="mt-4 max-w-sm mx-auto">
                <div className="h-2.5 rounded-full bg-slate-800 overflow-hidden">
                  <div
                    className={`h-full bg-gradient-to-r from-blue-500 via-cyan-400 to-emerald-400 transition-all duration-300 ${
                      uploadPct >= 100 ? 'animate-pulse' : ''
                    }`}
                    style={{ width: `${Math.max(4, uploadPct)}%` }}
                  />
                </div>
                <div className="text-xs text-cyan-300 mt-1.5 font-mono tabular-nums">
                  {uploadPct < 100 ? `Uploading… ${uploadPct}%` : 'Running FFprobe validation…'}
                </div>
              </div>
            )}
          </div>

          {/* Validated Video Metadata + Interactive Calibration Canvas */}
          {uploadedVideo && (
            <div className="vk-panel p-4 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2 min-w-0">
                  <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
                  <span className="text-sm font-semibold text-white truncate">
                    {uploadedVideo.originalName}
                  </span>
                </div>
                <div className="flex flex-wrap items-center gap-3 text-xs font-mono text-slate-300 tabular-nums">
                  <span>
                    {uploadedVideo.width}×{uploadedVideo.height}
                  </span>
                  <span>·</span>
                  <span>{formatMmSs(uploadedVideo.durationSec)}</span>
                  <span>·</span>
                  <span>{uploadedVideo.fps} fps</span>
                  <span>·</span>
                  <span className="uppercase">{uploadedVideo.codec}</span>
                </div>
              </div>

              {/* Geometry Drawing Tools */}
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-xs text-slate-400 mr-1 flex items-center gap-1">
                  <Crosshair className="w-3.5 h-3.5 text-cyan-400" />
                  Overlay tool:
                </span>
                <button
                  type="button"
                  onClick={() => setActiveTool(activeTool === 'calibration' ? 'none' : 'calibration')}
                  className={`px-2.5 py-1 rounded text-xs font-medium border transition-colors ${
                    activeTool === 'calibration'
                      ? 'bg-cyan-500/25 border-cyan-400 text-cyan-100'
                      : 'bg-[#0b1f3f] border-sky-500/30 text-slate-300 hover:text-white'
                  }`}
                >
                  {calMode === 'homography_4pt' ? 'Calibrate Plane (4 pts)' : 'Calibrate Ref (2 pts)'}
                </button>
                <button
                  type="button"
                  onClick={() => setActiveTool(activeTool === 'crossing' ? 'none' : 'crossing')}
                  className={`px-2.5 py-1 rounded text-xs font-medium border transition-colors ${
                    activeTool === 'crossing'
                      ? 'bg-sky-500/25 border-sky-400 text-sky-100'
                      : 'bg-[#0b1f3f] border-sky-500/30 text-slate-300 hover:text-white'
                  }`}
                >
                  Crossing Line (2 pts)
                </button>
                <button
                  type="button"
                  disabled={!blindZoneAllowed}
                  onClick={() => setActiveTool(activeTool === 'blindzone' ? 'none' : 'blindzone')}
                  className={`px-2.5 py-1 rounded text-xs font-medium border transition-colors disabled:opacity-40 ${
                    activeTool === 'blindzone'
                      ? 'bg-red-500/25 border-red-400 text-red-100'
                      : 'bg-[#0b1f3f] border-sky-500/30 text-slate-300 hover:text-white'
                  }`}
                >
                  Blind-Zone Polygon (3+ pts)
                </button>
                <button
                  type="button"
                  onClick={() => {
                    if (activeTool === 'calibration') {
                      setCalPoints([]);
                      setQuadPoints([]);
                    } else if (activeTool === 'crossing') setCrossPoints([]);
                    else if (activeTool === 'blindzone') setZonePoints([]);
                    else {
                      setCalPoints([]);
                      setQuadPoints([]);
                      setCrossPoints([]);
                      setZonePoints([]);
                    }
                  }}
                  className="ml-auto px-2 py-1 rounded text-xs text-slate-400 hover:text-white flex items-center gap-1"
                >
                  <RotateCcw className="w-3 h-3" />
                  Clear
                </button>
              </div>

              <div className="relative aspect-video rounded-lg overflow-hidden bg-black border border-sky-500/30">
                {uploadedVideo.thumbnailUrl ? (
                  <img
                    src={uploadedVideo.thumbnailUrl}
                    alt="Video frame for geometry configuration"
                    referrerPolicy="no-referrer"
                    className="w-full h-full object-contain"
                  />
                ) : (
                  <div className="w-full h-full flex items-center justify-center text-slate-500 text-sm">
                    <Film className="w-6 h-6 mr-2" /> Frame preview unavailable
                  </div>
                )}
                <canvas
                  ref={canvasRef}
                  width={960}
                  height={540}
                  onClick={handleCanvasClick}
                  className={`absolute inset-0 w-full h-full ${
                    activeTool !== 'none' ? 'cursor-crosshair' : 'cursor-default'
                  }`}
                />
                {activeTool !== 'none' && (
                  <div className="absolute top-2.5 left-2.5 px-2.5 py-1 rounded bg-[#040b1a]/85 border border-cyan-400/50 text-xs text-cyan-200">
                    Click on the frame to place{' '}
                    {activeTool === 'calibration'
                      ? calMode === 'homography_4pt'
                        ? `4 road-plane corners TL → TR → BR → BL (${quadPoints.length}/4)`
                        : `2 known-distance reference points (${calPoints.length}/2)`
                      : activeTool === 'crossing'
                      ? '2 endpoints for the virtual crossing line'
                      : '3+ vertices for the blind-zone polygon'}
                  </div>
                )}
              </div>
            </div>
          )}

          {/* Server Offline Default + Previously Uploaded Videos */}
          <div className="vk-panel p-4">
            <div className="flex flex-wrap items-center justify-between gap-2 mb-2.5">
              <div>
                <h3 className="font-display text-sm font-semibold text-white">
                  Offline Server Video Library ({recentVideos.length})
                </h3>
                <p className="text-[11px] text-slate-400">
                  Preloaded default videos run locally on the server — no browser upload needed.
                </p>
              </div>
              <button
                type="button"
                onClick={async () => {
                  setError(null);
                  try {
                    await api.importDefaultVideos();
                    onVideosUpdated();
                  } catch (err: unknown) {
                    setError(err instanceof Error ? err.message : 'Unable to restore default videos.');
                  }
                }}
                className="px-2.5 py-1 rounded bg-[#0b1f3f] hover:bg-sky-900/70 border border-sky-500/35 text-[11px] font-medium text-cyan-200 transition-colors"
              >
                Restore Defaults
              </button>
            </div>
            {recentVideos.length === 0 ? (
              <p className="text-xs text-slate-400 py-3">
                No videos stored yet. Click Restore Defaults to load the 4 bundled road videos.
              </p>
            ) : (
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                {recentVideos.slice(0, 8).map((v) => (
                  <button
                    key={v.id}
                    type="button"
                    onClick={() => {
                      setUploadedVideo(v);
                      setSampleFrames(recommendSampleFrames(v.durationSec));
                    }}
                    className={`flex items-center gap-2.5 p-2 rounded-lg border text-left transition-colors ${
                      uploadedVideo?.id === v.id
                        ? 'bg-sky-900/40 border-cyan-400/70'
                        : 'bg-[#061226] border-sky-500/20 hover:border-sky-400/50'
                    }`}
                  >
                    {v.thumbnailUrl ? (
                      <img
                        src={v.thumbnailUrl}
                        alt={v.originalName}
                        referrerPolicy="no-referrer"
                        className="w-14 h-9 object-cover rounded shrink-0 bg-black"
                      />
                    ) : (
                      <div className="w-14 h-9 rounded bg-slate-900 shrink-0" />
                    )}
                    <div className="min-w-0">
                      <div className="text-xs font-medium text-white truncate">
                        {v.originalName}
                      </div>
                      <div className="text-[10px] font-mono text-slate-400 tabular-nums">
                        {v.width}×{v.height} · {formatMmSs(v.durationSec)} ·{' '}
                        {v.fileAvailable === false ? 'file missing' : 'Local'}
                      </div>
                    </div>
                  </button>
                ))}
              </div>
            )}
          </div>
        </div>

        {/* Right: Camera & Analytics Configuration */}
        <div className="xl:col-span-5 vk-panel p-5 space-y-5">
          <h2 className="font-display text-lg font-semibold text-white">Camera & Analytics Setup</h2>

          {/* Camera Mode */}
          <div className="space-y-2">
            <label className="text-xs font-semibold text-slate-300">Camera Mode</label>
            <div className="grid grid-cols-2 gap-2">
              <button
                type="button"
                onClick={() => handleModeChange('roadside')}
                className={`p-3 rounded-lg border text-left transition-colors ${
                  cameraMode === 'roadside'
                    ? 'bg-sky-600/30 border-cyan-400 text-white'
                    : 'bg-[#061226] border-sky-500/25 text-slate-300 hover:border-sky-400/60'
                }`}
              >
                <div className="text-sm font-semibold">Roadside Mode</div>
                <div className="text-[11px] text-slate-400 mt-0.5">
                  Junction CCTV, highway, overhead
                </div>
              </button>
              <button
                type="button"
                onClick={() => handleModeChange('in_vehicle')}
                className={`p-3 rounded-lg border text-left transition-colors ${
                  cameraMode === 'in_vehicle'
                    ? 'bg-sky-600/30 border-cyan-400 text-white'
                    : 'bg-[#061226] border-sky-500/25 text-slate-300 hover:border-sky-400/60'
                }`}
              >
                <div className="text-sm font-semibold">In-Vehicle Mode</div>
                <div className="text-[11px] text-slate-400 mt-0.5">
                  Dashcam, side, or rear camera
                </div>
              </button>
            </div>
          </div>

          {/* Camera View */}
          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1.5">
              <label className="text-xs font-semibold text-slate-300">Camera View</label>
              <select
                value={cameraView}
                onChange={(e) => setCameraView(e.target.value as CameraView)}
                className="w-full px-3 py-2 text-sm rounded-lg bg-[#061226] border border-sky-500/35 text-white focus:outline-none focus:border-cyan-400"
              >
                {viewOptions.map((o) => (
                  <option key={o.value} value={o.value}>
                    {o.label}
                  </option>
                ))}
              </select>
            </div>
            <div className="space-y-1.5">
              <label className="text-xs font-semibold text-slate-300">Speed Limit (km/h)</label>
              <input
                type="number"
                min={10}
                max={200}
                value={speedLimitKmh}
                onChange={(e) => setSpeedLimitKmh(Number(e.target.value))}
                className="w-full px-3 py-2 text-sm font-mono rounded-lg bg-[#061226] border border-sky-500/35 text-white focus:outline-none focus:border-cyan-400 tabular-nums"
              />
            </div>
          </div>

          {/* Sampled Frames (with API Cost & Runtime Transparency) */}
          <div className="space-y-1.5">
            <div className="flex items-center justify-between text-xs">
              <label className="font-semibold text-slate-300">Detection Sample Density</label>
              <span className="font-mono text-cyan-300 tabular-nums">
                {sampleFrames} frames · ~{Math.max(4, Math.ceil((sampleFrames / 15) * 60))}s est.
              </span>
            </div>
            <input
              type="range"
              min={4}
              max={20}
              step={1}
              value={sampleFrames}
              onChange={(e) => setSampleFrames(Number(e.target.value))}
              className="vk-slider w-full"
            />
            <p className="text-[11px] text-slate-400">
              Uses dense FFmpeg decoding (4 fps default) + local RT-DETR detector (zero Gemini/cloud API calls).
              {uploadedVideo ? ` Avg sparse ref gap: ${(uploadedVideo.durationSec / Math.max(1, sampleFrames - 1)).toFixed(1)}s.` : ''}
            </p>
          </div>

          {/* Calibration */}
          <div className="pt-3 border-t border-sky-500/20 space-y-2.5">
            <label
              className={`flex items-center gap-2 text-xs font-semibold ${
                cameraMode === 'in_vehicle' ? 'text-slate-500 cursor-not-allowed' : 'text-white cursor-pointer'
              }`}
            >
              <input
                type="checkbox"
                checked={cameraMode !== 'in_vehicle' && calEnabled}
                disabled={cameraMode === 'in_vehicle'}
                onChange={(e) => setCalEnabled(e.target.checked)}
                className="rounded accent-cyan-400"
              />
              Enable Calibrated Speed (km/h)
            </label>
            {cameraMode === 'in_vehicle' ? (
              <p className="text-[11px] text-amber-300 pl-5">
                Moving camera mode: stationary road-plane calibration and physical km/h speed are disabled because ego-motion invalidates fixed-plane geometry.
              </p>
            ) : calEnabled ? (
              <div className="pl-5 space-y-2.5">
                <div className="grid grid-cols-2 gap-2">
                  <button
                    type="button"
                    onClick={() => setCalMode('homography_4pt')}
                    className={`px-2 py-1.5 rounded text-[11px] font-medium border transition-colors ${
                      calMode === 'homography_4pt'
                        ? 'bg-cyan-500/25 border-cyan-400 text-cyan-100'
                        : 'bg-[#061226] border-sky-500/30 text-slate-400 hover:text-white'
                    }`}
                  >
                    4-Pt Homography
                  </button>
                  <button
                    type="button"
                    onClick={() => setCalMode('linear_2pt')}
                    className={`px-2 py-1.5 rounded text-[11px] font-medium border transition-colors ${
                      calMode === 'linear_2pt'
                        ? 'bg-cyan-500/25 border-cyan-400 text-cyan-100'
                        : 'bg-[#061226] border-sky-500/30 text-slate-400 hover:text-white'
                    }`}
                  >
                    2-Pt Linear Ref
                  </button>
                </div>

                {calMode === 'homography_4pt' ? (
                  <div className="space-y-2">
                    <div className="flex flex-wrap items-center gap-2.5 text-xs">
                      <label className="flex items-center gap-1.5 text-slate-300">
                        <span>Width (m)</span>
                        <input
                          type="number"
                          min={1}
                          max={200}
                          step={0.5}
                          value={calWidthMeters}
                          onChange={(e) => setCalWidthMeters(Number(e.target.value))}
                          className="w-16 px-2 py-1 text-xs font-mono rounded bg-[#061226] border border-sky-500/35 text-white tabular-nums"
                        />
                      </label>
                      <label className="flex items-center gap-1.5 text-slate-300">
                        <span>Length (m)</span>
                        <input
                          type="number"
                          min={1}
                          max={500}
                          step={0.5}
                          value={calLengthMeters}
                          onChange={(e) => setCalLengthMeters(Number(e.target.value))}
                          className="w-16 px-2 py-1 text-xs font-mono rounded bg-[#061226] border border-sky-500/35 text-white tabular-nums"
                        />
                      </label>
                      <span className="text-[11px] font-mono text-cyan-300 tabular-nums ml-auto">
                        {quadPoints.length}/4 pts
                      </span>
                    </div>
                    <div
                      className={`text-[11px] px-2.5 py-1.5 rounded border font-mono ${
                        quadValidation.valid
                          ? 'bg-emerald-950/60 border-emerald-500/45 text-emerald-300'
                          : 'bg-amber-950/60 border-amber-500/45 text-amber-200'
                      }`}
                    >
                      {quadValidation.message}
                    </div>
                  </div>
                ) : (
                  <div className="flex items-center gap-3">
                    <span className="text-xs text-slate-300">Known distance (m):</span>
                    <input
                      type="number"
                      min={1}
                      max={500}
                      step={0.5}
                      value={calDistance}
                      onChange={(e) => setCalDistance(Number(e.target.value))}
                      className="w-24 px-2.5 py-1 text-xs font-mono rounded bg-[#061226] border border-sky-500/35 text-white tabular-nums"
                    />
                    <span className="text-[11px] font-mono text-cyan-300 tabular-nums">
                      {calPoints.length}/2 pts
                    </span>
                  </div>
                )}
              </div>
            ) : (
              <p className="text-[11px] text-amber-300 pl-5">
                Uncalibrated mode: dashboard will show relative pixel displacement (px/s) and mark
                physical speed (km/h) unavailable.
              </p>
            )}
          </div>

          {/* Crossing Line */}
          <div className="pt-3 border-t border-sky-500/20 space-y-2">
            <label className="flex items-center gap-2 text-xs font-semibold text-white cursor-pointer">
              <input
                type="checkbox"
                checked={crossEnabled}
                onChange={(e) => setCrossEnabled(e.target.checked)}
                className="rounded accent-sky-400"
              />
              Enable Virtual Crossing Line
            </label>
            {crossEnabled && (
              <div className="flex items-center gap-2 pl-5">
                <input
                  type="text"
                  value={crossName}
                  onChange={(e) => setCrossName(e.target.value)}
                  placeholder="Line label"
                  className="flex-1 px-2.5 py-1 text-xs rounded bg-[#061226] border border-sky-500/35 text-white"
                />
                <span className="text-[11px] font-mono text-sky-300 tabular-nums">
                  {crossPoints.length}/2 pts
                </span>
              </div>
            )}
          </div>

          {/* Blind-Zone status */}
          <div className="pt-3 border-t border-sky-500/20">
            <div className="text-xs font-semibold text-white mb-1">Blind-Zone Monitoring</div>
            {blindZoneAllowed ? (
              <p className="text-[11px] text-slate-300">
                Enabled for <span className="text-cyan-300">{cameraView}</span>. Place 3+ polygon
                points on the preview frame ({zonePoints.length} placed).
              </p>
            ) : (
              <p className="text-[11px] text-slate-400">
                Disabled for {cameraMode === 'roadside' ? 'Roadside Mode' : 'Front Dashcam'}.
                Select In-Vehicle Mode with Side Left, Side Right, or Rear view to configure polygons.
              </p>
            )}
          </div>

          <button
            type="button"
            disabled={!uploadedVideo || starting}
            onClick={() => void handleStart()}
            className="w-full py-3 rounded-lg bg-gradient-to-r from-blue-600 to-cyan-500 hover:from-blue-500 hover:to-cyan-400 disabled:opacity-45 text-white font-display font-semibold text-sm flex items-center justify-center gap-2 shadow-[0_0_24px_rgba(14,165,233,0.3)] transition-colors"
          >
            <Play className="w-4 h-4 fill-current" />
            <span>{starting ? 'Starting Pipeline…' : 'Start Real Video Analysis'}</span>
          </button>
        </div>
      </div>
    </div>
  );
}
