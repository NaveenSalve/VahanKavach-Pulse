import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  FileText,
  FlaskConical,
  Home,
  Info,
  Play,
  Settings,
  ShieldCheck,
  User,
} from 'lucide-react';
import type {
  AnalysisSession,
  DetectionRecord,
  HeatmapData,
  IncidentRecord,
  ReviewStatus,
  SafetyEvent,
  SessionMetrics,
  SOSSimulationRecord,
  VideoFileRecord,
  WsProgressMessage,
} from './types/api';
import { api } from './services/api';
import { useAnalysisWs } from './hooks/useAnalysisWs';
import {
  computeDemoSnapshot,
  DEMO_DURATION_SEC,
  DEMO_SCENARIOS,
  type DemoEventReviewMap,
  type DemoScenarioId,
  type DemoSosMap,
} from './services/demoSimulation';
import { DashboardPage, type DashboardDataMode } from './pages/DashboardPage';
import { UploadAnalysisPage } from './pages/UploadAnalysisPage';
import { IncidentsPage } from './pages/IncidentsPage';
import { ReportsPage } from './pages/ReportsPage';
import { SettingsPage } from './pages/SettingsPage';
import { AboutPage } from './pages/AboutPage';

type NavPage = 'dashboard' | 'upload' | 'incidents' | 'reports' | 'settings' | 'about';

function BrandLogo() {
  return (
    <svg viewBox="0 0 48 48" className="w-10 h-10 shrink-0" aria-hidden="true">
      <defs>
        <linearGradient id="vkShield" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0%" stopColor="#38bdf8" />
          <stop offset="100%" stopColor="#1d4ed8" />
        </linearGradient>
      </defs>
      <path
        d="M24 3L6 10v13c0 11 7.6 19.6 18 22 10.4-2.4 18-11 18-22V10L24 3z"
        fill="rgba(8, 28, 64, 0.9)"
        stroke="url(#vkShield)"
        strokeWidth="3"
      />
      <path
        d="M15 26l2.4-7h13.2l2.4 7v7h-3v-2H18v2h-3v-7zm4-5l-1.3 4h12.6L29 21H19zm-1 7.5a1.5 1.5 0 103 0 1.5 1.5 0 00-3 0zm9 0a1.5 1.5 0 103 0 1.5 1.5 0 00-3 0z"
        fill="#bae6fd"
      />
    </svg>
  );
}

const NAV_ITEMS: Array<{ id: NavPage; label: string; icon: typeof Home }> = [
  { id: 'dashboard', label: 'Dashboard', icon: Home },
  { id: 'upload', label: 'New Analysis', icon: Play },
  { id: 'incidents', label: 'Incidents', icon: AlertTriangle },
  { id: 'reports', label: 'Reports', icon: FileText },
  { id: 'settings', label: 'Settings', icon: Settings },
  { id: 'about', label: 'About', icon: Info },
];

