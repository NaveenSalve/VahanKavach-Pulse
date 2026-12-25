import { useEffect, useState } from 'react';
import { Download, FileSpreadsheet, FileText } from 'lucide-react';
import type { AnalysisReportPayload, AnalysisSession } from '../types/api';
import { api, formatMmSs } from '../services/api';

interface ReportsPageProps {
  sessions: AnalysisSession[];
  activeSessionId: string | null;
  onSelectSession: (sessionId: string) => void;
}

export function ReportsPage({
  sessions,
  activeSessionId,
  onSelectSession,
}: ReportsPageProps) {
  const [report, setReport] = useState<AnalysisReportPayload | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const selectedId = activeSessionId || sessions[0]?.id || null;

  useEffect(() => {
    if (!selectedId) {
      setReport(null);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setError(null);
    api
      .getReport(selectedId)
      .then((data) => {
        if (!cancelled) setReport(data);
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(err instanceof Error ? err.message : 'Unable to load report.');
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [selectedId]);

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="font-display text-2xl font-bold text-white">Safety Analysis Reports</h1>
          <p className="text-sm text-slate-400">
            Export real database-backed session summaries, evidence thumbnails, calibration status,
            and limitations as PDF or CSV.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <select
            value={selectedId || ''}
            onChange={(e) => onSelectSession(e.target.value)}
            aria-label="Select analysis session for report"
            className="px-3 py-2 text-xs font-mono rounded-lg bg-[#061226] border border-sky-500/35 text-white focus:outline-none focus:border-cyan-400"
          >
            {sessions.length === 0 ? (
              <option value="">No sessions yet</option>
            ) : (
              sessions.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.id} ({s.status})
                </option>
              ))
            )}
          </select>

          {selectedId && (
            <>
              <a
                href={api.getReportDownloadUrl(selectedId, 'csv')}
                className="flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-[#0b1f3f] hover:bg-sky-900 border border-sky-400/45 text-xs font-semibold text-white transition-colors"
              >
                <FileSpreadsheet className="w-4 h-4 text-emerald-400" />
                Download CSV
              </a>
              <a
                href={api.getReportDownloadUrl(selectedId, 'pdf')}
                className="flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-gradient-to-r from-blue-600 to-cyan-500 hover:from-blue-500 hover:to-cyan-400 text-xs font-semibold text-white transition-colors"
              >
                <FileText className="w-4 h-4" />
                Download PDF
              </a>
            </>
          )}
        </div>
      </div>

      {!selectedId && (
        <div className="vk-panel p-10 text-center text-sm text-slate-400">
          Complete a video analysis session to generate downloadable PDF and CSV reports.
        </div>
      )}

      {loading && (
        <div className="vk-panel p-10 text-center text-sm text-slate-300">
          Loading report from SQLite database…
        </div>
      )}

      {error && (
        <div className="vk-panel p-5 border-red-500/60 bg-red-950/50 text-sm text-red-100">
          {error}
        </div>
      )}

      {report && !loading && (
        <div className="space-y-4">
          {/* Summary Grid */}
          <div className="vk-panel p-5 grid grid-cols-2 md:grid-cols-4 gap-4">
            <div>
              <div className="text-[11px] text-slate-400">Session ID</div>
              <div className="font-mono text-sm font-semibold text-white">{report.session.id}</div>
            </div>
            <div>
              <div className="text-[11px] text-slate-400">Source Video</div>
              <div className="text-sm font-semibold text-white truncate">
                {report.video.originalName}
              </div>
            </div>
            <div>
              <div className="text-[11px] text-slate-400">Camera Mode / View</div>
              <div className="text-sm font-semibold text-cyan-300 capitalize">
                {report.config.cameraMode.replace('_', '-')} / {report.config.cameraView.replace('_', ' ')}
              </div>
            </div>
            <div>
              <div className="text-[11px] text-slate-400">Calibration Status</div>
              <div
                className={`text-sm font-semibold ${
                  report.metrics.isCalibrated ? 'text-emerald-300' : 'text-amber-300'
                }`}
              >
                {report.metrics.isCalibrated
                  ? `Calibrated (${report.config.calibration.distanceMeters} m)`
                  : 'Uncalibrated (no km/h)'}
              </div>
            </div>

            <div>
              <div className="text-[11px] text-slate-400">Unique Tracked Objects</div>
              <div className="font-mono text-lg font-bold text-white tabular-nums">
                {report.metrics.uniqueTrackedObjects}
              </div>
            </div>
            <div>
              <div className="text-[11px] text-slate-400">Total Frame Detections</div>
              <div className="font-mono text-lg font-bold text-white tabular-nums">
                {report.metrics.totalFrameDetections}
              </div>
            </div>
            <div>
              <div className="text-[11px] text-slate-400">Risk / Crossing Events</div>
              <div className="font-mono text-lg font-bold text-white tabular-nums">
                {report.events.length}
              </div>
            </div>
            <div>
              <div className="text-[11px] text-slate-400">Candidate Incidents</div>
              <div className="font-mono text-lg font-bold text-white tabular-nums">
                {report.incidents.length}
              </div>
            </div>
          </div>

          {/* Distribution Table */}
          <div className="vk-panel p-5">
            <h2 className="font-display text-base font-semibold text-white mb-3">
              Object Class Distribution
            </h2>
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="text-left text-xs text-slate-400 border-b border-sky-500/20">
                    <th className="py-2">Category</th>
                    <th className="py-2 text-right">Unique Tracks</th>
                    <th className="py-2 text-right">Frame Detections</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-sky-500/10">
                  {Object.entries(report.metrics.categoryCounts).map(([cls, c]) => (
                    <tr key={cls}>
                      <td className="py-2 capitalize text-slate-100">{cls}</td>
                      <td className="py-2 text-right font-mono text-white tabular-nums">
                        {c.uniqueTracks}
                      </td>
                      <td className="py-2 text-right font-mono text-slate-300 tabular-nums">
                        {c.frameDetections}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>

          {/* Events Table */}
          <div className="vk-panel p-5">
            <div className="flex items-center justify-between mb-3">
              <h2 className="font-display text-base font-semibold text-white">
                Recorded Events ({report.events.length})
              </h2>
              <a
                href={api.getReportDownloadUrl(report.session.id, 'csv')}
                className="text-xs text-cyan-400 hover:text-cyan-300 flex items-center gap-1"
              >
                <Download className="w-3.5 h-3.5" />
                Export CSV
              </a>
            </div>
            {report.events.length === 0 ? (
              <p className="text-xs text-slate-400 py-3">No events generated in this session.</p>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-xs">
                  <thead>
                    <tr className="text-left text-slate-400 border-b border-sky-500/20">
                      <th className="py-2">Time</th>
                      <th className="py-2">Severity</th>
                      <th className="py-2">Event</th>
                      <th className="py-2">Tracks</th>
                      <th className="py-2">Review</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-sky-500/10">
                    {report.events.map((ev) => (
                      <tr key={ev.id}>
                        <td className="py-2 font-mono text-slate-300 tabular-nums">
                          {formatMmSs(ev.timestampSec)}
                        </td>
                        <td className="py-2 uppercase font-semibold text-amber-300">{ev.severity}</td>
                        <td className="py-2 text-white">{ev.title}</td>
                        <td className="py-2 font-mono text-slate-300">
                          {ev.involvedTrackIds.join(', ') || '—'}
                        </td>
                        <td className="py-2 capitalize text-slate-300">{ev.reviewStatus}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          {/* Limitations & Disclaimer */}
          <div className="vk-panel p-5 space-y-2">
            <h2 className="font-display text-base font-semibold text-white">
              Measurement Limitations & Disclaimer
            </h2>
            <ul className="list-disc pl-5 text-xs text-slate-300 space-y-1">
              {report.session.limitations.map((lim, idx) => (
                <li key={idx}>{lim}</li>
              ))}
            </ul>
            <p className="text-xs font-semibold text-amber-300 pt-2">{report.disclaimer}</p>
          </div>
        </div>
      )}
    </div>
  );
}
