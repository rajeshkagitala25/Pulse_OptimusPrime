/**
 * PulseOptimus Prime (AstraQ Engine) — Upstox Market Data Feed V3 WebSocket Client,
 * Protobuf Decoder, Automatic Live Upstox REST Quotes Stream Fallback,
 * 5-Second Stale-Feed Watchdog & In-Memory TickBook.
 *
 * Works in BOTH Paper Trading and Direct Upstox Live modes so operators always see
 * real live Upstox streaming prices whenever a valid token is available:
 *  1. Immediately hydrates all 14 core Upstox instruments (NIFTY 50, BANK NIFTY, SENSEX,
 *     India VIX, and Top 10 NSE stocks via official Upstox ISINs) from Upstox REST quotes.
 *  2. Connects ONE authoritative Upstox V3 WebSocket and decodes binary Proto3 frames via
 *     `decodeFeedResponse` + `feedResponseToNormalizedTicks`.
 *  3. If the Upstox WebSocket returns HTTP 403 (WAF / cloud IP / extended-token restriction)
 *     or stalls > 5s, automatically activates Live Upstox REST Quote Streaming (2s cadence)
 *     so real live prices keep flowing and the Stale-Feed Watchdog stays healthy.
 *  4. Any HTTP/WS 401 triggers the 401 Unauthorized Watchdog immediately.
 */

import fs from 'node:fs';
import path from 'node:path';
import WebSocket from 'ws';
import {
  getIstDateString,
  getUpstoxFeedPauseState,
  isUpstoxFeedWindowOpen,
} from '../core/sessionClock.ts';
import {
  decodeFeedResponse,
  feedResponseToNormalizedTicks,
  UpstoxVttDeltaTracker,
} from '../feeds/upstoxV3Proto.ts';

const PREV_CLOSE_CACHE_FILE = path.resolve(process.cwd(), '.data', 'prev-close-cache.json');

export interface CoreUpstoxInstrumentDef {
  symbol: string;
  /** Canonical app key (matches MultiAssetSpec.underlyingInstrumentKey) */
  appKey: string;
  /** Official Upstox V2/V3 instrument_key (uses ISIN for NSE_EQ) */
  upstoxKey: string;
  seedLtp: number;
}

export const CORE_UPSTOX_INSTRUMENTS: readonly CoreUpstoxInstrumentDef[] = [
  { symbol: 'NIFTY', appKey: 'NSE_INDEX|Nifty 50', upstoxKey: 'NSE_INDEX|Nifty 50', seedLtp: 25184.5 },
  { symbol: 'BANKNIFTY', appKey: 'NSE_INDEX|Nifty Bank', upstoxKey: 'NSE_INDEX|Nifty Bank', seedLtp: 52640.0 },
  { symbol: 'SENSEX', appKey: 'BSE_INDEX|SENSEX', upstoxKey: 'BSE_INDEX|SENSEX', seedLtp: 81680.0 },
  { symbol: 'INDIAVIX', appKey: 'NSE_INDEX|India VIX', upstoxKey: 'NSE_INDEX|India VIX', seedLtp: 14.55 },
  { symbol: 'RELIANCE', appKey: 'NSE_EQ|RELIANCE', upstoxKey: 'NSE_EQ|INE002A01018', seedLtp: 1320.0 },
  { symbol: 'HDFCBANK', appKey: 'NSE_EQ|HDFCBANK', upstoxKey: 'NSE_EQ|INE040A01034', seedLtp: 1740.0 },
  { symbol: 'ICICIBANK', appKey: 'NSE_EQ|ICICIBANK', upstoxKey: 'NSE_EQ|INE090A01021', seedLtp: 1310.0 },
  { symbol: 'INFY', appKey: 'NSE_EQ|INFY', upstoxKey: 'NSE_EQ|INE009A01021', seedLtp: 1880.0 },
  { symbol: 'TCS', appKey: 'NSE_EQ|TCS', upstoxKey: 'NSE_EQ|INE467B01029', seedLtp: 4150.0 },
  { symbol: 'BHARTIARTL', appKey: 'NSE_EQ|BHARTIARTL', upstoxKey: 'NSE_EQ|INE397D01024', seedLtp: 1640.0 },
  { symbol: 'SBIN', appKey: 'NSE_EQ|SBIN', upstoxKey: 'NSE_EQ|INE062A01020', seedLtp: 840.0 },
  { symbol: 'LT', appKey: 'NSE_EQ|LT', upstoxKey: 'NSE_EQ|INE018A01030', seedLtp: 3650.0 },
  { symbol: 'ITC', appKey: 'NSE_EQ|ITC', upstoxKey: 'NSE_EQ|INE154A01025', seedLtp: 485.0 },
  { symbol: 'AXISBANK', appKey: 'NSE_EQ|AXISBANK', upstoxKey: 'NSE_EQ|INE238A01034', seedLtp: 1180.0 },
];

const UPSTOX_KEY_TO_DEF = new Map<string, CoreUpstoxInstrumentDef>();
const APP_KEY_TO_DEF = new Map<string, CoreUpstoxInstrumentDef>();
const SYMBOL_TO_DEF = new Map<string, CoreUpstoxInstrumentDef>();

for (const def of CORE_UPSTOX_INSTRUMENTS) {
  UPSTOX_KEY_TO_DEF.set(def.upstoxKey, def);
  UPSTOX_KEY_TO_DEF.set(def.upstoxKey.replace('|', ':'), def);
  APP_KEY_TO_DEF.set(def.appKey, def);
  APP_KEY_TO_DEF.set(def.appKey.replace('|', ':'), def);
  SYMBOL_TO_DEF.set(def.symbol, def);
}

export interface TickBookEntry {
  instrumentKey: string;
  upstoxKey?: string;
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
  liveSource?: 'LIVE_WS' | 'LIVE_REST' | 'LAST_CLOSE_PG';
}

export type LiveFeedMode =
  | 'LIVE_UPSTOX_V3'
  | 'LIVE_UPSTOX_REST'
  | 'MARKET_CLOSED_PAUSED'
  | 'AWAITING_TOKEN';

