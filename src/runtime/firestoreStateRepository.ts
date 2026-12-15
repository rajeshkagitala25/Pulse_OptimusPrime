import { getIstDateString } from '../core/sessionClock.ts';
import type { OHLCBar } from '../core/types.ts';
import type {
  BlockedNearMiss,
  DailyRiskState,
  EodCalibrationSnapshot,
  IStateRepository,
  PinnedExpiry,
  ReliabilityKpis,
  StateRepositoryTier,
  TrackedBotTrade,
  TradeMode,
} from '../core/v2Types.ts';
import { computeReliabilityKpisFromTrades, type SerializedRepoState } from './stateRepository.ts';

export interface FirestoreValue {
  nullValue?: null;
  booleanValue?: boolean;
  integerValue?: string;
  doubleValue?: number | string;
  stringValue?: string;
  timestampValue?: string;
  arrayValue?: { values?: FirestoreValue[] };
  mapValue?: { fields?: Record<string, FirestoreValue> };
}

interface FirestoreDocument {
  name?: string;
  fields?: Record<string, FirestoreValue>;
  createTime?: string;
  updateTime?: string;
}

interface FirestoreListResponse {
  documents?: FirestoreDocument[];
  nextPageToken?: string;
}

export interface FirestoreStateRepositoryOptions {
  readonly projectId?: string;
  readonly databaseId?: string;
  readonly collectionPrefix?: string;
  readonly accessToken?: string;
  readonly getAccessToken?: () => Promise<string>;
  readonly fetchImpl?: typeof fetch;
  readonly metadataUrl?: string;
  readonly apiBaseUrl?: string;
  readonly requestTimeoutMs?: number;
  readonly nowMs?: () => number;
  readonly env?: Record<string, string | undefined>;
}

const DEFAULT_METADATA_URL =
  'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token';
const DEFAULT_FIRESTORE_API_BASE = 'https://firestore.googleapis.com/v1';
const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;
const TOKEN_SAFETY_MARGIN_MS = 60_000;
const MAX_HISTORICAL_BARS_PER_DOC = 5_000;
const MAX_NEAR_MISS_DOC_BYTES = 850_000;
const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function resolveTradeIstDate(trade: TrackedBotTrade): string {
  if (trade.istDate) return trade.istDate;
  const ts = trade.resolvedAt ?? trade.triggeredAt;
  const dt = new Date(ts);
  return Number.isNaN(dt.getTime()) ? getIstDateString() : getIstDateString(dt);
}

function isActiveStatus(status: TrackedBotTrade['status']): boolean {
  return (
    status === 'TRIGGERED' ||
    status === 'TRACKING' ||
    status === 'TRAIL_BE_LOCKED' ||
    status === 'TRAIL_PROFIT_LOCKED'
  );
}

function resolveNearMissIstDate(miss: BlockedNearMiss): string {
  const dt = new Date(miss.timestamp);
  return Number.isNaN(dt.getTime()) ? getIstDateString() : getIstDateString(dt);
}

/**
 * Encodes an arbitrary string into a Firestore-safe single path segment document ID.
 * Output contains ONLY `[A-Za-z0-9_~-]` (never `/`, `%`, `.`, `..`, or `__.*__`).
 */
export function encodeFirestoreDocId(raw: string): string {
  const bytes = Buffer.from(raw, 'utf8');
  let out = '';
  for (const byte of bytes) {
    const isAlphaNum =
      (byte >= 0x30 && byte <= 0x39) || // 0-9
      (byte >= 0x41 && byte <= 0x5a) || // A-Z
      (byte >= 0x61 && byte <= 0x7a) || // a-z
      byte === 0x5f || // _
      byte === 0x2d; // -
    if (isAlphaNum) {
      out += String.fromCharCode(byte);
    } else {
      out += `~${byte.toString(16).toUpperCase().padStart(2, '0')}`;
    }
  }
  return `d_${out}`;
}

/**
 * Encodes a JS value into Firestore REST v1 wire format.
 * - `NaN` / `±Infinity` -> `{ nullValue: null }`
 * - `-0` -> `{ integerValue: "0" }`
 * - Safe integers -> `{ integerValue: "<decimal>" }`
 * - Other finite numbers -> `{ doubleValue: <number> }`
 * - Strips `undefined` object properties and skips prototype-pollution keys
 * - Empty arrays -> `{ arrayValue: {} }`; empty maps -> `{ mapValue: {} }`
 */
