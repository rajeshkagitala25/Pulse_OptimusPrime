import { randomUUID } from 'node:crypto';
import { WebSocket as WsWebSocket } from 'ws';
import { calculateBlackScholes, round2 } from '../core/quant.ts';
import { getIstDateString, getIstTimeHHMM } from '../core/sessionClock.ts';
import type { OHLCBar, OptionSide } from '../core/types.ts';
import type {
  BrokerConnectionStatus,
  BrokerTokenSource,
  ExchangeSegment,
  FeedHealthReport,
  FeedHealthStatus,
  FeedMode,
  ILiveTokenFeedAdapter,
  IMarketFeedAdapter,
  InstrumentContract,
  MultiAssetSpec,
  NormalizedMarketTick,
  OptionQuoteLive,
} from '../core/v2Types.ts';
import { CORE_INDEX_SPECS } from '../core/instrumentMaster.ts';
import {
  decodeFeedResponse,
  feedResponseToNormalizedTicks,
  UpstoxVttDeltaTracker,
  type MarketInfo,
} from './upstoxV3Proto.ts';
import { fetchUpstoxInstrumentMaster } from './upstoxInstrumentMaster.ts';

function nextWeekdayIso(refIso: string, weekday: number, weeksOffset = 0): string {
  const [y, m, d] = refIso.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d, 12, 0, 0));
  const diff = (weekday - dt.getUTCDay() + 7) % 7;
  dt.setUTCDate(dt.getUTCDate() + diff + weeksOffset * 7);
  return dt.toISOString().slice(0, 10);
}

function lastWeekdayOfMonthIso(refIso: string, weekday: number, monthOffset = 0): string {
  const [y, m] = refIso.split('-').map(Number);
  const last = new Date(Date.UTC(y, m + monthOffset, 0, 12, 0, 0));
  while (last.getUTCDay() !== weekday) {
    last.setUTCDate(last.getUTCDate() - 1);
  }
  const iso = last.toISOString().slice(0, 10);
  if (monthOffset === 0 && iso < refIso) {
    return lastWeekdayOfMonthIso(refIso, weekday, 1);
  }
  return iso;
}

function toCompactToken(iso: string): string {
  const months = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
  const [y, m, d] = iso.split('-').map(Number);
  return `${String(d).padStart(2, '0')}${months[(m - 1) % 12]}${String(y).slice(-2)}`;
}

function buildSyntheticContracts(
  specs: readonly MultiAssetSpec[],
  segment: 'NSE' | 'BSE' | 'MCX',
  refDate: Date
): InstrumentContract[] {
  const istDate = getIstDateString(refDate);
  const out: InstrumentContract[] = [];

  for (const spec of specs) {
    if (!spec.optionSegment.startsWith(segment)) continue;

    // Underlying spot/index contract
    out.push({
      instrumentKey: spec.underlyingInstrumentKey ?? `${spec.underlyingSegment}|${spec.symbol}`,
      underlyingId: spec.id,
      symbol: spec.symbol,
      exchangeSegment: spec.underlyingSegment,
      optionType: 'SPOT',
      strike: null,
      expiryIso: null,
      lotSize: spec.defaultLotSize,
      tickSize: 0.05,
    });

    const weekday = spec.expiryWeekday ?? 4;
    const expiries: string[] =
      spec.expiryCycle === 'WEEKLY'
        ? [
            nextWeekdayIso(istDate, weekday, 0),
            nextWeekdayIso(istDate, weekday, 1),
            lastWeekdayOfMonthIso(istDate, weekday, 0),
          ]
        : [
            lastWeekdayOfMonthIso(istDate, weekday, 0),
            lastWeekdayOfMonthIso(istDate, weekday, 1),
          ];

    const uniqueExpiries = Array.from(new Set(expiries)).sort();

    if (spec.isFuturesUnderlying) {
      for (const exp of uniqueExpiries) {
        out.push({
          instrumentKey: `${spec.optionSegment}|${spec.symbol}${toCompactToken(exp)}FUT`,
          underlyingId: spec.id,
          symbol: `${spec.symbol}FUT`,
          exchangeSegment: spec.optionSegment,
          optionType: 'FUT',
          strike: null,
          expiryIso: exp,
          lotSize: spec.defaultLotSize,
          tickSize: 0.05,
        });
      }
    }

    const atm = Math.round(spec.fallbackSpot / spec.strikeStep) * spec.strikeStep;
    const radius = spec.atmSubscriptionRadiusSteps ?? 5;
    for (const exp of uniqueExpiries) {
      for (let i = -radius; i <= radius; i++) {
        const strike = atm + i * spec.strikeStep;
        if (strike <= 0) continue;
        for (const opt of ['CE', 'PE'] as const) {
          out.push({
            instrumentKey: `${spec.optionSegment}|${spec.symbol}${toCompactToken(exp)}${strike}${opt}`,
            underlyingId: spec.id,
            symbol: `${spec.symbol}${strike}${opt}`,
            exchangeSegment: spec.optionSegment,
            optionType: opt,
            strike,
            expiryIso: exp,
            lotSize: spec.defaultLotSize,
            tickSize: 0.05,
          });
        }
      }
    }
  }

  return out;
}

function buildSyntheticBars(
  baseSpot: number,
  interval: '1m' | '5m',
  tradingDays: number,
  seed = 42
): OHLCBar[] {
  const barsPerDay = interval === '1m' ? 375 : 75;
  const totalBars = Math.max(30, tradingDays * barsPerDay);
  const stepMs = interval === '1m' ? 60_000 : 300_000;
  const now = Date.now();
  const bars: OHLCBar[] = [];
  let s = seed >>> 0;
  const rand = () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };

  let price = baseSpot;
  for (let i = 0; i < totalBars; i++) {
    const ts = now - (totalBars - i) * stepMs;
    const open = price;
    const pctMove = (rand() - 0.495) * 0.0028;
    const close = round2(Math.max(10, open * (1 + pctMove)));
    const wick = Math.max(0.5, open * 0.0009 * (0.4 + rand()));
    const high = round2(Math.max(open, close) + wick);
    const low = round2(Math.max(1, Math.min(open, close) - wick));
    const volume = Math.round(80_000 + rand() * 140_000);
    bars.push({
      timestamp: ts,
      timeLabel: new Date(ts).toISOString().slice(11, 16),
      open,
      high,
      low,
      close,
      volume,
    });
    price = close;
  }
  return bars;
}

abstract class BaseFeedAdapter implements IMarketFeedAdapter {
  abstract readonly id: string;
  abstract readonly name: string;
  abstract readonly supportsMcxOptionChain: boolean;
  abstract readonly maxKeysPerSocket: number;

  protected health: FeedHealthStatus = 'DISCONNECTED';
  protected lastTickAtMs: number | null = null;
  protected readonly subscribed = new Set<string>();
  protected readonly handlers = new Set<(tick: NormalizedMarketTick) => void>();
  protected readonly assetSpecs: MultiAssetSpec[];

  constructor(specs: readonly MultiAssetSpec[] = CORE_INDEX_SPECS) {
    this.assetSpecs = [...specs];
  }

  registerSpec(spec: MultiAssetSpec): void {
    if (!this.assetSpecs.some((s) => s.id === spec.id)) {
      this.assetSpecs.push(spec);
    }
  }

  async connect(): Promise<void> {
    this.health = this.id === 'simulated' ? 'SIMULATED' : 'CONNECTED';
  }

  async disconnect(): Promise<void> {
    this.subscribed.clear();
    this.health = 'DISCONNECTED';
  }

