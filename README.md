# VahanKavach-Pulse

**See the Risk. Warn in Time. Support a Faster Response.**  
IIT Madras CoERS Road Safety Hackathon — Theme 2: Two-Wheeler & Pedestrians.

VahanKavach-Pulse is a full-stack road safety intelligence platform for uploading and analyzing prerecorded roadside CCTV and in-vehicle camera videos (MP4, AVI, MOV). All metrics, bounding boxes, tracking IDs, heatmaps, risk events, incident reviews, and PDF/CSV reports originate strictly from actual uploaded video processing persisted in SQLite.

## Architecture (Running Web Stack)

- **Frontend:** React 19, TypeScript, Vite, Tailwind CSS v4, Recharts, Lucide icons, HTML5 Video + synchronized Canvas overlays.
- **Backend:** Express (`server.ts`), WebSocket (`/ws/analysis/:sessionId`), Multer upload validation, FFmpeg/FFprobe (`execFile` without shell interpolation), Node built-in SQLite (`node:sqlite` `DatabaseSync` with 10 foreign-keyed tables).
- **Vision & Analytics (`server/`):**
  - `vision/media.ts` — FFprobe metadata validation & FFmpeg frame/thumbnail extraction.
  - `vision/detector.ts` — Server-side object detection via `@google/genai` (`gemini-helium` Interactions API, structured JSON bounding boxes).
  - `vision/tracker.ts` — IoU + centroid multi-object tracker assigning persistent tracking IDs across sampled frames.
  - `analytics/speed.ts` — 2-point calibrated planar speed estimation (`km/h` shown **only** when calibrated; uncalibrated mode reports pixel displacement `px/s`).
  - `analytics/trajectory.ts` — Virtual line crossing intersection analysis.
  - `analytics/zones.ts` — Point-in-polygon blind-zone occupancy (enabled **only** for In-Vehicle side/rear views with configured polygons).
  - `analytics/riskEngine.ts` — Proximity, VRU involvement, convergence, and candidate incident rules (overlap is never treated as a confirmed collision; TTC is reported as unavailable without 3D geometry).
  - `analytics/heatmap.ts` — 2D Gaussian accumulation heatmap strictly from tracked coordinates.
  - `incidents/sosSimulator.ts` — Server-tracked 10-second **simulation-only** SOS countdown, cancellation, and mock dispatch log.
  - `services/reportGenerator.ts` — Real CSV & PDFKit report export with embedded evidence thumbnails.

## Database Tables (SQLite)

`video_files`, `camera_configs`, `analysis_sessions`, `tracks`, `detections`, `speed_events`, `zone_events`, `risk_events`, `incidents`, `sos_simulations`.

## Setup & Run Commands

1. Install dependencies:
   ```bash
   npm install
   ```
2. Configure environment variables (see `.env.example`):
   - `GEMINI_API_KEY` — required server-side for frame object detection.
   - `VAHANKAVACH_DATA_DIR` — optional directory for SQLite DB, uploaded videos, and extracted frames (default `./data`).
   - `MAX_UPLOAD_MB` — optional max upload limit in MB (default `150`).
3. Ensure `ffmpeg` and `ffprobe` are installed on `PATH`.
4. Development server (port `3000`):
   ```bash
   npm run dev
   ```
5. Production build & start:
   ```bash
   npm run build
   npm start
   ```

## REST API & WebSocket Endpoints

- `GET /api/health`
- `POST /api/videos/upload`
- `GET /api/videos` · `GET /api/videos/:videoId` · `GET /api/videos/:videoId/stream` (HTTP Range)
- `POST /api/analysis/start`
- `GET /api/analysis` · `GET /api/analysis/:sessionId`
- `GET /api/analysis/:sessionId/metrics`
- `GET /api/analysis/:sessionId/detections`
- `GET /api/analysis/:sessionId/events`
- `GET /api/analysis/:sessionId/tracks`
- `GET /api/analysis/:sessionId/video`
- `GET /api/analysis/:sessionId/heatmap?category=all`
- `POST /api/events/:eventId/review`
- `GET /api/incidents` · `POST /api/incidents/:incidentId/sos/start` · `POST /api/incidents/:incidentId/sos/cancel`
- `GET /api/reports/:sessionId?format=json|csv|pdf`
- `WS /ws/analysis/:sessionId`

## Known Limitations & Safety Notices

- Works on **prerecorded uploaded videos** only (not live CCTV streams).
- Uses **sampled frame inference** (4–14 frames per clip) in this web runtime rather than a local GPU YOLOv8n + ByteTrack worker. For high-FPS continuous local processing on a Windows laptop with an NVIDIA RTX 3050, pair this API contract with a Python FastAPI + OpenCV + Ultralytics YOLOv8n (note AGPL-3.0 licensing requirements) + ByteTrack worker with CUDA/CPU fallback.
- Time-to-Collision (TTC) is labeled **unavailable** without validated 3D camera geometry.
- **SOS SIMULATION ONLY**: No real SMS, phone call, ambulance dispatch, or emergency service connection is performed.
