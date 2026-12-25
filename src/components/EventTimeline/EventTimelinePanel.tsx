import { ArrowRight, Clock } from 'lucide-react';
import type { SafetyEvent } from '../../types/api';
import { formatMmSs } from '../../services/api';

interface EventTimelinePanelProps {
  events: SafetyEvent[];
  onSeekToEvent: (timestampSec: number) => void;
  onViewAll: () => void;
}

function getEventStatusMeta(ev: SafetyEvent): { label: string; badgeClass: string; dotClass: string } {
  if (ev.reviewStatus === 'rejected') {
    return {
      label: 'Operator Rejected',
      badgeClass: 'bg-slate-900 border-slate-600/60 text-slate-400 line-through',
      dotClass: 'bg-slate-500',
    };
  }
  if (ev.reviewStatus === 'confirmed') {
    return {
      label: 'Confirmed Incident',
      badgeClass: 'bg-emerald-950/80 border-emerald-500/60 text-emerald-300',
      dotClass: 'bg-emerald-400',
    };
  }
  const stage = String(ev.measurements?.lifecycleStage || '');
  if (ev.measurements?.isDimmedOrOutro) {
    return {
      label: 'Observed Cue · Dimmed/Overlay',
      badgeClass: 'bg-slate-900 border-slate-600/60 text-slate-300',
      dotClass: 'bg-slate-400',
    };
  }
  if (ev.category === 'incident_candidate') {
    const label =
      stage === 'evidence_review'
        ? 'Evidence Review · Candidate'
        : stage === 'risk_candidate'
        ? 'Risk Candidate (Unconfirmed)'
        : 'Incident Candidate';
    return {
      label,
      badgeClass: 'bg-red-950/80 border-red-500/65 text-red-200',
      dotClass: 'bg-red-500',
    };
  }
  if (ev.category === 'near_miss') {
    return {
      label: stage === 'observed_cue' ? 'Observed Cue' : 'Risk Candidate · Near-Miss',
      badgeClass: 'bg-amber-950/75 border-amber-500/60 text-amber-200',
      dotClass: 'bg-amber-400',
    };
  }
  if (ev.category === 'blind_zone') {
    return {
      label: 'Blind-Zone Entry',
      badgeClass: 'bg-orange-950/75 border-orange-500/60 text-orange-200',
      dotClass: 'bg-orange-400',
    };
  }
  if (ev.category === 'overspeed') {
    return {
      label: 'Overspeed Candidate',
      badgeClass: 'bg-rose-950/75 border-rose-500/55 text-rose-200',
      dotClass: 'bg-rose-400',
    };
  }
  return {
    label: ev.category === 'pedestrian_crossing' ? 'Pedestrian Crossing' : 'Zone Crossing',
    badgeClass: 'bg-sky-950/75 border-sky-500/50 text-sky-200',
    dotClass: 'bg-sky-400',
  };
}

export function EventTimelinePanel({
  events,
  onSeekToEvent,
  onViewAll,
}: EventTimelinePanelProps) {
  return (
    <div className="vk-panel p-4 flex flex-col h-full overflow-hidden gap-2">
      <div className="flex items-center justify-between gap-2">
        <h3 className="font-display font-semibold text-sm text-white flex items-center gap-1.5 whitespace-nowrap">
          <Clock className="w-4 h-4 text-sky-400" />
          Event Timeline
        </h3>
        <button
          type="button"
          onClick={onViewAll}
          className="text-xs font-medium text-sky-400 hover:text-cyan-300 flex items-center gap-1 whitespace-nowrap transition-colors"
        >
          <span>View All ({events.length})</span>
          <ArrowRight className="w-3 h-3" />
        </button>
      </div>

      <div className="flex-1 overflow-y-auto vk-scroll space-y-2 pr-1 min-h-[168px] max-h-[248px]">
        {events.length === 0 ? (
          <div className="h-full min-h-[168px] flex items-center justify-center text-xs text-slate-400 text-center px-4">
            No risk, crossing, overspeed, or blind-zone events recorded for this session yet.
          </div>
        ) : (
          [...events]
            .sort((a, b) => {
              const rank = (e: SafetyEvent) => {
                if (e.reviewStatus === 'confirmed') return 4;
                if (e.category === 'incident_candidate' && e.reviewStatus !== 'rejected') return 3;
                if (e.severity === 'high' && e.reviewStatus !== 'rejected') return 2;
                if (e.reviewStatus === 'rejected') return 0;
                return 1;
              };
              const diff = rank(b) - rank(a);
              if (diff !== 0) return diff;
              return b.timestampSec - a.timestampSec;
            })
            .slice(0, 16)
            .map((ev) => {
              const meta = getEventStatusMeta(ev);
              const isHighCandidate =
                ev.reviewStatus === 'pending' && ev.category === 'incident_candidate';

              return (
                <button
                  key={ev.id}
                  type="button"
                  onClick={() => onSeekToEvent(ev.timestampSec)}
                  className={`w-full text-left flex items-center gap-2.5 px-2.5 py-2 rounded-lg border transition-colors ${
                    ev.reviewStatus === 'confirmed'
                      ? 'bg-emerald-950/25 border-emerald-500/40 hover:bg-emerald-950/40'
                      : isHighCandidate
                      ? 'bg-red-950/35 border-red-500/45 hover:bg-red-950/55'
                      : ev.reviewStatus === 'rejected'
                      ? 'bg-slate-950/40 border-slate-700/40 opacity-70 hover:opacity-100'
                      : 'bg-[#061226]/70 border-sky-500/15 hover:bg-sky-500/10 hover:border-sky-500/35'
                  }`}
                >
                  <span className={`w-2.5 h-2.5 rounded-full shrink-0 ${meta.dotClass}`} />
                  <div className="flex-1 min-w-0 space-y-1">
                    <div className="flex items-center gap-1.5 flex-wrap">
                      <span className="font-mono text-[10px] text-slate-300 tabular-nums shrink-0">
                        {formatMmSs(ev.timestampSec)}
                      </span>
                      <span
                        className={`text-[9px] font-mono uppercase px-1.5 py-0.5 rounded border leading-none ${meta.badgeClass}`}
                      >
                        {meta.label}
                      </span>
                    </div>
                    <div className="text-xs font-medium text-slate-100 truncate">{ev.title}</div>
                    <div className="text-[10px] text-slate-400 truncate font-mono">
                      IDs: {(ev.involvedTrackIds || []).join(', ') || '—'} · {(ev.severity || 'low').toUpperCase()}
                    </div>
                  </div>
                  {ev.evidenceUrl ? (
                    <img
                      src={ev.evidenceUrl}
                      alt={`Evidence for ${ev.title}`}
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
                      className="w-12 h-9 object-cover rounded border border-sky-500/30 shrink-0 bg-black"
                    />
                  ) : (
                    <div className="w-12 h-9 rounded border border-sky-500/20 bg-[#040b1a] shrink-0" />
                  )}
                </button>
              );
            })
        )}
      </div>
    </div>
  );
}