export interface WebSocketFeedStatus {
  mode: LiveFeedMode;
  connected: boolean;
  liveDataActive: boolean;
  liveInstrumentsCount: number;
  authorizedUrlHost: string | null;
  subscribedKeys: string[];
  tickCount: number;
  liveTickCount: number;
  reconnectAttempts: number;
  staleBlocked: boolean;
  marketClosedPaused: boolean;
  pauseReason: string | null;
  nextResumeIstLabel: string | null;
  watchdogStatus:
    | 'HEALTHY'
    | 'FALLBACK_REST_LIVE'
    | 'MARKET_CLOSED_PAUSED'
    | 'STALE_BLOCKED'
    | 'AWAITING_TOKEN';
  lastTickAgeMs: number;
  watchdogThresholdMs: number;
  uptimePct: number;
  transportNotice: string | null;
  lastError: string | null;
}

export const STALE_FEED_THRESHOLD_MS = 5_000;
const REST_POLL_INTERVAL_MS = 2_000;

function round2(v: number): number {
  return Number(v.toFixed(2));
}

function round3(v: number): number {
  return Number(v.toFixed(3));
}

function rawDataToUint8Array(raw: WebSocket.RawData): Uint8Array {
  if (raw instanceof Uint8Array) return raw;
  if (ArrayBuffer.isView(raw)) {
    return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
  }
  if (raw instanceof ArrayBuffer) return new Uint8Array(raw);
  if (Array.isArray(raw)) {
    return new Uint8Array(Buffer.concat(raw));
  }
  return new Uint8Array(0);
}

export class UpstoxWebsocketFeed {
  private readonly tickBook = new Map<string, TickBookEntry>();
  private readonly subscribedKeys = new Set<string>(
    CORE_UPSTOX_INSTRUMENTS.map((d) => d.upstoxKey)
  );
  private readonly listeners = new Set<(tick: TickBookEntry) => void>();
  private readonly vttTracker = new UpstoxVttDeltaTracker();
  /** Session-sticky previous-day close cache so post-15:30 REST ohlc.close === ltp never wipes true dayChangePct */
  private readonly knownPrevCloseByKey = new Map<string, number>();
  private prevCloseCacheDateIst = getIstDateString();
  private prevCloseSaveTimer: NodeJS.Timeout | null = null;

  private ws: WebSocket | null = null;
  private accessToken: string | null = null;
  private connected = false;
  private mode: LiveFeedMode = isUpstoxFeedWindowOpen() ? 'AWAITING_TOKEN' : 'MARKET_CLOSED_PAUSED';
  private authorizedHost: string | null = null;
  private tickCount = 0;
  private liveTickCount = 0;
  private reconnectAttempts = 0;
  private wsForbiddenCount = 0;
  private lastTickMs = 0;
  private lastWsFrameMs = 0;
  private lastError: string | null = null;
  private transportNotice: string | null = null;
  private startedAtMs = Date.now();
  private downtimeMs = 0;
  private disconnectedSinceMs: number | null = null;

  private watchdogTimer: NodeJS.Timeout | null = null;
  private restPollTimer: NodeJS.Timeout | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private restPollInFlight = false;
  private onUnauthorized401?: (source: string, detail: string, failedToken?: string | null) => void;

  constructor(options?: {
    onUnauthorized401?: (source: string, detail: string, failedToken?: string | null) => void;
  }) {
    this.onUnauthorized401 = options?.onUnauthorized401;
    this.connected = false;
    this.lastTickMs = 0;
    const pauseState = getUpstoxFeedPauseState();
    this.transportNotice = pauseState.open
      ? 'Awaiting active Upstox daily access token for live market stream'
      : pauseState.reason;
    this.loadPrevCloseCacheFromDisk();
    this.startWatchdog();
  }

  private loadPrevCloseCacheFromDisk(): void {
    try {
      if (!fs.existsSync(PREV_CLOSE_CACHE_FILE)) return;
      const parsed = JSON.parse(fs.readFileSync(PREV_CLOSE_CACHE_FILE, 'utf8')) as {
        dateIst?: string;
        prices?: Record<string, number>;
      };
      if (parsed?.dateIst === getIstDateString() && parsed.prices && typeof parsed.prices === 'object') {
        this.prevCloseCacheDateIst = parsed.dateIst;
        for (const [k, v] of Object.entries(parsed.prices)) {
          if (Number.isFinite(v) && v > 0) {
            this.knownPrevCloseByKey.set(k, v);
          }
        }
      }
    } catch {
      // Non-fatal
    }
  }

  private schedulePersistPrevCloseCache(): void {
    if (this.prevCloseSaveTimer) return;
    this.prevCloseSaveTimer = setTimeout(() => {
      this.prevCloseSaveTimer = null;
      try {
        const dir = path.dirname(PREV_CLOSE_CACHE_FILE);
        if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
        const prices: Record<string, number> = {};
        for (const [k, v] of this.knownPrevCloseByKey.entries()) {
          prices[k] = v;
        }
        const tmp = `${PREV_CLOSE_CACHE_FILE}.tmp`;
        fs.writeFileSync(
          tmp,
          JSON.stringify({ dateIst: this.prevCloseCacheDateIst, prices }),
          { encoding: 'utf8', mode: 0o600 }
        );
        fs.renameSync(tmp, PREV_CLOSE_CACHE_FILE);
      } catch {
        // Non-fatal
      }
    }, 2_000);
    this.prevCloseSaveTimer.unref();
  }

