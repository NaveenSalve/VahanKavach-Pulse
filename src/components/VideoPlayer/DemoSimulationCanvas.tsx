import { useEffect, useRef } from 'react';
import {
  AlertTriangle,
  Eraser,
  Pause,
  Play,
  RotateCcw,
} from 'lucide-react';
import type { DemoObjectState, DemoScenarioId } from '../../services/demoSimulation';
import type { ObjectClass, RiskSeverity, SafetyEvent } from '../../types/api';
import { formatMmSs } from '../../services/api';

interface DemoSimulationCanvasProps {
  scenarioId: DemoScenarioId;
  scenarioLabel: string;
  blindZonePolygon: Array<{ x: number; y: number }> | null;
  simTimeSec: number;
  durationSec: number;
  isPlaying: boolean;
  simSpeed: number;
  activeObjects: DemoObjectState[];
  events: SafetyEvent[];
  impactEvent?: { x: number; y: number; timestampSec: number; label: string } | null;
  overallRisk: RiskSeverity | 'none';
  categoryFilter: string;
  onTogglePlay: () => void;
  onReset: () => void;
  onClearHistory: () => void;
  onSeek: (sec: number) => void;
  onSpeedChange: (speed: number) => void;
  onCategoryFilterChange: (cat: string) => void;
}

const CLASS_COLORS: Record<ObjectClass, string> = {
  person: '#22c55e',
  motorcycle: '#38bdf8',
  bicycle: '#2dd4bf',
  car: '#ef4444',
  bus: '#f59e0b',
  truck: '#f97316',
};

function matchesCategory(cls: ObjectClass, filter: string): boolean {
  if (!filter || filter === 'all') return true;
  if (filter === 'two_wheelers') return cls === 'motorcycle' || cls === 'bicycle';
  if (filter === 'heavy') return cls === 'bus' || cls === 'truck';
  return cls === filter;
}

