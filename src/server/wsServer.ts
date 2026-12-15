import type http from 'node:http';
import { WebSocket, WebSocketServer } from 'ws';
import type { WsClientCommand, WsServerEvent } from '../core/v2Types.ts';
import type { MultiAssetOrchestrator } from '../runtime/multiAssetOrchestrator.ts';

export class CockpitWsServer {
  private readonly wss: WebSocketServer;
  private readonly orchestrator: MultiAssetOrchestrator;
  private unsubOrchestrator: (() => void) | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;

  constructor(server: http.Server, orchestrator: MultiAssetOrchestrator, wsPath = '/ws') {
    this.orchestrator = orchestrator;
    this.wss = new WebSocketServer({ server, path: wsPath });

    this.wss.on('connection', async (socket: WebSocket) => {
      try {
        const snapshot = await this.orchestrator.getCockpitState();
        this.sendToClient(socket, {
          type: 'SNAPSHOT',
          payload: snapshot,
          timestampMs: Date.now(),
        });
      } catch {
        // Ignore initial snapshot send failure on closed socket
      }

      socket.on('message', async (raw) => {
        try {
          const cmd = JSON.parse(String(raw)) as WsClientCommand;
          if (cmd.type === 'REQUEST_SNAPSHOT') {
            const state = await this.orchestrator.getCockpitState();
            this.sendToClient(socket, {
              type: 'SNAPSHOT',
              payload: state,
              timestampMs: Date.now(),
            });
          } else if (cmd.type === 'PING') {
            const rawHealth = this.orchestrator.adapter.getHealth();
            this.sendToClient(socket, {
              type: 'HEARTBEAT',
              timestampMs: Date.now(),
              feedHealth: typeof rawHealth === 'string' ? rawHealth : rawHealth.status,
              subscribedKeysCount: this.orchestrator.tickHub.getSubscribedKeys().length,
            });
          }
        } catch {
          // Ignore malformed client messages
        }
      });
    });

    this.unsubOrchestrator = this.orchestrator.onEvent((event) => {
      this.broadcast(event);
    });

    this.heartbeatTimer = setInterval(() => {
      if (this.wss.clients.size > 0) {
        const rawHealth = this.orchestrator.adapter.getHealth();
        this.broadcast({
          type: 'HEARTBEAT',
          timestampMs: Date.now(),
          feedHealth: typeof rawHealth === 'string' ? rawHealth : rawHealth.status,
          subscribedKeysCount: this.orchestrator.tickHub.getSubscribedKeys().length,
        });
      }
    }, 25_000);
    this.heartbeatTimer.unref();
  }

  private sendToClient(socket: WebSocket, event: WsServerEvent): void {
    if (socket.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify(event));
    }
  }

  broadcast(event: WsServerEvent): void {
    const payload = JSON.stringify(event);
    for (const client of this.wss.clients) {
      if (client.readyState === WebSocket.OPEN) {
        client.send(payload);
      }
    }
  }

  async close(): Promise<void> {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    this.unsubOrchestrator?.();
    this.unsubOrchestrator = null;
    for (const client of this.wss.clients) {
      client.terminate();
    }
    await new Promise<void>((resolve) => this.wss.close(() => resolve()));
  }
}