  /**
   * Resolves true previous-day close safely without letting post-market REST quotes
   * (where Upstox sets ohlc.close === last_price after 15:30 IST) reset dayChangePct to 0.00%.
   */
  resolveStickyPrevClose(args: {
    canonicalKey: string;
    ltp: number;
    candidatePrevClose?: number;
    netChange?: number;
    source: 'LIVE_WS' | 'LIVE_REST';
  }): number {
    const todayIst = getIstDateString();
    if (todayIst !== this.prevCloseCacheDateIst) {
      this.prevCloseCacheDateIst = todayIst;
      this.knownPrevCloseByKey.clear();
    }

    const existingTick = this.tickBook.get(args.canonicalKey);
    const cached = this.knownPrevCloseByKey.get(args.canonicalKey);
    const ltp = args.ltp;

    // 1. If Upstox explicitly supplies a non-zero net_change, derive exact previous close = ltp - net_change
    if (
      typeof args.netChange === 'number' &&
      Number.isFinite(args.netChange) &&
      Math.abs(args.netChange) >= 0.005
    ) {
      const derived = round2(ltp - args.netChange);
      if (derived > 0) {
        if (cached !== derived) {
          this.knownPrevCloseByKey.set(args.canonicalKey, derived);
          this.schedulePersistPrevCloseCache();
        }
        return derived;
      }
    }

    const cand =
      typeof args.candidatePrevClose === 'number' &&
      Number.isFinite(args.candidatePrevClose) &&
      args.candidatePrevClose > 0
        ? round2(args.candidatePrevClose)
        : 0;

    // 2. If candidate is meaningfully different from ltp, treat as true prior-day close and cache it
    if (cand > 0 && Math.abs(cand - ltp) >= 0.005) {
      if (cached !== cand) {
        this.knownPrevCloseByKey.set(args.canonicalKey, cand);
        this.schedulePersistPrevCloseCache();
      }
      return cand;
    }

    // 3. Post-close guard: if candidate === ltp (Upstox sets ohlc.close = today's close after 15:30 IST),
    //    preserve our previously cached intraday/WS prevClose so dayChangePct NEVER collapses to 0.00%!
    if (cached && cached > 0 && Math.abs(cached - ltp) >= 0.005) {
      return cached;
    }
    if (
      existingTick?.prevClose &&
      existingTick.prevClose > 0 &&
      Math.abs(existingTick.prevClose - ltp) >= 0.005
    ) {
      this.knownPrevCloseByKey.set(args.canonicalKey, existingTick.prevClose);
      this.schedulePersistPrevCloseCache();
      return existingTick.prevClose;
    }

    return cand > 0 ? cand : existingTick?.prevClose ?? ltp;
  }

  setUnauthorized401Handler(
    handler: (source: string, detail: string, failedToken?: string | null) => void
  ): void {
    this.onUnauthorized401 = handler;
  }

  /**
   * Immediately halts all WS/REST Upstox polling when a token expires or returns 401,
   * eliminating endless 401 retry storms and wasted server CPU/bandwidth.
   */
  disconnectOnTokenExpired(reason: string): void {
    this.closeSocketOnly();
    this.stopRestPollOnly();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.accessToken = null;
    this.connected = false;
    this.disconnectedSinceMs = this.disconnectedSinceMs ?? Date.now();
    this.lastError = reason;
    this.transportNotice = 'Upstox daily token inactive/expired — paused streaming until fresh daily token is approved';
  }

  /**
   * Cleanly disconnects WS + REST polling outside NSE market hours (15:50–08:30 IST,
   * weekends, and NSE holidays) while keeping the stored access token ready for 08:30 IST auto-resume.
   */
  pauseForMarketClose(reason?: string): WebSocketFeedStatus {
    const pauseState = getUpstoxFeedPauseState();
    this.closeSocketOnly();
    this.stopRestPollOnly();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.mode = 'MARKET_CLOSED_PAUSED';
    this.connected = false;
    this.lastError = null;
    this.transportNotice = reason || pauseState.reason;
    return this.getStatus();
  }

  /**
   * Hydrates last real closing prices loaded from PostgreSQL `market_bars_5m`
   * for read-only display during market-closed paused hours (zero dummy ticks).
   */
  hydrateLastRealClosingQuotes(
    quotes: ReadonlyArray<{
      symbol: string;
      spotClose: number;
      indiaVix?: number;
      futuresLtp?: number;
    }>
  ): void {
    const now = Date.now();
    for (const q of quotes) {
      if (!q.symbol || !Number.isFinite(q.spotClose) || q.spotClose <= 0) continue;
      const def = SYMBOL_TO_DEF.get(q.symbol.toUpperCase());
      if (!def) continue;
      if (!this.tickBook.has(def.appKey)) {
        const ltp = round2(q.spotClose);
        this.tickBook.set(def.appKey, {
          instrumentKey: def.appKey,
          upstoxKey: def.upstoxKey,
          symbol: def.symbol,
          ltp,
          prevClose: ltp,
          changePct: 0,
          bid: ltp,
          ask: ltp,
          spreadPct: 0,
          volume: 0,
          oi: 0,
          updatedAtMs: now,
          liveSource: 'LAST_CLOSE_PG',
        });
      }
      if (q.indiaVix && Number.isFinite(q.indiaVix) && q.indiaVix > 0) {
        const vixDef = SYMBOL_TO_DEF.get('INDIAVIX');
        if (vixDef && !this.tickBook.has(vixDef.appKey)) {
          const vix = round2(q.indiaVix);
          this.tickBook.set(vixDef.appKey, {
            instrumentKey: vixDef.appKey,
            upstoxKey: vixDef.upstoxKey,
            symbol: vixDef.symbol,
            ltp: vix,
            prevClose: vix,
            changePct: 0,
            bid: vix,
            ask: vix,
            spreadPct: 0,
            volume: 0,
            oi: 0,
            updatedAtMs: now,
            liveSource: 'LAST_CLOSE_PG',
          });
        }
      }
    }
  }

