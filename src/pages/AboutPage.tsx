import { ShieldCheck } from 'lucide-react';

export function AboutPage() {
  return (
    <div className="space-y-4 max-w-4xl">
      <div className="vk-panel p-6 space-y-3">
        <div className="flex items-center gap-3">
          <div className="w-11 h-11 rounded-xl bg-sky-500/20 border border-cyan-400/50 flex items-center justify-center">
            <ShieldCheck className="w-6 h-6 text-cyan-300" />
          </div>
          <div>
            <h1 className="font-display text-2xl font-bold text-white">VahanKavach-Pulse</h1>
            <p className="text-sm text-cyan-300">
              See the Risk. Warn in Time. Support a Faster Response.
            </p>
          </div>
        </div>
        <p className="text-sm text-slate-300 leading-relaxed pt-1">
          Built for the <strong className="text-white">IIT Madras CoERS Road Safety Hackathon</strong>{' '}
          (Theme 2: Two-Wheeler & Pedestrians), VahanKavach-Pulse is a road safety intelligence
          platform for prerecorded roadside CCTV and in-vehicle camera video analysis.
        </p>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        <div className="vk-panel p-5 space-y-2">
          <h2 className="font-display text-base font-semibold text-white">Integrity Guarantees</h2>
          <ul className="list-disc pl-5 text-xs text-slate-300 space-y-1.5 leading-relaxed">
            <li>Zero fabricated detections, speeds, incidents, or random heatmaps.</li>
            <li>Unique tracked objects and total frame detections are always counted separately.</li>
            <li>Speed in km/h is shown only after valid 2-point planar reference calibration.</li>
            <li>Blind-zone monitoring is strictly gated to in-vehicle side/rear camera footage.</li>
            <li>Bounding-box overlap is never treated as a confirmed collision.</li>
            <li>SOS workflow is strictly simulation-only with no real emergency dispatch.</li>
          </ul>
        </div>

        <div className="vk-panel p-5 space-y-2">
          <h2 className="font-display text-base font-semibold text-white">Architecture & Stack</h2>
          <ul className="list-disc pl-5 text-xs text-slate-300 space-y-1.5 leading-relaxed">
            <li>Frontend: React, TypeScript, Vite, Tailwind CSS, Recharts, HTML5 Video + Canvas.</li>
            <li>Backend: Express, WebSocket progress hub, FFmpeg / FFprobe validation & frame sampling.</li>
            <li>Vision & Tracking: Server-side frame detection + IoU/centroid multi-object tracker.</li>
            <li>Persistence: Local SQLite (10 foreign-keyed tables) + filesystem media storage.</li>
            <li>Reports: Server-generated CSV and PDFKit reports with embedded evidence frames.</li>
          </ul>
        </div>
      </div>

      <div className="vk-panel p-5 space-y-2">
        <h2 className="font-display text-base font-semibold text-white">Known Limitations</h2>
        <p className="text-xs text-slate-300 leading-relaxed">
          This web runtime processes prerecorded video uploads using sampled frame inference rather
          than live CCTV streams or a local GPU YOLOv8n/ByteTrack worker. Time-to-Collision (TTC) is
          intentionally reported as unavailable because monocular video without validated 3D camera
          extrinsics cannot provide reliable physical depth.
        </p>
      </div>
    </div>
  );
}
