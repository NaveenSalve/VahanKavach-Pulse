import { useEffect, useState } from 'react';
import {
  AlertTriangle,
  BellRing,
  Check,
  Play,
  ShieldAlert,
  X,
} from 'lucide-react';
import type { IncidentRecord, ReviewStatus, SafetyEvent } from '../types/api';
import { formatMmSs } from '../services/api';

interface IncidentsPageProps {
  events: SafetyEvent[];
  incidents: IncidentRecord[];
  sosError?: string | null;
  onReviewEvent: (eventId: string, status: ReviewStatus, note: string) => Promise<void>;
  onStartSos: (incidentId: string) => void;
  onCancelSos: (incidentId: string) => void;
  onSeekToDashboard: (ts: number) => void;
}

export function IncidentsPage({
  events,
  incidents,
  sosError,
  onReviewEvent,
  onStartSos,
  onCancelSos,
  onSeekToDashboard,
}: IncidentsPageProps) {
  const [filter, setFilter] = useState<'all' | 'pending' | 'confirmed' | 'rejected'>('all');
  const [notes, setNotes] = useState<Record<string, string>>({});
  const [busyId, setBusyId] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(Date.now());

  useEffect(() => {
    const hasCountdown = incidents.some((i) => i.sosSimulation?.state === 'countdown');
    if (!hasCountdown) return;
    const id = setInterval(() => setNowMs(Date.now()), 250);
    return () => clearInterval(id);
  }, [incidents]);

  const filteredEvents = events.filter((e) => (filter === 'all' ? true : e.reviewStatus === filter));

  const submitReview = async (eventId: string, status: ReviewStatus) => {
    setBusyId(eventId);
    try {
      await onReviewEvent(eventId, status, notes[eventId] || '');
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="font-display text-2xl font-bold text-white">Incidents & Event Review</h1>
          <p className="text-sm text-slate-400">
            Review candidate risk events with frame evidence. Confirmed incidents can run a
            10-second simulated SOS countdown.
          </p>
        </div>
        <div className="px-3 py-1.5 rounded-lg bg-amber-950/60 border border-amber-500/50 text-xs font-semibold text-amber-200">
          SIMULATION ONLY — NO REAL EMERGENCY MESSAGE SENT
        </div>
      </div>

      {sosError && (
        <div className="px-3.5 py-2.5 rounded-lg bg-red-950/75 border border-red-500/60 text-xs font-medium text-red-100">
          {sosError}
        </div>
      )}

      {/* Candidate Incidents & SOS Simulation Queue */}
      <section className="vk-panel p-4 space-y-3">
        <div className="flex items-center gap-2">
          <ShieldAlert className="w-4 h-4 text-red-400" />
          <h2 className="font-display text-base font-semibold text-white">
            Candidate Incidents & SOS History ({incidents.length})
          </h2>
        </div>

        {incidents.length === 0 ? (
          <p className="text-xs text-slate-400 py-4 text-center">
            No candidate incidents exist yet. Confirm a risk event below or process a video with high-risk conflicts.
          </p>
        ) : (
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
            {incidents.map((inc) => {
              const sos = inc.sosSimulation;
              const secondsLeft =
                sos?.state === 'countdown' && sos.endsAt
                  ? Math.max(0, Math.ceil((new Date(sos.endsAt).getTime() - nowMs) / 1000))
                  : 0;

              return (
                <div
                  key={inc.id}
                  className="vk-panel-subtle p-3.5 flex flex-col sm:flex-row gap-3 items-start"
                >
                  {inc.evidenceUrl ? (
                    <img
                      src={inc.evidenceUrl}
                      alt={inc.title}
                      referrerPolicy="no-referrer"
                      className="w-full sm:w-36 h-24 object-cover rounded border border-sky-500/30 bg-black shrink-0"
                    />
                  ) : (
                    <div className="w-full sm:w-36 h-24 rounded bg-slate-900 border border-sky-500/20 shrink-0" />
                  )}
                  <div className="flex-1 min-w-0 space-y-1.5">
                    <div className="flex items-center gap-2 text-[11px] font-mono text-slate-400 tabular-nums">
                      <span className="text-red-400 font-semibold uppercase">{inc.severity}</span>
                      <span>·</span>
                      <span>{formatMmSs(inc.timestampSec)}</span>
                      <span>·</span>
                      <span className="capitalize">{inc.reviewStatus}</span>
                    </div>
                    <div className="text-sm font-semibold text-white leading-snug">{inc.title}</div>
                    <p className="text-xs text-slate-400 leading-relaxed">{inc.reason}</p>

                    <div className="flex flex-wrap items-center gap-2 pt-1.5">
                      {sos?.state === 'countdown' ? (
                        <>
                          <span className="flex items-center gap-1.5 px-2.5 py-1 rounded bg-red-950 border border-red-500 text-xs font-mono font-semibold text-red-100 tabular-nums">
                            <BellRing className="w-3.5 h-3.5" />
                            SOS Demo: {secondsLeft}s
                          </span>
                          <button
                            type="button"
                            onClick={() => onCancelSos(inc.id)}
                            className="px-3 py-1 rounded bg-slate-800 hover:bg-slate-700 border border-slate-500 text-xs font-semibold text-white"
                          >
                            Cancel SOS
                          </button>
                        </>
                      ) : sos?.state === 'sent_simulated' ? (
                        <span className="text-xs font-medium text-amber-300">
                          Simulated alert logged (no real dispatch) ·{' '}
                          {sos.sentAt ? new Date(sos.sentAt).toLocaleTimeString() : ''}
                        </span>
                      ) : inc.reviewStatus !== 'confirmed' ? (
                        <button
                          type="button"
                          onClick={() => void submitReview(inc.eventId, 'confirmed')}
                          className="px-3 py-1.5 rounded bg-emerald-700/85 hover:bg-emerald-600 text-xs font-semibold text-white"
                        >
                          Confirm Incident to Enable SOS
                        </button>
                      ) : (
                        <button
                          type="button"
                          onClick={() => onStartSos(inc.id)}
                          className="px-3 py-1.5 rounded bg-red-600/90 hover:bg-red-500 text-xs font-semibold text-white"
                        >
                          Start 10s SOS Simulation
                        </button>
                      )}
                      {sos?.state === 'cancelled' && (
                        <span className="text-xs text-slate-400">Previous demo cancelled</span>
                      )}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* All Session Risk & Crossing Events */}
      <section className="vk-panel p-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <AlertTriangle className="w-4 h-4 text-amber-400" />
            <h2 className="font-display text-base font-semibold text-white">
              Event Review Queue ({filteredEvents.length})
            </h2>
          </div>

          <div className="flex items-center gap-1 bg-[#040b1a] border border-sky-500/30 rounded-lg p-1 text-xs">
            {(['all', 'pending', 'confirmed', 'rejected'] as const).map((tab) => (
              <button
                key={tab}
                type="button"
                onClick={() => setFilter(tab)}
                className={`px-2.5 py-1 rounded capitalize font-medium transition-colors ${
                  filter === tab
                    ? 'bg-sky-600/70 text-white'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                {tab}
              </button>
            ))}
          </div>
        </div>

        {filteredEvents.length === 0 ? (
          <p className="text-xs text-slate-400 py-8 text-center">
            No events match the selected filter.
          </p>
        ) : (
          <div className="space-y-3">
            {filteredEvents.map((ev) => (
              <div
                key={ev.id}
                className="vk-panel-subtle p-3.5 flex flex-col md:flex-row gap-4 items-start"
              >
                <div className="relative w-full md:w-44 h-28 rounded overflow-hidden border border-sky-500/30 bg-black shrink-0">
                  {ev.evidenceUrl && (
                    <img
                      src={ev.evidenceUrl}
                      alt={ev.title}
                      referrerPolicy="no-referrer"
                      className="w-full h-full object-cover"
                    />
                  )}
                  <button
                    type="button"
                    onClick={() => onSeekToDashboard(ev.timestampSec)}
                    className="absolute bottom-1.5 right-1.5 flex items-center gap-1 px-2 py-0.5 rounded bg-[#040b1a]/85 border border-cyan-400/50 text-[10px] font-mono text-cyan-200 hover:bg-sky-900"
                  >
                    <Play className="w-2.5 h-2.5 fill-current" />
                    {formatMmSs(ev.timestampSec)}
                  </button>
                </div>

                <div className="flex-1 min-w-0 space-y-1.5">
                  <div className="flex flex-wrap items-center gap-2 text-xs text-slate-400 font-mono">
                    <span
                      className={
                        ev.severity === 'high'
                          ? 'text-red-400 font-semibold'
                          : ev.severity === 'medium'
                          ? 'text-amber-300 font-semibold'
                          : 'text-sky-300 font-semibold'
                      }
                    >
                      {ev.severity.toUpperCase()}
                    </span>
                    <span>·</span>
                    <span>{ev.category.replace('_', ' ')}</span>
                    <span>·</span>
                    <span>Tracks: {ev.involvedTrackIds.join(', ') || '—'}</span>
                    <span>·</span>
                    <span>{ev.ruleStatus}</span>
                    {typeof ev.measurements?.lifecycleStage === 'string' && (
                      <>
                        <span>·</span>
                        <span className="text-cyan-300 uppercase">
                          {ev.measurements.lifecycleStage.replace(/_/g, ' ')}
                        </span>
                      </>
                    )}
                  </div>
                  <div className="text-sm font-semibold text-white">{ev.title}</div>
                  <p className="text-xs text-slate-300 leading-relaxed">{ev.reason}</p>

                  <div className="flex flex-wrap items-center gap-2 pt-2">
                    <input
                      type="text"
                      placeholder="Optional operator note…"
                      value={notes[ev.id] ?? ev.reviewNote ?? ''}
                      onChange={(e) => setNotes((prev) => ({ ...prev, [ev.id]: e.target.value }))}
                      className="flex-1 min-w-[180px] px-2.5 py-1.5 rounded bg-[#040b1a] border border-sky-500/30 text-xs text-white focus:outline-none focus:border-cyan-400"
                    />
                    <button
                      type="button"
                      disabled={busyId === ev.id}
                      onClick={() => void submitReview(ev.id, 'confirmed')}
                      className={`flex items-center gap-1 px-3 py-1.5 rounded text-xs font-semibold border transition-colors ${
                        ev.reviewStatus === 'confirmed'
                          ? 'bg-emerald-600/35 border-emerald-400 text-emerald-100'
                          : 'bg-[#061226] border-emerald-500/45 text-emerald-300 hover:bg-emerald-950/60'
                      }`}
                    >
                      <Check className="w-3.5 h-3.5" />
                      Confirm
                    </button>
                    <button
                      type="button"
                      disabled={busyId === ev.id}
                      onClick={() => void submitReview(ev.id, 'rejected')}
                      className={`flex items-center gap-1 px-3 py-1.5 rounded text-xs font-semibold border transition-colors ${
                        ev.reviewStatus === 'rejected'
                          ? 'bg-red-600/35 border-red-400 text-red-100'
                          : 'bg-[#061226] border-red-500/45 text-red-300 hover:bg-red-950/60'
                      }`}
                    >
                      <X className="w-3.5 h-3.5" />
                      Reject
                    </button>
                  </div>
                </div>
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}