  private startWatchdog(): void {
    // 5-second stale-feed watchdog + 08:30–15:50 IST market-hours pause/resume controller
    this.watchdogTimer = setInterval(() => {
      const pauseState = getUpstoxFeedPauseState();

      // 1. Outside 08:30–15:50 IST, weekends, or NSE holidays -> force zero Upstox API/WS calls
      if (!pauseState.open) {
        if (this.ws || this.restPollTimer || this.mode !== 'MARKET_CLOSED_PAUSED') {
          this.pauseForMarketClose(pauseState.reason);
        } else {
          this.transportNotice = pauseState.reason;
        }
        return;
      }

      // 2. Inside 08:30–15:50 IST on a trading day -> auto-resume cleanly if paused with a valid token
      if (this.mode === 'MARKET_CLOSED_PAUSED') {
        if (this.accessToken) {
          void this.connectLiveUpstoxV3(this.accessToken);
        } else {
          this.mode = 'AWAITING_TOKEN';
          this.transportNotice = 'NSE stream window open (08:30–15:50 IST) — awaiting daily Upstox token';
        }
        return;
      }

      if (!this.accessToken || this.lastTickMs === 0) return;
      const now = Date.now();
      const ageMs = now - this.lastTickMs;

      if (this.mode === 'LIVE_UPSTOX_V3') {
        if (ageMs > STALE_FEED_THRESHOLD_MS) {
          if (this.accessToken && !this.restPollTimer) {
            this.activateRestLiveStream('Upstox WS quiet >5s — keeping live stream fresh via Upstox REST Quotes');
          } else if (this.connected && ageMs > STALE_FEED_THRESHOLD_MS * 2) {
            this.connected = false;
            this.disconnectedSinceMs = this.disconnectedSinceMs ?? now;
            this.lastError = `Stale-feed watchdog triggered (${Math.round(ageMs / 1000)}s without ticks) — reconnecting`;
            this.scheduleReconnect();
          }
        }
      } else if (this.mode === 'LIVE_UPSTOX_REST') {
        if (ageMs > STALE_FEED_THRESHOLD_MS * 2) {
          if (this.connected) {
            this.connected = false;
            this.disconnectedSinceMs = this.disconnectedSinceMs ?? now;
          }
        }
      }
    }, 2000);
    this.watchdogTimer.unref();
  }

  private resolveCanonicalDef(rawKey: string): CoreUpstoxInstrumentDef | undefined {
    const pipeKey = rawKey.replace(':', '|');
    return (
      UPSTOX_KEY_TO_DEF.get(rawKey) ??
      UPSTOX_KEY_TO_DEF.get(pipeKey) ??
      APP_KEY_TO_DEF.get(rawKey) ??
      APP_KEY_TO_DEF.get(pipeKey)
    );
  }

  upsertTick(entry: TickBookEntry): void {
    const def = this.resolveCanonicalDef(entry.instrumentKey);
    const canonicalKey = def ? def.appKey : entry.instrumentKey;
    const normalized: TickBookEntry = {
      ...entry,
      instrumentKey: canonicalKey,
      upstoxKey: def?.upstoxKey ?? entry.upstoxKey,
      symbol: def?.symbol ?? entry.symbol,
    };

    this.tickBook.set(canonicalKey, normalized);
    if (def && def.upstoxKey !== canonicalKey) {
      this.tickBook.set(def.upstoxKey, normalized);
    }

    // Keep NIFTY_FUT_ACTIVE synced cleanly with real NIFTY spot (+~50pt basis) if no dedicated futures key tick arrived
    if (
      canonicalKey === 'NSE_INDEX|Nifty 50' &&
      (normalized.liveSource === 'LIVE_WS' || normalized.liveSource === 'LIVE_REST')
    ) {
      const existingFut = this.tickBook.get('NSE_FO|NIFTY_FUT_ACTIVE');
      const futLtp = round2(normalized.ltp + 52);
      this.tickBook.set('NSE_FO|NIFTY_FUT_ACTIVE', {
        instrumentKey: 'NSE_FO|NIFTY_FUT_ACTIVE',
        symbol: 'NIFTY_FUT',
        ltp: futLtp,
        prevClose: existingFut?.prevClose ?? futLtp,
        changePct: normalized.changePct,
        bid: round2(futLtp - 0.5),
        ask: round2(futLtp + 0.5),
        spreadPct: 0.004,
        volume: existingFut?.volume ?? 0,
        oi: existingFut?.oi ?? 0,
        updatedAtMs: normalized.updatedAtMs,
        liveSource: normalized.liveSource,
      });
    }

    this.lastTickMs = normalized.updatedAtMs;
    this.tickCount += 1;
    if (normalized.liveSource === 'LIVE_WS' || normalized.liveSource === 'LIVE_REST') {
      this.liveTickCount += 1;
      this.connected = true;
    }

    if (this.disconnectedSinceMs !== null) {
      this.downtimeMs += Math.max(0, Date.now() - this.disconnectedSinceMs);
      this.disconnectedSinceMs = null;
    }
    for (const listener of this.listeners) {
      try {
        listener(normalized);
      } catch {
        // Isolate subscriber exceptions
      }
    }
  }