export function DemoSimulationCanvas({
  scenarioId,
  scenarioLabel,
  blindZonePolygon,
  simTimeSec,
  durationSec,
  isPlaying,
  simSpeed,
  activeObjects,
  events,
  impactEvent,
  overallRisk,
  categoryFilter,
  onTogglePlay,
  onReset,
  onClearHistory,
  onSeek,
  onSpeedChange,
  onCategoryFilterChange,
}: DemoSimulationCanvasProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const w = canvas.width;
    const h = canvas.height;

    // 1. Clean scenario-specific synthetic background
    ctx.fillStyle = '#071226';
    ctx.fillRect(0, 0, w, h);

    if (scenarioId === 'highway_calibrated') {
      // Multi-lane highway corridor
      ctx.fillStyle = '#111c30';
      ctx.fillRect(0, h * 0.2, w, h * 0.64);
      ctx.fillStyle = '#0d1525';
      ctx.fillRect(0, h * 0.495, w, h * 0.025); // median barrier
      ctx.save();
      ctx.strokeStyle = 'rgba(226, 232, 240, 0.3)';
      ctx.lineWidth = 2;
      ctx.setLineDash([22, 18]);
      ctx.beginPath();
      ctx.moveTo(0, h * 0.36); ctx.lineTo(w, h * 0.36);
      ctx.moveTo(0, h * 0.66); ctx.lineTo(w, h * 0.66);
      ctx.stroke();
      ctx.restore();

      // Drawn calibration reference segment (20m)
      ctx.save();
      ctx.strokeStyle = '#22d3ee';
      ctx.lineWidth = 3;
      ctx.beginPath();
      ctx.moveTo(w * 0.3, h * 0.87); ctx.lineTo(w * 0.7, h * 0.87);
      ctx.stroke();
      for (const rx of [0.3, 0.7]) {
        ctx.beginPath();
        ctx.arc(w * rx, h * 0.87, 5, 0, Math.PI * 2);
        ctx.fillStyle = '#22d3ee';
        ctx.fill();
      }
      ctx.fillStyle = '#67e8f9';
      ctx.font = '600 11px "JetBrains Mono", monospace';
      ctx.fillText('SIMULATED CALIBRATION REF: 20.0 m (LIMIT: 60 km/h)', w * 0.31, h * 0.92);
      ctx.restore();
    } else if (scenarioId === 'side_blind_zone') {
      // Side-left mounted vehicle camera perspective
      ctx.fillStyle = '#111b2e';
      ctx.fillRect(0, h * 0.32, w, h * 0.68);
      ctx.fillStyle = '#0b1424';
      ctx.fillRect(0, h * 0.32, w, 4);
      ctx.save();
      ctx.strokeStyle = 'rgba(148, 163, 184, 0.25)';
      ctx.lineWidth = 2;
      ctx.setLineDash([24, 16]);
      ctx.beginPath();
      ctx.moveTo(0, h * 0.54); ctx.lineTo(w, h * 0.54);
      ctx.moveTo(0, h * 0.76); ctx.lineTo(w, h * 0.76);
      ctx.stroke();
      ctx.restore();

      // Draw ego-vehicle side silhouette hint at bottom edge
      ctx.fillStyle = 'rgba(51, 65, 85, 0.55)';
      ctx.fillRect(w * 0.16, h * 0.91, w * 0.54, h * 0.09);
      ctx.fillStyle = '#94a3b8';
      ctx.font = '600 10px "JetBrains Mono", monospace';
      ctx.fillText('EGO VEHICLE LEFT FLANK (SIDE-LEFT CAMERA)', w * 0.24, h * 0.965);

      // Configured blind-zone polygon (glows bright red when occupied!)
      if (blindZonePolygon && blindZonePolygon.length >= 3) {
        const occupied = activeObjects.some((o) => o.inBlindZone);
        ctx.save();
        ctx.beginPath();
        ctx.moveTo(blindZonePolygon[0].x * w, blindZonePolygon[0].y * h);
        for (let i = 1; i < blindZonePolygon.length; i++) {
          ctx.lineTo(blindZonePolygon[i].x * w, blindZonePolygon[i].y * h);
        }
        ctx.closePath();
        ctx.fillStyle = occupied ? 'rgba(239, 68, 68, 0.26)' : 'rgba(56, 189, 248, 0.12)';
        ctx.strokeStyle = occupied ? '#ef4444' : '#38bdf8';
        ctx.lineWidth = 3;
        ctx.setLineDash([10, 6]);
        ctx.fill();
        ctx.stroke();
        ctx.setLineDash([]);
        ctx.fillStyle = occupied ? '#fecaca' : '#7dd3fc';
        ctx.font = '700 12px "JetBrains Mono", monospace';
        ctx.fillText(
          occupied ? 'LEFT BLIND ZONE — OCCUPIED' : 'LEFT BLIND ZONE — CLEAR',
          blindZonePolygon[0].x * w + 12,
          blindZonePolygon[0].y * h + 22
        );
        ctx.restore();
      }
    } else if (scenarioId === 'junction_crash_sim') {
      // T-Junction diagonal highway matching user's elevated crash footage
      ctx.fillStyle = '#0e192d';
      ctx.fillRect(0, 0, w, h);
      // Main diagonal asphalt band
      ctx.fillStyle = '#182438';
      ctx.beginPath();
      ctx.moveTo(0, h * 0.22);
      ctx.lineTo(w, h * 0.42);
      ctx.lineTo(w, h * 0.96);
      ctx.lineTo(0, h * 0.72);
      ctx.closePath();
      ctx.fill();
      // Branch road going right-up
      ctx.beginPath();
      ctx.moveTo(w * 0.56, h * 0.34);
      ctx.lineTo(w, h * 0.26);
      ctx.lineTo(w, h * 0.50);
      ctx.lineTo(w * 0.58, h * 0.56);
      ctx.closePath();
      ctx.fill();
      // Dashed yellow centerline
      ctx.save();
      ctx.strokeStyle = 'rgba(250, 204, 21, 0.7)';
      ctx.lineWidth = 3;
      ctx.setLineDash([18, 16]);
      ctx.beginPath();
      ctx.moveTo(0, h * 0.47);
      ctx.lineTo(w, h * 0.70);
      ctx.stroke();
      ctx.restore();
      ctx.fillStyle = 'rgba(148, 163, 184, 0.6)';
      ctx.font = '600 10px "JetBrains Mono", monospace';
      ctx.fillText('T-JUNCTION MONITORED ZONE (SIMULATION · IMPACT AT 00:08)', 16, h * 0.14);
    } else if (scenarioId === 'pov_crash_sim') {
      // Forward rider POV perspective highway
      ctx.fillStyle = '#081224';
      ctx.fillRect(0, 0, w, h * 0.40); // horizon sky
      ctx.fillStyle = '#162236';
      ctx.beginPath();
      ctx.moveTo(w * 0.36, h * 0.38);
      ctx.lineTo(w * 0.64, h * 0.38);
      ctx.lineTo(w, h);
      ctx.lineTo(0, h);
      ctx.closePath();
      ctx.fill();
      // Perspective lane dividers
      ctx.save();
      ctx.strokeStyle = 'rgba(226, 232, 240, 0.28)';
      ctx.lineWidth = 2;
      ctx.setLineDash([18, 14]);
      ctx.beginPath();
      ctx.moveTo(w * 0.45, h * 0.38); ctx.lineTo(w * 0.22, h);
      ctx.moveTo(w * 0.55, h * 0.38); ctx.lineTo(w * 0.78, h);
      ctx.stroke();
      ctx.restore();
      // Ego motorcycle handlebar silhouette at bottom center
      ctx.save();
      ctx.strokeStyle = '#94a3b8';
      ctx.lineWidth = 7;
      ctx.lineCap = 'round';
      ctx.beginPath();
      ctx.moveTo(w * 0.27, h * 0.90);
      ctx.lineTo(w * 0.42, h * 0.87);
      ctx.lineTo(w * 0.58, h * 0.87);
      ctx.lineTo(w * 0.73, h * 0.90);
      ctx.stroke();
      ctx.fillStyle = '#0ea5e9';
      ctx.fillRect(w * 0.46, h * 0.83, w * 0.08, h * 0.05);
      ctx.fillStyle = '#bae6fd';
      ctx.font = '600 9px "JetBrains Mono", monospace';
      ctx.fillText('EGO POV', w * 0.476, h * 0.863);
      ctx.restore();
    } else {
      // 4-way urban junction background
      ctx.fillStyle = '#121d33';
      ctx.fillRect(0, h * 0.24, w, h * 0.72);
      ctx.fillRect(w * 0.16, 0, w * 0.62, h);

      ctx.fillStyle = '#0a162b';
      ctx.fillRect(0, 0, w * 0.16, h * 0.24);
      ctx.fillRect(w * 0.78, 0, w * 0.22, h * 0.24);

      ctx.save();
      ctx.strokeStyle = 'rgba(148, 163, 184, 0.28)';
      ctx.lineWidth = 2;
      ctx.setLineDash([16, 14]);
      ctx.beginPath();
      ctx.moveTo(0, h * 0.42); ctx.lineTo(w, h * 0.42);
      ctx.moveTo(0, h * 0.6); ctx.lineTo(w, h * 0.6);
      ctx.moveTo(w * 0.36, 0); ctx.lineTo(w * 0.36, h);
      ctx.moveTo(w * 0.56, 0); ctx.lineTo(w * 0.56, h);
      ctx.stroke();
      ctx.restore();

      ctx.fillStyle = 'rgba(226, 232, 240, 0.2)';
      for (let x = w * 0.14; x < w * 0.74; x += 28) {
        ctx.fillRect(x, h * 0.72, 14, h * 0.08);
      }

      ctx.save();
      ctx.strokeStyle = 'rgba(56, 189, 248, 0.35)';
      ctx.lineWidth = 1.5;
      ctx.setLineDash([6, 6]);
      ctx.strokeRect(w * 0.38, h * 0.44, w * 0.26, h * 0.22);
      ctx.fillStyle = 'rgba(56, 189, 248, 0.05)';
      ctx.fillRect(w * 0.38, h * 0.44, w * 0.26, h * 0.22);
      ctx.fillStyle = 'rgba(125, 211, 252, 0.55)';
      ctx.font = '600 10px "JetBrains Mono", monospace';
      ctx.fillText('CONFLICT ZONE (SIM)', w * 0.385, h * 0.43);
      ctx.restore();
    }

    // Subtle schematic grid dots
    ctx.fillStyle = 'rgba(56, 189, 248, 0.07)';
    for (let gx = 40; gx < w; gx += 60) {
      for (let gy = 40; gy < h; gy += 60) {
        ctx.fillRect(gx, gy, 2, 2);
      }
    }

    // 2. Render trajectory trails & smooth bounding boxes
    for (const obj of activeObjects) {
      if (!matchesCategory(obj.objectClass, categoryFilter)) continue;
      const color = CLASS_COLORS[obj.objectClass] || '#38bdf8';

      // Position history trail polyline
      if (obj.positionHistory.length > 1) {
        ctx.save();
        ctx.beginPath();
        ctx.moveTo(obj.positionHistory[0].x * w, obj.positionHistory[0].y * h);
        for (let i = 1; i < obj.positionHistory.length; i++) {
          ctx.lineTo(obj.positionHistory[i].x * w, obj.positionHistory[i].y * h);
        }
        ctx.strokeStyle = `${color}88`;
        ctx.lineWidth = 2;
        ctx.stroke();
        ctx.restore();
      }

      const x = obj.bbox.xmin * w;
      const y = obj.bbox.ymin * h;
      const bw = (obj.bbox.xmax - obj.bbox.xmin) * w;
      const bh = (obj.bbox.ymax - obj.bbox.ymin) * h;

      ctx.save();
      ctx.strokeStyle = color;
      ctx.lineWidth = 2.5;
      ctx.fillStyle = `${color}22`;
      ctx.fillRect(x, y, bw, bh);
      ctx.strokeRect(x, y, bw, bh);

      // Motion vector arrow from center
      const cx = obj.centerX * w;
      const cy = obj.centerY * h;
      const ax = cx + obj.vxNormPerSec * w * 1.1;
      const ay = cy + obj.vyNormPerSec * h * 1.1;
      ctx.beginPath();
      ctx.moveTo(cx, cy);
      ctx.lineTo(ax, ay);
      ctx.strokeStyle = '#e0f2fe';
      ctx.lineWidth = 1.5;
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(ax, ay, 2.5, 0, Math.PI * 2);
      ctx.fillStyle = '#e0f2fe';
      ctx.fill();

      // Label tag with stable ID + simulated confidence + km/h (if calibrated) or displacement px/s
      const disp =
        obj.simSpeedKmh !== null
          ? ` · ${obj.simSpeedKmh.toFixed(0)} km/h`
          : obj.pixelSpeedPxPerSec !== null
          ? ` · ${obj.pixelSpeedPxPerSec.toFixed(0)} px/s`
          : '';
      const label = `${obj.label} (${Math.round(obj.confidence * 100)}%)${disp}`;
      ctx.font = '600 11px "DM Sans", sans-serif';
      const tw = ctx.measureText(label).width + 10;
      const ty = Math.max(0, y - 19);
      ctx.fillStyle = obj.inBlindZone ? '#ef4444' : color;
      ctx.fillRect(x, ty, tw, 19);
      ctx.fillStyle =
        !obj.inBlindZone && (obj.objectClass === 'bus' || obj.objectClass === 'person')
          ? '#04101f'
          : '#ffffff';
      ctx.fillText(label, x + 5, ty + 13);
      ctx.restore();
    }

    // 3. Pulsing collision impact ring for crash simulation scenarios
    if (impactEvent) {
      const ix = impactEvent.x * w;
      const iy = impactEvent.y * h;
      const elapsed = Math.max(0, simTimeSec - impactEvent.timestampSec);
      const pulse = 28 + ((elapsed * 22) % 36);
      ctx.save();
      ctx.strokeStyle = 'rgba(239, 68, 68, 0.9)';
      ctx.lineWidth = 3;
      ctx.beginPath();
      ctx.arc(ix, iy, pulse, 0, Math.PI * 2);
      ctx.stroke();
      ctx.fillStyle = 'rgba(239, 68, 68, 0.16)';
      ctx.beginPath();
      ctx.arc(ix, iy, 30, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = '#fecaca';
      ctx.font = '700 11px "JetBrains Mono", monospace';
      const tw = ctx.measureText(impactEvent.label).width + 12;
      ctx.fillStyle = 'rgba(127, 29, 29, 0.92)';
      ctx.fillRect(ix - tw / 2, Math.max(8, iy - 54), tw, 20);
      ctx.fillStyle = '#fee2e2';
      ctx.fillText(impactEvent.label, ix - tw / 2 + 6, Math.max(22, iy - 40));
      ctx.restore();
    }
  }, [activeObjects, categoryFilter, scenarioId, blindZonePolygon, impactEvent, simTimeSec]);

  const riskBadgeStyle =
    overallRisk === 'high'
      ? 'bg-red-950/90 border-red-500/80 text-red-100'
      : overallRisk === 'medium'
      ? 'bg-amber-950/90 border-amber-500/80 text-amber-100'
      : overallRisk === 'low'
      ? 'bg-emerald-950/90 border-emerald-500/75 text-emerald-100'
      : 'bg-slate-900/85 border-cyan-500/40 text-slate-200';

  return (
    <div className="vk-panel flex flex-col overflow-hidden h-full">
      {/* Header Bar */}
      <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5 border-b border-amber-500/35 bg-[#121629]/95">
        <div className="flex items-center gap-2.5 min-w-0">
          <span className="w-2.5 h-2.5 rounded-full bg-amber-400 shrink-0" />
          <h2 className="font-display font-semibold text-sm sm:text-base text-white truncate">
            Demo Simulation — {scenarioLabel}
          </h2>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <select
            value={categoryFilter}
            onChange={(e) => onCategoryFilterChange(e.target.value)}
            aria-label="Filter simulated objects by category"
            className="text-[11px] bg-[#0b1f3f] border border-sky-500/35 rounded-md px-2 py-1 text-slate-100 focus:outline-none focus:border-cyan-400"
          >
            <option value="all">All Categories</option>
            <option value="car">Cars</option>
            <option value="two_wheelers">Two-Wheelers</option>
            <option value="person">Pedestrians</option>
            <option value="heavy">Buses & Trucks</option>
          </select>
          <span className="px-2.5 py-1 text-[11px] font-mono font-semibold rounded-md bg-amber-500/20 border border-amber-400/70 text-amber-200 whitespace-nowrap">
            DEMO MODE — SIMULATED DATA
          </span>
        </div>
      </div>

      {/* Live Canvas Stage */}
      <div className="relative flex-1 min-h-[290px] bg-[#040b18] flex items-center justify-center overflow-hidden">
        <canvas
          ref={canvasRef}
          width={960}
          height={540}
          className="w-full h-full object-contain"
        />

        <div
          className={`absolute top-3 left-3 flex items-center gap-2 px-3 py-1.5 rounded-lg border text-xs font-semibold backdrop-blur-sm ${riskBadgeStyle}`}
        >
          <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
          <span>
            {overallRisk === 'none'
              ? 'Simulated Risk: None'
              : `Simulated Risk: ${overallRisk.charAt(0).toUpperCase() + overallRisk.slice(1)}`}
          </span>
        </div>

        <div className="absolute top-3 right-3 px-2.5 py-1 rounded-md bg-[#040b1a]/85 border border-amber-500/45 text-[11px] font-mono text-amber-200 tabular-nums">
          Seed: 20261225 · Active: {activeObjects.filter((o) => matchesCategory(o.objectClass, categoryFilter)).length}
        </div>
      </div>

      {/* Working Simulation Controls Bar */}
      <div className="flex flex-wrap items-center gap-2.5 px-4 py-2.5 border-t border-sky-500/25 bg-[#061226]/95">
        <button
          type="button"
          onClick={onTogglePlay}
          className="flex items-center gap-1.5 px-3 py-1.5 rounded-md bg-gradient-to-r from-blue-600 to-cyan-500 hover:from-blue-500 hover:to-cyan-400 text-white text-xs font-semibold transition-colors whitespace-nowrap shrink-0"
        >
          {isPlaying ? (
            <>
              <Pause className="w-3.5 h-3.5 fill-current" />
              <span>Pause</span>
            </>
          ) : (
            <>
              <Play className="w-3.5 h-3.5 fill-current" />
              <span>Start Simulation</span>
            </>
          )}
        </button>

        <button
          type="button"
          onClick={onReset}
          title="Reset simulation to t=00:00"
          className="flex items-center gap-1 px-2.5 py-1.5 rounded-md bg-[#0b1f3f] hover:bg-sky-900/70 border border-sky-500/35 text-xs font-medium text-slate-100 whitespace-nowrap shrink-0"
        >
          <RotateCcw className="w-3.5 h-3.5" />
          <span>Reset</span>
        </button>

        <button
          type="button"
          onClick={onClearHistory}
          title="Clear accumulated trajectory points and events before current timestamp"
          className="flex items-center gap-1 px-2.5 py-1.5 rounded-md bg-[#0b1f3f] hover:bg-sky-900/70 border border-sky-500/35 text-xs font-medium text-slate-200 whitespace-nowrap shrink-0"
        >
          <Eraser className="w-3.5 h-3.5" />
          <span className="hidden sm:inline">Clear History</span>
        </button>

        {/* Seek slider with event tick markers */}
        <div className="relative flex-1 min-w-[140px] flex items-center">
          <input
            type="range"
            min={0}
            max={durationSec}
            step={0.25}
            value={simTimeSec}
            onChange={(e) => onSeek(Number(e.target.value))}
            aria-label="Simulation timeline seek"
            className="vk-slider w-full"
          />
          {events.map((ev) => {
            const pct = Math.max(0, Math.min(100, (ev.timestampSec / durationSec) * 100));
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
                onClick={() => onSeek(ev.timestampSec)}
                title={`${ev.title} (${formatMmSs(ev.timestampSec)})`}
                style={{ left: `${pct}%` }}
                className={`absolute -top-1.5 w-2 h-2 rounded-full -translate-x-1/2 ${dotColor} ring-1 ring-black cursor-pointer`}
              />
            );
          })}
        </div>

        <span className="font-mono text-xs text-slate-200 tabular-nums whitespace-nowrap shrink-0">
          {formatMmSs(simTimeSec)} / {formatMmSs(durationSec)}
        </span>

        <select
          value={simSpeed}
          onChange={(e) => onSpeedChange(Number(e.target.value))}
          aria-label="Simulation playback speed"
          className="px-2 py-1 text-xs font-mono rounded-md bg-[#0b1f3f] border border-sky-500/35 text-white focus:outline-none focus:border-cyan-400 shrink-0"
        >
          <option value={0.5}>0.5x</option>
          <option value={1}>1x</option>
          <option value={2}>2x</option>
        </select>
      </div>
    </div>
  );
}