export default function App() {
  const [page, setPage] = useState<NavPage>('dashboard');
  const [dataMode, setDataMode] = useState<DashboardDataMode>('actual');
  const [clock, setClock] = useState(new Date());
  const [defaultSpeedLimit, setDefaultSpeedLimit] = useState(60);

  // ---- ACTUAL PROCESSING MODE STATE (strictly real backend SQLite records) ----
  const [sessions, setSessions] = useState<AnalysisSession[]>([]);
  const [videos, setVideos] = useState<VideoFileRecord[]>([]);
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null);
  const [activeSession, setActiveSession] = useState<AnalysisSession | null>(null);
  const [metrics, setMetrics] = useState<SessionMetrics | null>(null);
  const [detections, setDetections] = useState<DetectionRecord[]>([]);
  const [events, setEvents] = useState<SafetyEvent[]>([]);
  const [incidents, setIncidents] = useState<IncidentRecord[]>([]);
  const [heatmap, setHeatmap] = useState<HeatmapData | null>(null);
  const [heatmapCategory, setHeatmapCategory] = useState('all');
  const [seekRequest, setSeekRequest] = useState<{ timestampSec: number; nonce: number } | null>(
    null
  );
  const [backendOnline, setBackendOnline] = useState<boolean | null>(null);
  const [sosLog, setSosLog] = useState<SOSSimulationRecord[]>([]);
  const [sosError, setSosError] = useState<string | null>(null);
  const [demoSosLog, setDemoSosLog] = useState<SOSSimulationRecord[]>([]);

  // ---- DEMO SIMULATION MODE STATE (100% isolated deterministic synthetic state) ----
  const [demoScenarioId, setDemoScenarioId] = useState<DemoScenarioId>('junction_uncalibrated');
  const [simTimeSec, setSimTimeSec] = useState(12);
  const [simIsPlaying, setSimIsPlaying] = useState(false);
  const [simSpeed, setSimSpeed] = useState(1);
  const [simHistoryClearedAt, setSimHistoryClearedAt] = useState(0);
  const [simCalibratedScenario, setSimCalibratedScenario] = useState(false);
  const [simReviews, setSimReviews] = useState<DemoEventReviewMap>({});
  const [simSosMap, setSimSosMap] = useState<DemoSosMap>({});
  const demoSosTimers = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());

  // Clean up demo SOS timers on unmount
  useEffect(() => {
    const timers = demoSosTimers.current;
    return () => {
      for (const t of timers.values()) clearTimeout(t);
      timers.clear();
    };
  }, []);

  // Advance deterministic simulation clock smoothly and loop seamlessly while playing
  useEffect(() => {
    if (dataMode !== 'demo' || !simIsPlaying) return;
    const intervalMs = 100;
    const id = setInterval(() => {
      setSimTimeSec((prev) => {
        const next = prev + (intervalMs / 1000) * simSpeed;
        if (next >= DEMO_DURATION_SEC) {
          return 0.5; // seamless continuous loop so analytics stay visibly live
        }
        return Number(next.toFixed(2));
      });
    }, intervalMs);
    return () => clearInterval(id);
  }, [dataMode, simIsPlaying, simSpeed]);

  // Preserve any active Demo SOS countdown/mock record even if the timeline loops past 36s
  const [pinnedDemoIncident, setPinnedDemoIncident] = useState<IncidentRecord | null>(null);

  const demoSnapshot = useMemo(
    () =>
      computeDemoSnapshot({
        scenarioId: demoScenarioId,
        simTimeSec,
        heatmapCategory,
        reviews: simReviews,
        sosMap: simSosMap,
        historyClearedAtSec: simHistoryClearedAt,
        calibratedScenario: simCalibratedScenario,
        speedLimitKmh: defaultSpeedLimit,
      }),
    [
      demoScenarioId,
      simTimeSec,
      heatmapCategory,
      simReviews,
      simSosMap,
      simHistoryClearedAt,
      simCalibratedScenario,
      defaultSpeedLimit,
    ]
  );

  const activeDemoIncidents = useMemo(() => {
    const list = demoSnapshot.incidents;
    if (!pinnedDemoIncident) return list;
    const sos = simSosMap[pinnedDemoIncident.id];
    if (!sos || (sos.state !== 'countdown' && sos.state !== 'sent_simulated')) return list;
    if (list.some((i) => i.id === pinnedDemoIncident.id)) return list;
    return [{ ...pinnedDemoIncident, sosSimulation: sos }, ...list];
  }, [demoSnapshot.incidents, pinnedDemoIncident, simSosMap]);

  // Live header clock
  useEffect(() => {
    const id = setInterval(() => setClock(new Date()), 1000);
    return () => clearInterval(id);
  }, []);

  type StaticBundleEntry = {
    session: AnalysisSession;
    video: VideoFileRecord;
    metrics: SessionMetrics;
    detections: DetectionRecord[];
    events: SafetyEvent[];
    incidents: IncidentRecord[];
    heatmap: HeatmapData;
    heatmapsByCategory?: Record<string, HeatmapData>;
  };
  const staticSnapshotRef = useRef<StaticBundleEntry[] | null>(null);

  const loadStaticFallback = useCallback(async () => {
    try {
      const res = await fetch('/assets/preanalyzed_snapshot.json');
      if (!res.ok) return false;
      const data = (await res.json()) as { sessions?: StaticBundleEntry[] };
      const list = Array.isArray(data.sessions) ? data.sessions : [];
      if (list.length === 0) return false;
      staticSnapshotRef.current = list;
      setSessions(list.map((e) => e.session));
      setVideos(list.map((e) => e.video));
      setActiveSessionId((prev) => prev || list[0].session.id);
      return true;
    } catch {
      return false;
    }
  }, []);

  const refreshCatalog = useCallback(async () => {
    const [hRes, sRes, vRes] = await Promise.allSettled([
      api.health(),
      api.listSessions(),
      api.listVideos(),
    ]);

    const okHealth = hRes.status === 'fulfilled' && Boolean(hRes.value.ok);
    const sessList = sRes.status === 'fulfilled' && Array.isArray(sRes.value) ? sRes.value : [];
    const vidList = vRes.status === 'fulfilled' && Array.isArray(vRes.value) ? vRes.value : [];

    setBackendOnline(okHealth);

    if (sessList.length > 0) {
      staticSnapshotRef.current = null;
      setSessions(sessList);
      setVideos(vidList);
      const defaultSession =
        sessList.find((s) => s.video?.fileAvailable !== false) || sessList[0] || null;
      setActiveSessionId((prev) => prev || defaultSession?.id || null);
      return;
    }

    // Backend unreachable (e.g. static deploy without Node/DB) OR returned empty list:
    // display the exact real pre-analyzed videos bundled under /assets/.
    await loadStaticFallback();
  }, [loadStaticFallback]);

  useEffect(() => {
    void refreshCatalog();
  }, [refreshCatalog]);

  const loadSessionBundle = useCallback(
    async (sessionId: string, cat = heatmapCategory) => {
      if (staticSnapshotRef.current) {
        const entry = staticSnapshotRef.current.find((e) => e.session.id === sessionId);
        if (entry) {
          setActiveSession(entry.session);
          setMetrics(entry.metrics);
          setDetections(entry.detections);
          setEvents(entry.events);
          setIncidents(entry.incidents);
          setHeatmap(entry.heatmapsByCategory?.[cat] || entry.heatmap);
          setSosLog([]);
          return;
        }
      }
      try {
        const [sess, m, dets, evts, incs, hm, sLog] = await Promise.all([
          api.getSession(sessionId),
          api.getMetrics(sessionId),
          api.getDetections(sessionId),
          api.getEvents(sessionId),
          api.listIncidents(sessionId),
          api.getHeatmap(sessionId, cat),
          api.getSosLog(sessionId).catch(() => []),
        ]);
        setActiveSession(sess);
        setMetrics(m);
        setDetections(dets);
        setEvents(evts);
        setIncidents(incs);
        setHeatmap(hm);
        setSosLog(sLog);
        setSessions((prev) => {
          const exists = prev.some((s) => s.id === sess.id);
          return exists ? prev.map((s) => (s.id === sess.id ? sess : s)) : [sess, ...prev];
        });
      } catch {
        const entry = staticSnapshotRef.current?.find((e) => e.session.id === sessionId);
        if (entry) {
          setActiveSession(entry.session);
          setMetrics(entry.metrics);
          setDetections(entry.detections);
          setEvents(entry.events);
          setIncidents(entry.incidents);
          setHeatmap(entry.heatmapsByCategory?.[cat] || entry.heatmap);
          return;
        }
        // If live API suddenly failed for a bundled session, attempt static fallback load
        const loaded = await loadStaticFallback();
        if (loaded && staticSnapshotRef.current) {
          const fallbackEntry = staticSnapshotRef.current.find((e) => e.session.id === sessionId);
          if (fallbackEntry) {
            setActiveSession(fallbackEntry.session);
            setMetrics(fallbackEntry.metrics);
            setDetections(fallbackEntry.detections);
            setEvents(fallbackEntry.events);
            setIncidents(fallbackEntry.incidents);
            setHeatmap(fallbackEntry.heatmapsByCategory?.[cat] || fallbackEntry.heatmap);
          }
        }
      }
    },
    [heatmapCategory, loadStaticFallback]
  );

  useEffect(() => {
    if (!activeSessionId) {
      setActiveSession(null);
      setMetrics(null);
      setDetections([]);
      setEvents([]);
      setIncidents([]);
      setHeatmap(null);
      return;
    }
    void loadSessionBundle(activeSessionId, heatmapCategory);
  }, [activeSessionId, heatmapCategory, loadSessionBundle]);

  // WebSocket real-time updates for Actual Processing Mode
  const handleWsMessage = useCallback(
    (msg: WsProgressMessage) => {
      if (msg.sessionId !== activeSessionId) return;

      if (msg.type === 'status' || msg.type === 'progress') {
        setActiveSession((prev) =>
          prev
            ? {
                ...prev,
                status: msg.status || prev.status,
                progress: msg.progress ?? prev.progress,
                currentStage: msg.stage || prev.currentStage,
                currentTimestampSec: msg.currentTimestampSec ?? prev.currentTimestampSec,
                framesProcessed: msg.framesProcessed ?? prev.framesProcessed,
                framesTotal: msg.framesTotal ?? prev.framesTotal,
              }
            : prev
        );
      } else if (msg.type === 'event' && msg.event) {
        setEvents((prev) =>
          prev.some((e) => e.id === msg.event!.id) ? prev : [...prev, msg.event!]
        );
      } else if (msg.type === 'completed') {
        void loadSessionBundle(msg.sessionId, heatmapCategory);
      } else if (msg.type === 'error') {
        setActiveSession((prev) =>
          prev
            ? {
                ...prev,
                status: 'failed',
                currentStage: msg.stage || 'Processing failed',
                errorMessage: msg.error || 'Video analysis failed.',
              }
            : prev
        );
      } else if (msg.type === 'sos' && msg.sos) {
        setIncidents((prev) =>
          prev.map((inc) =>
            inc.id === msg.sos!.incidentId ? { ...inc, sosSimulation: msg.sos! } : inc
          )
        );
        setSosLog((prev) => [msg.sos!, ...prev.filter((x) => x.id !== msg.sos!.id)].slice(0, 40));
      }
    },
    [activeSessionId, heatmapCategory, loadSessionBundle]
  );

  useAnalysisWs(activeSessionId, handleWsMessage);

  // Fallback poll while real session is queued/processing
  useEffect(() => {
    if (!activeSessionId) return;
    if (activeSession?.status !== 'queued' && activeSession?.status !== 'processing') return;
    const id = setInterval(() => {
      void loadSessionBundle(activeSessionId, heatmapCategory);
    }, 2500);
    return () => clearInterval(id);
  }, [activeSessionId, activeSession?.status, heatmapCategory, loadSessionBundle]);

  const handleSessionStarted = (sess: AnalysisSession) => {
    setDataMode('actual'); // always return to Actual Processing Mode when launching real video analysis
    setSessions((prev) => [sess, ...prev.filter((s) => s.id !== sess.id)]);
    setActiveSessionId(sess.id);
    setActiveSession(sess);
    setMetrics(null);
    setDetections([]);
    setEvents([]);
    setIncidents([]);
    setHeatmap(null);
    setSosLog([]);
    setSosError(null);
    setSeekRequest(null);
    setPage('dashboard');
  };

  const handleSeekToEvent = (timestampSec: number) => {
    if (dataMode === 'demo') {
      setSimTimeSec(Math.max(0, Math.min(DEMO_DURATION_SEC, timestampSec)));
    } else {
      setSeekRequest({ timestampSec, nonce: Date.now() });
    }
    setPage('dashboard');
  };

  // Mode-aware Review & SOS handlers (strictly isolated!)
  const handleReviewEvent = async (eventId: string, status: ReviewStatus, note: string) => {
    if (dataMode === 'demo') {
      setSimReviews((prev) => ({ ...prev, [eventId]: { status, note: note || null } }));
      return;
    }
    const updated = await api.reviewEvent(eventId, status, note);
    setEvents((prev) => prev.map((e) => (e.id === updated.id ? updated : e)));
    if (activeSessionId) {
      const incs = await api.listIncidents(activeSessionId);
      setIncidents(incs);
    }
  };

  const handleStartSos = async (incidentId: string) => {
    setSosError(null);
    if (dataMode === 'demo') {
      const target =
        activeDemoIncidents.find((i) => i.id === incidentId) || pinnedDemoIncident;
      if (!target || target.reviewStatus !== 'confirmed') {
        setSosError('Operator confirmation required before launching SOS countdown.');
        return;
      }
      const existing = simSosMap[incidentId];
      if (existing && (existing.state === 'countdown' || existing.state === 'sent_simulated')) {
        setSosError('Duplicate SOS prevented: an alert is already active or recorded.');
        return;
      }

      const prevTimer = demoSosTimers.current.get(incidentId);
      if (prevTimer) clearTimeout(prevTimer);
      setPinnedDemoIncident(target);

      const now = new Date();
      const endsAt = new Date(now.getTime() + 10000);
      const record: SOSSimulationRecord = {
        id: `demo_sos_${Date.now()}`,
        incidentId,
        sessionId: 'DEMO-SIM-20261225',
        state: 'countdown',
        countdownSeconds: 10,
        startedAt: now.toISOString(),
        endsAt: endsAt.toISOString(),
        cancelledAt: null,
        sentAt: null,
        simulatedPayload: null,
        updatedAt: now.toISOString(),
      };
      setSimSosMap((prev) => ({ ...prev, [incidentId]: record }));
      setDemoSosLog((prev) => [record, ...prev].slice(0, 40));

      const timer = setTimeout(() => {
        const sentAt = new Date().toISOString();
        const completedRec: SOSSimulationRecord = {
          ...record,
          state: 'sent_simulated',
          sentAt,
          simulatedPayload: 'DEMO MODE — MOCK SOS ALERT ONLY (NO REAL CALL OR SMS SENT)',
          updatedAt: sentAt,
        };
        setSimSosMap((prev) => {
          const cur = prev[incidentId];
          if (!cur || cur.state !== 'countdown') return prev;
          return { ...prev, [incidentId]: completedRec };
        });
        setDemoSosLog((prev) =>
          [completedRec, ...prev.filter((x) => x.id !== completedRec.id)].slice(0, 40)
        );
        demoSosTimers.current.delete(incidentId);
      }, 10000);
      demoSosTimers.current.set(incidentId, timer);
      return;
    }

    try {
      const sos = await api.startSos(incidentId);
      setIncidents((prev) =>
        prev.map((inc) => (inc.id === incidentId ? { ...inc, sosSimulation: sos } : inc))
      );
      setSosLog((prev) => [sos, ...prev.filter((x) => x.id !== sos.id)].slice(0, 40));
    } catch (err: unknown) {
      setSosError(err instanceof Error ? err.message : 'Unable to start SOS simulation.');
    }
  };

  const handleCancelSos = async (incidentId: string) => {
    setSosError(null);
    if (dataMode === 'demo') {
      const prevTimer = demoSosTimers.current.get(incidentId);
      if (prevTimer) {
        clearTimeout(prevTimer);
        demoSosTimers.current.delete(incidentId);
      }
      const nowIso = new Date().toISOString();
      setSimSosMap((prev) => {
        const cur = prev[incidentId];
        if (!cur) return prev;
        const cancelled: SOSSimulationRecord = {
          ...cur,
          state: 'cancelled',
          cancelledAt: nowIso,
          updatedAt: nowIso,
        };
        setDemoSosLog((log) => [cancelled, ...log.filter((x) => x.id !== cancelled.id)].slice(0, 40));
        return { ...prev, [incidentId]: cancelled };
      });
      return;
    }

    try {
      const sos = await api.cancelSos(incidentId);
      setIncidents((prev) =>
        prev.map((inc) => (inc.id === incidentId ? { ...inc, sosSimulation: sos } : inc))
      );
      setSosLog((prev) => [sos, ...prev.filter((x) => x.id !== sos.id)].slice(0, 40));
    } catch (err: unknown) {
      setSosError(err instanceof Error ? err.message : 'Unable to cancel SOS simulation.');
    }
  };

  const handleConfirmIncident = (eventId: string) => {
    setSosError(null);
    void handleReviewEvent(eventId, 'confirmed', 'Confirmed from dashboard SOS panel');
  };

  const handleDemoScenarioChange = (scenarioId: DemoScenarioId) => {
    const meta = DEMO_SCENARIOS.find((s) => s.id === scenarioId);
    setDemoScenarioId(scenarioId);
    setSimHistoryClearedAt(0);
    setSimReviews({});
    setSimSosMap({});
    setDemoSosLog([]);
    setSosError(null);
    setPinnedDemoIncident(null);
    setSimTimeSec(8);
    setSimCalibratedScenario(Boolean(meta?.calibrated));
    setSimIsPlaying(true); // immediately run live when user picks a scenario
  };

  const handleDemoReset = () => {
    setSimIsPlaying(false);
    for (const t of demoSosTimers.current.values()) clearTimeout(t);
    demoSosTimers.current.clear();
    const meta = DEMO_SCENARIOS.find((s) => s.id === demoScenarioId);
    setSimTimeSec(0);
    setSimHistoryClearedAt(0);
    setSimReviews({});
    setSimSosMap({});
    setDemoSosLog([]);
    setSosError(null);
    setPinnedDemoIncident(null);
    setSimCalibratedScenario(Boolean(meta?.calibrated));
  };

  const handleDemoClearHistory = () => {
    setSimHistoryClearedAt(simTimeSec);
    setSimReviews({});
    setSimSosMap({});
    setDemoSosLog([]);
    setSosError(null);
    setPinnedDemoIncident(null);
  };

  const isDemo = dataMode === 'demo';
  const statusText = isDemo
    ? simIsPlaying
      ? 'DEMO MODE · Running'
      : 'DEMO MODE · Paused'
    : activeSession
    ? activeSession.status === 'processing'
      ? 'Analysis in Progress…'
      : activeSession.status.charAt(0).toUpperCase() + activeSession.status.slice(1)
    : 'Idle';

  const statusColor = isDemo
    ? 'bg-amber-950/80 border-amber-400/70 text-amber-200'
    : activeSession?.status === 'processing' || activeSession?.status === 'queued'
    ? 'bg-emerald-950/70 border-emerald-500/60 text-emerald-300'
    : activeSession?.status === 'completed'
    ? 'bg-sky-950/70 border-cyan-500/60 text-cyan-200'
    : activeSession?.status === 'failed'
    ? 'bg-red-950/70 border-red-500/60 text-red-200'
    : 'bg-slate-900/80 border-slate-600/60 text-slate-300';

  const statusDot = isDemo
    ? 'bg-amber-400'
    : activeSession?.status === 'processing' || activeSession?.status === 'queued'
    ? 'bg-emerald-400'
    : activeSession?.status === 'completed'
    ? 'bg-cyan-400'
    : activeSession?.status === 'failed'
    ? 'bg-red-500'
    : 'bg-slate-400';

  const footerProgress = isDemo
    ? Math.round((simTimeSec / DEMO_DURATION_SEC) * 100)
    : activeSession?.progress ?? 0;

  return (
    <div className="min-h-screen flex flex-col bg-[#040b1a] text-slate-100">
      {/* Top Header */}
      <header className="h-[68px] px-4 lg:px-5 flex items-center justify-between gap-4 border-b border-sky-500/30 bg-[#051026]/95 shrink-0">
        <div className="flex items-center gap-3.5 min-w-0">
          <BrandLogo />
          <div className="min-w-0">
            <div className="font-display text-xl lg:text-[26px] font-bold tracking-tight text-white leading-none truncate">
              VahanKavach-Pulse
            </div>
            <div className="text-[11px] lg:text-xs text-slate-300 mt-0.5 truncate">
              See the Risk. Warn in Time. Support a Faster Response.
            </div>
          </div>

          <div className="hidden lg:block h-8 w-px bg-sky-500/30 mx-2 shrink-0" />
          <div className="hidden lg:block leading-tight shrink-0">
            <div className="text-sm font-medium text-white">IIT Madras CoERS</div>
            <div className="text-xs text-slate-300">Road Safety Hackathon</div>
          </div>
        </div>

        <div className="flex items-center gap-2.5 lg:gap-3 shrink-0">
          {/* Header Processing Mode Selector */}
          <div className="flex items-center gap-0.5 bg-[#040b1a] border border-sky-500/35 rounded-lg p-0.5">
            <button
              type="button"
              onClick={() => {
                setDataMode('actual');
                setSimIsPlaying(false);
                setSosError(null);
              }}
              className={`flex items-center gap-1 px-2.5 py-1 rounded text-[11px] font-semibold transition-colors whitespace-nowrap ${
                !isDemo ? 'bg-sky-600/85 text-white' : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              <ShieldCheck className="w-3.5 h-3.5" />
              <span className="hidden sm:inline">Actual</span>
            </button>
            <button
              type="button"
              onClick={() => {
                setDataMode('demo');
                setSimIsPlaying(true);
                setSosError(null);
              }}
              className={`flex items-center gap-1 px-2.5 py-1 rounded text-[11px] font-semibold transition-colors whitespace-nowrap ${
                isDemo ? 'bg-amber-500/90 text-[#04101f]' : 'text-slate-400 hover:text-amber-200'
              }`}
            >
              <FlaskConical className="w-3.5 h-3.5" />
              <span className="hidden sm:inline">Demo Sim</span>
            </button>
          </div>

          <div
            className={`hidden md:flex items-center gap-2 px-3 py-1 rounded-full border text-[11px] font-medium ${statusColor}`}
          >
            <span className={`w-2 h-2 rounded-full ${statusDot}`} />
            <span className="whitespace-nowrap">{statusText}</span>
          </div>

          <div className="hidden xl:flex flex-col items-end leading-tight font-mono tabular-nums">
            <span className="text-sm font-semibold text-white">
              {clock.toLocaleTimeString([], { hour12: false })}
            </span>
            <span className="text-[10px] text-slate-400">
              {clock.toLocaleDateString([], { day: '2-digit', month: 'short', year: 'numeric' })}
            </span>
          </div>

          <button
            type="button"
            onClick={() => setPage('settings')}
            aria-label="Open Settings"
            className="w-9 h-9 rounded-full flex items-center justify-center border border-sky-500/30 bg-[#0b1f3f] text-slate-200 hover:border-cyan-400 hover:text-white transition-colors"
          >
            <Settings className="w-4 h-4" />
          </button>

          <button
            type="button"
            onClick={() => setPage('about')}
            aria-label="About VahanKavach-Pulse"
            className="w-9 h-9 rounded-full flex items-center justify-center bg-sky-600/80 border border-cyan-300/60 text-white hover:bg-sky-500 transition-colors"
          >
            <User className="w-4 h-4" />
          </button>
        </div>
      </header>

      {/* Body: Left Sidebar + Main Content */}
      <div className="flex flex-1 min-h-0">
        <aside className="w-[64px] md:w-[164px] border-r border-sky-500/25 bg-[#040d20]/95 flex flex-col justify-between p-2.5 shrink-0">
          <nav className="space-y-1.5" aria-label="Primary">
            {NAV_ITEMS.map((item) => {
              const Icon = item.icon;
              const isActive = page === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => setPage(item.id)}
                  className={`w-full flex items-center gap-2.5 px-3 py-2.5 rounded-lg text-xs font-medium transition-all ${
                    isActive
                      ? 'vk-nav-active text-white'
                      : 'text-slate-300 hover:text-white hover:bg-sky-500/10 border border-transparent'
                  }`}
                >
                  <Icon
                    className={`w-4 h-4 shrink-0 ${isActive ? 'text-cyan-300' : 'text-slate-400'}`}
                  />
                  <span className="hidden md:inline whitespace-nowrap truncate">{item.label}</span>
                </button>
              );
            })}
          </nav>

          {/* Subtle curved road motif matching reference screenshot */}
          <div className="hidden md:block pt-4 mt-4 border-t border-sky-500/15">
            <svg viewBox="0 0 140 52" className="w-full h-12 mb-1.5" aria-hidden="true">
              <path
                d="M-4 46 C 35 12, 72 30, 144 6"
                fill="none"
                stroke="rgba(56,189,248,0.4)"
                strokeWidth="2"
              />
              <path
                d="M-4 50 C 42 18, 78 36, 144 14"
                fill="none"
                stroke="rgba(37,99,235,0.55)"
                strokeWidth="3"
              />
              <path
                d="M-4 44 C 28 38, 62 40, 96 42"
                fill="none"
                stroke="#f97316"
                strokeWidth="2"
                opacity="0.85"
              />
              <path
                d="M-4 48 C 28 42, 62 44, 96 46"
                fill="none"
                stroke="#22c55e"
                strokeWidth="2"
                opacity="0.85"
              />
            </svg>
            <div className="text-[11px] font-semibold text-white leading-tight">
              Safer Roads.
              <br />A Smarter India.
            </div>
          </div>
        </aside>

        <main className="flex-1 min-w-0 p-3.5 lg:p-4 overflow-y-auto vk-scroll">
          {page === 'dashboard' && (
            <DashboardPage
              dataMode={dataMode}
              onDataModeChange={(m) => {
                setDataMode(m);
                if (m === 'demo') setSimIsPlaying(true); // visibly alive immediately upon switching!
                else setSimIsPlaying(false);
              }}
              sessions={sessions}
              activeSessionId={activeSessionId}
              onSelectSession={(id) => {
                setDataMode('actual');
                setActiveSessionId(id);
              }}
              session={activeSession}
              metrics={metrics}
              detections={detections}
              events={events}
              incidents={incidents}
              heatmap={heatmap}
              seekRequest={seekRequest}
              sosLog={isDemo ? demoSosLog : sosLog}
              sosError={sosError}
              demoScenarioId={demoScenarioId}
              onDemoScenarioChange={handleDemoScenarioChange}
              demoSnapshot={
                activeDemoIncidents === demoSnapshot.incidents
                  ? demoSnapshot
                  : { ...demoSnapshot, incidents: activeDemoIncidents }
              }
              demoIsPlaying={simIsPlaying}
              demoSimSpeed={simSpeed}
              demoCalibratedScenario={simCalibratedScenario}
              onDemoTogglePlay={() => setSimIsPlaying((p) => !p)}
              onDemoReset={handleDemoReset}
              onDemoClearHistory={handleDemoClearHistory}
              onDemoSeek={(sec) => setSimTimeSec(sec)}
              onDemoSpeedChange={setSimSpeed}
              onDemoCalibratedToggle={setSimCalibratedScenario}
              heatmapCategory={heatmapCategory}
              onHeatmapCategoryChange={setHeatmapCategory}
              onSeekToEvent={handleSeekToEvent}
              onNavigate={(target) => setPage(target)}
              onStartSos={handleStartSos}
              onCancelSos={handleCancelSos}
              onConfirmIncident={handleConfirmIncident}
            />
          )}

          {page === 'upload' && (
            <UploadAnalysisPage
              onSessionStarted={handleSessionStarted}
              defaultSpeedLimit={defaultSpeedLimit}
              recentVideos={videos}
              onVideosUpdated={() => void refreshCatalog()}
              onViewPreAnalyzed={() => {
                setDataMode('actual');
                const playable =
                  sessions.find((s) => s.status === 'completed' && s.video?.fileAvailable !== false) ||
                  sessions[0];
                if (playable) setActiveSessionId(playable.id);
                setPage('dashboard');
              }}
            />
          )}

          {page === 'incidents' && (
            <div className="space-y-3">
              {isDemo && (
                <div className="px-3.5 py-2 rounded-lg bg-amber-950/75 border border-amber-400/65 text-xs font-mono font-semibold text-amber-200 flex items-center justify-between gap-2">
                  <span>DEMO MODE — SIMULATED DATA (Events and SOS below are synthetic)</span>
                  <button
                    type="button"
                    onClick={() => setDataMode('actual')}
                    className="underline text-amber-100 hover:text-white font-sans font-medium"
                  >
                    Switch to Actual Mode
                  </button>
                </div>
              )}
              <IncidentsPage
                events={isDemo ? demoSnapshot.events : events}
                incidents={isDemo ? activeDemoIncidents : incidents}
                sosError={sosError}
                onReviewEvent={handleReviewEvent}
                onStartSos={handleStartSos}
                onCancelSos={handleCancelSos}
                onSeekToDashboard={handleSeekToEvent}
              />
            </div>
          )}

          {page === 'reports' && (
            <ReportsPage
              sessions={sessions}
              activeSessionId={activeSessionId}
              onSelectSession={(id) => {
                setDataMode('actual');
                setActiveSessionId(id);
              }}
            />
          )}

          {page === 'settings' && (
            <SettingsPage
              defaultSpeedLimit={defaultSpeedLimit}
              onDefaultSpeedLimitChange={setDefaultSpeedLimit}
              sessions={sessions}
              activeSessionId={activeSessionId}
              onSelectSession={(id) => {
                setDataMode('actual');
                setActiveSessionId(id);
                setPage('dashboard');
              }}
            />
          )}

          {page === 'about' && <AboutPage />}
        </main>
      </div>

      {/* Bottom Status Bar */}
      <footer className="h-9 px-4 border-t border-sky-500/25 bg-[#040c1e]/98 flex items-center justify-between gap-4 text-[11px] shrink-0">
        <div className="flex items-center gap-3 min-w-0">
          {isDemo ? (
            <span className="font-mono font-semibold text-amber-300 whitespace-nowrap">
              DEMO MODE — SIMULATED DATA
            </span>
          ) : (
            <span
              className={`font-semibold whitespace-nowrap ${
                backendOnline === false ? 'text-red-400' : 'text-emerald-400'
              }`}
            >
              {backendOnline === false ? 'Backend Unreachable' : 'Backend Ready'}
            </span>
          )}
          <span className="text-sky-500/40 hidden sm:inline">|</span>
          <span className="text-slate-300 hidden sm:inline truncate">
            {isDemo
              ? 'Deterministic Seed Engine (Fixed seed 20261225)'
              : activeSession?.engineLabel || 'Local CV (RT-DETR + ByteTrack) · FFmpeg · SQLite'}
          </span>
        </div>

        <div className="hidden md:flex items-center gap-2.5 flex-1 max-w-md">
          <span className="text-slate-300 font-mono tabular-nums whitespace-nowrap">
            {isDemo
              ? `Sim Progress: ${footerProgress}%`
              : activeSession
              ? `${activeSession.status === 'processing' ? 'Processing' : activeSession.status}: ${footerProgress}%`
              : 'Idle'}
          </span>
          <div className="flex-1 h-2 rounded-full bg-[#0d1f3d] overflow-hidden border border-sky-500/25">
            <div
              className={`h-full transition-all duration-200 ${
                isDemo
                  ? 'bg-gradient-to-r from-amber-500 to-yellow-300'
                  : 'bg-gradient-to-r from-blue-600 to-cyan-400'
              }`}
              style={{ width: `${footerProgress}%` }}
            />
          </div>
        </div>

        <div className="font-mono text-slate-300 tabular-nums whitespace-nowrap shrink-0">
          Session ID: {isDemo ? 'DEMO-SIM-20261225' : activeSession?.id || 'None'}
        </div>
      </footer>
    </div>
  );
}