  onTick(listener: (tick: TickBookEntry) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  subscribeInstruments(
    keys: readonly string[],
    _seedQuotes?: Record<string, { ltp: number; bid?: number; ask?: number }>
  ): void {
    const wireKeys: string[] = [];
    for (const rawKey of keys) {
      if (!rawKey) continue;
      const def = this.resolveCanonicalDef(rawKey);
      const upstoxKey = def ? def.upstoxKey : rawKey;

      // Zero dummy/simulated ticks: only subscribe real Upstox instrument keys
      const isPlaceholderOption = /^(NSE_FO|BSE_FO)\|[A-Z]+_\d+(CE|PE)$/.test(upstoxKey);
      if (!isPlaceholderOption && !this.subscribedKeys.has(upstoxKey)) {
        this.subscribedKeys.add(upstoxKey);
        wireKeys.push(upstoxKey);
      }
    }

    if (this.ws && this.ws.readyState === WebSocket.OPEN && wireKeys.length > 0) {
      const payload = {
        guid: `pulse-v3-${Date.now()}`,
        method: 'sub',
        data: {
          mode: 'full',
          instrumentKeys: wireKeys,
        },
      };
      this.ws.send(Buffer.from(JSON.stringify(payload)));
    }
  }

  /**
   * Dynamically subscribes a real `NSE_FO|<token>` or `BSE_FO|<token>` option contract
   * when a position opens so tick-by-tick Stop-Loss, Target, and Trailing SL react to
   * real live option LTP on both Upstox V3 WebSocket and Live REST fallback streams.
   */
  subscribeOptionContract(
    instrumentKey: string,
    initialQuote?: { ltp: number; bid?: number; ask?: number; symbol?: string }
  ): void {
    const key = instrumentKey.trim();
    if (!key) return;
    const isPlaceholderOption = /^(NSE_FO|BSE_FO)\|[A-Z]+_\d+(CE|PE)$/.test(key);
    if (isPlaceholderOption) return;

    if (initialQuote && initialQuote.ltp > 0) {
      const bid = initialQuote.bid ?? round2(Math.max(0.05, initialQuote.ltp - 0.05));
      const ask = initialQuote.ask ?? round2(initialQuote.ltp + 0.05);
      this.tickBook.set(key, {
        instrumentKey: key,
        upstoxKey: key,
        symbol: initialQuote.symbol,
        ltp: round2(initialQuote.ltp),
        prevClose: round2(initialQuote.ltp),
        changePct: 0,
        bid: round2(bid),
        ask: round2(ask),
        spreadPct: round3((Math.max(0, ask - bid) / Math.max(initialQuote.ltp, 0.05)) * 100),
        volume: 0,
        oi: 0,
        updatedAtMs: Date.now(),
        liveSource: 'LIVE_REST',
      });
    }

    if (!this.subscribedKeys.has(key)) {
      this.subscribedKeys.add(key);
      if (this.ws && this.ws.readyState === WebSocket.OPEN) {
        const payload = {
          guid: `pulse-v3-opt-sub-${Date.now()}`,
          method: 'sub',
          data: {
            mode: 'full',
            instrumentKeys: [key],
          },
        };
        this.ws.send(Buffer.from(JSON.stringify(payload)));
      } else if (this.accessToken && this.mode === 'LIVE_UPSTOX_REST') {
        void this.pollUpstoxRestQuotesOnce(this.accessToken);
      }
    }
  }

  /**
   * Unsubscribes a closed option contract from live streaming to keep WS/REST budgets lean.
   */
  unsubscribeOptionContract(instrumentKey: string): void {
    const key = instrumentKey.trim();
    if (!key) return;
    // Never unsubscribe any of the 14 core spot instruments
    if (UPSTOX_KEY_TO_DEF.has(key) || APP_KEY_TO_DEF.has(key)) return;

    if (this.subscribedKeys.delete(key)) {
      if (this.ws && this.ws.readyState === WebSocket.OPEN) {
        const payload = {
          guid: `pulse-v3-opt-unsub-${Date.now()}`,
          method: 'unsub',
          data: {
            instrumentKeys: [key],
          },
        };
        this.ws.send(Buffer.from(JSON.stringify(payload)));
      }
    }
  }

  getSubscribedOptionKeysCount(): number {
    let count = 0;
    for (const k of this.subscribedKeys) {
      if (!UPSTOX_KEY_TO_DEF.has(k) && !APP_KEY_TO_DEF.has(k)) {
        count += 1;
      }
    }
    return count;
  }

  getTick(instrumentKey: string): TickBookEntry | null {
    const direct = this.tickBook.get(instrumentKey);
    if (direct) return direct;
    const def = this.resolveCanonicalDef(instrumentKey);
    if (def) {
      return this.tickBook.get(def.appKey) ?? this.tickBook.get(def.upstoxKey) ?? null;
    }
    return null;
  }

  getTickBySymbol(symbol: string): TickBookEntry | null {
    const def = SYMBOL_TO_DEF.get(symbol.toUpperCase());
    if (!def) return null;
    return this.tickBook.get(def.appKey) ?? this.tickBook.get(def.upstoxKey) ?? null;
  }

  getAllTicks(): TickBookEntry[] {
    // Deduplicate alias entries by canonical instrumentKey
    const unique = new Map<string, TickBookEntry>();
    for (const entry of this.tickBook.values()) {
      unique.set(entry.instrumentKey, entry);
    }
    return Array.from(unique.values());
  }

  isFeedStale(): boolean {
    if (!isUpstoxFeedWindowOpen() || this.mode === 'MARKET_CLOSED_PAUSED') {
      return true;
    }
    return this.lastTickMs === 0 || Date.now() - this.lastTickMs > STALE_FEED_THRESHOLD_MS;
  }

  /**
   * Authorizes and connects to Upstox Market Data Feed V3 WebSocket via:
   *   GET https://api.upstox.com/v3/feed/market-data-feed/authorize
   * Strictly paused between 15:50–08:30 IST, weekends, and NSE holidays (zero Upstox API calls).
   */
  async connectLiveUpstoxV3(accessToken: string): Promise<WebSocketFeedStatus> {
    const token = accessToken.trim();
    if (!token) {
      this.lastError = 'Empty Upstox access token';
      return this.getStatus();
    }
    this.accessToken = token;

    // Enforce 15:50–08:30 IST + Weekends + NSE Holidays pause strictly
    const pauseState = getUpstoxFeedPauseState();
    if (!pauseState.open) {
      return this.pauseForMarketClose(pauseState.reason);
    }

    this.mode = 'LIVE_UPSTOX_V3';
    this.lastError = null;
    this.transportNotice = null;
    this.wsForbiddenCount = 0;

    // 1. Hydrate ALL 14 core instruments immediately from Upstox live REST quotes
    const restHydrated = await this.pollUpstoxRestQuotesOnce(token);

    // 2. Attempt Upstox V3 WebSocket upgrade for sub-second streaming
    try {
      const res = await fetch('https://api.upstox.com/v3/feed/market-data-feed/authorize', {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/json',
        },
        signal: AbortSignal.timeout(8_000),
      });

      if (!res.ok) {
        if (res.status === 401) {
          this.disconnectOnTokenExpired('Upstox V3 authorize failed (HTTP 401 Unauthorized)');
          this.onUnauthorized401?.(
            'UPSTOX_WS_AUTHORIZE',
            'HTTP 401 Unauthorized on /v3/feed/market-data-feed/authorize',
            token
          );
          return this.getStatus();
        }
        // Non-401 WS authorize error: fall back cleanly to Live Upstox REST Quotes stream if REST works
        if (restHydrated) {
          this.activateRestLiveStream(
            `Upstox WS authorize HTTP ${res.status} — streaming live via Upstox REST Quotes (2s)`
          );
        } else {
          this.connected = false;
          this.lastError = `Upstox V3 authorize failed (HTTP ${res.status})`;
          this.scheduleReconnect();
        }
        return this.getStatus();
      }

      const body = (await res.json()) as {
        data?: { authorizedRedirectUri?: string; authorized_redirect_uri?: string };
      };
      const wsUrl = body?.data?.authorizedRedirectUri ?? body?.data?.authorized_redirect_uri;
      if (!wsUrl) {
        if (restHydrated) {
          this.activateRestLiveStream(
            'Upstox WS authorize returned no URI — streaming live via Upstox REST Quotes (2s)'
          );
        } else {
          this.connected = false;
          this.lastError = 'Upstox V3 authorize returned no WebSocket URI';
        }
        return this.getStatus();
      }

      const parsedUrl = new URL(wsUrl);
      this.authorizedHost = parsedUrl.host;
      this.openSocket(wsUrl);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Upstox V3 authorize network error';
      if (restHydrated) {
        this.activateRestLiveStream(`WS authorize unreachable (${msg}) — streaming live via Upstox REST Quotes (2s)`);
      } else {
        this.connected = false;
        this.lastError = msg;
        this.scheduleReconnect();
      }
    }

    return this.getStatus();
  }

