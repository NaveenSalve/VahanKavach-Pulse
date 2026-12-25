import { useEffect, useRef } from 'react';
import { Activity } from 'lucide-react';
import type { HeatmapData } from '../../types/api';

interface TrajectoryHeatmapProps {
  heatmap: HeatmapData | null;
  category: string;
  onCategoryChange: (cat: string) => void;
  backdrop?: 'junction' | 'highway' | 'side_left';
}

/** Maps normalized heat intensity [0..1] to blue -> cyan -> green -> yellow -> red */
function thermalColor(v: number): [number, number, number, number] {
  if (v < 0.06) return [0, 0, 0, 0];
  const t = Math.min(1, v);
  let r = 0;
  let g = 0;
  let b = 0;
  if (t < 0.25) {
    const k = t / 0.25;
    r = 0;
    g = Math.round(180 * k);
    b = 255;
  } else if (t < 0.5) {
    const k = (t - 0.25) / 0.25;
    r = 0;
    g = Math.round(180 + 75 * k);
    b = Math.round(255 * (1 - k));
  } else if (t < 0.75) {
    const k = (t - 0.5) / 0.25;
    r = Math.round(255 * k);
    g = 255;
    b = 0;
  } else {
    const k = (t - 0.75) / 0.25;
    r = 255;
    g = Math.round(255 * (1 - k));
    b = 0;
  }
  const alpha = Math.round(Math.min(220, 65 + t * 175));
  return [r, g, b, alpha];
}

