import { AlertTriangle, ShieldAlert } from 'lucide-react';
import type { AnalysisSession, SessionMetrics } from '../../types/api';

interface BlindZoneMonitorPanelProps {
  session: AnalysisSession | null;
  metrics: SessionMetrics | null;
  onConfigureClick: () => void;
}

export function BlindZoneMonitorPanel({
  session,
  metrics,
  onConfigureClick,
}: BlindZoneMonitorPanelProps) {
  const mode = session?.config?.cameraMode;
  const view = session?.config?.cameraView;
  const supported =
    mode === 'in_vehicle' && (view === 'side_left' || view === 'side_right' || view === 'rear');

  const activeZones = new Set(metrics?.activeBlindZones || []);
  const occupants = metrics?.blindZoneOccupants || [];
  const leftActive = supported && activeZones.has('left');
  const rightActive = supported && activeZones.has('right');
  const rearActive = supported && activeZones.has('rear');
  const anyActive = leftActive || rightActive || rearActive;

  return (
    <div className="vk-panel p-4 flex flex-col gap-2.5 h-full overflow-hidden">
      <div className="flex items-center justify-between gap-2">
        <h3 className="font-display font-semibold text-sm text-white flex items-center gap-1.5 whitespace-nowrap">
          <ShieldAlert className="w-4 h-4 text-sky-400" />
          Blind-Zone Monitor
        </h3>
        {supported && (
          <span
            className={`text-[10px] font-mono uppercase px-1.5 py-0.5 rounded border ${
              anyActive
                ? 'bg-red-950/75 border-red-500/60 text-red-300'
                : 'bg-emerald-950/60 border-emerald-500/45 text-emerald-300'
            }`}
          >
            {anyActive ? 'Occupied' : 'Clear'}
          </span>
        )}
      </div>

      <div className="flex items-start gap-3">
        {/* Top-view Vehicle Schematic SVG */}
        <div className="relative w-[86px] h-[102px] shrink-0 flex items-center justify-center rounded-lg bg-[#030a18] border border-sky-500/20">
          <svg viewBox="0 0 120 140" className="w-full h-full">
            {/* Left blind-zone radar arcs */}
            <g opacity={leftActive ? 1 : supported ? 0.28 : 0.12}>
              <path d="M 30 48 A 34 34 0 0 0 30 100" fill="none" stroke={leftActive ? '#ef4444' : '#38bdf8'} strokeWidth="4" strokeLinecap="round" />
              <path d="M 20 38 A 46 46 0 0 0 20 110" fill="none" stroke={leftActive ? '#ef4444' : '#38bdf8'} strokeWidth="3" strokeLinecap="round" opacity="0.7" />
            </g>
            {/* Right blind-zone radar arcs */}
            <g opacity={rightActive ? 1 : supported ? 0.28 : 0.12}>
              <path d="M 90 48 A 34 34 0 0 1 90 100" fill="none" stroke={rightActive ? '#ef4444' : '#38bdf8'} strokeWidth="4" strokeLinecap="round" />
              <path d="M 100 38 A 46 46 0 0 1 100 110" fill="none" stroke={rightActive ? '#ef4444' : '#38bdf8'} strokeWidth="3" strokeLinecap="round" opacity="0.7" />
            </g>
            {/* Rear blind-zone arc */}
            <g opacity={rearActive ? 1 : supported ? 0.28 : 0.12}>
              <path d="M 40 118 A 30 16 0 0 0 80 118" fill="none" stroke={rearActive ? '#ef4444' : '#38bdf8'} strokeWidth="4" strokeLinecap="round" />
            </g>
            {/* Car top-view chassis */}
            <rect x="40" y="26" width="40" height="82" rx="14" fill="#cbd5e1" stroke="#475569" strokeWidth="1.5" />
            <path d="M 46 46 Q 60 40 74 46 L 72 60 L 48 60 Z" fill="#0f172a" />
            <rect x="47" y="61" width="26" height="24" rx="4" fill="#94a3b8" />
            <path d="M 48 86 L 72 86 L 74 96 Q 60 100 46 96 Z" fill="#0f172a" />
            <rect x="34" y="49" width="6" height="9" rx="2" fill="#94a3b8" />
            <rect x="80" y="49" width="6" height="9" rx="2" fill="#94a3b8" />
            <rect x="45" y="27" width="8" height="3" rx="1" fill="#38bdf8" />
            <rect x="67" y="27" width="8" height="3" rx="1" fill="#38bdf8" />
          </svg>
        </div>

        {/* Status Copy */}
        <div className="flex-1 min-w-0">
          {!supported ? (
            <div className="space-y-1.5">
              <div className="text-xs font-semibold text-slate-200">Unavailable for this view</div>
              <p className="text-[11px] text-slate-400 leading-snug">
                Requires In-Vehicle side-left, side-right, or rear camera with configured blind-zone polygons.
              </p>
              <button
                type="button"
                onClick={onConfigureClick}
                className="text-[11px] font-medium text-cyan-400 hover:text-cyan-300 underline underline-offset-2"
              >
                Configure side/rear mode
              </button>
            </div>
          ) : anyActive ? (
            <div className="rounded-lg bg-red-950/75 border border-red-500/75 p-2 text-red-100">
              <div className="flex items-center gap-1.5 text-xs font-semibold mb-0.5">
                <AlertTriangle className="w-3.5 h-3.5 text-red-400 shrink-0" />
                <span>Blind-Zone Alert</span>
              </div>
              <div className="text-[11px] text-red-200 capitalize">
                Zone: {Array.from(activeZones).join(', ')}
              </div>
            </div>
          ) : (
            <div className="rounded-lg bg-emerald-950/45 border border-emerald-500/40 p-2">
              <div className="text-xs font-semibold text-emerald-300 mb-0.5">Zones Clear</div>
              <p className="text-[11px] text-slate-400 leading-snug">
                Monitoring <span className="capitalize text-slate-200">{view?.replace('_', ' ')}</span> polygon.
              </p>
            </div>
          )}
        </div>
      </div>

      {/* Occupant Dwell Table */}
      {supported && (
        <div className="flex-1 min-h-[82px] rounded-lg bg-[#030a18] border border-sky-500/20 overflow-hidden flex flex-col">
          <div className="px-2.5 py-1 border-b border-sky-500/15 text-[9px] font-mono uppercase text-slate-400 flex items-center justify-between">
            <span>Zone Occupancy & Dwell</span>
            <span>{occupants.length}</span>
          </div>
          <div className="flex-1 max-h-[108px] overflow-y-auto vk-scroll divide-y divide-sky-500/10">
            {occupants.length === 0 ? (
              <div className="h-[64px] flex items-center justify-center text-[11px] text-slate-500 px-3 text-center">
                No tracked entries in blind zone yet.
              </div>
            ) : (
              occupants.map((occ) => {
                const badge =
                  occ.status === 'dwelling_warning'
                    ? 'bg-red-950/80 border-red-500/60 text-red-300'
                    : occ.status === 'entering'
                    ? 'bg-amber-950/80 border-amber-500/60 text-amber-300'
                    : 'bg-slate-900/80 border-slate-600/50 text-slate-400';
                const label =
                  occ.status === 'dwelling_warning'
                    ? 'WARNING'
                    : occ.status === 'entering'
                    ? 'ENTER'
                    : 'EXIT';
                return (
                  <div
                    key={`${occ.zoneId}-${occ.trackId}`}
                    className="px-2.5 py-1.5 flex items-center justify-between gap-2 text-[11px]"
                  >
                    <div className="min-w-0">
                      <div className="text-slate-200 font-medium capitalize truncate">
                        {occ.objectClass} <span className="font-mono text-cyan-300">#{occ.trackId}</span>
                      </div>
                      <div className="text-[10px] text-slate-400 capitalize font-mono">
                        {occ.zoneLabel} · dwell {occ.dwellSec.toFixed(1)}s
                      </div>
                    </div>
                    <span className={`px-1.5 py-0.5 rounded border font-mono text-[9px] font-semibold shrink-0 ${badge}`}>
                      {label}
                    </span>
                  </div>
                );
              })
            )}
          </div>
        </div>
      )}
    </div>
  );
}