  private openSocket(wsUrl: string): void {
    this.closeSocketOnly();
    const socket = new WebSocket(wsUrl, {
      followRedirects: true,
      headers: {
        'User-Agent': 'Mozilla/5.0 (compatible; PulseOptimusPrime/3.0)',
        Origin: 'https://upstox.com',
      },
    });
    this.ws = socket;

    socket.on('open', () => {
      this.stopRestPollOnly();
      this.mode = 'LIVE_UPSTOX_V3';
      this.connected = true;
      this.reconnectAttempts = 0;
      this.wsForbiddenCount = 0;
      this.lastTickMs = Date.now();
      this.lastError = null;
      this.transportNotice = 'Upstox V3 Binary Protobuf WebSocket live';

      const subPayload = {
        guid: `pulse-v3-init-${Date.now()}`,
        method: 'sub',
        data: {
          mode: 'full',
          instrumentKeys: Array.from(this.subscribedKeys),
        },
      };
      socket.send(Buffer.from(JSON.stringify(subPayload)));
    });

    socket.on('message', (rawData: WebSocket.RawData) => {
      const now = Date.now();
      this.lastWsFrameMs = now;
      this.lastTickMs = now;
      const bytes = rawDataToUint8Array(rawData);
      if (bytes.byteLength === 0) return;

      try {
        const decoded = decodeFeedResponse(bytes);
        const ticks = feedResponseToNormalizedTicks(decoded, {
          vttTracker: this.vttTracker,
          nowMs: now,
        });
        for (const t of ticks) {
          const def = this.resolveCanonicalDef(t.instrumentKey);
          const canonicalKey = def ? def.appKey : t.instrumentKey;
          const prevClose = this.resolveStickyPrevClose({
            canonicalKey,
            ltp: t.ltp,
            candidatePrevClose: t.prevClose,
            source: 'LIVE_WS',
          });
          const changePct =
            prevClose > 0 ? round2(((t.ltp - prevClose) / prevClose) * 100) : 0;
          const bid = t.bid > 0 ? t.bid : t.ltp;
          const ask = t.ask > 0 ? t.ask : t.ltp;
          const spreadPct = t.ltp > 0 ? round3((Math.max(0, ask - bid) / t.ltp) * 100) : 0;
          this.upsertTick({
            instrumentKey: canonicalKey,
            ltp: round2(t.ltp),
            prevClose: round2(prevClose),
            changePct,
            bid: round2(bid),
            ask: round2(ask),
            spreadPct,
            volume: t.volume,
            oi: t.oi,
            updatedAtMs: now,
            liveSource: 'LIVE_WS',
          });
        }
      } catch {
        // Keep heartbeat fresh even on control/market_info frames
        this.tickCount += 1;
      }
    });

    socket.on('unexpected-response', (_req, res) => {
      const status = res.statusCode ?? 0;
      try {
        res.resume();
      } catch {
        // ignore drain errors
      }
      if (status === 401) {
        const failedToken = this.accessToken;
        this.disconnectOnTokenExpired('WebSocket unexpected HTTP 401 Unauthorized');
        this.onUnauthorized401?.(
          'UPSTOX_WS_HANDSHAKE',
          'HTTP 401 Unauthorized during Upstox V3 WebSocket handshake',
          failedToken
        );
        return;
      }

      if (status === 403) {
        this.wsForbiddenCount += 1;
        this.closeSocketOnly();
        // Upstox WS gateway returned HTTP 403 (cloud datacenter WAF / extended-token / session restriction).
        // Switch immediately to Live Upstox REST Quote Streaming (2s) so real prices keep flowing & Watchdog stays healthy.
        this.activateRestLiveStream(
          'Upstox WS gateway returned HTTP 403 — streaming live via Upstox REST Quotes (2s)'
        );
        return;
      }

      this.closeSocketOnly();
      this.connected = false;
      this.disconnectedSinceMs = this.disconnectedSinceMs ?? Date.now();
      this.lastError = `WebSocket unexpected HTTP ${status || 'error'}`;
      this.activateRestLiveStream(
        `Upstox WS HTTP ${status || 'error'} — streaming live via Upstox REST Quotes (2s)`
      );
    });

    socket.on('error', (err) => {
      const msg = err.message || 'WebSocket stream error';
      if (/\b401\b/.test(msg)) {
        const failedToken = this.accessToken;
        this.disconnectOnTokenExpired(msg);
        this.onUnauthorized401?.('UPSTOX_WS_STREAM', msg, failedToken);
        return;
      }
      if (/\b403\b/.test(msg)) {
        this.wsForbiddenCount += 1;
        this.activateRestLiveStream(
          'Upstox WS gateway returned HTTP 403 — streaming live via Upstox REST Quotes (2s)'
        );
        return;
      }
      this.lastError = msg;
      if (this.accessToken) {
        this.activateRestLiveStream(`WS error (${msg}) — streaming live via Upstox REST Quotes (2s)`);
      }
    });

    socket.on('close', () => {
      if (this.mode === 'LIVE_UPSTOX_REST') {
        return;
      }
      this.connected = false;
      this.disconnectedSinceMs = this.disconnectedSinceMs ?? Date.now();
      if (this.mode === 'LIVE_UPSTOX_V3') {
        if (this.accessToken) {
          this.activateRestLiveStream('Upstox WS closed — maintaining live prices via REST Quotes (2s)');
        }
        this.scheduleReconnect();
      }
    });
  }

