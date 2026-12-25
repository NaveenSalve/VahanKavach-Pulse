import { useState } from 'react';
import { BarChart3, Bike, Bus, Car, Footprints, Truck } from 'lucide-react';
import { Cell, Pie, PieChart, ResponsiveContainer } from 'recharts';
import type { SessionMetrics } from '../../types/api';

interface DetectionStatsPanelProps {
  metrics: SessionMetrics | null;
}

export function DetectionStatsPanel({ metrics }: DetectionStatsPanelProps) {
  const [mode, setMode] = useState<'unique' | 'frames'>('unique');

  const counts = metrics?.categoryCounts;
  const rows = [
    {
      key: 'car',
      label: 'Cars',
      icon: Car,
      unique: counts?.car?.uniqueTracks ?? 0,
      frames: counts?.car?.frameDetections ?? 0,
    },
    {
      key: 'motorcycle',
      label: 'Motorcycles',
      icon: Bike,
      unique: counts?.motorcycle?.uniqueTracks ?? 0,
      frames: counts?.motorcycle?.frameDetections ?? 0,
    },
    {
      key: 'bicycle',
      label: 'Bicycles',
      icon: Bike,
      unique: counts?.bicycle?.uniqueTracks ?? 0,
      frames: counts?.bicycle?.frameDetections ?? 0,
    },
    {
      key: 'person',
      label: 'Pedestrians',
      icon: Footprints,
      unique: counts?.person?.uniqueTracks ?? 0,
      frames: counts?.person?.frameDetections ?? 0,
    },
    {
      key: 'bus',
      label: 'Buses',
      icon: Bus,
      unique: counts?.bus?.uniqueTracks ?? 0,
      frames: counts?.bus?.frameDetections ?? 0,
    },
    {
      key: 'truck',
      label: 'Trucks',
      icon: Truck,
      unique: counts?.truck?.uniqueTracks ?? 0,
      frames: counts?.truck?.frameDetections ?? 0,
    },
  ];

  const confPct =
    metrics?.avgConfidence !== null && metrics?.avgConfidence !== undefined
      ? Math.round(metrics.avgConfidence * 100)
      : null;

  const pieData =
    confPct !== null
      ? [
          { name: 'Confidence', value: confPct },
          { name: 'Remainder', value: Math.max(0, 100 - confPct) },
        ]
      : [{ name: 'Empty', value: 100 }];

  return (
    <div className="vk-panel p-4 flex flex-col justify-between h-full">
      <div className="flex items-center justify-between gap-2 mb-3">
        <h3 className="font-display font-semibold text-sm text-white flex items-center gap-1.5 whitespace-nowrap">
          <BarChart3 className="w-4 h-4 text-sky-400" />
          Detection Statistics
        </h3>
        <div className="flex items-center bg-[#040b1a] border border-sky-500/30 rounded-md p-0.5 text-[10px]">
          <button
            type="button"
            onClick={() => setMode('unique')}
            className={`px-2 py-0.5 rounded font-medium transition-colors whitespace-nowrap ${
              mode === 'unique' ? 'bg-sky-600/70 text-white' : 'text-slate-400 hover:text-slate-200'
            }`}
          >
            Unique
          </button>
          <button
            type="button"
            onClick={() => setMode('frames')}
            className={`px-2 py-0.5 rounded font-medium transition-colors whitespace-nowrap ${
              mode === 'frames' ? 'bg-sky-600/70 text-white' : 'text-slate-400 hover:text-slate-200'
            }`}
          >
            Detections
          </button>
        </div>
      </div>

      <div className="flex items-center gap-4 flex-1 min-h-0">
        <div className="flex-1 space-y-1.5 min-w-0">
          {rows.map((r) => {
            const Icon = r.icon;
            const value = mode === 'unique' ? r.unique : r.frames;
            return (
              <div
                key={r.key}
                className="flex items-center justify-between text-xs py-0.5 border-b border-sky-500/10 last:border-b-0"
              >
                <span className="flex items-center gap-2 text-slate-200 truncate">
                  <Icon className="w-3.5 h-3.5 text-sky-400 shrink-0" />
                  <span className="truncate">{r.label}</span>
                </span>
                <span className="font-mono font-semibold text-white tabular-nums ml-2">
                  {value}
                </span>
              </div>
            );
          })}
          <div className="pt-1 text-[10px] text-slate-400 tabular-nums">
            {mode === 'unique'
              ? `Showing unique tracks (${metrics?.uniqueTrackedObjects ?? 0} total)`
              : `Showing frame detections (${metrics?.totalFrameDetections ?? 0} total)`}
          </div>
        </div>

        {/* Confidence Donut */}
        <div className="flex flex-col items-center justify-center shrink-0 w-[108px]">
          <div className="relative w-[96px] h-[96px]">
            <ResponsiveContainer width="100%" height="100%" minWidth={0} minHeight={0}>
              <PieChart>
                <Pie
                  data={pieData}
                  innerRadius={33}
                  outerRadius={44}
                  startAngle={90}
                  endAngle={-270}
                  dataKey="value"
                  stroke="none"
                  isAnimationActive={false}
                >
                  {confPct !== null ? (
                    <>
                      <Cell fill="#22d3ee" />
                      <Cell fill="rgba(30,58,102,0.55)" />
                    </>
                  ) : (
                    <Cell fill="rgba(30,58,102,0.45)" />
                  )}
                </Pie>
              </PieChart>
            </ResponsiveContainer>
            <div className="absolute inset-0 flex items-center justify-center">
              <span className="font-mono text-xl font-bold text-white tabular-nums">
                {confPct !== null ? `${confPct}%` : '—'}
              </span>
            </div>
          </div>
          <span className="text-[11px] text-slate-300 text-center leading-tight mt-1">
            Detection
            <br />
            Confidence
          </span>
        </div>
      </div>
    </div>
  );
}
