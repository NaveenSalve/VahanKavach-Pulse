import { useEffect, useRef } from 'react';
import type { WsProgressMessage } from '../types/api';

/**
 * Connects to /ws/analysis/:sessionId for live processing updates, events, and SOS states.
 */
export function useAnalysisWs(
  sessionId: string | null,
  onMessage: (msg: WsProgressMessage) => void
): void {
  const cbRef = useRef(onMessage);
  cbRef.current = onMessage;

  useEffect(() => {
    if (!sessionId) return;
    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const wsUrl = `${protocol}//${window.location.host}/ws/analysis/${encodeURIComponent(sessionId)}`;

    let closed = false;
    let ws: WebSocket | null = null;

    try {
      ws = new WebSocket(wsUrl);
      ws.onmessage = (ev) => {
        if (closed) return;
        try {
          const parsed = JSON.parse(ev.data) as WsProgressMessage;
          cbRef.current(parsed);
        } catch {
          // ignore malformed frames
        }
      };
      ws.onerror = () => {
        // Fallback polling in App handles updates if proxy drops WebSocket
      };
    } catch {
      // ignore socket setup failure
    }

    return () => {
      closed = true;
      if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
        ws.close();
      }
    };
  }, [sessionId]);
}