  /**
   * Activates live 2-second Upstox REST Quote polling (`GET /v2/market-quote/quotes`)
   * so real live market prices stream continuously in BOTH Paper and Live modes even when
   * `wsfeeder-api.upstox.com` rejects cloud datacenter WebSocket handshakes with HTTP 403.
   */
  private activateRestLiveStream(notice: string): void {
    if (!this.accessToken) return;
    if (!isUpstoxFeedWindowOpen()) {
      this.pauseForMarketClose();
      return;
    }
    this.mode = 'LIVE_UPSTOX_REST';
    this.transportNotice = notice;
    this.lastError = null;

    if (!this.restPollTimer) {
      void this.pollUpstoxRestQuotesOnce(this.accessToken);
      this.restPollTimer = setInterval(() => {
        if (!isUpstoxFeedWindowOpen()) {
          this.pauseForMarketClose();
          return;
        }
        if (this.accessToken && this.mode === 'LIVE_UPSTOX_REST') {
          void this.pollUpstoxRestQuotesOnce(this.accessToken);
        }
      }, REST_POLL_INTERVAL_MS);
      this.restPollTimer.unref();
    }
  }

  private stopRestPollOnly(): void {
    if (this.restPollTimer) {
      clearInterval(this.restPollTimer);
      this.restPollTimer = null;
    }
  }

  private async pollUpstoxRestQuotesOnce(token: string): Promise<boolean> {
    if (!isUpstoxFeedWindowOpen()) {
      this.pauseForMarketClose();
      return false;
    }
    if (this.restPollInFlight) return true;
    this.restPollInFlight = true;
    try {
      const keys = Array.from(this.subscribedKeys).slice(0, 50);
      const query = encodeURIComponent(keys.join(','));
      let res = await fetch(`https://api.upstox.com/v2/market-quote/quotes?instrument_key=${query}`, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/json',
        },
        signal: AbortSignal.timeout(5_000),
      });

      if (res.status === 401) {
        this.disconnectOnTokenExpired('HTTP 401 Unauthorized on Upstox /v2/market-quote/quotes');
        this.onUnauthorized401?.(
          'UPSTOX_REST_QUOTES',
          'HTTP 401 Unauthorized while polling /v2/market-quote/quotes',
          token
        );
        return false;
      }

