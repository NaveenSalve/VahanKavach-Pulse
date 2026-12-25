import {
  Activity,
  AlertTriangle,
  Bike,
  Car,
  FlaskConical,
  Footprints,
  ShieldCheck,
  Upload,
} from 'lucide-react';
import type {
  AnalysisSession,
  DetectionRecord,
  HeatmapData,
  IncidentRecord,
  SafetyEvent,
  SessionMetrics,
  SOSSimulationRecord,
} from '../types/api';
import {
  DEMO_SCENARIOS,
  type DemoScenarioId,
  type DemoSnapshot,
} from '../services/demoSimulation';
import { VideoAnalysisPlayer } from '../components/VideoPlayer/VideoAnalysisPlayer';
import { DemoSimulationCanvas } from '../components/VideoPlayer/DemoSimulationCanvas';
import { TrajectoryHeatmap } from '../components/Heatmap/TrajectoryHeatmap';
import { SpeedAnalysisChart } from '../components/SpeedChart/SpeedAnalysisChart';
import { DetectionStatsPanel } from '../components/AnalyticsPanel/DetectionStatsPanel';
import { EventTimelinePanel } from '../components/EventTimeline/EventTimelinePanel';
import { BlindZoneMonitorPanel } from '../components/BlindZoneMonitor/BlindZoneMonitorPanel';
import { SOSSimulationPanel } from '../components/SOSSimulation/SOSSimulationPanel';

export type DashboardDataMode = 'actual' | 'demo';

interface DashboardPageProps {
  dataMode: DashboardDataMode;
  onDataModeChange: (mode: DashboardDataMode) => void;

  // Actual Processing Mode props (strictly real backend SQLite data)
  sessions: AnalysisSession[];
  activeSessionId: string | null;
  onSelectSession: (sessionId: string) => void;
  session: AnalysisSession | null;
  metrics: SessionMetrics | null;
  detections: DetectionRecord[];
  events: SafetyEvent[];
  incidents: IncidentRecord[];
  heatmap: HeatmapData | null;
  seekRequest: { timestampSec: number; nonce: number } | null;
  sosLog: SOSSimulationRecord[];
  sosError: string | null;

  // Demo Simulation Mode props (strictly deterministic synthetic data)
  demoScenarioId: DemoScenarioId;
  onDemoScenarioChange: (scenarioId: DemoScenarioId) => void;
  demoSnapshot: DemoSnapshot;
  demoIsPlaying: boolean;
  demoSimSpeed: number;
  demoCalibratedScenario: boolean;
  onDemoTogglePlay: () => void;
  onDemoReset: () => void;
  onDemoClearHistory: () => void;
  onDemoSeek: (sec: number) => void;
  onDemoSpeedChange: (speed: number) => void;
  onDemoCalibratedToggle: (enabled: boolean) => void;

  // Shared UI controls
  heatmapCategory: string;
  onHeatmapCategoryChange: (cat: string) => void;
  onSeekToEvent: (ts: number) => void;
  onNavigate: (page: 'upload' | 'incidents' | 'reports' | 'settings' | 'about') => void;
  onStartSos: (incidentId: string) => void;
  onCancelSos: (incidentId: string) => void;
  onConfirmIncident: (eventId: string) => void;
}

