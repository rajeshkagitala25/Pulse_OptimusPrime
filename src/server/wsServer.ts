import type http from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocket, WebSocketServer } from 'ws';
import type { WsClientCommand, WsServerEvent } from '../core/v2Types.ts';
import type { MultiAssetOrchestrator } from '../runtime/multiAssetOrchestrator.ts';

export class CockpitWsServer {
  private readonly wss: WebSocketServer;
  private readonly orchestrator: MultiAssetOrchestrator;
  private unsubOrchestrator: (() => void) | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;

  constructor(orchestrator: MultiAssetOrchestrator) {
    this.orchestrator = orchestrator;
    this.wss = new WebSocketServer({ noServer: true });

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

  handleUpgrade(request: http.IncomingMessage, socket: Duplex, head: Buffer): void {
    this.wss.handleUpgrade(request, socket, head, (ws) => {
      this.wss.emit('connection', ws, request);
    });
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

/**
 * High-Frequency V3 Live Pulse WebSocket Server (`/ws/v3`).
 * Eliminates the 2-second HTTP polling lag by pushing real-time snapshots to all connected
 * desktop/mobile browsers within ~250ms of incoming Upstox ticks and immediately on fills/exits/events.
 */
export class LivePulseWsServer {
  private readonly wss: WebSocketServer;
  private readonly buildPulsePayload: () => unknown;
  private throttleTimer: ReturnType<typeof setTimeout> | null = null;
  private keepaliveTimer: ReturnType<typeof setInterval> | null = null;
  private lastBroadcastMs = 0;
  private readonly minBroadcastIntervalMs = 250;

  constructor(buildPulsePayload: () => unknown) {
    this.buildPulsePayload = buildPulsePayload;
    this.wss = new WebSocketServer({ noServer: true });

    this.wss.on('connection', (socket: WebSocket) => {
      this.sendPulseToSocket(socket, 'PULSE_SNAPSHOT');

      socket.on('message', (raw) => {
        try {
          const msg = JSON.parse(String(raw)) as { type?: string };
          if (msg?.type === 'PING') {
            if (socket.readyState === WebSocket.OPEN) {
              socket.send(JSON.stringify({ type: 'PONG', timestampMs: Date.now() }));
            }
          } else if (msg?.type === 'REQUEST_PULSE') {
            this.sendPulseToSocket(socket, 'PULSE_SNAPSHOT');
          }
        } catch {
          // Ignore malformed frames
        }
      });
    });

    // Periodic 3s heartbeat pulse so IST clock & cycle counters stay fresh even outside market hours
    this.keepaliveTimer = setInterval(() => {
      if (this.wss.clients.size > 0) {
        this.broadcastNow('PULSE_UPDATE');
      }
    }, 3_000);
    this.keepaliveTimer.unref();
  }

  handleUpgrade(request: http.IncomingMessage, socket: Duplex, head: Buffer): void {
    this.wss.handleUpgrade(request, socket, head, (ws) => {
      this.wss.emit('connection', ws, request);
    });
  }

  getClientCount(): number {
    return this.wss.clients.size;
  }

  /**
   * Throttled broadcast (~250ms window) triggered on high-frequency Upstox ticks.
   */
  scheduleBroadcast(): void {
    if (this.wss.clients.size === 0) return;
    const now = Date.now();
    const elapsed = now - this.lastBroadcastMs;
    if (elapsed >= this.minBroadcastIntervalMs) {
      this.broadcastNow('PULSE_UPDATE');
      return;
    }
    if (this.throttleTimer) return;
    this.throttleTimer = setTimeout(() => {
      this.throttleTimer = null;
      this.broadcastNow('PULSE_UPDATE');
    }, Math.max(40, this.minBroadcastIntervalMs - elapsed));
    this.throttleTimer.unref();
  }

  /**
   * Immediate broadcast triggered on order fills, SL trails, exits, and model promotions.
   */
  broadcastNow(type: 'PULSE_SNAPSHOT' | 'PULSE_UPDATE' = 'PULSE_UPDATE'): void {
    if (this.wss.clients.size === 0) return;
    this.lastBroadcastMs = Date.now();
    try {
      const payload = JSON.stringify({
        type,
        timestampMs: this.lastBroadcastMs,
        data: this.buildPulsePayload(),
      });
      for (const client of this.wss.clients) {
        if (client.readyState === WebSocket.OPEN) {
          client.send(payload);
        }
      }
    } catch {
      // Non-fatal
    }
  }

  private sendPulseToSocket(socket: WebSocket, type: 'PULSE_SNAPSHOT' | 'PULSE_UPDATE'): void {
    if (socket.readyState !== WebSocket.OPEN) return;
    try {
      socket.send(
        JSON.stringify({
          type,
          timestampMs: Date.now(),
          data: this.buildPulsePayload(),
        })
      );
    } catch {
      // Non-fatal
    }
  }

  async close(): Promise<void> {
    if (this.throttleTimer) {
      clearTimeout(this.throttleTimer);
      this.throttleTimer = null;
    }
    if (this.keepaliveTimer) {
      clearInterval(this.keepaliveTimer);
      this.keepaliveTimer = null;
    }
    for (const client of this.wss.clients) {
      client.terminate();
    }
    await new Promise<void>((resolve) => this.wss.close(() => resolve()));
  }
}