  async subscribe(instrumentKeys: string[]): Promise<void> {
    const projected = new Set(this.subscribed);
    for (const k of instrumentKeys) projected.add(k);
    if (projected.size > this.maxKeysPerSocket) {
      throw new Error(
        `[${this.id}] Subscription budget exceeded: ${projected.size} > maxKeysPerSocket (${this.maxKeysPerSocket})`
      );
    }
    for (const k of instrumentKeys) this.subscribed.add(k);
  }

  async unsubscribe(instrumentKeys: string[]): Promise<void> {
    for (const k of instrumentKeys) this.subscribed.delete(k);
  }

  getSubscribedKeys(): string[] {
    return Array.from(this.subscribed);
  }

  onTick(handler: (tick: NormalizedMarketTick) => void): () => void {
    this.handlers.add(handler);
    return () => {
      this.handlers.delete(handler);
    };
  }

  emitTick(tick: NormalizedMarketTick): void {
    this.lastTickAtMs = tick.timestampMs;
    for (const handler of this.handlers) {
      handler(tick);
    }
  }

  getHealth(): FeedHealthReport {
    return {
      status: this.health,
      connected: this.health === 'CONNECTED' || this.health === 'SIMULATED',
      subscribedKeys: this.subscribed.size,
      lastTickAtMs: this.lastTickAtMs,
    };
  }

  async fetchInstrumentMaster(
    segment: 'NSE' | 'BSE' | 'MCX',
    refDate: Date = new Date()
  ): Promise<InstrumentContract[]> {
    return buildSyntheticContracts(this.assetSpecs, segment, refDate);
  }

  async fetchHistoricalBars(
    instrumentKey: string,
    interval: '1m' | '5m',
    tradingDays: number
  ): Promise<OHLCBar[]> {
    const matched = this.assetSpecs.find(
      (s) => s.underlyingInstrumentKey === instrumentKey || instrumentKey.includes(s.symbol)
    );
    const base = matched?.fallbackSpot ?? 24800;
    return buildSyntheticBars(base, interval, tradingDays);
  }

  async fetchOptionChain(underlyingId: string, expiryIso: string): Promise<OptionQuoteLive[]> {
    const spec = this.assetSpecs.find((s) => s.id === underlyingId);
    if (!spec) return [];
    const spot = spec.fallbackSpot;
    const atm = Math.round(spot / spec.strikeStep) * spec.strikeStep;
    const radius = spec.atmSubscriptionRadiusSteps ?? 5;
    const quotes: OptionQuoteLive[] = [];

    for (let i = -radius; i <= radius; i++) {
      const strike = atm + i * spec.strikeStep;
      if (strike <= 0) continue;
      for (const opt of ['CE', 'PE'] as const) {
        const bs = calculateBlackScholes(spot, strike, 4, 14.2, opt);
        const halfSpread = round2(bs.premium * 0.002);
        quotes.push({
          instrumentKey: `${spec.optionSegment}|${spec.symbol}${toCompactToken(expiryIso)}${strike}${opt}`,
          strike,
          optionType: opt as OptionSide,
          expiryIso,
          lotSize: spec.defaultLotSize,
          exchangeSegment: spec.optionSegment,
          ltp: bs.premium,
          bid: round2(Math.max(0.05, bs.premium - halfSpread)),
          ask: round2(bs.premium + halfSpread),
          oi: Math.round(spec.defaultLotSize * 50_000 * Math.exp(-Math.pow(i / 3.5, 2))),
          changeOi: opt === 'PE' ? 120_000 : -65_000,
          iv: bs.iv,
          delta: bs.delta,
          gamma: bs.gamma,
          theta: bs.theta,
          vega: bs.vega,
          volume: 250_000,
        });
      }
    }
    return quotes;
  }
}

export type UpstoxSubscriptionMode = 'ltpc' | 'option_greeks' | 'full' | 'full_d30';

export type UpstoxWsRawData = Buffer | Uint8Array | ArrayBuffer | Buffer[];

export type FetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>;

/**
 * Minimal structural WebSocket contract satisfied by both `ws.WebSocket`
 * and lightweight EventEmitter mocks in unit tests without `as any` casts.
 */
export interface UpstoxWsLike {
  readonly readyState: number;
  send(data: Buffer | Uint8Array, cb?: (err?: Error) => void): void;
  close(code?: number, reason?: string): void;
  terminate?(): void;
  on(event: 'open', listener: () => void): unknown;
  on(event: 'message', listener: (data: UpstoxWsRawData, isBinary?: boolean) => void): unknown;
  on(event: 'close', listener: (code: number, reason?: Buffer | string) => void): unknown;
  on(event: 'error', listener: (error: Error) => void): unknown;
  off?(event: 'open', listener: () => void): unknown;
  off?(event: 'message', listener: (data: UpstoxWsRawData, isBinary?: boolean) => void): unknown;
  off?(event: 'close', listener: (code: number, reason?: Buffer | string) => void): unknown;
  off?(event: 'error', listener: (error: Error) => void): unknown;
  removeListener?(event: 'open', listener: () => void): unknown;
  removeListener?(
    event: 'message',
    listener: (data: UpstoxWsRawData, isBinary?: boolean) => void
  ): unknown;
  removeListener?(
    event: 'close',
    listener: (code: number, reason?: Buffer | string) => void
  ): unknown;
  removeListener?(event: 'error', listener: (error: Error) => void): unknown;
}

export interface UpstoxV3FeedAdapterOptions {
  readonly accessToken?: string | null;
  readonly apiKey?: string | null;
  readonly apiSecret?: string | null;
  readonly specs?: readonly MultiAssetSpec[];
  readonly fetchImpl?: FetchLike;
  readonly wsFactory?: (url: string) => UpstoxWsLike;
  readonly tokenSource?: BrokerTokenSource;
  readonly reconnectBaseDelayMs?: number;
  readonly reconnectMaxDelayMs?: number;
  readonly maxReconnectAttempts?: number;
  readonly subscriptionMode?: UpstoxSubscriptionMode;
  readonly allowPublicMasterFetch?: boolean;
  readonly apiBaseUrl?: string;
  readonly masterBaseUrl?: string;
  readonly authorizeTimeoutMs?: number;
  readonly restTimeoutMs?: number;
}

const VALID_EXCHANGE_SEGMENTS: ReadonlySet<string> = new Set<ExchangeSegment>([
  'NSE_INDEX',
  'NSE_EQ',
  'NSE_FO',
  'BSE_INDEX',
  'BSE_FO',
  'MCX_FO',
]);

const KNOWN_MCX_IDS: ReadonlySet<string> = new Set([
  'CRUDEOIL',
  'NATURALGAS',
  'GOLD',
  'SILVER',
]);

export function normalizeTokenInput(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const clean = raw.trim().replace(/^Bearer(?:\s+|$)/i, '').trim();
  return clean.length > 0 ? clean : null;
}

export function maskToken(token: string | null | undefined): string | null {
  const clean = normalizeTokenInput(token);
  if (!clean) return null;
  if (clean.length <= 10) return '****';
  return `${clean.slice(0, 6)}...${clean.slice(-4)}`;
}

export function peekJwtExpiryIso(token: string | null | undefined): string | null {
  const clean = normalizeTokenInput(token);
  if (!clean) return null;
  const parts = clean.split('.');
  if (parts.length !== 3) return null;
  try {
    const jsonText = Buffer.from(parts[1], 'base64url').toString('utf8');
    const payload = JSON.parse(jsonText) as { exp?: unknown };
    if (typeof payload?.exp !== 'number' || !Number.isFinite(payload.exp) || payload.exp <= 0) {
      return null;
    }
    const dt = new Date(payload.exp * 1000);
    return Number.isNaN(dt.getTime()) ? null : dt.toISOString();
  } catch {
    return null;
  }
}

