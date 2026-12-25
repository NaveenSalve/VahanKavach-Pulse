import { useEffect, useState } from 'react';
import {
  AlertCircle,
  BellRing,
  CheckCircle2,
  ClipboardList,
  ShieldCheck,
  ShieldOff,
} from 'lucide-react';
import type { IncidentRecord, SOSSimulationRecord } from '../../types/api';
import { formatMmSs } from '../../services/api';

interface SOSSimulationPanelProps {
  incident: IncidentRecord | null;
  sosLog: SOSSimulationRecord[];
  sosError: string | null;
  onStartSos: (incidentId: string) => void;
  onCancelSos: (incidentId: string) => void;
  onConfirmIncident?: (eventId: string) => void;
  onOpenIncidents: () => void;
}

export function SOSSimulationPanel({
  incident,
  sosLog,
  sosError,
  onStartSos,
  onCancelSos,
  onConfirmIncident,
  onOpenIncidents,
}: SOSSimulationPanelProps) {
  const sos = incident?.sosSimulation || null;
  const [remaining, setRemaining] = useState<number>(10);
  const [showLog, setShowLog] = useState(false);

  useEffect(() => {
    if (sos?.state !== 'countdown' || !sos.endsAt) {
      setRemaining(10);
      return;
    }
    const tick = () => {
      const msLeft = new Date(sos.endsAt!).getTime() - Date.now();
      setRemaining(Math.max(0, Math.ceil(msLeft / 1000)));
    };
    tick();
    const id = setInterval(tick, 250);
    return () => clearInterval(id);
  }, [sos?.state, sos?.endsAt]);

  const isConfirmed = incident?.reviewStatus === 'confirmed';

  return (
    <div className="vk-panel p-4 flex flex-col justify-between h-full gap-2 overflow-hidden">
      <div className="flex items-center justify-between gap-2">
        <h3 className="font-display font-semibold text-sm text-white whitespace-nowrap">
          SOS Simulation
        </h3>
        <button
          type="button"
          onClick={() => setShowLog((v) => !v)}
          className="text-[10px] font-mono text-sky-400 hover:text-cyan-300 flex items-center gap-1 whitespace-nowrap"
        >
          <ClipboardList className="w-3 h-3" />
          {showLog ? 'Panel' : `Log (${sosLog.length})`}
        </button>
      </div>

      <div className="text-[9px] font-mono font-semibold text-amber-300 tracking-wide bg-amber-950/60 border border-amber-500/40 rounded px-2 py-1 text-center">
        SIMULATION ONLY — NO REAL DISPATCH
      </div>

      {sosError && (
        <div className="flex items-start gap-1.5 text-[10px] text-red-200 bg-red-950/70 border border-red-500/50 rounded px-2 py-1.5 leading-snug">
          <AlertCircle className="w-3.5 h-3.5 text-red-400 shrink-0 mt-0.5" />
          <span>{sosError}</span>
        </div>
      )}

      {showLog ? (
        <div className="flex-1 min-h-[140px] max-h-[210px] overflow-y-auto vk-scroll rounded-lg bg-[#030a18] border border-sky-500/20 divide-y divide-sky-500/10">
          {sosLog.length === 0 ? (
            <div className="h-[140px] flex items-center justify-center text-[11px] text-slate-500 px-3 text-center">
              No simulated SOS events recorded yet.
            </div>
          ) : (
            sosLog.map((entry) => (
              <div key={entry.id} className="px-2.5 py-2 text-[10px] space-y-0.5">
                <div className="flex items-center justify-between gap-2 font-mono">
                  <span
                    className={`uppercase font-semibold ${
                      entry.state === 'sent_simulated'
                        ? 'text-amber-300'
                        : entry.state === 'countdown'
                        ? 'text-red-400'
                        : 'text-slate-400'
                    }`}
                  >
                    {entry.state.replace('_', ' ')}
                  </span>
                  <span className="text-slate-500 tabular-nums">
                    {new Date(entry.updatedAt).toLocaleTimeString([], { hour12: false })}
                  </span>
                </div>
                <div className="text-slate-300 font-mono truncate">
                  Inc: {entry.incidentId.slice(0, 18)}
                </div>
              </div>
            ))
          )}
        </div>
      ) : !incident ? (
        <div className="flex-1 flex flex-col items-center justify-center text-center py-4">
          <ShieldOff className="w-7 h-7 text-slate-500 mb-2" />
          <p className="text-[11px] text-slate-400 leading-snug">
            No candidate incident active for this session.
          </p>
          <button
            type="button"
            onClick={onOpenIncidents}
            className="mt-2 text-[11px] text-cyan-400 hover:text-cyan-300 underline underline-offset-2"
          >
            Open Incidents
          </button>
        </div>
      ) : sos?.state === 'countdown' ? (
        <div className="flex flex-col items-center justify-center flex-1 gap-2 py-1">
          <div className="flex items-center gap-1.5 text-red-400 font-semibold text-xs">
            <BellRing className="w-4 h-4" />
            <span>10s SOS Countdown</span>
          </div>
          <div className="w-16 h-16 rounded-full border-4 border-red-500 bg-red-950/50 flex items-center justify-center shadow-[0_0_20px_rgba(239,68,68,0.45)]">
            <span className="font-mono text-2xl font-bold text-white tabular-nums">
              {remaining}
            </span>
          </div>
          <div className="text-[10px] text-slate-300 text-center truncate w-full px-1">
            {incident.title}
          </div>
          <button
            type="button"
            onClick={() => onCancelSos(incident.id)}
            className="w-full py-1.5 rounded-md bg-slate-800 hover:bg-slate-700 border border-slate-500/60 text-xs font-semibold text-white transition-colors"
          >
            Cancel Countdown
          </button>
        </div>
      ) : sos?.state === 'sent_simulated' ? (
        <div className="flex flex-col items-center justify-center flex-1 text-center gap-1.5 py-1">
          <CheckCircle2 className="w-7 h-7 text-amber-400" />
          <div className="text-xs font-semibold text-amber-200">Mock Alert Recorded</div>
          <p className="text-[10px] text-slate-400 leading-snug">
            Duplicate triggers blocked. No real SMS, call, or dispatch occurred.
          </p>
          <button
            type="button"
            onClick={() => setShowLog(true)}
            className="text-[11px] text-cyan-400 hover:text-cyan-300 underline"
          >
            View SOS Event Log
          </button>
        </div>
      ) : (
        <div className="flex flex-col justify-between flex-1 gap-2">
          <div className="flex items-start gap-2 rounded-lg bg-[#030a18] border border-sky-500/20 p-2">
            {incident.evidenceUrl ? (
              <img
                src={incident.evidenceUrl}
                alt={incident.title}
                referrerPolicy="no-referrer"
                className="w-12 h-10 object-cover rounded border border-sky-500/25 bg-black shrink-0"
              />
            ) : (
              <div className="w-12 h-10 rounded bg-slate-900 border border-sky-500/15 shrink-0" />
            )}
            <div className="min-w-0 flex-1">
              <div className="text-[11px] font-semibold text-white leading-tight line-clamp-2">
                {incident.title}
              </div>
              <div className="text-[10px] font-mono text-slate-400 mt-0.5">
                {formatMmSs(incident.timestampSec)} ·{' '}
                <span className={isConfirmed ? 'text-emerald-300' : 'text-amber-300'}>
                  {isConfirmed ? 'CONFIRMED' : incident.reviewStatus.toUpperCase()}
                </span>
              </div>
            </div>
          </div>

          {!isConfirmed ? (
            <div className="space-y-1.5">
              <p className="text-[10px] text-slate-400 leading-snug">
                Operator confirmation required before launching SOS countdown.
              </p>
              <div className="grid grid-cols-2 gap-1.5">
                {onConfirmIncident && (
                  <button
                    type="button"
                    onClick={() => onConfirmIncident(incident.eventId)}
                    className="py-1.5 rounded-md bg-emerald-700/85 hover:bg-emerald-600 text-[11px] font-semibold text-white flex items-center justify-center gap-1 transition-colors"
                  >
                    <ShieldCheck className="w-3.5 h-3.5" />
                    Confirm
                  </button>
                )}
                <button
                  type="button"
                  onClick={onOpenIncidents}
                  className={`py-1.5 rounded-md bg-[#0b1f3f] hover:bg-sky-900/70 border border-sky-500/40 text-[11px] font-semibold text-sky-200 transition-colors ${
                    onConfirmIncident ? '' : 'col-span-2'
                  }`}
                >
                  Review
                </button>
              </div>
            </div>
          ) : (
            <button
              type="button"
              onClick={() => onStartSos(incident.id)}
              className="w-full py-2 rounded-md bg-red-600/90 hover:bg-red-500 text-xs font-semibold text-white transition-colors shadow-[0_0_14px_rgba(239,68,68,0.28)]"
            >
              Start 10s SOS Countdown
            </button>
          )}
        </div>
      )}
    </div>
  );
}