export function DashboardPage({
  dataMode,
  onDataModeChange,
  sessions,
  activeSessionId,
  onSelectSession,
  session,
  metrics,
  detections,
  events,
  incidents,
  heatmap,
  seekRequest,
  sosLog,
  sosError,
  demoScenarioId,
  onDemoScenarioChange,
  demoSnapshot,
  demoIsPlaying,
  demoSimSpeed,
  demoCalibratedScenario,
  onDemoTogglePlay,
  onDemoReset,
  onDemoClearHistory,
  onDemoSeek,
  onDemoSpeedChange,
  onDemoCalibratedToggle,
  heatmapCategory,
  onHeatmapCategoryChange,
  onSeekToEvent,
  onNavigate,
  onStartSos,
  onCancelSos,
  onConfirmIncident,
}: DashboardPageProps) {
  const isDemo = dataMode === 'demo';

  // Strictly isolate Actual vs Demo metrics — never mix them!
  const activeMetrics = isDemo ? demoSnapshot.metrics : metrics;
  const activeEvents = isDemo ? demoSnapshot.events : events;
  const activeIncidents = isDemo ? demoSnapshot.incidents : incidents;
  const activeHeatmap = isDemo ? demoSnapshot.heatmap : heatmap;
  const blindZoneSession = isDemo ? demoSnapshot.syntheticSession : session;

  // 5 Live Analytics KPIs: Vehicles, Two-Wheelers, Pedestrians, Active Tracks, Risk Events
  const cat = activeMetrics?.categoryCounts;
  const vehicleCount = cat
    ? cat.car.uniqueTracks + cat.bus.uniqueTracks + cat.truck.uniqueTracks
    : null;
  const twoWheelerCount = cat
    ? cat.motorcycle.uniqueTracks + cat.bicycle.uniqueTracks
    : null;
  const pedestrianCount = cat ? cat.person.uniqueTracks : null;
  const activeTracksCount = isDemo
    ? demoSnapshot.activeObjects.length
    : activeMetrics
    ? activeMetrics.uniqueTrackedObjects
    : null;
  const riskEventsCount = activeMetrics ? activeMetrics.riskEventCount : null;

  const activeIncident =
    activeIncidents.find((i) => i.sosSimulation?.state === 'countdown') ||
    activeIncidents.find((i) => i.sosSimulation?.state === 'sent_simulated') ||
    activeIncidents.find((i) => i.reviewStatus === 'confirmed') ||
    activeIncidents[0] ||
    null;

  const heatmapBackdrop: 'junction' | 'highway' | 'side_left' = isDemo
    ? demoScenarioId === 'highway_calibrated'
      ? 'highway'
      : demoScenarioId === 'side_blind_zone'
      ? 'side_left'
      : 'junction'
    : 'junction';

  return (
    <div className="flex flex-col gap-3.5">
      {/* Compact Input & Scenario Control Bar */}
      <div className="vk-panel px-3.5 py-2 flex flex-wrap items-center justify-between gap-2.5">
        <div className="flex flex-wrap items-center gap-2.5 min-w-0">
          {isDemo ? (
            <>
              <span className="flex items-center gap-1.5 text-[11px] font-mono font-semibold text-amber-300 whitespace-nowrap">
                <FlaskConical className="w-3.5 h-3.5" />
                Scenario:
              </span>
              <select
                value={demoScenarioId}
                onChange={(e) => onDemoScenarioChange(e.target.value as DemoScenarioId)}
                aria-label="Select demo simulation scenario"
                className="px-2.5 py-1.5 rounded-lg bg-[#061226] border border-amber-500/45 text-xs font-medium text-amber-100 focus:outline-none focus:border-amber-400 max-w-[300px]"
              >
                {DEMO_SCENARIOS.map((sc) => (
                  <option key={sc.id} value={sc.id}>
                    {sc.label}
                  </option>
                ))}
              </select>
              <button
                type="button"
                onClick={() => onDataModeChange('actual')}
                className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-sky-600/25 hover:bg-sky-600/45 border border-sky-400/45 text-xs font-medium text-sky-100 whitespace-nowrap transition-colors"
              >
                <ShieldCheck className="w-3.5 h-3.5" />
                <span>Real Videos</span>
              </button>
            </>
          ) : (
            <>
              <span className="flex items-center gap-1.5 text-[11px] font-mono font-semibold text-cyan-300 whitespace-nowrap">
                <ShieldCheck className="w-3.5 h-3.5" />
                Video Session:
              </span>
              <select
                value={activeSessionId || ''}
                onChange={(e) => onSelectSession(e.target.value)}
                aria-label="Select uploaded video session"
                className="px-2.5 py-1.5 rounded-lg bg-[#061226] border border-sky-500/40 text-xs font-medium text-white focus:outline-none focus:border-cyan-400 max-w-[280px]"
              >
                {sessions.length === 0 ? (
                  <option value="">No uploaded video analyzed yet</option>
                ) : (
                  sessions.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.video?.originalName || s.id} ({s.status}
                      {s.video?.fileAvailable === false ? ' · video unavailable' : ''})
                    </option>
                  ))
                )}
              </select>
              <button
                type="button"
                onClick={() => onNavigate('upload')}
                className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-sky-600/35 hover:bg-sky-600/55 border border-sky-400/50 text-xs font-medium text-sky-100 whitespace-nowrap transition-colors"
              >
                <Upload className="w-3.5 h-3.5" />
                <span>Upload Video</span>
              </button>
              <button
                type="button"
                onClick={() => onDataModeChange('demo')}
                className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-amber-500/20 hover:bg-amber-500/35 border border-amber-400/55 text-xs font-medium text-amber-200 whitespace-nowrap transition-colors"
              >
                <FlaskConical className="w-3.5 h-3.5" />
                <span>Try Live Simulation</span>
              </button>
            </>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2.5 shrink-0">
          {isDemo ? (
            <>
              <label className="flex items-center gap-1.5 text-[11px] text-slate-300 cursor-pointer whitespace-nowrap">
                <input
                  type="checkbox"
                  checked={demoCalibratedScenario}
                  onChange={(e) => onDemoCalibratedToggle(e.target.checked)}
                  className="accent-amber-400 rounded"
                />
                <span>Calibrated (km/h)</span>
              </label>
              <span className="px-2 py-0.5 rounded bg-amber-950/80 border border-amber-400/60 text-[10px] font-mono font-semibold text-amber-200 whitespace-nowrap">
                DEMO MODE — SIMULATED DATA
              </span>
            </>
          ) : (
            <div className="flex flex-wrap items-center gap-2 text-[11px] font-mono text-slate-300 whitespace-nowrap">
              {session && (
                <span
                  className={`px-2 py-0.5 rounded border text-[10px] font-semibold ${
                    session.engineType === 'local_cv'
                      ? 'bg-emerald-950/70 border-emerald-500/50 text-emerald-200'
                      : 'bg-slate-900 border-slate-500/45 text-slate-300'
                  }`}
                >
                  {session.engineType === 'local_cv' ? 'LOCAL CV · BYTETRACK' : 'LEGACY GEMINI'}
                </span>
              )}
              <span>
                {session?.status === 'processing'
                  ? `Analyzing frame ${session.framesProcessed}/${session.framesTotal} (${session.progress}%)`
                  : session?.status === 'failed'
                  ? 'Last session failed — check Upload page'
                  : session
                  ? `${session.framesProcessed}/${session.framesTotal} frames · ${
                      session.isCalibrated ? 'Calibrated' : 'Uncalibrated'
                    }${
                      session.processingCoverage
                        ? ` · ${session.processingCoverage.coveragePct}% cov (${session.processingCoverage.analysisFps} fps)`
                        : ''
                    }`
                  : 'Local CV SQLite analysis'}
              </span>
              {session?.cameraMotion?.isLikelyMoving && (
                <span className="px-1.5 py-0.5 rounded bg-amber-950/70 border border-amber-500/45 text-[10px] text-amber-200">
                  CAMERA MOTION
                </span>
              )}
            </div>
          )}
        </div>
      </div>

      {/* 5-Card Live Analytics Strip */}
      <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-3">
        <div className="vk-panel px-3.5 py-2.5 flex items-center gap-3">
          <div className="w-9 h-9 rounded-lg bg-sky-500/15 border border-sky-500/35 flex items-center justify-center shrink-0">
            <Car className="w-4 h-4 text-sky-400" />
          </div>
          <div className="min-w-0">
            <div className="font-mono text-xl font-bold text-white tabular-nums leading-none">
              {vehicleCount !== null ? vehicleCount : '—'}
            </div>
            <div className="text-[11px] text-slate-400 mt-1 truncate">Vehicles</div>
          </div>
        </div>

        <div className="vk-panel px-3.5 py-2.5 flex items-center gap-3">
          <div className="w-9 h-9 rounded-lg bg-cyan-500/15 border border-cyan-500/35 flex items-center justify-center shrink-0">
            <Bike className="w-4 h-4 text-cyan-400" />
          </div>
          <div className="min-w-0">
            <div className="font-mono text-xl font-bold text-white tabular-nums leading-none">
              {twoWheelerCount !== null ? twoWheelerCount : '—'}
            </div>
            <div className="text-[11px] text-slate-400 mt-1 truncate">Two-Wheelers</div>
          </div>
        </div>

        <div className="vk-panel px-3.5 py-2.5 flex items-center gap-3">
          <div className="w-9 h-9 rounded-lg bg-emerald-500/15 border border-emerald-500/35 flex items-center justify-center shrink-0">
            <Footprints className="w-4 h-4 text-emerald-400" />
          </div>
          <div className="min-w-0">
            <div className="font-mono text-xl font-bold text-white tabular-nums leading-none">
              {pedestrianCount !== null ? pedestrianCount : '—'}
            </div>
            <div className="text-[11px] text-slate-400 mt-1 truncate">Pedestrians</div>
          </div>
        </div>

        <div className="vk-panel px-3.5 py-2.5 flex items-center gap-3">
          <div className="w-9 h-9 rounded-lg bg-indigo-500/15 border border-indigo-500/35 flex items-center justify-center shrink-0">
            <Activity className="w-4 h-4 text-indigo-300" />
          </div>
          <div className="min-w-0">
            <div className="font-mono text-xl font-bold text-white tabular-nums leading-none">
              {activeTracksCount !== null ? activeTracksCount : '—'}
            </div>
            <div className="text-[11px] text-slate-400 mt-1 truncate">
              {isDemo ? 'Active Tracks' : 'Unique Tracks'}
            </div>
          </div>
        </div>

        <div className="vk-panel px-3.5 py-2.5 flex items-center gap-3 col-span-2 sm:col-span-1">
          <div className="w-9 h-9 rounded-lg bg-amber-500/15 border border-amber-500/35 flex items-center justify-center shrink-0">
            <AlertTriangle className="w-4 h-4 text-amber-400" />
          </div>
          <div className="min-w-0">
            <div className="font-mono text-xl font-bold text-white tabular-nums leading-none">
              {riskEventsCount !== null ? riskEventsCount : '—'}
            </div>
            <div className="text-[11px] text-slate-400 mt-1 truncate">Risk Events</div>
          </div>
        </div>
      </div>

      {/* Main Content Split: Video + Speed Analytics (Left 8) | Trajectory Heatmap (Right 4) */}
      <div className="grid grid-cols-1 xl:grid-cols-12 gap-3.5 items-stretch">
        <div className="xl:col-span-8 flex flex-col gap-3.5 min-w-0">
          <div className="min-h-[380px]">
            {isDemo ? (
              <DemoSimulationCanvas
                scenarioId={demoScenarioId}
                scenarioLabel={demoSnapshot.scenario.label}
                blindZonePolygon={demoSnapshot.blindZonePolygon}
                simTimeSec={demoSnapshot.simTimeSec}
                durationSec={demoSnapshot.durationSec}
                isPlaying={demoIsPlaying}
                simSpeed={demoSimSpeed}
                activeObjects={demoSnapshot.activeObjects}
                events={demoSnapshot.events}
                impactEvent={demoSnapshot.impactEvent}
                overallRisk={demoSnapshot.metrics.overallRiskLevel}
                categoryFilter={heatmapCategory}
                onTogglePlay={onDemoTogglePlay}
                onReset={onDemoReset}
                onClearHistory={onDemoClearHistory}
                onSeek={onDemoSeek}
                onSpeedChange={onDemoSpeedChange}
                onCategoryFilterChange={onHeatmapCategoryChange}
              />
            ) : (
              <VideoAnalysisPlayer
                session={session}
                detections={detections}
                events={events}
                overallRisk={metrics?.overallRiskLevel || 'none'}
                seekRequest={seekRequest}
                onUploadClick={() => onNavigate('upload')}
              />
            )}
          </div>

          <SpeedAnalysisChart metrics={activeMetrics} isDemoMode={isDemo} />
        </div>

        <div className="xl:col-span-4 min-w-0 flex flex-col">
          <TrajectoryHeatmap
            heatmap={activeHeatmap}
            category={heatmapCategory}
            onCategoryChange={onHeatmapCategoryChange}
            backdrop={heatmapBackdrop}
          />
        </div>
      </div>

      {/* Monitoring Section: Consistent 4-Column Equal-Height Grid */}
      <section aria-label="Monitoring Panels">
        <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-4 gap-3.5 items-stretch">
          <div className="min-w-0">
            <DetectionStatsPanel metrics={activeMetrics} />
          </div>
          <div className="min-w-0">
            <EventTimelinePanel
              events={activeEvents}
              onSeekToEvent={onSeekToEvent}
              onViewAll={() => onNavigate('incidents')}
            />
          </div>
          <div className="min-w-0">
            <BlindZoneMonitorPanel
              session={blindZoneSession}
              metrics={activeMetrics}
              onConfigureClick={() => {
                if (isDemo) onDemoScenarioChange('side_blind_zone');
                else onNavigate('upload');
              }}
            />
          </div>
          <div className="min-w-0">
            <SOSSimulationPanel
              incident={activeIncident}
              sosLog={sosLog}
              sosError={sosError}
              onStartSos={onStartSos}
              onCancelSos={onCancelSos}
              onConfirmIncident={onConfirmIncident}
              onOpenIncidents={() => onNavigate('incidents')}
            />
          </div>
        </div>
      </section>
    </div>
  );
}