export function sanitizeErrorMessage(
  err: unknown,
  secrets: readonly (string | null | undefined)[] = []
): string {
  let msg = err instanceof Error ? err.message : String(err ?? 'Unknown error');

  for (const secret of secrets) {
    if (typeof secret !== 'string' || secret.length < 4) continue;
    msg = msg.split(secret).join('[REDACTED]');
    const encoded = encodeURIComponent(secret);
    if (encoded !== secret && encoded.length >= 4) {
      msg = msg.split(encoded).join('[REDACTED]');
    }
  }

  msg = msg.replace(/Bearer\s+[A-Za-z0-9\-._~+/]+=*/gi, 'Bearer [REDACTED]');
  msg = msg.replace(
    /eyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{4,}/g,
    '[REDACTED_JWT]'
  );
  msg = msg.replace(
    /(access_token|client_secret|authorization_code|code)=([^&\s"']+)/gi,
    '$1=[REDACTED]'
  );
  msg = msg.replace(/\s+/g, ' ').trim();
  if (msg.length > 300) {
    return `${msg.slice(0, 297)}...`;
  }
  return msg || 'Unknown error';
}

function rawDataToUint8Array(data: UpstoxWsRawData): Uint8Array {
  if (Buffer.isBuffer(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  if (data instanceof Uint8Array) {
    return data;
  }
  if (data instanceof ArrayBuffer) {
    return new Uint8Array(data);
  }
  if (Array.isArray(data)) {
    const merged = Buffer.concat(data);
    return new Uint8Array(merged.buffer, merged.byteOffset, merged.byteLength);
  }
  return new Uint8Array(0);
}

async function fetchWithTimeout(
  fetchImpl: FetchLike,
  url: string,
  init: RequestInit,
  timeoutMs: number
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  try {
    return await fetchImpl(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

function addUtcCalendarDaysIso(isoDate: string, deltaDays: number): string {
  const [y, m, d] = isoDate.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + deltaDays, 0, 0, 0));
  return dt.toISOString().slice(0, 10);
}

function buildCandleDateChunks(
  endIsoDate: string,
  totalCalendarDays: number,
  maxChunkCalendarDays = 28
): Array<{ readonly fromDate: string; readonly toDate: string }> {
  const clampedTotal = Math.max(1, totalCalendarDays);
  const stepDays = Math.max(1, maxChunkCalendarDays - 1);
  const minFromIso = addUtcCalendarDaysIso(endIsoDate, -(clampedTotal - 1));
  const chunks: Array<{ readonly fromDate: string; readonly toDate: string }> = [];

  let chunkEndIso = endIsoDate;
  while (chunkEndIso >= minFromIso) {
    const candidateFrom = addUtcCalendarDaysIso(chunkEndIso, -stepDays);
    const chunkFromIso = candidateFrom < minFromIso ? minFromIso : candidateFrom;
    chunks.push({ fromDate: chunkFromIso, toDate: chunkEndIso });
    if (chunkFromIso <= minFromIso) break;
    chunkEndIso = addUtcCalendarDaysIso(chunkFromIso, -1);
  }
  return chunks.reverse();
}

function parseUpstoxCandleTuple(row: unknown): OHLCBar | null {
  if (!Array.isArray(row) || row.length < 5) return null;
  const rawTs = row[0];
  const ts =
    typeof rawTs === 'number'
      ? rawTs < 1e11
        ? Math.trunc(rawTs * 1000)
        : Math.trunc(rawTs)
      : Date.parse(String(rawTs));
  const open = Number(row[1]);
  const high = Number(row[2]);
  const low = Number(row[3]);
  const close = Number(row[4]);
  const rawVol = row.length >= 6 ? Number(row[5]) : 0;
  const volume = Number.isFinite(rawVol) && rawVol > 0 ? Math.trunc(rawVol) : 0;

  if (
    !Number.isFinite(ts) ||
    !Number.isFinite(open) ||
    !Number.isFinite(high) ||
    !Number.isFinite(low) ||
    !Number.isFinite(close) ||
    open <= 0 ||
    high <= 0 ||
    low <= 0 ||
    close <= 0
  ) {
    return null;
  }

  return {
    timestamp: ts,
    timeLabel: getIstTimeHHMM(new Date(ts)),
    open,
    high,
    low,
    close,
    volume,
  };
}

function normalizeRestOptionIv(raw: unknown): number {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return 0;
  const pct = n <= 1.5 ? n * 100 : n;
  return Number(pct.toFixed(2));
}

function toFiniteFixed(raw: unknown, decimals: number): number {
  const n = Number(raw);
  if (!Number.isFinite(n)) return 0;
  return Number(n.toFixed(decimals));
}

async function extractHttpErrorDetail(resp: Response): Promise<string> {
  try {
    const text = await resp.text();
    if (!text) return resp.statusText || `HTTP ${resp.status}`;
    try {
      const parsed = JSON.parse(text) as {
        errors?: Array<{ message?: string; errorCode?: string }>;
        message?: string;
        error?: string;
      };
      const firstErr = parsed?.errors?.[0]?.message;
      if (firstErr) return firstErr;
      if (parsed?.message) return parsed.message;
      if (parsed?.error) return parsed.error;
    } catch {
      // Non-JSON error body
    }
    // Preserve full body (bounded for memory) so sanitizeErrorMessage redacts secrets BEFORE truncating
    return text.length > 4096 ? text.slice(0, 4096) : text;
  } catch {
    return resp.statusText || `HTTP ${resp.status}`;
  }
}

interface RawUpstoxOptionChainLeg {
  readonly instrument_key?: string;
  readonly market_data?: {
    readonly ltp?: number;
    readonly volume?: number;
    readonly oi?: number;
    readonly prev_oi?: number;
    readonly bid_price?: number;
    readonly ask_price?: number;
  };
  readonly option_greeks?: {
    readonly iv?: number;
    readonly delta?: number;
    readonly gamma?: number;
    readonly theta?: number;
    readonly vega?: number;
  };
}

interface RawUpstoxOptionChainRow {
  readonly expiry?: string;
  readonly strike_price?: number;
  readonly underlying_spot_price?: number;
  readonly call_options?: RawUpstoxOptionChainLeg;
  readonly put_options?: RawUpstoxOptionChainLeg;
}

/**
 * Primary Free Feed Adapter: Upstox Market Data Feed V3 (Protobuf WS, 5,000 keys/socket).
 * Note per Spec §4.1: Upstox `/v2/option/chain` does NOT support `MCX_FO`.
 *
 * When `accessToken` is unset/empty, operates 100% offline in deterministic `SIMULATED`
 * mode with zero outbound HTTP/WebSocket calls (preserving all offline/E2E tests).
 */
export class UpstoxV3FeedAdapter extends BaseFeedAdapter implements ILiveTokenFeedAdapter {
  readonly id = 'upstox_v3';
  readonly name = 'Upstox Market Data Feed V3 (Protobuf WS, 5,000 keys)';
  readonly supportsMcxOptionChain = false;
  readonly maxKeysPerSocket = 5_000;

  private accessToken: string | null;
  private readonly apiKey: string | null;
  private readonly apiSecret: string | null;
  private tokenSource: BrokerTokenSource;
  private tokenUpdatedAtIso: string | null;
  private tokenExpiresAtIso: string | null;
  private readonly fetchImpl: FetchLike;
  private readonly wsFactory: (url: string) => UpstoxWsLike;
  private readonly reconnectBaseDelayMs: number;
  private readonly reconnectMaxDelayMs: number;
  private readonly maxReconnectAttempts: number;
  private activeMode: UpstoxSubscriptionMode;
  private readonly allowPublicMasterFetch: boolean;
  private readonly apiBaseUrl: string;
  private readonly masterBaseUrl: string;
  private readonly authorizeTimeoutMs: number;
  private readonly restTimeoutMs: number;

  private ws: UpstoxWsLike | null = null;
  private activeWsCleanup: (() => void) | null = null;
  private connectionGen = 0;
  private intentionalDisconnect = false;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private wsReconnectCount = 0;
  private consecutiveReconnectAttempts = 0;
  private lastError: string | null = null;
  private latestMarketInfo: MarketInfo | null = null;
  private readonly keyModes = new Map<string, UpstoxSubscriptionMode>();
  private readonly vttTracker = new UpstoxVttDeltaTracker();
  private readonly statusListeners = new Set<(status: BrokerConnectionStatus) => void>();

  // Master cache populated by fetchInstrumentMaster for ISIN & lot-size resolution in REST calls
  private readonly spotKeyByUnderlyingId = new Map<string, string>();
  private readonly lotSizeByInstrumentKey = new Map<string, number>();
  private readonly lotSizeByUnderlyingId = new Map<string, number>();

  constructor(options?: UpstoxV3FeedAdapterOptions) {
    super(options?.specs);

    const rawToken =
      options && 'accessToken' in options
        ? options.accessToken
        : process.env.UPSTOX_ACCESS_TOKEN;
    this.accessToken = normalizeTokenInput(rawToken);

    const rawApiKey =
      options && 'apiKey' in options ? options.apiKey : process.env.UPSTOX_API_KEY;
    this.apiKey = rawApiKey?.trim() || null;

    const rawApiSecret =
      options && 'apiSecret' in options ? options.apiSecret : process.env.UPSTOX_API_SECRET;
    this.apiSecret = rawApiSecret?.trim() || null;

    this.tokenSource = this.accessToken ? (options?.tokenSource ?? 'ENV') : 'NONE';
    this.tokenUpdatedAtIso = this.accessToken ? new Date().toISOString() : null;
    this.tokenExpiresAtIso = this.accessToken ? peekJwtExpiryIso(this.accessToken) : null;

    this.fetchImpl =
      options?.fetchImpl ??
      ((input: string | URL, init?: RequestInit) => globalThis.fetch(input, init));
    this.wsFactory = options?.wsFactory ?? ((url: string) => new WsWebSocket(url));

    this.reconnectBaseDelayMs = Math.max(5, options?.reconnectBaseDelayMs ?? 1_000);
    this.reconnectMaxDelayMs = Math.max(
      this.reconnectBaseDelayMs,
      options?.reconnectMaxDelayMs ?? 30_000
    );
    this.maxReconnectAttempts = Math.max(0, options?.maxReconnectAttempts ?? 10);
    this.activeMode = options?.subscriptionMode ?? 'full';
    this.allowPublicMasterFetch = options?.allowPublicMasterFetch ?? false;
    this.apiBaseUrl = (options?.apiBaseUrl ?? 'https://api.upstox.com').replace(/\/+$/, '');
    this.masterBaseUrl = (
      options?.masterBaseUrl ?? 'https://assets.upstox.com/market-quote/instruments/exchange'
    ).replace(/\/+$/, '');
    this.authorizeTimeoutMs = Math.max(100, options?.authorizeTimeoutMs ?? 10_000);
    this.restTimeoutMs = Math.max(100, options?.restTimeoutMs ?? 15_000);
  }

  private secrets(): readonly (string | null)[] {
    return [this.accessToken, this.apiSecret];
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private emitStatusChange(): void {
    if (this.statusListeners.size === 0) return;
    const status = this.getBrokerStatus();
    for (const listener of this.statusListeners) {
      try {
        listener(status);
      } catch {
        // Isolate subscriber exceptions from broker lifecycle
      }
    }
  }

  onStatusChange(handler: (status: BrokerConnectionStatus) => void): () => void {
    this.statusListeners.add(handler);
    return () => {
      this.statusListeners.delete(handler);
    };
  }

  getLatestMarketInfo(): MarketInfo | null {
    return this.latestMarketInfo;
  }

  getBrokerStatus(): BrokerConnectionStatus {
    const feedMode: FeedMode = this.accessToken ? 'LIVE_UPSTOX_V3' : 'SIMULATED';
    return {
      provider: this.id,
      feedMode,
      feedHealth: this.health,
      connected: this.health === 'CONNECTED' || this.health === 'SIMULATED',
      tokenConfigured: this.accessToken !== null,
      maskedToken: maskToken(this.accessToken),
      tokenSource: this.tokenSource,
      tokenUpdatedAtIso: this.tokenUpdatedAtIso,
      tokenExpiresAtIso: this.tokenExpiresAtIso,
      oauthConfigured: Boolean(this.apiKey && this.apiSecret),
      subscribedKeysCount: this.subscribed.size,
      maxKeysPerSocket: this.maxKeysPerSocket,
      wsReconnectCount: this.wsReconnectCount,
      lastTickAtMs: this.lastTickAtMs,
      lastError: this.lastError,
    };
  }

  private teardownCurrentSocket(code = 1000, reason = 'client teardown'): void {
    const socket = this.ws;
    const cleanup = this.activeWsCleanup;
    this.ws = null;
    this.activeWsCleanup = null;

    if (cleanup) {
      try {
        cleanup();
      } catch {
        // Ignore listener detachment errors
      }
    }

    if (!socket) return;

    // Attach a no-op error listener on the retiring socket so async close/abort errors never crash Node
    try {
      socket.on('error', () => {
        // Intentionally ignored on retired socket
      });
    } catch {
      // Ignore
    }

    try {
      if ((socket.readyState === 0 || socket.readyState === 2) && socket.terminate) {
        socket.terminate();
      } else if (socket.readyState === 1 || socket.readyState === 0) {
        socket.close(code, reason);
      }
    } catch {
      try {
        socket.terminate?.();
      } catch {
        // Ignore teardown errors
      }
    }
  }

  private sendControlFrame(
    method: 'sub' | 'unsub' | 'change_mode',
    instrumentKeys: readonly string[],
    mode?: UpstoxSubscriptionMode
  ): boolean {
    if (instrumentKeys.length === 0 || !this.ws || this.ws.readyState !== 1) {
      return false;
    }

    const data =
      method === 'unsub'
        ? { instrumentKeys: [...instrumentKeys] }
        : { mode: mode ?? this.activeMode, instrumentKeys: [...instrumentKeys] };

    const frame = Buffer.from(
      JSON.stringify({ guid: randomUUID(), method, data }),
      'utf8'
    );

    try {
      this.ws.send(frame);
      return true;
    } catch (err) {
      this.lastError = sanitizeErrorMessage(err, this.secrets());
      return false;
    }
  }

  private replayActiveSubscriptions(): void {
    if (this.subscribed.size === 0) return;
    const byMode = new Map<UpstoxSubscriptionMode, string[]>();
    for (const key of this.subscribed) {
      const mode = this.keyModes.get(key) ?? this.activeMode;
      const bucket = byMode.get(mode);
      if (bucket) {
        bucket.push(key);
      } else {
        byMode.set(mode, [key]);
      }
    }
    for (const [mode, keys] of byMode.entries()) {
      this.sendControlFrame('sub', keys, mode);
    }
  }

  private scheduleReconnect(expectedGen: number): void {
    if (expectedGen !== this.connectionGen || this.intentionalDisconnect || !this.accessToken) {
      return;
    }

    if (this.consecutiveReconnectAttempts >= this.maxReconnectAttempts) {
      this.health = 'DEGRADED';
      this.lastError =
        this.lastError ??
        `Upstox V3 WebSocket reached max reconnect attempts (${this.maxReconnectAttempts})`;
      this.emitStatusChange();
      return;
    }

    const delayMs = Math.min(
      this.reconnectMaxDelayMs,
      this.reconnectBaseDelayMs * Math.pow(2, this.consecutiveReconnectAttempts)
    );
    this.consecutiveReconnectAttempts += 1;
    this.wsReconnectCount += 1;
    this.health = 'RECONNECTING';
    this.emitStatusChange();

    this.clearReconnectTimer();
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (expectedGen !== this.connectionGen || this.intentionalDisconnect || !this.accessToken) {
        return;
      }
      const nextGen = ++this.connectionGen;
      void this.openAuthorizedSocket(nextGen, true);
    }, delayMs);
    this.reconnectTimer.unref?.();
  }

  private async openAuthorizedSocket(gen: number, _isReconnect: boolean): Promise<void> {
    if (gen !== this.connectionGen || this.intentionalDisconnect || !this.accessToken) {
      return;
    }

    const tokenAtCall = this.accessToken;
    const callSecrets = (): readonly (string | null | undefined)[] => [
      tokenAtCall,
      ...this.secrets(),
    ];

    let redirectUri: string | null = null;
    try {
      const authUrl = `${this.apiBaseUrl}/v3/feed/market-data-feed/authorize`;
      const resp = await fetchWithTimeout(
        this.fetchImpl,
        authUrl,
        {
          method: 'GET',
          headers: {
            Accept: 'application/json',
            Authorization: `Bearer ${tokenAtCall}`,
          },
        },
        this.authorizeTimeoutMs
      );

      if (gen !== this.connectionGen || this.intentionalDisconnect || !this.accessToken) {
        return;
      }

      if (resp.status === 401 || resp.status === 403) {
        const detail = await extractHttpErrorDetail(resp);
        if (gen !== this.connectionGen || this.intentionalDisconnect || !this.accessToken) {
          return;
        }
        this.health = 'DEGRADED';
        this.lastError = sanitizeErrorMessage(
          `Upstox V3 authorize rejected (HTTP ${resp.status}): ${detail}`,
          callSecrets()
        );
        this.emitStatusChange();
        return;
      }

      if (!resp.ok) {
        const detail = await extractHttpErrorDetail(resp);
        if (gen !== this.connectionGen || this.intentionalDisconnect || !this.accessToken) {
          return;
        }
        this.lastError = sanitizeErrorMessage(
          `Upstox V3 authorize failed (HTTP ${resp.status}): ${detail}`,
          callSecrets()
        );
        if (!this.intentionalDisconnect && this.consecutiveReconnectAttempts < this.maxReconnectAttempts) {
          this.scheduleReconnect(gen);
        } else {
          this.health = 'DEGRADED';
          this.emitStatusChange();
        }
        return;
      }

      const json = (await resp.json()) as {
        data?: {
          authorized_redirect_uri?: string;
          authorizedRedirectUri?: string;
        };
      };
      if (gen !== this.connectionGen || this.intentionalDisconnect || !this.accessToken) {
        return;
      }
      const candidate =
        json?.data?.authorized_redirect_uri ?? json?.data?.authorizedRedirectUri ?? null;
      redirectUri = typeof candidate === 'string' && candidate.trim().length > 0 ? candidate.trim() : null;

      if (!redirectUri) {
        this.lastError = 'Upstox V3 authorize response missing authorized_redirect_uri';
        if (!this.intentionalDisconnect && this.consecutiveReconnectAttempts < this.maxReconnectAttempts) {
          this.scheduleReconnect(gen);
        } else {
          this.health = 'DEGRADED';
          this.emitStatusChange();
        }
        return;
      }
    } catch (err) {
      if (gen !== this.connectionGen || this.intentionalDisconnect || !this.accessToken) {
        return;
      }
      this.lastError = sanitizeErrorMessage(err, callSecrets());
      if (!this.intentionalDisconnect && this.consecutiveReconnectAttempts < this.maxReconnectAttempts) {
        this.scheduleReconnect(gen);
      } else {
        this.health = 'DEGRADED';
        this.emitStatusChange();
      }
      return;
    }

    if (gen !== this.connectionGen || this.intentionalDisconnect || !this.accessToken) {
      return;
    }

    let socket: UpstoxWsLike;
    try {
      socket = this.wsFactory(redirectUri);
    } catch (err) {
      this.lastError = sanitizeErrorMessage(err, callSecrets());
      if (!this.intentionalDisconnect && this.consecutiveReconnectAttempts < this.maxReconnectAttempts) {
        this.scheduleReconnect(gen);
      } else {
        this.health = 'DEGRADED';
        this.emitStatusChange();
      }
      return;
    }

    this.ws = socket;
    let authRejected = false;
    let opened = false;

    await new Promise<void>((resolve) => {
      let settled = false;
      const handshakeTimer = setTimeout(() => {
        if (settled) return;
        if (gen === this.connectionGen && this.ws === socket && !opened) {
          this.lastError = 'Upstox V3 WebSocket handshake timed out';
          this.teardownCurrentSocket(1006, 'handshake timeout');
          settle();
          if (!this.intentionalDisconnect && this.accessToken) {
            this.scheduleReconnect(gen);
          } else {
            this.emitStatusChange();
          }
          return;
        }
        settle();
      }, this.authorizeTimeoutMs);
      handshakeTimer.unref?.();

      const settle = (): void => {
        if (settled) return;
        settled = true;
        clearTimeout(handshakeTimer);
        resolve();
      };

      const onOpen = (): void => {
        if (opened || gen !== this.connectionGen || this.ws !== socket) return;
        opened = true;
        this.health = 'CONNECTED';
        this.lastError = null;
        this.consecutiveReconnectAttempts = 0;
        this.replayActiveSubscriptions();
        this.emitStatusChange();
        settle();
      };

      const onMessage = (rawData: UpstoxWsRawData): void => {
        if (gen !== this.connectionGen || this.ws !== socket) return;
        const bytes = rawDataToUint8Array(rawData);
        if (bytes.byteLength === 0) return;
        try {
          const decoded = decodeFeedResponse(bytes);
          if (decoded.marketInfo) {
            this.latestMarketInfo = decoded.marketInfo;
          }
          const ticks = feedResponseToNormalizedTicks(decoded, {
            vttTracker: this.vttTracker,
          });
          for (const tick of ticks) {
            this.emitTick(tick);
          }
        } catch (err) {
          this.lastError = sanitizeErrorMessage(err, this.secrets());
        }
      };

      const onError = (err: Error): void => {
        if (gen !== this.connectionGen || this.ws !== socket) return;
        const msg = sanitizeErrorMessage(err, this.secrets());
        this.lastError = msg;
        if (/\b(401|403)\b/.test(msg)) {
          authRejected = true;
          this.health = 'DEGRADED';
          this.emitStatusChange();
        }
        settle();
      };

      const detach = (): void => {
        if (socket.off) {
          socket.off('open', onOpen);
          socket.off('message', onMessage);
          socket.off('error', onError);
          socket.off('close', onClose);
        } else if (socket.removeListener) {
          socket.removeListener('open', onOpen);
          socket.removeListener('message', onMessage);
          socket.removeListener('error', onError);
          socket.removeListener('close', onClose);
        }
      };

      const onClose = (code: number, reason?: Buffer | string): void => {
        if (gen !== this.connectionGen || this.ws !== socket) return;
        detach();
        // Keep a no-op error listener on the retired socket so late close/abort errors never crash Node
        try {
          socket.on('error', () => {
            // Intentionally ignored on retired socket
          });
        } catch {
          // Ignore
        }
        this.ws = null;
        this.activeWsCleanup = null;
        settle();

        if (this.intentionalDisconnect || !this.accessToken || authRejected) {
          if (authRejected) {
            this.health = 'DEGRADED';
          }
          this.emitStatusChange();
          return;
        }

        if (code === 1000) {
          this.health = 'DISCONNECTED';
          this.emitStatusChange();
          return;
        }

        const reasonText =
          typeof reason === 'string'
            ? reason
            : Buffer.isBuffer(reason)
              ? reason.toString('utf8')
              : '';
        if (!this.lastError) {
          this.lastError = sanitizeErrorMessage(
            `WebSocket closed abnormally (code ${code}${reasonText ? `: ${reasonText}` : ''})`,
            this.secrets()
          );
        }
        this.scheduleReconnect(gen);
      };

      this.activeWsCleanup = () => {
        detach();
        settle();
      };

      socket.on('open', onOpen);
      socket.on('message', onMessage);
      socket.on('error', onError);
      socket.on('close', onClose);

      // Handle sockets/mocks already in OPEN state (readyState === 1) synchronously
      if (socket.readyState === 1) {
        onOpen();
      }
    });
  }

  override async connect(): Promise<void> {
    this.clearReconnectTimer();
    this.intentionalDisconnect = false;
    this.wsReconnectCount = 0;
    this.consecutiveReconnectAttempts = 0;
    const gen = ++this.connectionGen;
    this.teardownCurrentSocket(1000, 'reconnect');

    if (!this.accessToken) {
      this.health = 'SIMULATED';
      this.lastError = null;
      this.emitStatusChange();
      return;
    }

    await this.openAuthorizedSocket(gen, false);
  }

  override async disconnect(): Promise<void> {
    this.intentionalDisconnect = true;
    this.connectionGen += 1;
    this.clearReconnectTimer();
    this.teardownCurrentSocket(1000, 'client disconnect');
    this.keyModes.clear();
    this.vttTracker.reset();
    this.consecutiveReconnectAttempts = 0;
    await super.disconnect();
    this.emitStatusChange();
  }

  override async subscribe(instrumentKeys: string[]): Promise<void> {
    const cleanKeys = Array.from(
      new Set(instrumentKeys.map((k) => k.trim()).filter((k) => k.length > 0))
    );
    const newlyAdded = cleanKeys.filter((k) => !this.subscribed.has(k));
    await super.subscribe(cleanKeys);
    for (const k of newlyAdded) {
      this.keyModes.set(k, this.activeMode);
    }
    if (this.accessToken && newlyAdded.length > 0) {
      this.sendControlFrame('sub', newlyAdded, this.activeMode);
    }
  }

  override async unsubscribe(instrumentKeys: string[]): Promise<void> {
    const cleanKeys = Array.from(
      new Set(instrumentKeys.map((k) => k.trim()).filter((k) => k.length > 0))
    );
    const removed = cleanKeys.filter((k) => this.subscribed.has(k));
    await super.unsubscribe(removed);
    for (const k of removed) {
      this.keyModes.delete(k);
      this.vttTracker.reset(k);
    }
    if (this.accessToken && removed.length > 0) {
      this.sendControlFrame('unsub', removed);
    }
  }

  async changeSubscriptionMode(
    mode: UpstoxSubscriptionMode,
    instrumentKeys?: string[]
  ): Promise<void> {
    if (!instrumentKeys) {
      this.activeMode = mode;
    }
    const targets = instrumentKeys
      ? Array.from(
          new Set(instrumentKeys.map((k) => k.trim()).filter((k) => this.subscribed.has(k)))
        )
      : Array.from(this.subscribed);
    for (const k of targets) {
      this.keyModes.set(k, mode);
    }
    if (this.accessToken && targets.length > 0) {
      this.sendControlFrame('change_mode', targets, mode);
    }
  }

  override async fetchInstrumentMaster(
    segment: 'NSE' | 'BSE' | 'MCX',
    refDate: Date = new Date()
  ): Promise<InstrumentContract[]> {
    if (!this.accessToken && !this.allowPublicMasterFetch) {
      return super.fetchInstrumentMaster(segment, refDate);
    }

    try {
      const loaded = await fetchUpstoxInstrumentMaster(segment, this.assetSpecs, {
        fetchImpl: this.fetchImpl,
        baseUrl: this.masterBaseUrl,
        timeoutMs: this.restTimeoutMs,
        refDate,
      });

      if (loaded.length > 0) {
        for (const c of loaded) {
          if (c.optionType === 'SPOT') {
            this.spotKeyByUnderlyingId.set(c.underlyingId, c.instrumentKey);
          } else if (c.optionType === 'CE' || c.optionType === 'PE') {
            this.lotSizeByInstrumentKey.set(c.instrumentKey, c.lotSize);
            this.lotSizeByUnderlyingId.set(c.underlyingId, c.lotSize);
          }
        }
        return loaded;
      }
    } catch (err) {
      this.lastError = sanitizeErrorMessage(err, this.secrets());
    }

    return super.fetchInstrumentMaster(segment, refDate);
  }

  override async fetchHistoricalBars(
    instrumentKey: string,
    interval: '1m' | '5m',
    tradingDays: number
  ): Promise<OHLCBar[]> {
    const safeTradingDays =
      typeof tradingDays === 'number' && Number.isFinite(tradingDays) ? tradingDays : 5;
    const clampedDays = Math.max(1, Math.min(180, Math.round(safeTradingDays)));

    if (!this.accessToken) {
      return super.fetchHistoricalBars(instrumentKey, interval, clampedDays);
    }

    const tokenAtCall = this.accessToken;
    const callSecrets = (): readonly (string | null | undefined)[] => [
      tokenAtCall,
      ...this.secrets(),
    ];

    const intervalNum = interval === '1m' ? '1' : '5';
    const encodedKey = encodeURIComponent(instrumentKey);
    const totalCalDays = Math.max(clampedDays, Math.ceil(clampedDays * 1.55) + 4);
    const endIsoDate = getIstDateString(new Date());
    const chunks = buildCandleDateChunks(endIsoDate, totalCalDays, 28);

    const barsByTs = new Map<number, OHLCBar>();
    let lastChunkError: string | null = null;
    const headers: Record<string, string> = {
      Accept: 'application/json',
      Authorization: `Bearer ${tokenAtCall}`,
    };

    // 1. Historical V3 chunks (each <= 28 calendar days)
    for (const chunk of chunks) {
      const url = `${this.apiBaseUrl}/v3/historical-candle/${encodedKey}/minutes/${intervalNum}/${chunk.toDate}/${chunk.fromDate}`;
      try {
        const resp = await fetchWithTimeout(
          this.fetchImpl,
          url,
          { method: 'GET', headers },
          this.restTimeoutMs
        );
        if (!resp.ok) {
          const detail = await extractHttpErrorDetail(resp);
          lastChunkError = sanitizeErrorMessage(
            `Historical candle HTTP ${resp.status}: ${detail}`,
            callSecrets()
          );
          continue;
        }
        const json = (await resp.json()) as { data?: { candles?: unknown[] } };
        const candles = Array.isArray(json?.data?.candles) ? json.data.candles : [];
        for (const row of candles) {
          const bar = parseUpstoxCandleTuple(row);
          if (bar) {
            barsByTs.set(bar.timestamp, bar);
          }
        }
      } catch (err) {
        lastChunkError = sanitizeErrorMessage(err, callSecrets());
      }
    }

    // 2. Current-session intraday V3 candles (inserted AFTER historical so intraday wins on overlaps)
    const intradayUrl = `${this.apiBaseUrl}/v3/historical-candle/intraday/${encodedKey}/minutes/${intervalNum}`;
    try {
      const resp = await fetchWithTimeout(
        this.fetchImpl,
        intradayUrl,
        { method: 'GET', headers },
        this.restTimeoutMs
      );
      if (resp.ok) {
        const json = (await resp.json()) as { data?: { candles?: unknown[] } };
        const candles = Array.isArray(json?.data?.candles) ? json.data.candles : [];
        for (const row of candles) {
          const bar = parseUpstoxCandleTuple(row);
          if (bar) {
            barsByTs.set(bar.timestamp, bar);
          }
        }
      } else {
        const detail = await extractHttpErrorDetail(resp);
        lastChunkError = sanitizeErrorMessage(
          `Intraday candle HTTP ${resp.status}: ${detail}`,
          callSecrets()
        );
      }
    } catch (err) {
      lastChunkError = sanitizeErrorMessage(err, callSecrets());
    }

    const sorted = Array.from(barsByTs.values()).sort((a, b) => a.timestamp - b.timestamp);
    if (sorted.length > 0) {
      return sorted;
    }

    if (lastChunkError && this.accessToken === tokenAtCall) {
      this.lastError = lastChunkError;
    }
    return super.fetchHistoricalBars(instrumentKey, interval, clampedDays);
  }

  override async fetchOptionChain(
    underlyingId: string,
    expiryIso: string
  ): Promise<OptionQuoteLive[]> {
    const spec = this.assetSpecs.find(
      (s) => s.id === underlyingId || s.symbol === underlyingId
    );

    // Upstox /v2/option/chain does NOT support MCX_FO (both offline & live return [] for Black-Scholes fallback)
    if (
      spec?.optionSegment === 'MCX_FO' ||
      spec?.assetClass === 'MCX_COMMODITY' ||
      underlyingId.trim().toUpperCase().startsWith('MCX_') ||
      KNOWN_MCX_IDS.has(underlyingId.trim().toUpperCase())
    ) {
      return [];
    }

    if (!this.accessToken) {
      return super.fetchOptionChain(underlyingId, expiryIso);
    }

    const tokenAtCall = this.accessToken;
    const callSecrets = (): readonly (string | null | undefined)[] => [
      tokenAtCall,
      ...this.secrets(),
    ];

    const resolvedKey = underlyingId.includes('|')
      ? underlyingId
      : this.spotKeyByUnderlyingId.get(spec?.id ?? underlyingId) ??
        spec?.underlyingInstrumentKey ??
        (spec ? `${spec.underlyingSegment}|${spec.symbol}` : null);

    if (!resolvedKey) {
      return super.fetchOptionChain(underlyingId, expiryIso);
    }

    const url = `${this.apiBaseUrl}/v2/option/chain?instrument_key=${encodeURIComponent(
      resolvedKey
    )}&expiry_date=${encodeURIComponent(expiryIso)}`;

    try {
      const resp = await fetchWithTimeout(
        this.fetchImpl,
        url,
        {
          method: 'GET',
          headers: {
            Accept: 'application/json',
            Authorization: `Bearer ${tokenAtCall}`,
          },
        },
        this.restTimeoutMs
      );

      if (!resp.ok) {
        const detail = await extractHttpErrorDetail(resp);
        const sanitized = sanitizeErrorMessage(
          `Option chain HTTP ${resp.status}: ${detail}`,
          callSecrets()
        );
        if (this.accessToken === tokenAtCall) {
          this.lastError = sanitized;
        }
        return super.fetchOptionChain(underlyingId, expiryIso);
      }

      const json = (await resp.json()) as { data?: RawUpstoxOptionChainRow[] };
      const rows = Array.isArray(json?.data) ? json.data : [];
      const quotes: OptionQuoteLive[] = [];

      const pushLeg = (
        strike: number,
        rowExpiry: string,
        optionType: OptionSide,
        leg: RawUpstoxOptionChainLeg | undefined
      ): void => {
        if (!leg) return;
        const md = leg.market_data ?? {};
        const gr = leg.option_greeks ?? {};
        const ltp = Number(md.ltp ?? 0);
        if (!Number.isFinite(ltp) || ltp <= 0) return;

        const oi = Number.isFinite(Number(md.oi)) ? Number(md.oi) : 0;
        const prevOi =
          md.prev_oi !== undefined && md.prev_oi !== null && Number.isFinite(Number(md.prev_oi))
            ? Number(md.prev_oi)
            : oi;
        const changeOi = oi - prevOi;

        const rawBid = Number(md.bid_price);
        const rawAsk = Number(md.ask_price);
        const bid = round2(Number.isFinite(rawBid) && rawBid > 0 ? rawBid : ltp);
        const ask = round2(Number.isFinite(rawAsk) && rawAsk > 0 ? rawAsk : ltp);

        const instKey =
          leg.instrument_key?.trim() ||
          `${spec?.optionSegment ?? 'NSE_FO'}|${spec?.symbol ?? underlyingId}${toCompactToken(
            rowExpiry
          )}${strike}${optionType}`;

        const segPrefix = instKey.split('|')[0] ?? '';
        const exchangeSegment: ExchangeSegment = VALID_EXCHANGE_SEGMENTS.has(segPrefix)
          ? (segPrefix as ExchangeSegment)
          : (spec?.optionSegment ?? 'NSE_FO');

        const lotSize =
          (leg.instrument_key ? this.lotSizeByInstrumentKey.get(leg.instrument_key) : undefined) ??
          (spec ? this.lotSizeByUnderlyingId.get(spec.id) : undefined) ??
          spec?.defaultLotSize ??
          1;

        quotes.push({
          instrumentKey: instKey,
          strike,
          optionType,
          expiryIso: rowExpiry,
          lotSize,
          exchangeSegment,
          ltp: round2(ltp),
          bid,
          ask,
          oi,
          changeOi,
          iv: normalizeRestOptionIv(gr.iv),
          delta: toFiniteFixed(gr.delta, 4),
          gamma: toFiniteFixed(gr.gamma, 6),
          theta: toFiniteFixed(gr.theta, 4),
          vega: toFiniteFixed(gr.vega, 4),
          volume: Number.isFinite(Number(md.volume)) ? Math.max(0, Math.trunc(Number(md.volume))) : 0,
        });
      };

      for (const row of rows) {
        const strike = Number(row.strike_price);
        if (!Number.isFinite(strike) || strike <= 0) continue;
        const rowExpiry =
          typeof row.expiry === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(row.expiry.trim())
            ? row.expiry.trim()
            : expiryIso;
        pushLeg(strike, rowExpiry, 'CE', row.call_options);
        pushLeg(strike, rowExpiry, 'PE', row.put_options);
      }

      if (quotes.length > 0) {
        quotes.sort((a, b) =>
          a.strike !== b.strike ? a.strike - b.strike : a.optionType.localeCompare(b.optionType)
        );
        return quotes;
      }
    } catch (err) {
      const sanitized = sanitizeErrorMessage(err, callSecrets());
      if (this.accessToken === tokenAtCall) {
        this.lastError = sanitized;
      }
    }

    return super.fetchOptionChain(underlyingId, expiryIso);
  }

  async setAccessToken(
    token: string | null,
    options?: {
      readonly source?: BrokerTokenSource;
      readonly reconnect?: boolean;
    }
  ): Promise<BrokerConnectionStatus> {
    const clean = normalizeTokenInput(token);
    if (!clean) {
      return this.clearAccessToken();
    }

    this.vttTracker.reset();
    this.accessToken = clean;
    this.tokenSource = options?.source ?? 'UI_HOT_SWAP';
    this.tokenUpdatedAtIso = new Date().toISOString();
    this.tokenExpiresAtIso = peekJwtExpiryIso(clean);
    this.lastError = null;

    // Preserve `this.subscribed` & `this.keyModes` so reconnect replays all active keys seamlessly
    if (options?.reconnect !== false) {
      await this.connect();
    } else {
      // Invalidate any stale in-flight handshake, active socket, or reconnect backoff timer for the prior token
      this.connectionGen += 1;
      this.clearReconnectTimer();
      this.teardownCurrentSocket(1000, 'token updated');
      if (this.health === 'CONNECTED' || this.health === 'RECONNECTING') {
        this.health = 'DISCONNECTED';
      }
      this.emitStatusChange();
    }

    return this.getBrokerStatus();
  }

  async clearAccessToken(): Promise<BrokerConnectionStatus> {
    this.intentionalDisconnect = true;
    this.connectionGen += 1;
    this.clearReconnectTimer();
    this.teardownCurrentSocket(1000, 'token cleared');
    this.vttTracker.reset();

    this.accessToken = null;
    this.tokenSource = 'NONE';
    this.tokenUpdatedAtIso = null;
    this.tokenExpiresAtIso = null;
    this.wsReconnectCount = 0;
    this.consecutiveReconnectAttempts = 0;
    this.lastError = null;
    this.health = 'SIMULATED';

    this.emitStatusChange();
    return this.getBrokerStatus();
  }

  async exchangeOAuthCode(params: {
    readonly code: string;
    readonly redirectUri: string;
    readonly apiKey?: string;
    readonly apiSecret?: string;
  }): Promise<{
    readonly accessToken: string;
    readonly extendedToken?: string;
    readonly userId?: string;
    readonly userName?: string;
  }> {
    const code = params.code.trim();
    const redirectUri = params.redirectUri.trim();
    const clientId = params.apiKey?.trim() || this.apiKey;
    const clientSecret = params.apiSecret?.trim() || this.apiSecret;

    if (!code) {
      throw new Error('Upstox OAuth code is required');
    }
    if (!redirectUri) {
      throw new Error('Upstox OAuth redirectUri is required');
    }
    if (!clientId || !clientSecret) {
      throw new Error('Upstox OAuth credentials (apiKey and apiSecret) are not configured');
    }

    const tokenSecrets = [clientSecret, code, this.accessToken, this.apiSecret];
    const body = new URLSearchParams({
      code,
      client_id: clientId,
      client_secret: clientSecret,
      redirect_uri: redirectUri,
      grant_type: 'authorization_code',
    }).toString();

    try {
      const resp = await fetchWithTimeout(
        this.fetchImpl,
        `${this.apiBaseUrl}/v2/login/authorization/token`,
        {
          method: 'POST',
          headers: {
            Accept: 'application/json',
            'Content-Type': 'application/x-www-form-urlencoded',
          },
          body,
        },
        this.restTimeoutMs
      );

      if (!resp.ok) {
        const detail = await extractHttpErrorDetail(resp);
        throw new Error(
          sanitizeErrorMessage(
            `Upstox OAuth token exchange failed (HTTP ${resp.status}): ${detail}`,
            tokenSecrets
          )
        );
      }

      const json = (await resp.json()) as {
        access_token?: string;
        extended_token?: string;
        user_id?: string;
        user_name?: string;
        data?: {
          access_token?: string;
          extended_token?: string;
          user_id?: string;
          user_name?: string;
        };
      };

      const accessToken = normalizeTokenInput(json?.access_token ?? json?.data?.access_token);
      if (!accessToken) {
        throw new Error('Upstox OAuth token response missing access_token');
      }

      const extendedToken = normalizeTokenInput(
        json?.extended_token ?? json?.data?.extended_token
      );
      const userId = (json?.user_id ?? json?.data?.user_id)?.trim();
      const userName = (json?.user_name ?? json?.data?.user_name)?.trim();

      return {
        accessToken,
        ...(extendedToken ? { extendedToken } : {}),
        ...(userId ? { userId } : {}),
        ...(userName ? { userName } : {}),
      };
    } catch (err) {
      throw new Error(sanitizeErrorMessage(err, tokenSecrets));
    }
  }
}

/**
 * Primary Paid Turnkey Feed Adapter: DhanHQ API v2 Data API (25,000 keys across 5 sockets,
 * native NSE/BSE/MCX Option Chain + Greeks + 20-depth).
 */
export class DhanHQv2FeedAdapter extends BaseFeedAdapter {
  readonly id = 'dhanhq_v2';
  readonly name = 'DhanHQ API v2 Data API (25,000 keys, Native NSE/BSE/MCX)';
  readonly supportsMcxOptionChain = true;
  readonly maxKeysPerSocket = 25_000;

  private readonly clientId: string | null;
  private readonly accessToken: string | null;

  constructor(options?: {
    clientId?: string | null;
    accessToken?: string | null;
    specs?: readonly MultiAssetSpec[];
  }) {
    super(options?.specs);
    this.clientId = options?.clientId ?? process.env.DHAN_CLIENT_ID ?? null;
    this.accessToken = options?.accessToken ?? process.env.DHAN_ACCESS_TOKEN ?? null;
  }

  override async connect(): Promise<void> {
    this.health = this.clientId && this.accessToken ? 'CONNECTED' : 'SIMULATED';
  }
}

/**
 * Broker-Independent Feed Adapter: TrueData / Global Datafeeds (native NSE/BSE/MCX).
 */
export class TrueDataFeedAdapter extends BaseFeedAdapter {
  readonly id = 'truedata';
  readonly name = 'TrueData / Global Datafeeds Real-Time WS';
  readonly supportsMcxOptionChain = true;
  readonly maxKeysPerSocket = 10_000;

  private readonly apiKey: string | null;

  constructor(options?: { apiKey?: string | null; specs?: readonly MultiAssetSpec[] }) {
    super(options?.specs);
    this.apiKey = options?.apiKey ?? process.env.TRUEDATA_API_KEY ?? null;
  }

  override async connect(): Promise<void> {
    this.health = this.apiKey ? 'CONNECTED' : 'SIMULATED';
  }
}

/**
 * Deterministic zero-dependency simulated feed adapter for offline dev, testing, and stress benchmarks.
 */
export class SimulatedFeedAdapter extends BaseFeedAdapter {
  readonly id = 'simulated';
  readonly name = 'Deterministic Simulated Binary Tick Feed';
  readonly supportsMcxOptionChain = true;
  readonly maxKeysPerSocket = 5_000;

  constructor(specs: readonly MultiAssetSpec[] = CORE_INDEX_SPECS) {
    super(specs);
  }
}
