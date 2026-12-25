import {
  CartesianGrid,
  Line,
  LineChart,
  ReferenceLine,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import { Gauge } from 'lucide-react';
import type { SessionMetrics } from '../../types/api';

interface SpeedAnalysisChartProps {
  metrics: SessionMetrics | null;
  isDemoMode?: boolean;
}

const CAL_MODE_LABELS: Record<string, string> = {
  homography_4pt: '4-PT HOMOGRAPHY',
  linear_2pt: '2-PT REF',
  uncalibrated: 'CALIBRATION REQUIRED',
};

const CONF_BADGE_CLASSES: Record<string, string> = {
  high: 'bg-emerald-950/70 border-emerald-500/50 text-emerald-300',
  medium: 'bg-sky-950/70 border-sky-500/50 text-sky-300',
  low: 'bg-amber-950/70 border-amber-500/50 text-amber-300',
  unavailable: 'bg-slate-900/80 border-slate-600/50 text-slate-400',
};

export function SpeedAnalysisChart({ metrics, isDemoMode = false }: SpeedAnalysisChartProps) {
  const isCalibrated = Boolean(metrics?.isCalibrated);
  const speedQuality = metrics?.speedQuality;
  const isMovingCamera = Boolean(speedQuality?.isMovingCamera);
  const calMode = metrics?.calibrationMode || (isCalibrated ? 'linear_2pt' : 'uncalibrated');
  const measConf = metrics?.measurementConfidence || (isCalibrated ? 'medium' : 'unavailable');
  const series = metrics?.speedSeries || [];
  const limit = metrics?.speedLimitKmh ?? 60;
  const history = metrics?.vehicleSpeedHistory || [];
  const topRejections = Object.entries(speedQuality?.rejectionCounts || {})
    .filter(([, count]) => count > 0)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3);

  const chartData = series.map((pt) => ({
    label: pt.label,
    value: isCalibrated ? pt.avgSpeedKmh : pt.avgPixelSpeed,
    maxVal: isCalibrated ? pt.maxSpeedKmh : null,
    limit: isCalibrated ? pt.speedLimitKmh : undefined,
  }));

  const hasValues = chartData.some((d) => d.value !== null && d.value !== undefined);

  const pxSeriesValues = series
    .map((pt) => pt.avgPixelSpeed)
    .filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
  const pxHistoryValues = history
    .map((row) => row.avgPixelSpeed)
    .filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
  const latestPixelSpeed =
    pxSeriesValues.length > 0 ? pxSeriesValues[pxSeriesValues.length - 1] : metrics?.avgPixelSpeed ?? null;
  const maxPixelSpeed =
    pxHistoryValues.length > 0 || pxSeriesValues.length > 0
      ? Math.max(...pxHistoryValues, ...pxSeriesValues)
      : null;

  const currentDisplay = isCalibrated
    ? metrics?.currentSpeedKmh !== null && metrics?.currentSpeedKmh !== undefined
      ? `${metrics.currentSpeedKmh.toFixed(1)}`
      : metrics?.avgSpeedKmh !== null && metrics?.avgSpeedKmh !== undefined
      ? `${metrics.avgSpeedKmh.toFixed(1)}`
      : '—'
    : latestPixelSpeed !== null
    ? `${latestPixelSpeed.toFixed(1)}`
    : '—';

  const avgDisplay = isCalibrated
    ? metrics?.avgSpeedKmh !== null && metrics?.avgSpeedKmh !== undefined
      ? `${metrics.avgSpeedKmh.toFixed(1)}`
      : '—'
    : metrics?.avgPixelSpeed !== null && metrics?.avgPixelSpeed !== undefined
    ? `${metrics.avgPixelSpeed.toFixed(1)}`
    : '—';

  const maxDisplay = isCalibrated
    ? metrics?.maxSpeedKmh !== null && metrics?.maxSpeedKmh !== undefined
      ? `${metrics.maxSpeedKmh.toFixed(1)}`
      : '—'
    : maxPixelSpeed !== null
    ? `${maxPixelSpeed.toFixed(1)}`
    : '—';

  const unit = isCalibrated ? 'km/h' : 'px/s';

  return (
    <div className="vk-panel flex flex-col p-3.5 overflow-hidden gap-2.5">
      {/* Header + Calibration & Confidence Status */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          <Gauge className="w-4 h-4 text-sky-400 shrink-0" />
          <h3 className="font-display font-semibold text-sm text-white whitespace-nowrap">
            {isDemoMode && !isCalibrated ? 'Simulated Speed & Displacement' : 'Speed Analytics'}
          </h3>
        </div>
        <div className="flex flex-wrap items-center gap-1.5 text-[10px] font-mono shrink-0">
          <span
            className={`px-2 py-0.5 rounded border font-semibold ${
              isCalibrated
                ? 'bg-cyan-950/75 border-cyan-500/55 text-cyan-200'
                : 'bg-amber-950/75 border-amber-500/50 text-amber-300'
            }`}
          >
            {isMovingCamera
              ? 'MOVING CAMERA'
              : CAL_MODE_LABELS[calMode] || 'UNCALIBRATED'}
          </span>
          <span
            className={`px-2 py-0.5 rounded border font-semibold uppercase ${
              CONF_BADGE_CLASSES[measConf] || CONF_BADGE_CLASSES.unavailable
            }`}
          >
            Conf: {measConf}
          </span>
        </div>
      </div>

      {/* Summary Strip: Current / Avg / Max */}
      <div className="grid grid-cols-3 sm:grid-cols-4 gap-2">
        <div className="vk-panel-subtle px-2.5 py-1.5">
          <div className="text-[10px] text-slate-400 uppercase tracking-wide">
            {isCalibrated ? 'Current' : 'Live Disp.'}
          </div>
          <div className="font-mono text-sm font-bold text-cyan-300 tabular-nums">
            {currentDisplay} <span className="text-[10px] font-normal text-slate-400">{unit}</span>
          </div>
        </div>
        <div className="vk-panel-subtle px-2.5 py-1.5">
          <div className="text-[10px] text-slate-400 uppercase tracking-wide">Average</div>
          <div className="font-mono text-sm font-bold text-white tabular-nums">
            {avgDisplay} <span className="text-[10px] font-normal text-slate-400">{unit}</span>
          </div>
        </div>
        <div className="vk-panel-subtle px-2.5 py-1.5">
          <div className="text-[10px] text-slate-400 uppercase tracking-wide">Max</div>
          <div className="font-mono text-sm font-bold text-amber-300 tabular-nums">
            {maxDisplay} <span className="text-[10px] font-normal text-slate-400">{unit}</span>
          </div>
        </div>
        <div className="hidden sm:block vk-panel-subtle px-2.5 py-1.5">
          <div className="text-[10px] text-slate-400 uppercase tracking-wide">Limit</div>
          <div className="font-mono text-sm font-bold text-slate-200 tabular-nums">
            {isCalibrated ? (
              <>
                {limit} <span className="text-[10px] font-normal text-slate-400">km/h</span>
              </>
            ) : (
              <span className="text-[11px] font-medium text-amber-300">Disabled</span>
            )}
          </div>
        </div>
      </div>

      {/* Speed Quality Diagnostics Strip */}
      {speedQuality && (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 px-2.5 py-1.5 rounded-lg bg-[#030a18] border border-sky-500/20 text-[10px] font-mono tabular-nums">
          <span className="text-emerald-300">
            Accepted: <strong>{speedQuality.acceptedSamples}</strong>
          </span>
          <span className="text-rose-300">
            Rejected: <strong>{speedQuality.rejectedSamples}</strong>
          </span>
          <span className="text-slate-300">
            Stationary: <strong>{speedQuality.stationarySamples}</strong>
          </span>
          {topRejections.length > 0 && (
            <span className="text-amber-300/90 truncate">
              Top: {topRejections.map(([k, v]) => `${k.replace(/_/g, ' ')} (${v})`).join(' · ')}
            </span>
          )}
        </div>
      )}

      {/* Main Split: Chart + Compact Vehicle-Wise Speed History */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-3 min-h-0">
        <div className="lg:col-span-7 flex flex-col min-w-0">
          {!isCalibrated && (
            <p className="text-[10px] text-amber-200/85 mb-1 leading-snug">
              {isDemoMode
                ? 'Uncalibrated scenario — showing displacement (px/s). Toggle "Calibrated (km/h)" to simulate road-plane speed.'
                : metrics?.calibrationStatusReason ||
                  'CALIBRATION REQUIRED — physical km/h requires 4-point road-plane or 2-point reference calibration.'}
            </p>
          )}
          <div className="h-[146px] min-h-[146px] w-full">
            {!hasValues ? (
              <div className="h-full flex items-center justify-center rounded-lg bg-[#030a18] border border-sky-500/20 text-xs text-slate-400 text-center px-3">
                Speed trend appears once multi-frame tracks are recorded.
              </div>
            ) : (
              <ResponsiveContainer width="100%" height="100%" minWidth={0} minHeight={130}>
                <LineChart data={chartData} margin={{ top: 8, right: 12, left: -16, bottom: 0 }}>
                  <CartesianGrid strokeDasharray="3 3" stroke="rgba(56,189,248,0.12)" vertical={false} />
                  <XAxis
                    dataKey="label"
                    stroke="#64748b"
                    tick={{ fill: '#94a3b8', fontSize: 10, fontFamily: 'JetBrains Mono' }}
                    axisLine={{ stroke: 'rgba(56,189,248,0.2)' }}
                    tickLine={false}
                  />
                  <YAxis
                    stroke="#64748b"
                    tick={{ fill: '#94a3b8', fontSize: 10, fontFamily: 'JetBrains Mono' }}
                    axisLine={false}
                    tickLine={false}
                  />
                  <Tooltip
                    contentStyle={{
                      backgroundColor: '#061226',
                      borderColor: 'rgba(56,189,248,0.5)',
                      borderRadius: '8px',
                      fontSize: '12px',
                      color: '#f8fafc',
                    }}
                    formatter={(val: unknown, name: unknown) => [
                      `${Number(val ?? 0).toFixed(1)} ${unit}`,
                      name === 'maxVal'
                        ? 'Peak Speed'
                        : isCalibrated
                        ? 'Average Speed'
                        : 'Pixel Displacement',
                    ]}
                  />
                  {isCalibrated && (
                    <ReferenceLine
                      y={limit}
                      stroke="#f59e0b"
                      strokeDasharray="6 4"
                      strokeWidth={2}
                    />
                  )}
                  <Line
                    type="monotone"
                    dataKey="value"
                    stroke="#38bdf8"
                    strokeWidth={2.5}
                    dot={{ r: 2.5, fill: '#22d3ee', strokeWidth: 0 }}
                    activeDot={{ r: 4, fill: '#e0f2fe' }}
                    connectNulls
                  />
                  {isCalibrated && (
                    <Line
                      type="monotone"
                      dataKey="maxVal"
                      stroke="#f97316"
                      strokeWidth={1.5}
                      strokeDasharray="3 3"
                      dot={false}
                      connectNulls
                    />
                  )}
                </LineChart>
              </ResponsiveContainer>
            )}
          </div>
        </div>

        {/* Vehicle-wise Speed History Table */}
        <div className="lg:col-span-5 flex flex-col min-w-0 rounded-lg bg-[#030a18] border border-sky-500/20 overflow-hidden">
          <div className="px-2.5 py-1.5 border-b border-sky-500/20 text-[10px] font-semibold text-slate-300 uppercase tracking-wider flex items-center justify-between">
            <span>Vehicle Speed History</span>
            <span className="font-mono text-slate-400">{history.length} tracks</span>
          </div>
          <div className="flex-1 max-h-[126px] overflow-y-auto vk-scroll">
            {history.length === 0 ? (
              <div className="h-[100px] flex items-center justify-center text-[11px] text-slate-500 px-3 text-center">
                No per-vehicle tracks measured yet.
              </div>
            ) : (
              <table className="w-full text-[11px] text-left">
                <thead className="sticky top-0 bg-[#07152e] text-[9px] uppercase text-slate-400 font-mono">
                  <tr>
                    <th className="px-2 py-1">Track</th>
                    <th className="px-1.5 py-1">{isCalibrated ? 'Avg' : 'px/s'}</th>
                    <th className="px-1.5 py-1">{isCalibrated ? 'Max' : 'Obs'}</th>
                    <th className="px-1.5 py-1 text-right">Conf</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-sky-500/10 font-mono tabular-nums">
                  {history.map((row) => (
                    <tr key={row.trackId} className="hover:bg-sky-500/10">
                      <td className="px-2 py-1 text-slate-200 whitespace-nowrap capitalize">
                        #{row.trackId} <span className="text-slate-400 text-[10px]">{row.objectClass}</span>
                      </td>
                      <td className="px-1.5 py-1 text-cyan-300 whitespace-nowrap">
                        {isCalibrated
                          ? row.avgSpeedKmh !== null
                            ? `${row.avgSpeedKmh.toFixed(0)}`
                            : '—'
                          : row.avgPixelSpeed !== null
                          ? `${row.avgPixelSpeed.toFixed(0)}`
                          : '—'}
                      </td>
                      <td
                        className={`px-1.5 py-1 whitespace-nowrap ${
                          isCalibrated && row.maxSpeedKmh !== null && row.maxSpeedKmh > limit
                            ? 'text-red-400 font-bold'
                            : 'text-slate-200'
                        }`}
                      >
                        {isCalibrated
                          ? row.maxSpeedKmh !== null
                            ? `${row.maxSpeedKmh.toFixed(0)}`
                            : '—'
                          : row.sampleCount ?? 0}
                      </td>
                      <td className="px-1.5 py-1 text-right">
                        <span
                          className={`text-[9px] uppercase px-1 py-0.5 rounded border ${
                            CONF_BADGE_CLASSES[row.measurementConfidence] || CONF_BADGE_CLASSES.low
                          }`}
                        >
                          {(row.measurementConfidence || 'low').slice(0, 3)}
                        </span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