export function encodeFirestoreValue(value: unknown): FirestoreValue {
  if (value === null || value === undefined) {
    return { nullValue: null };
  }
  if (typeof value === 'boolean') {
    return { booleanValue: value };
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      return { nullValue: null };
    }
    if (Object.is(value, -0)) {
      return { integerValue: '0' };
    }
    if (Number.isSafeInteger(value)) {
      return { integerValue: String(value) };
    }
    return { doubleValue: value };
  }
  if (typeof value === 'string') {
    return { stringValue: value };
  }
  if (value instanceof Date) {
    return { stringValue: Number.isNaN(value.getTime()) ? '' : value.toISOString() };
  }
  if (Array.isArray(value)) {
    if (value.length === 0) {
      return { arrayValue: {} };
    }
    return {
      arrayValue: {
        values: value.map((item) => encodeFirestoreValue(item === undefined ? null : item)),
      },
    };
  }
  if (typeof value === 'object') {
    const fields = encodeFirestoreFields(value as Record<string, unknown>);
    if (Object.keys(fields).length === 0) {
      return { mapValue: {} };
    }
    return { mapValue: { fields } };
  }
  return { stringValue: String(value) };
}

export function encodeFirestoreFields(
  obj: Record<string, unknown>
): Record<string, FirestoreValue> {
  const fields: Record<string, FirestoreValue> = {};
  for (const [key, val] of Object.entries(obj)) {
    if (val === undefined || DANGEROUS_KEYS.has(key)) continue;
    fields[key] = encodeFirestoreValue(val);
  }
  return fields;
}

/**
 * Decodes a Firestore REST v1 wire value back into a JS value.
 * Safely handles empty arrays (`{}` without `values`), empty maps (`{}` without `fields`),
 * non-finite doubles, and prototype-pollution keys.
 */
export function decodeFirestoreValue(value: FirestoreValue | null | undefined): unknown {
  if (!value || typeof value !== 'object') return null;
  if ('nullValue' in value && value.nullValue !== undefined) {
    return null;
  }
  if (value.booleanValue !== undefined) {
    return Boolean(value.booleanValue);
  }
  if (value.integerValue !== undefined) {
    const n = Number(value.integerValue);
    return Number.isFinite(n) ? n : null;
  }
  if (value.doubleValue !== undefined) {
    const n = Number(value.doubleValue);
    return Number.isFinite(n) ? n : null;
  }
  if (value.stringValue !== undefined) {
    return String(value.stringValue);
  }
  if (value.timestampValue !== undefined) {
    return String(value.timestampValue);
  }
  if (value.arrayValue !== undefined) {
    const vals = value.arrayValue.values ?? [];
    return vals.map((item) => decodeFirestoreValue(item));
  }
  if (value.mapValue !== undefined) {
    return decodeFirestoreFields(value.mapValue.fields ?? {});
  }
  return null;
}