export function TrajectoryHeatmap({
  heatmap,
  category,
  onCategoryChange,
  backdrop = 'junction',
}: TrajectoryHeatmapProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const w = canvas.width;
    const h = canvas.height;
    ctx.clearRect(0, 0, w, h);

    if (!heatmap || heatmap.pointCount === 0 || heatmap.maxValue <= 0) return;

    const gw = heatmap.gridWidth;
    const gh = heatmap.gridHeight;
    const offscreen = document.createElement('canvas');
    offscreen.width = gw;
    offscreen.height = gh;
    const octx = offscreen.getContext('2d');
    if (!octx) return;

    const img = octx.createImageData(gw, gh);
    for (let i = 0; i < gw * gh; i++) {
      const [r, g, b, a] = thermalColor(heatmap.values[i] || 0);
      img.data[i * 4] = r;
      img.data[i * 4 + 1] = g;
      img.data[i * 4 + 2] = b;
      img.data[i * 4 + 3] = a;
    }
    octx.putImageData(img, 0, 0);

    // Match the exact rendered rect of the reference frame (fixes portrait video pillarbox offset!)
    let offsetX = 0;
    let offsetY = 0;
    let drawW = w;
    let drawH = h;
    if (heatmap.referenceFrameUrl && heatmap.referenceWidth && heatmap.referenceHeight) {
      const refAspect = heatmap.referenceWidth / Math.max(1, heatmap.referenceHeight);
      const boxAspect = w / Math.max(1, h);
      if (refAspect > boxAspect) {
        drawH = w / refAspect;
        offsetY = (h - drawH) / 2;
      } else {
        drawW = h * refAspect;
        offsetX = (w - drawW) / 2;
      }
    }

    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(offscreen, offsetX, offsetY, drawW, drawH);

    // Draw directional movement flow vectors overlaid on density map
    const vectors = heatmap.flowVectors || [];
    if (vectors.length > 0) {
      ctx.save();
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.85)';
      ctx.fillStyle = 'rgba(255, 255, 255, 0.9)';
      ctx.lineWidth = 1.5;
      for (const v of vectors) {
        const cx = offsetX + v.x * drawW;
        const cy = offsetY + v.y * drawH;
        const len = Math.min(20, 10 + v.count * 1.4);
        const x1 = cx - (v.dx * len) / 2;
        const y1 = cy - (v.dy * len) / 2;
        const x2 = cx + (v.dx * len) / 2;
        const y2 = cy + (v.dy * len) / 2;

        ctx.beginPath();
        ctx.moveTo(x1, y1);
        ctx.lineTo(x2, y2);
        ctx.stroke();

        const angle = Math.atan2(v.dy, v.dx);
        const head = 4.5;
        ctx.beginPath();
        ctx.moveTo(x2, y2);
        ctx.lineTo(x2 - head * Math.cos(angle - Math.PI / 6), y2 - head * Math.sin(angle - Math.PI / 6));
        ctx.lineTo(x2 - head * Math.cos(angle + Math.PI / 6), y2 - head * Math.sin(angle + Math.PI / 6));
        ctx.closePath();
        ctx.fill();
      }
      ctx.restore();
    }
  }, [heatmap]);

  const filterButtons = [
    { value: 'all', label: 'All' },
    { value: 'car', label: 'Cars' },
    { value: 'two_wheelers', label: '2-Wheelers' },
    { value: 'person', label: 'Pedestrians' },
    { value: 'heavy', label: 'Bus/Truck' },
  ];

  return (
    <div className="vk-panel flex flex-col p-3.5 overflow-hidden h-full gap-2.5">
      <div className="flex items-center justify-between gap-2">
        <h3 className="font-display font-semibold text-sm text-white flex items-center gap-1.5 whitespace-nowrap">
          <Activity className="w-4 h-4 text-cyan-400" />
          Trajectory Heatmap
        </h3>
        <div className="flex items-center gap-1 text-[10px] text-slate-400 shrink-0">
          <span>Low</span>
          <span
            className="w-12 h-2 rounded-sm"
            style={{
              background: 'linear-gradient(90deg, #0077ff 0%, #00ffaa 40%, #ffea00 75%, #ff2200 100%)',
            }}
          />
          <span>High</span>
        </div>
      </div>

      {/* Category Filter Strip */}
      <div className="flex flex-wrap items-center gap-1">
        {filterButtons.map((btn) => (
          <button
            key={btn.value}
            type="button"
            onClick={() => onCategoryChange(btn.value)}
            className={`px-2 py-1 rounded text-[10px] font-medium border transition-colors whitespace-nowrap ${
              category === btn.value
                ? 'bg-cyan-500/25 border-cyan-400/70 text-cyan-100'
                : 'bg-[#07152e] border-sky-500/25 text-slate-400 hover:text-white'
            }`}
          >
            {btn.label}
          </button>
        ))}
      </div>

      <div className="relative flex-1 min-h-[210px] rounded-lg overflow-hidden bg-[#030a18] border border-sky-500/20">
        {heatmap?.referenceFrameUrl ? (
          <img
            src={heatmap.referenceFrameUrl}
            alt="Reference frame for trajectory heatmap"
            referrerPolicy="no-referrer"
            onError={(e) => {
              const img = e.currentTarget;
              if (img.dataset.fallbackApplied) {
                img.style.visibility = 'hidden';
                return;
              }
              img.dataset.fallbackApplied = '1';
              if (img.src.includes('/api/media/frames/')) {
                img.src = img.src.replace('/api/media/frames/', '/assets/frames/');
              } else {
                img.style.visibility = 'hidden';
              }
            }}
            className="absolute inset-0 w-full h-full object-contain opacity-55"
          />
        ) : backdrop === 'highway' ? (
          <svg
            viewBox="0 0 384 216"
            className="absolute inset-0 w-full h-full opacity-40"
            aria-hidden="true"
          >
            <rect width="384" height="216" fill="#071226" />
            <rect x="0" y="42" width="384" height="138" fill="#132038" />
            <rect x="0" y="106" width="384" height="6" fill="#0b1526" />
            <path d="M0 78 H384 M0 142 H384" stroke="#38bdf8" strokeWidth="1.2" strokeDasharray="12 10" opacity="0.5" />
          </svg>
        ) : backdrop === 'side_left' ? (
          <svg
            viewBox="0 0 384 216"
            className="absolute inset-0 w-full h-full opacity-40"
            aria-hidden="true"
          >
            <rect width="384" height="216" fill="#071226" />
            <rect x="0" y="68" width="384" height="148" fill="#132038" />
            <polygon points="54,90 238,78 261,198 38,203" fill="rgba(239,68,68,0.16)" stroke="#ef4444" strokeWidth="1.4" strokeDasharray="6 4" />
          </svg>
        ) : (
          <svg
            viewBox="0 0 384 216"
            className="absolute inset-0 w-full h-full opacity-35"
            aria-hidden="true"
          >
            <rect width="384" height="216" fill="#071226" />
            <rect x="0" y="52" width="384" height="118" fill="#132038" />
            <rect x="64" y="0" width="236" height="216" fill="#132038" />
            <path
              d="M0 92 H384 M0 132 H384 M142 0 V216 M218 0 V216"
              stroke="#38bdf8"
              strokeWidth="1"
              strokeDasharray="8 8"
              opacity="0.45"
            />
          </svg>
        )}
        <canvas
          ref={canvasRef}
          width={384}
          height={216}
          className="absolute inset-0 w-full h-full"
        />
        {(!heatmap || heatmap.pointCount === 0) && (
          <div className="absolute inset-0 flex items-center justify-center text-xs text-slate-400 text-center px-4">
            Heatmap & flow arrows appear once tracked object coordinates are recorded.
          </div>
        )}
        {heatmap && heatmap.pointCount > 0 && (
          <div className="absolute bottom-1.5 right-2 flex items-center gap-2 text-[10px] font-mono text-slate-200 bg-[#040b1a]/85 px-2 py-0.5 rounded tabular-nums border border-sky-500/25">
            {heatmap.trackCount !== undefined && heatmap.trackCount > 0 && (
              <>
                <span className="text-slate-200">{heatmap.trackCount} tracks</span>
                <span className="text-sky-500/50">·</span>
              </>
            )}
            <span>
              {heatmap.observedPointCount ?? heatmap.pointCount} obs
              {heatmap.interpolatedPointCount && heatmap.interpolatedPointCount > 0
                ? ` · ${heatmap.interpolatedPointCount} interp`
                : ''}
            </span>
            {heatmap.flowVectors && heatmap.flowVectors.length > 0 && (
              <>
                <span className="text-sky-500/50">·</span>
                <span className="text-cyan-300">{heatmap.flowVectors.length} vectors</span>
              </>
            )}
          </div>
        )}
      </div>

      <p className="text-[10px] text-slate-400 leading-snug">
        White arrows show dominant movement direction aggregated per spatial grid cell from consecutive track positions.
      </p>
    </div>
  );
}