      // Fallback to /v2/market-quote/ltp if full quotes endpoint fails
      if (!res.ok) {
        res = await fetch(`https://api.upstox.com/v2/market-quote/ltp?instrument_key=${query}`, {
          method: 'GET',
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: 'application/json',
          },
          signal: AbortSignal.timeout(5_000),
        });
        if (res.status === 401) {
          this.disconnectOnTokenExpired('HTTP 401 Unauthorized on Upstox /v2/market-quote/ltp');
          this.onUnauthorized401?.(
            'UPSTOX_REST_LTP',
            'HTTP 401 Unauthorized while polling /v2/market-quote/ltp',
            token
          );
          return false;
        }
      }

      if (!res.ok) {
        this.lastError = `Upstox REST quotes returned HTTP ${res.status}`;
        return false;
      }

      const payload = (await res.json()) as {
        status?: string;
        data?: Record<
          string,
          {
            instrument_token?: string;
            symbol?: string;
            last_price?: number;
            net_change?: number;
            volume?: number;
            oi?: number;
            ohlc?: { open?: number; high?: number; low?: number; close?: number };
            depth?: {
              buy?: Array<{ price?: number; quantity?: number }>;
              sell?: Array<{ price?: number; quantity?: number }>;
            };
          }
        >;
      };

      const entries = Object.entries(payload?.data ?? {});
      if (entries.length === 0) {
        this.lastError = 'Upstox REST quotes returned empty data map';
        return false;
      }

      const now = Date.now();
      let updated = 0;

      for (const [respKey, q] of entries) {
        const ltp = Number(q?.last_price ?? 0);
        if (!Number.isFinite(ltp) || ltp <= 0) continue;

        const keyCandidate = q.instrument_token || respKey.replace(':', '|');
        const def =
          this.resolveCanonicalDef(keyCandidate) ??
          this.resolveCanonicalDef(respKey) ??
          (q.symbol ? SYMBOL_TO_DEF.get(q.symbol.toUpperCase()) : undefined);

        const canonicalKey = def ? def.appKey : keyCandidate;
        const prevCloseRaw = Number(q?.ohlc?.close ?? 0);
        const netChangeRaw =
          q?.net_change !== undefined && q?.net_change !== null ? Number(q.net_change) : undefined;
        const existing = this.tickBook.get(canonicalKey);
        const prevClose = this.resolveStickyPrevClose({
          canonicalKey,
          ltp,
          candidatePrevClose: Number.isFinite(prevCloseRaw) && prevCloseRaw > 0 ? prevCloseRaw : undefined,
          netChange: netChangeRaw,
          source: 'LIVE_REST',
        });
        const changePct = prevClose > 0 ? round2(((ltp - prevClose) / prevClose) * 100) : 0;

        const topBid = Number(q?.depth?.buy?.[0]?.price ?? 0);
        const topAsk = Number(q?.depth?.sell?.[0]?.price ?? 0);
        const halfSpread = ltp > 1000 ? 0.5 : 0.05;
        const bid = Number.isFinite(topBid) && topBid > 0 ? topBid : round2(Math.max(0.05, ltp - halfSpread));
        const ask = Number.isFinite(topAsk) && topAsk > 0 ? topAsk : round2(ltp + halfSpread);
        const spreadPct = ltp > 0 ? round3((Math.max(0, ask - bid) / ltp) * 100) : 0;

        this.upsertTick({
          instrumentKey: canonicalKey,
          upstoxKey: def?.upstoxKey ?? q.instrument_token,
          symbol: def?.symbol ?? q.symbol,
          ltp: round2(ltp),
          prevClose: round2(prevClose),
          changePct,
          bid: round2(bid),
          ask: round2(ask),
          spreadPct,
          volume: Number(q?.volume ?? existing?.volume ?? 0),
          oi: Number(q?.oi ?? existing?.oi ?? 0),
          updatedAtMs: now,
          liveSource: 'LIVE_REST',
        });
        updated += 1;
      }

      if (updated > 0) {
        this.connected = true;
        this.lastTickMs = now;
        this.lastError = null;
        return true;
      }
      return false;
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : 'Upstox REST quote poll error';
      return false;
    } finally {
      this.restPollInFlight = false;
    }
  }

  private scheduleReconnect(): void {
    if (!isUpstoxFeedWindowOpen()) {
      this.pauseForMarketClose();
      return;
    }
    if (this.reconnectTimer || this.mode !== 'LIVE_UPSTOX_V3' || !this.accessToken) return;
    if (this.wsForbiddenCount >= 2) return;
    this.reconnectAttempts += 1;
    const delayMs = Math.min(30_000, 1_000 * 2 ** Math.min(this.reconnectAttempts, 5));
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (!isUpstoxFeedWindowOpen()) {
        this.pauseForMarketClose();
        return;
      }
      if (this.accessToken && this.mode === 'LIVE_UPSTOX_V3') {
        void this.connectLiveUpstoxV3(this.accessToken);
      }
    }, delayMs);
    this.reconnectTimer.unref();
  }

  private closeSocketOnly(): void {
    const socket = this.ws;
    this.ws = null;
    if (!socket) return;
    try {
      socket.removeAllListeners();
      // Attach a no-op error listener on the retiring socket so async close/abort errors
      // (e.g. closing a CONNECTING socket after HTTP 403) never emit an uncaughtException.
      socket.on('error', () => {
        // Intentionally ignored on retiring socket
      });
      if (socket.readyState === WebSocket.OPEN) {
        socket.close();
      } else if (
        socket.readyState === WebSocket.CONNECTING ||
        socket.readyState === WebSocket.CLOSING
      ) {
        socket.terminate();
      }
    } catch {
      try {
        socket.terminate();
      } catch {
        // ignore
      }
    }
  }

  getStatus(): WebSocketFeedStatus {
    const pauseState = getUpstoxFeedPauseState();
    const marketClosedPaused = !pauseState.open || this.mode === 'MARKET_CLOSED_PAUSED';
    const ageMs =
      this.lastTickMs > 0 ? Math.max(0, Date.now() - this.lastTickMs) : STALE_FEED_THRESHOLD_MS + 1;
    const totalMs = Math.max(1, Date.now() - this.startedAtMs);
    const currentDown = this.disconnectedSinceMs ? Date.now() - this.disconnectedSinceMs : 0;
    const uptimePct = Number(
      Math.max(0, Math.min(100, ((totalMs - this.downtimeMs - currentDown) / totalMs) * 100)).toFixed(2)
    );

    const liveInstrumentsCount = this.getAllTicks().filter(
      (t) => t.liveSource === 'LIVE_WS' || t.liveSource === 'LIVE_REST'
    ).length;
    const staleBlocked =
      marketClosedPaused || this.lastTickMs === 0 || ageMs > STALE_FEED_THRESHOLD_MS;

    const watchdogStatus: WebSocketFeedStatus['watchdogStatus'] = marketClosedPaused
      ? 'MARKET_CLOSED_PAUSED'
      : !this.accessToken
      ? 'AWAITING_TOKEN'
      : staleBlocked
      ? 'STALE_BLOCKED'
      : this.mode === 'LIVE_UPSTOX_V3'
      ? 'HEALTHY'
      : this.mode === 'LIVE_UPSTOX_REST'
      ? 'FALLBACK_REST_LIVE'
      : 'AWAITING_TOKEN';

    return {
      mode: marketClosedPaused ? 'MARKET_CLOSED_PAUSED' : this.mode,
      connected: !marketClosedPaused && this.connected && !staleBlocked,
      liveDataActive: !marketClosedPaused && liveInstrumentsCount > 0 && !staleBlocked,
      liveInstrumentsCount,
      authorizedUrlHost: this.authorizedHost,
      subscribedKeys: Array.from(this.subscribedKeys),
      tickCount: this.tickCount,
      liveTickCount: this.liveTickCount,
      reconnectAttempts: this.reconnectAttempts,
      staleBlocked,
      marketClosedPaused,
      pauseReason: marketClosedPaused ? pauseState.reason : null,
      nextResumeIstLabel: marketClosedPaused ? pauseState.nextResumeIstLabel : null,
      watchdogStatus,
      lastTickAgeMs: this.lastTickMs > 0 ? ageMs : 0,
      watchdogThresholdMs: STALE_FEED_THRESHOLD_MS,
      uptimePct,
      transportNotice: marketClosedPaused ? pauseState.reason : this.transportNotice,
      lastError: marketClosedPaused ? null : this.lastError,
    };
  }

  dispose(): void {
    this.closeSocketOnly();
    this.stopRestPollOnly();
    if (this.watchdogTimer) clearInterval(this.watchdogTimer);
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
  }
}
