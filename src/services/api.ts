import type {
  AnalysisReportPayload,
  AnalysisSession,
  BlindZonePolygon,
  CalibrationConfig,
  CameraMode,
  CameraView,
  CrossingLineConfig,
  DetectionRecord,
  HeatmapData,
  IncidentRecord,
  ReviewStatus,
  SafetyEvent,
  SessionMetrics,
  SOSSimulationRecord,
  TrackSummary,
  VideoFileRecord,
} from '../types/api';

async function handleJson<T>(res: Response): Promise<T> {
  if (!res.ok) {
    let msg = `Request failed (${res.status})`;
    try {
      const data = (await res.json()) as { error?: string };
      if (data?.error) msg = data.error;
    } catch {
      // keep default message
    }
    throw new Error(msg);
  }
  return res.json() as Promise<T>;
}

export interface HealthInfo {
  ok: boolean;
  engine: string;
  engineType?: 'local_cv' | 'legacy_gemini';
  geminiRequired?: boolean;
  localCvReady?: boolean;
  localCvStatus?: string;
  localCvWorkerUrl?: string;
  localCvModel?: string;
  localCvDevice?: string;
  localCvPrecision?: string;
  localCvError?: string | null;
  trackerEngine?: string;
  denseDecoderAvailable?: boolean;
  geminiConfigured: boolean;
  geminiStatus?: string;
  maxUploadMb: number;
  allowedFormats: string[];
}

export const api = {
  async health(): Promise<HealthInfo> {
    return handleJson<HealthInfo>(await fetch('/api/health'));
  },

  async listVideos(): Promise<VideoFileRecord[]> {
    return handleJson<VideoFileRecord[]>(await fetch('/api/videos'));
  },

  async importDefaultVideos(): Promise<{ imported: number; skipped: number; videos: VideoFileRecord[] }> {
    return handleJson<{ imported: number; skipped: number; videos: VideoFileRecord[] }>(
      await fetch('/api/videos/import-defaults', { method: 'POST' })
    );
  },

  async uploadVideo(file: File, onProgress?: (pct: number) => void): Promise<VideoFileRecord> {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open('POST', '/api/videos/upload');
      xhr.upload.onprogress = (ev) => {
        if (ev.lengthComputable && onProgress) {
          onProgress(Math.round((ev.loaded / ev.total) * 100));
        }
      };
      xhr.onload = () => {
        try {
          const data = JSON.parse(xhr.responseText || '{}');
          if (xhr.status >= 200 && xhr.status < 300) {
            resolve(data as VideoFileRecord);
          } else {
            reject(new Error(data?.error || `Upload failed (${xhr.status})`));
          }
        } catch {
          reject(new Error(`Upload failed (${xhr.status})`));
        }
      };
      xhr.onerror = () => reject(new Error('Network error while uploading video.'));
      const form = new FormData();
      form.append('video', file);
      xhr.send(form);
    });
  },

  async startAnalysis(payload: {
    videoId: string;
    cameraMode: CameraMode;
    cameraView: CameraView;
    speedLimitKmh: number;
    sampleFrames: number;
    calibration: CalibrationConfig;
    crossingLine: CrossingLineConfig;
    blindZones: BlindZonePolygon[];
  }): Promise<AnalysisSession> {
    return handleJson<AnalysisSession>(
      await fetch('/api/analysis/start', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      })
    );
  },

  async listSessions(): Promise<AnalysisSession[]> {
    return handleJson<AnalysisSession[]>(await fetch('/api/analysis'));
  },

  async getSession(sessionId: string): Promise<AnalysisSession> {
    return handleJson<AnalysisSession>(await fetch(`/api/analysis/${encodeURIComponent(sessionId)}`));
  },

  async getMetrics(sessionId: string): Promise<SessionMetrics> {
    return handleJson<SessionMetrics>(
      await fetch(`/api/analysis/${encodeURIComponent(sessionId)}/metrics`)
    );
  },

  async getDetections(sessionId: string): Promise<DetectionRecord[]> {
    return handleJson<DetectionRecord[]>(
      await fetch(`/api/analysis/${encodeURIComponent(sessionId)}/detections`)
    );
  },

  async getEvents(sessionId: string): Promise<SafetyEvent[]> {
    return handleJson<SafetyEvent[]>(
      await fetch(`/api/analysis/${encodeURIComponent(sessionId)}/events`)
    );
  },

  async getTracks(sessionId: string): Promise<TrackSummary[]> {
    return handleJson<TrackSummary[]>(
      await fetch(`/api/analysis/${encodeURIComponent(sessionId)}/tracks`)
    );
  },

  async getHeatmap(sessionId: string, category = 'all'): Promise<HeatmapData> {
    return handleJson<HeatmapData>(
      await fetch(
        `/api/analysis/${encodeURIComponent(sessionId)}/heatmap?category=${encodeURIComponent(category)}`
      )
    );
  },

  async reviewEvent(eventId: string, status: ReviewStatus, note?: string): Promise<SafetyEvent> {
    return handleJson<SafetyEvent>(
      await fetch(`/api/events/${encodeURIComponent(eventId)}/review`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status, note }),
      })
    );
  },

  async listIncidents(sessionId?: string): Promise<IncidentRecord[]> {
    const q = sessionId ? `?sessionId=${encodeURIComponent(sessionId)}` : '';
    return handleJson<IncidentRecord[]>(await fetch(`/api/incidents${q}`));
  },

  async startSos(incidentId: string): Promise<SOSSimulationRecord> {
    return handleJson<SOSSimulationRecord>(
      await fetch(`/api/incidents/${encodeURIComponent(incidentId)}/sos/start`, {
        method: 'POST',
      })
    );
  },

  async cancelSos(incidentId: string): Promise<SOSSimulationRecord> {
    return handleJson<SOSSimulationRecord>(
      await fetch(`/api/incidents/${encodeURIComponent(incidentId)}/sos/cancel`, {
        method: 'POST',
      })
    );
  },

  async getSosLog(sessionId?: string): Promise<SOSSimulationRecord[]> {
    const q = sessionId ? `?sessionId=${encodeURIComponent(sessionId)}` : '';
    return handleJson<SOSSimulationRecord[]>(await fetch(`/api/sos/log${q}`));
  },

  async getReport(sessionId: string): Promise<AnalysisReportPayload> {
    return handleJson<AnalysisReportPayload>(
      await fetch(`/api/reports/${encodeURIComponent(sessionId)}`)
    );
  },

  getReportDownloadUrl(sessionId: string, format: 'csv' | 'pdf'): string {
    return `/api/reports/${encodeURIComponent(sessionId)}?format=${format}`;
  },
};

export function formatMmSs(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return '00:00';
  const total = Math.floor(sec);
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}
