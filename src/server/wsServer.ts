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

export interface LiveTickDeltaPayload {
  instrumentKey: string;
  symbol?: string;
  ltp: number;
  prevClose?: number;
  changePct?: number;
  bid: number;
  ask: number;
  spreadPct: number;
  volume: number;
  oi: number;
  updatedAtMs: number;
  liveSource?: string;
}

/**
 * High-Frequency V3 Live Pulse Server (`/ws/v3` WebSocket + `/api/v3/stream` SSE).
 * Streams ultra-lightweight `TICK_BATCH` deltas (~300 B) within 50ms of every incoming Upstox tick
 * and pushes full state `PULSE_UPDATE` snapshots immediately on fills/exits/events (and at most 1/sec
 * during continuous tick bursts), eliminating both 55 KB serialization lag and 5s HTTP fallback lag.
 */
export class LivePulseWsServer {
  private readonly wss: WebSocketServer;
  private readonly sseClients = new Set<http.ServerResponse>();
  private readonly buildPulsePayload: () => unknown;
  private throttleTimer: ReturnType<typeof setTimeout> | null = null;
  private tickFlushTimer: ReturnType<typeof setTimeout> | null = null;
  private keepaliveTimer: ReturnType<typeof setInterval> | null = null;
  private lastBroadcastMs = 0;
  private readonly minBroadcastIntervalMs = 1_000;
  private readonly tickBatchWindowMs = 50;
  private pendingTickDeltas = new Map<string, LiveTickDeltaPayload>();
  private latestLiveTickCount = 0;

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
      if (this.getClientCount() > 0) {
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

  /**
   * Registers a Server-Sent Events (SSE) HTTP response stream (`/api/v3/stream`) so browsers
   * behind proxies that block WebSocket upgrades still receive 50ms real-time tick pushes.
   */
  addSseClient(res: http.ServerResponse): void {
    this.sseClients.add(res);
    res.on('close', () => {
      this.sseClients.delete(res);
    });
    try {
      const payload = JSON.stringify({
        type: 'PULSE_SNAPSHOT',
        timestampMs: Date.now(),
        data: this.buildPulsePayload(),
      });
      res.write(`data: ${payload}\n\n`);
    } catch {
      this.sseClients.delete(res);
    }
  }

  getClientCount(): number {
    return this.wss.clients.size + this.sseClients.size;
  }

  /**
   * Micro-batched ultra-low-latency tick push (~50ms window, ~300 bytes JSON) for zero-lag UI quotes.
   */
  enqueueTickDelta(tick: LiveTickDeltaPayload, liveTickCount?: number): void {
    if (this.getClientCount() === 0) return;
    this.pendingTickDeltas.set(tick.instrumentKey, tick);
    if (typeof liveTickCount === 'number' && liveTickCount > this.latestLiveTickCount) {
      this.latestLiveTickCount = liveTickCount;
    }
    if (this.tickFlushTimer) return;
    this.tickFlushTimer = setTimeout(() => {
      this.tickFlushTimer = null;
      this.flushTickDeltas();
    }, this.tickBatchWindowMs);
    this.tickFlushTimer.unref();
  }

  private flushTickDeltas(): void {
    if (this.pendingTickDeltas.size === 0 || this.getClientCount() === 0) {
      this.pendingTickDeltas.clear();
      return;
    }
    const ticks = Array.from(this.pendingTickDeltas.values());
    this.pendingTickDeltas.clear();
    const now = Date.now();
    this.fanOutSerialized(
      JSON.stringify({
        type: 'TICK_BATCH',
        timestampMs: now,
        liveTickCount: this.latestLiveTickCount,
        ticks,
      })
    );
  }

  /**
   * Throttled full-state snapshot broadcast (1s window) alongside 50ms tick deltas.
   */
  scheduleBroadcast(): void {
    if (this.getClientCount() === 0) return;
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
    }, Math.max(80, this.minBroadcastIntervalMs - elapsed));
    this.throttleTimer.unref();
  }

  /**
   * Immediate broadcast triggered on order fills, SL trails, exits, hydration, and model promotions.
   */
  broadcastNow(type: 'PULSE_SNAPSHOT' | 'PULSE_UPDATE' = 'PULSE_UPDATE'): void {
    if (this.getClientCount() === 0) return;
    this.lastBroadcastMs = Date.now();
    try {
      const payload = JSON.stringify({
        type,
        timestampMs: this.lastBroadcastMs,
        data: this.buildPulsePayload(),
      });
      this.fanOutSerialized(payload);
    } catch {
      // Non-fatal
    }
  }

  private fanOutSerialized(payload: string): void {
    for (const client of this.wss.clients) {
      if (client.readyState === WebSocket.OPEN) {
        client.send(payload);
      }
    }
    if (this.sseClients.size > 0) {
      const sseFrame = `data: ${payload}\n\n`;
      for (const res of this.sseClients) {
        if (res.writableEnded || res.destroyed) {
          this.sseClients.delete(res);
          continue;
        }
        try {
          res.write(sseFrame);
        } catch {
          this.sseClients.delete(res);
        }
      }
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
    if (this.tickFlushTimer) {
      clearTimeout(this.tickFlushTimer);
      this.tickFlushTimer = null;
    }
    if (this.throttleTimer) {
      clearTimeout(this.throttleTimer);
      this.throttleTimer = null;
    }
    if (this.keepaliveTimer) {
      clearInterval(this.keepaliveTimer);
      this.keepaliveTimer = null;
    }
    for (const res of this.sseClients) {
      try {
        res.end();
      } catch {
        // Ignore close error
      }
    }
    this.sseClients.clear();
    for (const client of this.wss.clients) {
      client.terminate();
    }
    await new Promise<void>((resolve) => this.wss.close(() => resolve()));
  }
}