export function decodeFirestoreFields(
  fields?: Record<string, FirestoreValue> | null
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!fields) return out;
  for (const [key, val] of Object.entries(fields)) {
    if (DANGEROUS_KEYS.has(key)) continue;
    Object.defineProperty(out, key, {
      value: decodeFirestoreValue(val),
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return out;
}

function sanitizeSecretError(err: unknown, secret?: string | null): string {
  const parts: string[] = [];
  if (err instanceof Error) {
    parts.push(err.message);
    const cause = (err as Error & { cause?: unknown }).cause;
    if (cause instanceof Error && cause.message && cause.message !== err.message) {
      parts.push(cause.message);
    } else if (typeof cause === 'string' && cause) {
      parts.push(cause);
    }
  } else {
    parts.push(String(err));
  }
  let msg = parts.join(' | ');
  if (secret && secret.length > 0) {
    msg = msg.split(secret).join('[REDACTED]');
    const encoded = encodeURIComponent(secret);
    if (encoded !== secret) {
      msg = msg.split(encoded).join('[REDACTED]');
    }
  }
  msg = msg.replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]');
  return msg.slice(0, 400);
}

/**
 * Zero-dependency Firestore REST v1 Durable State Repository (Node 22 native fetch + Cloud Run Metadata ADC).
 * Uses sharded collections under `<collectionPrefix>_*` to respect Firestore's 1 MiB document cap
 * and enforces strict `LIVE_BOT` vs `HISTORICAL_REPLAY` separation.
 */
export class FirestoreStateRepository implements IStateRepository {
  readonly id = 'firestore_durable_state';
  readonly name = 'Firestore REST v1 Durable State Repository';
  readonly tier: StateRepositoryTier = 'DURABLE';

  private readonly projectId: string;
  private readonly databaseId: string;
  private readonly collectionPrefix: string;
  private readonly staticAccessToken: string | null;
  private readonly customGetAccessToken?: () => Promise<string>;
  private readonly fetchImpl: typeof fetch;
  private readonly metadataUrl: string;
  private readonly apiBaseUrl: string;
  private readonly requestTimeoutMs: number;
  private readonly nowMs: () => number;

  private cachedToken: { token: string; expiresAtMs: number } | null = null;
  private tokenInFlight: Promise<string> | null = null;
  private nearMissQueues = new Map<string, Promise<void>>();

  constructor(options?: FirestoreStateRepositoryOptions) {
    const env = options?.env ?? process.env;
    this.projectId = (
      options?.projectId ??
      env.FIRESTORE_PROJECT_ID ??
      env.GOOGLE_CLOUD_PROJECT ??
      env.GCLOUD_PROJECT ??
      ''
    ).trim();
    this.databaseId = (
      options?.databaseId ??
      env.FIRESTORE_DATABASE_ID ??
      '(default)'
    ).trim() || '(default)';
    this.collectionPrefix = (
      options?.collectionPrefix ??
      env.FIRESTORE_COLLECTION_PREFIX ??
      'pulse_optimus_v2'
    ).trim() || 'pulse_optimus_v2';

    const trimmedStatic = (options?.accessToken ?? '').trim();
    this.staticAccessToken = trimmedStatic.length > 0 ? trimmedStatic : null;
    this.customGetAccessToken = options?.getAccessToken;
    this.fetchImpl = options?.fetchImpl ?? globalThis.fetch.bind(globalThis);
    this.metadataUrl = options?.metadataUrl ?? DEFAULT_METADATA_URL;
    this.apiBaseUrl = (options?.apiBaseUrl ?? DEFAULT_FIRESTORE_API_BASE).replace(/\/+$/, '');
    this.requestTimeoutMs = options?.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.nowMs = options?.nowMs ?? (() => Date.now());
  }

  private get documentsBaseUrl(): string {
    if (!this.projectId) {
      throw new Error(
        'FirestoreStateRepository requires projectId (set GOOGLE_CLOUD_PROJECT or GCLOUD_PROJECT)'
      );
    }
    return `${this.apiBaseUrl}/projects/${encodeURIComponent(this.projectId)}/databases/${encodeURIComponent(this.databaseId)}/documents`;
  }

  private col(suffix: string): string {
    return `${this.collectionPrefix}_${suffix}`;
  }

  private async resolveAccessToken(): Promise<string> {
    if (this.staticAccessToken) {
      return this.staticAccessToken;
    }
    if (this.customGetAccessToken) {
      return this.customGetAccessToken();
    }
    const now = this.nowMs();
    if (this.cachedToken && now < this.cachedToken.expiresAtMs) {
      return this.cachedToken.token;
    }
    if (this.tokenInFlight) {
      return this.tokenInFlight;
    }

    const inFlight = (async (): Promise<string> => {
      try {
        const res = await this.fetchImpl(this.metadataUrl, {
          method: 'GET',
          headers: { 'Metadata-Flavor': 'Google' },
          signal: AbortSignal.timeout(this.requestTimeoutMs),
        });
        if (!res.ok) {
          throw new Error(`Cloud Run metadata ADC token fetch failed with HTTP ${res.status}`);
        }
        const payload = (await res.json()) as {
          access_token?: unknown;
          expires_in?: unknown;
        };
        if (typeof payload?.access_token !== 'string' || payload.access_token.trim().length === 0) {
          throw new Error('Cloud Run metadata ADC token response missing access_token');
        }
        const token = payload.access_token.trim();
        const expiresInSec =
          typeof payload.expires_in === 'number' && Number.isFinite(payload.expires_in)
            ? Math.max(0, payload.expires_in)
            : 300;
        const ttlMs = expiresInSec * 1000;
        const marginMs = ttlMs > TOKEN_SAFETY_MARGIN_MS ? TOKEN_SAFETY_MARGIN_MS : Math.floor(ttlMs / 2);
        this.cachedToken = {
          token,
          expiresAtMs: this.nowMs() + Math.max(0, ttlMs - marginMs),
        };
        return token;
      } catch (err) {
        throw new Error(`Firestore ADC token error: ${sanitizeSecretError(err, this.cachedToken?.token)}`);
      }
    })();

    this.tokenInFlight = inFlight;
    try {
      return await inFlight;
    } finally {
      if (this.tokenInFlight === inFlight) {
        this.tokenInFlight = null;
      }
    }
  }

  private async requestJson<T>(
    url: string,
    init: { method: 'GET' | 'PATCH' | 'DELETE'; body?: string }
  ): Promise<{ status: number; data: T | null }> {
    const token = await this.resolveAccessToken();
    try {
      const headers: Record<string, string> = {
        Authorization: `Bearer ${token}`,
      };
      if (init.body !== undefined) {
        headers['Content-Type'] = 'application/json';
      }
      const res = await this.fetchImpl(url, {
        method: init.method,
        headers,
        body: init.body,
        signal: AbortSignal.timeout(this.requestTimeoutMs),
      });
      if (res.status === 404) {
        return { status: 404, data: null };
      }
      if (!res.ok) {
        if (res.status === 401) {
          this.cachedToken = null;
        }
        const text = await res.text().catch(() => '');
        const cleanBody = sanitizeSecretError(text, token).slice(0, 200);
        throw new Error(`Firestore REST ${init.method} failed with HTTP ${res.status}: ${cleanBody}`);
      }
      if (init.method === 'DELETE') {
        return { status: res.status, data: null };
      }
      const data = (await res.json()) as T;
      return { status: res.status, data };
    } catch (err) {
      throw new Error(sanitizeSecretError(err, token));
    }
  }

  private async getDoc(
    collection: string,
    docId: string
  ): Promise<Record<string, unknown> | null> {
    const url = `${this.documentsBaseUrl}/${collection}/${encodeFirestoreDocId(docId)}`;
    const res = await this.requestJson<FirestoreDocument>(url, { method: 'GET' });
    if (res.status === 404 || !res.data) return null;
    return decodeFirestoreFields(res.data.fields ?? {});
  }

  private async upsertDoc(
    collection: string,
    docId: string,
    data: Record<string, unknown>
  ): Promise<void> {
    const url = `${this.documentsBaseUrl}/${collection}/${encodeFirestoreDocId(docId)}`;
    const body = JSON.stringify({ fields: encodeFirestoreFields(data) });
    await this.requestJson<FirestoreDocument>(url, { method: 'PATCH', body });
  }

  private async deleteDocByEncodedId(collection: string, encodedDocId: string): Promise<void> {
    const url = `${this.documentsBaseUrl}/${collection}/${encodedDocId}`;
    await this.requestJson<unknown>(url, { method: 'DELETE' });
  }

  private async listCollectionDocs(
    collection: string
  ): Promise<Array<{ encodedId: string; data: Record<string, unknown> }>> {
    const results: Array<{ encodedId: string; data: Record<string, unknown> }> = [];
    let pageToken: string | undefined;
    do {
      const params = new URLSearchParams({ pageSize: '300' });
      if (pageToken) {
        params.set('pageToken', pageToken);
      }
      const url = `${this.documentsBaseUrl}/${collection}?${params.toString()}`;
      const res = await this.requestJson<FirestoreListResponse>(url, { method: 'GET' });
      if (res.status === 404 || !res.data) break;
      const docs = res.data.documents ?? [];
      for (const doc of docs) {
        const name = doc.name ?? '';
        const slashIdx = name.lastIndexOf('/');
        const encodedId = slashIdx >= 0 ? name.slice(slashIdx + 1) : '';
        results.push({
          encodedId,
          data: decodeFirestoreFields(doc.fields ?? {}),
        });
      }
      pageToken =
        typeof res.data.nextPageToken === 'string' && res.data.nextPageToken.length > 0
          ? res.data.nextPageToken
          : undefined;
    } while (pageToken);
    return results;
  }

  async saveLiveTrade(trade: TrackedBotTrade): Promise<void> {
    if (trade.mode === 'HISTORICAL_REPLAY') {
      await this.upsertDoc(this.col('replay_trades'), trade.id, { ...trade });
      return;
    }
    await this.upsertDoc(this.col('trades'), trade.id, { ...trade });
  }

  async getActiveLiveTrades(): Promise<TrackedBotTrade[]> {
    const docs = await this.listCollectionDocs(this.col('trades'));
    return docs
      .map((d) => d.data as unknown as TrackedBotTrade)
      .filter((t) => t.mode === 'LIVE_BOT' && isActiveStatus(t.status));
  }

  async getAllLiveTrades(istDate?: string): Promise<TrackedBotTrade[]> {
    const docs = await this.listCollectionDocs(this.col('trades'));
    const live = docs
      .map((d) => d.data as unknown as TrackedBotTrade)
      .filter((t) => t.mode === 'LIVE_BOT');
    return istDate ? live.filter((t) => resolveTradeIstDate(t) === istDate) : live;
  }

  async savePinnedExpiries(
    istDate: string,
    map: Record<string, PinnedExpiry>
  ): Promise<void> {
    await this.upsertDoc(this.col('expiries'), istDate, {
      istDate,
      expiries: { ...map },
    });
  }

  async getPinnedExpiries(istDate: string): Promise<Record<string, PinnedExpiry> | null> {
    const doc = await this.getDoc(this.col('expiries'), istDate);
    if (!doc) return null;
    const expiries = doc.expiries;
    if (!expiries || typeof expiries !== 'object') return null;
    return { ...(expiries as Record<string, PinnedExpiry>) };
  }

  async saveDailyRiskState(istDate: string, state: DailyRiskState): Promise<void> {
    await this.upsertDoc(this.col('risk_state'), istDate, {
      istDate,
      state: { ...state },
    });
  }

  async getDailyRiskState(istDate: string): Promise<DailyRiskState | null> {
    const doc = await this.getDoc(this.col('risk_state'), istDate);
    if (!doc) return null;
    if (doc.state && typeof doc.state === 'object') {
      return { ...(doc.state as DailyRiskState) };
    }
    return { ...(doc as unknown as DailyRiskState) };
  }

  async archiveResolvedTrade(trade: TrackedBotTrade, mode?: TradeMode): Promise<void> {
    const effectiveMode: TradeMode = mode ?? trade.mode;
    const copy: TrackedBotTrade = { ...trade, mode: effectiveMode };
    if (effectiveMode === 'HISTORICAL_REPLAY') {
      await this.upsertDoc(this.col('replay_trades'), copy.id, { ...copy });
    } else {
      await this.upsertDoc(this.col('trades'), copy.id, { ...copy });
    }
  }

  async getReplayTrades(istDate?: string): Promise<TrackedBotTrade[]> {
    const docs = await this.listCollectionDocs(this.col('replay_trades'));
    const all = docs.map((d) => d.data as unknown as TrackedBotTrade);
    return istDate ? all.filter((t) => resolveTradeIstDate(t) === istDate) : all;
  }

  async archiveBlockedNearMiss(miss: BlockedNearMiss): Promise<void> {
    const istDate = resolveNearMissIstDate(miss);
    const prev = this.nearMissQueues.get(istDate) ?? Promise.resolve();
    const next = prev
      .catch(() => {})
      .then(async () => {
        const existing = await this.getDoc(this.col('near_misses'), istDate);
        const items: BlockedNearMiss[] = Array.isArray(existing?.items)
          ? [...(existing.items as BlockedNearMiss[])]
          : [];
        items.push({ ...miss });

        // Respect Firestore's 1 MiB document cap by trimming oldest items if approaching limit
        let payload = { istDate, items };
        while (
          items.length > 1 &&
          Buffer.byteLength(JSON.stringify(payload), 'utf8') > MAX_NEAR_MISS_DOC_BYTES
        ) {
          items.shift();
          payload = { istDate, items };
        }
        await this.upsertDoc(this.col('near_misses'), istDate, payload);
      });
    this.nearMissQueues.set(istDate, next);
    await next;
  }

  async getBlockedNearMisses(istDate?: string): Promise<BlockedNearMiss[]> {
    if (istDate) {
      const doc = await this.getDoc(this.col('near_misses'), istDate);
      if (!doc || !Array.isArray(doc.items)) return [];
      return (doc.items as BlockedNearMiss[]).map((m) => ({ ...m }));
    }
    const docs = await this.listCollectionDocs(this.col('near_misses'));
    const all: BlockedNearMiss[] = [];
    for (const d of docs) {
      if (Array.isArray(d.data.items)) {
        for (const item of d.data.items as BlockedNearMiss[]) {
          all.push({ ...item });
        }
      }
    }
    return all;
  }

  async saveEodCalibration(calibration: EodCalibrationSnapshot): Promise<void> {
    await this.upsertDoc(this.col('calibration'), calibration.istDate, { ...calibration });
  }

  async loadLatestCalibration(): Promise<EodCalibrationSnapshot | null> {
    const docs = await this.listCollectionDocs(this.col('calibration'));
    if (docs.length === 0) return null;
    const list = docs.map((d) => d.data as unknown as EodCalibrationSnapshot);
    list.sort((a, b) => {
      const cmpGen = (a.generatedAt ?? '').localeCompare(b.generatedAt ?? '');
      if (cmpGen !== 0) return cmpGen;
      return (a.istDate ?? '').localeCompare(b.istDate ?? '');
    });
    return { ...list[list.length - 1] };
  }

  async computeLiveReliabilityKpis(istDate: string): Promise<ReliabilityKpis> {
    const liveTrades = await this.getAllLiveTrades();
    return computeReliabilityKpisFromTrades(liveTrades, istDate);
  }

  async saveHistoricalBars(
    instrumentKey: string,
    interval: '1m' | '5m',
    bars: OHLCBar[]
  ): Promise<void> {
    const trimmed =
      bars.length > MAX_HISTORICAL_BARS_PER_DOC
        ? bars.slice(-MAX_HISTORICAL_BARS_PER_DOC)
        : [...bars];
    await this.upsertDoc(this.col('historical_bars'), `${instrumentKey}::${interval}`, {
      instrumentKey,
      interval,
      bars: trimmed,
    });
  }

  async getHistoricalBars(
    instrumentKey: string,
    interval: '1m' | '5m',
    limit?: number
  ): Promise<OHLCBar[]> {
    const doc = await this.getDoc(this.col('historical_bars'), `${instrumentKey}::${interval}`);
    if (!doc || !Array.isArray(doc.bars)) return [];
    const arr = doc.bars as OHLCBar[];
    return limit ? arr.slice(-limit) : [...arr];
  }

  async exportSnapshot(): Promise<string> {
    const [
      tradeDocs,
      replayDocs,
      expiryDocs,
      riskDocs,
      nearMissDocs,
      calDocs,
      barDocs,
    ] = await Promise.all([
      this.listCollectionDocs(this.col('trades')),
      this.listCollectionDocs(this.col('replay_trades')),
      this.listCollectionDocs(this.col('expiries')),
      this.listCollectionDocs(this.col('risk_state')),
      this.listCollectionDocs(this.col('near_misses')),
      this.listCollectionDocs(this.col('calibration')),
      this.listCollectionDocs(this.col('historical_bars')),
    ]);

    const pinnedExpiries: Record<string, Record<string, PinnedExpiry>> = {};
    for (const d of expiryDocs) {
      const istDate = typeof d.data.istDate === 'string' ? d.data.istDate : d.encodedId;
      if (d.data.expiries && typeof d.data.expiries === 'object') {
        pinnedExpiries[istDate] = d.data.expiries as Record<string, PinnedExpiry>;
      }
    }

    const dailyRiskStates: Record<string, DailyRiskState> = {};
    for (const d of riskDocs) {
      const istDate = typeof d.data.istDate === 'string' ? d.data.istDate : d.encodedId;
      const state =
        d.data.state && typeof d.data.state === 'object'
          ? (d.data.state as DailyRiskState)
          : (d.data as unknown as DailyRiskState);
      dailyRiskStates[istDate] = state;
    }

    const blockedNearMisses: BlockedNearMiss[] = [];
    for (const d of nearMissDocs) {
      if (Array.isArray(d.data.items)) {
        for (const item of d.data.items as BlockedNearMiss[]) {
          blockedNearMisses.push(item);
        }
      }
    }

    const calibrations = calDocs
      .map((d) => d.data as unknown as EodCalibrationSnapshot)
      .sort((a, b) => (a.generatedAt ?? '').localeCompare(b.generatedAt ?? ''));

    const historicalBars: Record<string, OHLCBar[]> = {};
    for (const d of barDocs) {
      const key =
        typeof d.data.instrumentKey === 'string' && typeof d.data.interval === 'string'
          ? `${d.data.instrumentKey}::${d.data.interval}`
          : d.encodedId;
      if (Array.isArray(d.data.bars)) {
        historicalBars[key] = d.data.bars as OHLCBar[];
      }
    }

    const payload: SerializedRepoState = {
      liveTrades: tradeDocs.map((d) => d.data as unknown as TrackedBotTrade),
      replayTrades: replayDocs.map((d) => d.data as unknown as TrackedBotTrade),
      pinnedExpiries,
      dailyRiskStates,
      blockedNearMisses,
      calibrations,
      historicalBars,
    };
    return JSON.stringify(payload);
  }

  async restoreSnapshot(serialized: string): Promise<void> {
    const parsed = JSON.parse(serialized) as Partial<SerializedRepoState>;
    const collections = [
      this.col('trades'),
      this.col('replay_trades'),
      this.col('expiries'),
      this.col('risk_state'),
      this.col('near_misses'),
      this.col('calibration'),
      this.col('historical_bars'),
    ];

    // Clear stale docs across all 7 collections so restore is an exact replacement
    for (const colName of collections) {
      const existing = await this.listCollectionDocs(colName);
      for (const doc of existing) {
        if (doc.encodedId) {
          await this.deleteDocByEncodedId(colName, doc.encodedId);
        }
      }
    }

    for (const t of parsed.liveTrades ?? []) {
      await this.upsertDoc(this.col('trades'), t.id, { ...t, mode: 'LIVE_BOT' });
    }
    for (const t of parsed.replayTrades ?? []) {
      await this.upsertDoc(this.col('replay_trades'), t.id, { ...t, mode: 'HISTORICAL_REPLAY' });
    }
    for (const [istDate, map] of Object.entries(parsed.pinnedExpiries ?? {})) {
      await this.savePinnedExpiries(istDate, map);
    }
    for (const [istDate, state] of Object.entries(parsed.dailyRiskStates ?? {})) {
      await this.saveDailyRiskState(istDate, state);
    }

    // Group near misses by istDate before upserting
    const missesByDate = new Map<string, BlockedNearMiss[]>();
    for (const miss of parsed.blockedNearMisses ?? []) {
      const istDate = resolveNearMissIstDate(miss);
      const list = missesByDate.get(istDate) ?? [];
      list.push(miss);
      missesByDate.set(istDate, list);
    }
    for (const [istDate, items] of missesByDate.entries()) {
      await this.upsertDoc(this.col('near_misses'), istDate, { istDate, items });
    }

    for (const cal of parsed.calibrations ?? []) {
      await this.saveEodCalibration(cal);
    }

    for (const [compositeKey, bars] of Object.entries(parsed.historicalBars ?? {})) {
      const sepIdx = compositeKey.lastIndexOf('::');
      if (sepIdx > 0) {
        const instrumentKey = compositeKey.slice(0, sepIdx);
        const interval = compositeKey.slice(sepIdx + 2) as '1m' | '5m';
        await this.saveHistoricalBars(instrumentKey, interval, bars);
      }
    }
  }

  async close(): Promise<void> {
    this.cachedToken = null;
    this.tokenInFlight = null;
    await Promise.allSettled(Array.from(this.nearMissQueues.values()));
    this.nearMissQueues.clear();
  }
}
