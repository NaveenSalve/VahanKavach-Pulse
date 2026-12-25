import { WebSocketServer, WebSocket } from 'ws';
import type { Server } from 'node:http';
import type { WsProgressMessage } from '../../src/types/api.ts';

class AnalysisWsHub {
  private wss: WebSocketServer | null = null;
  private clientsBySession = new Map<string, Set<WebSocket>>();

  attach(server: Server): void {
    if (this.wss) return;
    this.wss = new WebSocketServer({ noServer: true });

    server.on('upgrade', (request, socket, head) => {
      const rawUrl = request.url || '';
      const match = rawUrl.match(/^\/ws\/analysis\/([a-zA-Z0-9_-]+)/);
      if (!match) {
        return; // Allow other upgrade paths (if any) or close gracefully
      }
      const sessionId = match[1];
      this.wss!.handleUpgrade(request, socket, head, (ws) => {
        this.register(sessionId, ws);
      });
    });
  }

  private register(sessionId: string, ws: WebSocket): void {
    let group = this.clientsBySession.get(sessionId);
    if (!group) {
      group = new Set<WebSocket>();
      this.clientsBySession.set(sessionId, group);
    }
    group.add(ws);

    ws.on('close', () => {
      group?.delete(ws);
      if (group && group.size === 0) {
        this.clientsBySession.delete(sessionId);
      }
    });

    ws.on('error', () => {
      group?.delete(ws);
    });
  }

  broadcast(sessionId: string, payload: Omit<WsProgressMessage, 'timestamp'>): void {
    const group = this.clientsBySession.get(sessionId);
    if (!group || group.size === 0) return;

    const msg: WsProgressMessage = {
      ...payload,
      timestamp: new Date().toISOString(),
    };
    const encoded = JSON.stringify(msg);
    for (const ws of group) {
      if (ws.readyState === WebSocket.OPEN) {
        try {
          ws.send(encoded);
        } catch {
          // ignore dead sockets
        }
      }
    }
  }
}

export const wsHub = new AnalysisWsHub();
