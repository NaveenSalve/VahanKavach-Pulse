import { useEffect, useState } from 'react';
import { HardDrive, Settings, Trash2 } from 'lucide-react';
import type { AnalysisSession } from '../types/api';
import { api, type HealthInfo } from '../services/api';

interface SettingsPageProps {
  defaultSpeedLimit: number;
  onDefaultSpeedLimitChange: (limit: number) => void;
  sessions: AnalysisSession[];
  activeSessionId: string | null;
  onSelectSession: (id: string) => void;
}

export function SettingsPage({
  defaultSpeedLimit,
  onDefaultSpeedLimitChange,
  sessions,
  activeSessionId,
  onSelectSession,
}: SettingsPageProps) {
  const [health, setHealth] = useState<HealthInfo | null>(null);

  useEffect(() => {
    api.health().then(setHealth).catch(() => {});
  }, []);

  return (
    <div className="space-y-4 max-w-4xl">
      <div>
        <h1 className="font-display text-2xl font-bold text-white">Settings & Session History</h1>
        <p className="text-sm text-slate-400">
          Configure default analysis thresholds, inspect backend capabilities, and switch between
          stored SQLite analysis sessions.
        </p>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        <div className="vk-panel p-5 space-y-3">
          <h2 className="font-display text-base font-semibold text-white flex items-center gap-2">
            <Settings className="w-4 h-4 text-cyan-400" />
            Default Analysis Preferences
          </h2>
          <div className="space-y-1.5">
            <label className="text-xs text-slate-300 font-medium">
              Default Speed Limit Threshold (km/h)
            </label>
            <input
              type="number"
              min={10}
              max={200}
              value={defaultSpeedLimit}
              onChange={(e) =>
                onDefaultSpeedLimitChange(Math.max(10, Math.min(200, Number(e.target.value) || 60)))
              }
              className="w-36 px-3 py-2 text-sm font-mono rounded-lg bg-[#061226] border border-sky-500/35 text-white tabular-nums focus:outline-none focus:border-cyan-400"
            />
            <p className="text-[11px] text-slate-400">
              Applied by default on New Analysis. Overspeed events are only emitted in calibrated
              mode.
            </p>
          </div>
        </div>

        <div className="vk-panel p-5 space-y-2.5">
          <h2 className="font-display text-base font-semibold text-white flex items-center gap-2">
            <HardDrive className="w-4 h-4 text-sky-400" />
            Processing Runtime (Local CV — Gemini-Free)
          </h2>
          <div className="text-xs space-y-1.5 text-slate-300">
            <div>
              <span className="text-slate-400">Inference Engine: </span>
              <span className="text-white font-medium">{health?.engine || 'Loading…'}</span>
            </div>
            <div>
              <span className="text-slate-400">Local RT-DETR Worker: </span>
              <span
                className={
                  health?.localCvReady
                    ? 'text-emerald-300 font-semibold'
                    : health?.localCvStatus === 'starting'
                    ? 'text-cyan-300 font-semibold'
                    : health?.localCvStatus === 'degraded'
                    ? 'text-red-300 font-semibold'
                    : 'text-amber-300 font-semibold'
                }
              >
                {health
                  ? health.localCvReady
                    ? `Ready (${health.localCvDevice || 'cpu'}, ${health.localCvPrecision || 'fp32'})`
                    : health.localCvStatus === 'starting'
                    ? `Starting… (${health.localCvWorkerUrl || '127.0.0.1:8765'})`
                    : health.localCvStatus === 'degraded'
                    ? `Degraded (${health.localCvWorkerUrl || '127.0.0.1:8765'})`
                    : `Unavailable (${health.localCvWorkerUrl || '127.0.0.1:8765'})`
                  : '…'}
              </span>
              {health && !health.localCvReady && health.localCvError && (
                <div className="mt-1 text-[11px] text-slate-400 leading-snug">
                  {health.localCvError}
                </div>
              )}
            </div>
            <div>
              <span className="text-slate-400">Object Tracker: </span>
              <span className="text-cyan-300 font-medium">
                {health?.trackerEngine || 'ByteTrack (MIT) + IoU Baseline'}
              </span>
            </div>
            <div>
              <span className="text-slate-400">Cloud / Gemini API Required: </span>
              <span className="text-emerald-300 font-semibold">No (legacy sessions remain viewable)</span>
            </div>
            <div>
              <span className="text-slate-400">Max Upload Size: </span>
              <span className="font-mono text-white tabular-nums">
                {health?.maxUploadMb ?? '—'} MB
              </span>
            </div>
            <div>
              <span className="text-slate-400">Accepted Video Formats: </span>
              <span className="font-mono text-cyan-300">
                {health?.allowedFormats.join(', ') || 'MP4, AVI, MOV'}
              </span>
            </div>
            <div>
              <span className="text-slate-400">Database: </span>
              <span className="text-white">Local SQLite (11 tables, migration v2)</span>
            </div>
          </div>
        </div>
      </div>

      {/* Stored Sessions Table */}
      <div className="vk-panel p-5 space-y-3">
        <div className="flex items-center justify-between">
          <h2 className="font-display text-base font-semibold text-white">
            Stored Analysis Sessions ({sessions.length})
          </h2>
        </div>

        {sessions.length === 0 ? (
          <p className="text-xs text-slate-400 py-4 text-center flex items-center justify-center gap-2">
            <Trash2 className="w-4 h-4 opacity-50" /> No analysis sessions stored yet.
          </p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead>
                <tr className="text-left text-slate-400 border-b border-sky-500/20">
                  <th className="py-2">Session ID</th>
                  <th className="py-2">Video</th>
                  <th className="py-2">Mode</th>
                  <th className="py-2">Status</th>
                  <th className="py-2 text-right">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-sky-500/10">
                {sessions.map((s) => (
                  <tr key={s.id} className={s.id === activeSessionId ? 'bg-sky-900/25' : ''}>
                    <td className="py-2 font-mono text-cyan-300">{s.id}</td>
                    <td className="py-2 text-slate-100 truncate max-w-[200px]">
                      {s.video?.originalName || s.videoId}
                    </td>
                    <td className="py-2 capitalize text-slate-300">
                      {s.config?.cameraMode.replace('_', '-') || '—'}
                    </td>
                    <td className="py-2 capitalize text-slate-200">{s.status}</td>
                    <td className="py-2 text-right">
                      <button
                        type="button"
                        onClick={() => onSelectSession(s.id)}
                        className="px-2.5 py-1 rounded bg-sky-600/40 hover:bg-sky-500/60 border border-sky-400/40 text-white font-medium"
                      >
                        {s.id === activeSessionId ? 'Active' : 'Open'}
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
