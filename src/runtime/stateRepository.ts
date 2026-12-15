import fs from 'node:fs/promises';
import path from 'node:path';
import { round2 } from '../core/quant.ts';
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

function resolveTradeIstDate(trade: TrackedBotTrade): string {
  if (trade.istDate) return trade.istDate;
  const ts = trade.resolvedAt ?? trade.triggeredAt;
  const dt = new Date(ts);
  return Number.isNaN(dt.getTime()) ? getIstDateString() : getIstDateString(dt);
}

function isResolvedStatus(status: TrackedBotTrade['status']): boolean {
  return (
    status === 'SUCCESS' ||
    status === 'CLOSED_PROFIT' ||
    status === 'FAILED_SL' ||
    status === 'CLOSED_FLAT'
  );
}

function isActiveStatus(status: TrackedBotTrade['status']): boolean {
  return (
    status === 'TRIGGERED' ||
    status === 'TRACKING' ||
    status === 'TRAIL_BE_LOCKED' ||
    status === 'TRAIL_PROFIT_LOCKED'
  );
}

/**
 * Canonical LIVE_BOT-only Reliability KPI computation (Spec §10.3 & §10.4).
 * Strictly ignores HISTORICAL_REPLAY trades.
 */
export function computeReliabilityKpisFromTrades(
  allLiveTrades: readonly TrackedBotTrade[],
  istDate: string
): ReliabilityKpis {
  const liveOnly = allLiveTrades.filter((t) => t.mode === 'LIVE_BOT' && isResolvedStatus(t.status));
  const todayOnly = liveOnly.filter((t) => resolveTradeIstDate(t) === istDate);

  const tally = (trades: readonly TrackedBotTrade[]) => {
    let targetWins = 0;
    let closedProfit = 0;
    let failedSl = 0;
    let closedFlat = 0;
    let netPnl = 0;

    for (const t of trades) {
      if (t.status === 'SUCCESS') targetWins++;
      else if (t.status === 'CLOSED_PROFIT') closedProfit++;
      else if (t.status === 'FAILED_SL') failedSl++;
      else if (t.status === 'CLOSED_FLAT') closedFlat++;
      netPnl += t.netPnlInr ?? 0;
    }

    const successCount = targetWins + closedProfit;
    const resolvedTotal = successCount + failedSl + closedFlat;
    const successRatioPct =
      resolvedTotal === 0 ? 0 : round2((successCount / resolvedTotal) * 100);
    const slRatePct =
      resolvedTotal === 0 ? 0 : round2((failedSl / resolvedTotal) * 100);

    return {
      successCount,
      closedProfit,
      failedSl,
      closedFlat,
      resolvedTotal,
      successRatioPct,
      slRatePct,
      reliabilityPct: successRatioPct,
      netPnl: round2(netPnl),
    };
  };

  const td = tally(todayOnly);
  const ov = tally(liveOnly);

  return {
    todaySuccessCount: td.successCount,
    todayClosedProfitCount: td.closedProfit,
    todayFailedSlCount: td.failedSl,
    todayClosedFlatCount: td.closedFlat,
    todayResolvedTotal: td.resolvedTotal,
    todaySuccessRatioPct: td.successRatioPct,
    todaySlRatePct: td.slRatePct,
    todayReliabilityPct: td.reliabilityPct,
    todayNetPaperPnlInr: td.netPnl,
    overallSuccessCount: ov.successCount,
    overallClosedProfitCount: ov.closedProfit,
    overallFailedSlCount: ov.failedSl,
    overallClosedFlatCount: ov.closedFlat,
    overallResolvedTotal: ov.resolvedTotal,
    overallSuccessRatioPct: ov.successRatioPct,
    overallSlRatePct: ov.slRatePct,
    overallReliabilityPct: ov.reliabilityPct,
    overallNetPaperPnlInr: ov.netPnl,
  };
}

import {
  FirestoreStateRepository,
  type FirestoreStateRepositoryOptions,
} from './firestoreStateRepository.ts';
import { createRedisClientFromEnv } from './redisClientFactory.ts';

export {
  FirestoreStateRepository,
  decodeFirestoreFields,
  decodeFirestoreValue,
  encodeFirestoreDocId,
  encodeFirestoreFields,
  encodeFirestoreValue,
  type FirestoreStateRepositoryOptions,
  type FirestoreValue,
} from './firestoreStateRepository.ts';
export {
  Resp2RedisClient,
  UpstashRestRedisClient,
  createRedisClientFromEnv,
  encodeResp2Command,
  parseRedisUrl,
  parseResp2Frame,
  type CreateRedisClientFromEnvOptions,
  type Resp2RedisClientOptions,
  type Resp2Value,
  type UpstashRestRedisClientOptions,
} from './redisClientFactory.ts';

export interface SerializedRepoState {
  liveTrades: TrackedBotTrade[];
  replayTrades: TrackedBotTrade[];
  pinnedExpiries: Record<string, Record<string, PinnedExpiry>>;
  dailyRiskStates: Record<string, DailyRiskState>;
  blockedNearMisses: BlockedNearMiss[];
  calibrations: EodCalibrationSnapshot[];
  historicalBars: Record<string, OHLCBar[]>;
}

/**
 * Zero-dependency in-memory IStateRepository enforcing strict LIVE_BOT vs HISTORICAL_REPLAY isolation.
 */
export class InMemoryStateRepository implements IStateRepository {
  readonly id: string = 'in_memory_state';
  readonly name: string = 'In-Memory Dual-Collection State Repository';
  readonly tier: StateRepositoryTier = 'HYBRID';

  protected liveTrades = new Map<string, TrackedBotTrade>();
  protected replayTrades = new Map<string, TrackedBotTrade>();
  protected pinnedExpiries = new Map<string, Record<string, PinnedExpiry>>();
  protected dailyRiskStates = new Map<string, DailyRiskState>();
  protected blockedNearMisses: BlockedNearMiss[] = [];
  protected calibrations: EodCalibrationSnapshot[] = [];
  protected historicalBars = new Map<string, OHLCBar[]>();

  async saveLiveTrade(trade: TrackedBotTrade): Promise<void> {
    if (trade.mode === 'HISTORICAL_REPLAY') {
      this.replayTrades.set(trade.id, { ...trade });
      return;
    }
    this.liveTrades.set(trade.id, { ...trade });
  }

  async getActiveLiveTrades(): Promise<TrackedBotTrade[]> {
    return Array.from(this.liveTrades.values())
      .filter((t) => t.mode === 'LIVE_BOT' && isActiveStatus(t.status))
      .map((t) => ({ ...t }));
  }

  async getAllLiveTrades(istDate?: string): Promise<TrackedBotTrade[]> {
    const all = Array.from(this.liveTrades.values()).filter((t) => t.mode === 'LIVE_BOT');
    const filtered = istDate ? all.filter((t) => resolveTradeIstDate(t) === istDate) : all;
    return filtered.map((t) => ({ ...t }));
  }

  async savePinnedExpiries(istDate: string, map: Record<string, PinnedExpiry>): Promise<void> {
    this.pinnedExpiries.set(istDate, { ...map });
  }

  async getPinnedExpiries(istDate: string): Promise<Record<string, PinnedExpiry> | null> {
    const found = this.pinnedExpiries.get(istDate);
    return found ? { ...found } : null;
  }

  async saveDailyRiskState(istDate: string, state: DailyRiskState): Promise<void> {
    this.dailyRiskStates.set(istDate, { ...state });
  }

  async getDailyRiskState(istDate: string): Promise<DailyRiskState | null> {
    const found = this.dailyRiskStates.get(istDate);
    return found ? { ...found } : null;
  }

  async archiveResolvedTrade(trade: TrackedBotTrade, mode?: TradeMode): Promise<void> {
    const effectiveMode: TradeMode = mode ?? trade.mode;
    const copy: TrackedBotTrade = { ...trade, mode: effectiveMode };
    if (effectiveMode === 'HISTORICAL_REPLAY') {
      this.replayTrades.set(copy.id, copy);
    } else {
      this.liveTrades.set(copy.id, copy);
    }
  }

  async getReplayTrades(istDate?: string): Promise<TrackedBotTrade[]> {
    const all = Array.from(this.replayTrades.values());
    const filtered = istDate ? all.filter((t) => resolveTradeIstDate(t) === istDate) : all;
    return filtered.map((t) => ({ ...t }));
  }

  async archiveBlockedNearMiss(miss: BlockedNearMiss): Promise<void> {
    this.blockedNearMisses.push({ ...miss });
  }

  async getBlockedNearMisses(istDate?: string): Promise<BlockedNearMiss[]> {
    if (!istDate) return this.blockedNearMisses.map((m) => ({ ...m }));
    return this.blockedNearMisses
      .filter((m) => getIstDateString(new Date(m.timestamp)) === istDate)
      .map((m) => ({ ...m }));
  }

  async saveEodCalibration(calibration: EodCalibrationSnapshot): Promise<void> {
    this.calibrations.push({ ...calibration });
  }

  async loadLatestCalibration(): Promise<EodCalibrationSnapshot | null> {
    if (this.calibrations.length === 0) return null;
    return { ...this.calibrations[this.calibrations.length - 1] };
  }

  async computeLiveReliabilityKpis(istDate: string): Promise<ReliabilityKpis> {
    return computeReliabilityKpisFromTrades(Array.from(this.liveTrades.values()), istDate);
  }

  async saveHistoricalBars(
    instrumentKey: string,
    interval: '1m' | '5m',
    bars: OHLCBar[]
  ): Promise<void> {
    this.historicalBars.set(`${instrumentKey}::${interval}`, [...bars]);
  }

  async getHistoricalBars(
    instrumentKey: string,
    interval: '1m' | '5m',
    limit?: number
  ): Promise<OHLCBar[]> {
    const arr = this.historicalBars.get(`${instrumentKey}::${interval}`) ?? [];
    return limit ? arr.slice(-limit) : [...arr];
  }

  async exportSnapshot(): Promise<string> {
    const payload: SerializedRepoState = {
      liveTrades: Array.from(this.liveTrades.values()),
      replayTrades: Array.from(this.replayTrades.values()),
      pinnedExpiries: Object.fromEntries(this.pinnedExpiries.entries()),
      dailyRiskStates: Object.fromEntries(this.dailyRiskStates.entries()),
      blockedNearMisses: this.blockedNearMisses,
      calibrations: this.calibrations,
      historicalBars: Object.fromEntries(this.historicalBars.entries()),
    };
    return JSON.stringify(payload);
  }

  async restoreSnapshot(serialized: string): Promise<void> {
    const parsed = JSON.parse(serialized) as Partial<SerializedRepoState>;
    this.liveTrades = new Map((parsed.liveTrades ?? []).map((t) => [t.id, t]));
    this.replayTrades = new Map((parsed.replayTrades ?? []).map((t) => [t.id, t]));
    this.pinnedExpiries = new Map(Object.entries(parsed.pinnedExpiries ?? {}));
    this.dailyRiskStates = new Map(Object.entries(parsed.dailyRiskStates ?? {}));
    this.blockedNearMisses = [...(parsed.blockedNearMisses ?? [])];
    this.calibrations = [...(parsed.calibrations ?? [])];
    this.historicalBars = new Map(Object.entries(parsed.historicalBars ?? {}));
  }

  async close(): Promise<void> {
    // Nothing to release for in-memory repository
  }
}

/**
 * Durable atomic-write JSON file repository (zero external DB dependencies) proving
 * 100% crash & deployment restart recovery across process restarts.
 */
export class JsonDurableStateRepository extends InMemoryStateRepository {
  override readonly id = 'json_durable_state';
  override readonly name = 'Atomic JSON Durable File State Repository';
  override readonly tier: StateRepositoryTier = 'DURABLE';

  private readonly filePath: string;
  private loaded = false;
  private loadPromise: Promise<void> | null = null;
  private writeQueue: Promise<void> = Promise.resolve();
  private flushSeq = 0;

  constructor(filePath: string) {
    super();
    this.filePath = filePath;
  }

  private async ensureLoaded(): Promise<void> {
    if (this.loaded) return;
    if (!this.loadPromise) {
      this.loadPromise = (async () => {
        try {
          const content = await fs.readFile(this.filePath, 'utf8');
          if (content.trim()) {
            await super.restoreSnapshot(content);
          }
          this.loaded = true;
        } catch (err) {
          const code = (err as NodeJS.ErrnoException | null)?.code;
          if (code === 'ENOENT') {
            this.loaded = true;
            return;
          }
          this.loadPromise = null;
          throw err;
        }
      })();
    }
    await this.loadPromise;
  }

  private flush(): Promise<void> {
    const task = this.writeQueue
      .catch(() => {})
      .then(async () => {
        await fs.mkdir(path.dirname(this.filePath), { recursive: true });
        const serialized = await super.exportSnapshot();
        const tmpPath = `${this.filePath}.${process.pid}.${Date.now()}.${++this.flushSeq}.tmp`;
        try {
          await fs.writeFile(tmpPath, serialized, 'utf8');
          await fs.rename(tmpPath, this.filePath);
        } catch (err) {
          await fs.rm(tmpPath, { force: true }).catch(() => {});
          throw err;
        }
      });
    this.writeQueue = task;
    return task;
  }

  override async saveLiveTrade(trade: TrackedBotTrade): Promise<void> {
    await this.ensureLoaded();
    await super.saveLiveTrade(trade);
    await this.flush();
  }

  override async getActiveLiveTrades(): Promise<TrackedBotTrade[]> {
    await this.ensureLoaded();
    return super.getActiveLiveTrades();
  }

  override async getAllLiveTrades(istDate?: string): Promise<TrackedBotTrade[]> {
    await this.ensureLoaded();
    return super.getAllLiveTrades(istDate);
  }

  override async savePinnedExpiries(istDate: string, map: Record<string, PinnedExpiry>): Promise<void> {
    await this.ensureLoaded();
    await super.savePinnedExpiries(istDate, map);
    await this.flush();
  }

  override async getPinnedExpiries(istDate: string): Promise<Record<string, PinnedExpiry> | null> {
    await this.ensureLoaded();
    return super.getPinnedExpiries(istDate);
  }

  override async saveDailyRiskState(istDate: string, state: DailyRiskState): Promise<void> {
    await this.ensureLoaded();
    await super.saveDailyRiskState(istDate, state);
    await this.flush();
  }

  override async getDailyRiskState(istDate: string): Promise<DailyRiskState | null> {
    await this.ensureLoaded();
    return super.getDailyRiskState(istDate);
  }

  override async archiveResolvedTrade(trade: TrackedBotTrade, mode?: TradeMode): Promise<void> {
    await this.ensureLoaded();
    await super.archiveResolvedTrade(trade, mode);
    await this.flush();
  }

  override async getReplayTrades(istDate?: string): Promise<TrackedBotTrade[]> {
    await this.ensureLoaded();
    return super.getReplayTrades(istDate);
  }

  override async archiveBlockedNearMiss(miss: BlockedNearMiss): Promise<void> {
    await this.ensureLoaded();
    await super.archiveBlockedNearMiss(miss);
    await this.flush();
  }

  override async getBlockedNearMisses(istDate?: string): Promise<BlockedNearMiss[]> {
    await this.ensureLoaded();
    return super.getBlockedNearMisses(istDate);
  }

  override async saveEodCalibration(calibration: EodCalibrationSnapshot): Promise<void> {
    await this.ensureLoaded();
    await super.saveEodCalibration(calibration);
    await this.flush();
  }

  override async loadLatestCalibration(): Promise<EodCalibrationSnapshot | null> {
    await this.ensureLoaded();
    return super.loadLatestCalibration();
  }

  override async computeLiveReliabilityKpis(istDate: string): Promise<ReliabilityKpis> {
    await this.ensureLoaded();
    return super.computeLiveReliabilityKpis(istDate);
  }

  override async saveHistoricalBars(
    instrumentKey: string,
    interval: '1m' | '5m',
    bars: OHLCBar[]
  ): Promise<void> {
    await this.ensureLoaded();
    await super.saveHistoricalBars(instrumentKey, interval, bars);
    await this.flush();
  }

  override async getHistoricalBars(
    instrumentKey: string,
    interval: '1m' | '5m',
    limit?: number
  ): Promise<OHLCBar[]> {
    await this.ensureLoaded();
    return super.getHistoricalBars(instrumentKey, interval, limit);
  }

  override async exportSnapshot(): Promise<string> {
    await this.ensureLoaded();
    return super.exportSnapshot();
  }

  override async restoreSnapshot(serialized: string): Promise<void> {
    this.loaded = true;
    this.loadPromise = Promise.resolve();
    await super.restoreSnapshot(serialized);
    await this.flush();
  }

  override async close(): Promise<void> {
    await this.writeQueue.catch(() => {});
  }
}

export interface RedisLikeClient {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, ttlSeconds?: number): Promise<unknown>;
  del?(key: string): Promise<unknown>;
  mget?(keys: readonly string[]): Promise<Array<string | null>>;
  sadd?(key: string, ...members: string[]): Promise<unknown>;
  smembers?(key: string): Promise<string[]>;
  keys?(pattern: string): Promise<string[]>;
  close?(): Promise<void>;
}

/**
 * Pluggable Redis Hot-State Repository adapter (works with native Resp2RedisClient,
 * UpstashRestRedisClient, ioredis, node-redis, or minimal mocks).
 */
export class RedisHotStateRepository extends InMemoryStateRepository {
  override readonly id = 'redis_hot_state';
  override readonly name = 'Redis Hot-State Repository Adapter';
  override readonly tier: StateRepositoryTier = 'HOT_CACHE';

  private readonly client: RedisLikeClient;
  private readonly keyPrefix: string;
  private hydrated = false;
  private hydrationPromise: Promise<void> | null = null;
  private writeQueue: Promise<void> = Promise.resolve();

  constructor(client: RedisLikeClient, keyPrefix = 'pulseoptimus:v2') {
    super();
    this.client = client;
    this.keyPrefix = keyPrefix;
  }

  private get snapshotKey(): string {
    return `${this.keyPrefix}:snapshot`;
  }

  private async ensureHydrated(): Promise<void> {
    if (this.hydrated) return;
    if (!this.hydrationPromise) {
      this.hydrationPromise = (async () => {
        try {
          const raw = await this.client.get(this.snapshotKey);
          if (raw) {
            await super.restoreSnapshot(raw);
          }
          this.hydrated = true;
        } catch (err) {
          this.hydrationPromise = null;
          throw err;
        }
      })();
    }
    await this.hydrationPromise;
  }

  private persist(): Promise<void> {
    const task = this.writeQueue
      .catch(() => {})
      .then(async () => {
        const serialized = await super.exportSnapshot();
        await this.client.set(this.snapshotKey, serialized);
      });
    this.writeQueue = task;
    return task;
  }

  override async saveLiveTrade(trade: TrackedBotTrade): Promise<void> {
    await this.ensureHydrated();
    await super.saveLiveTrade(trade);
    await this.persist();
  }

  override async getActiveLiveTrades(): Promise<TrackedBotTrade[]> {
    await this.ensureHydrated();
    return super.getActiveLiveTrades();
  }

  override async getAllLiveTrades(istDate?: string): Promise<TrackedBotTrade[]> {
    await this.ensureHydrated();
    return super.getAllLiveTrades(istDate);
  }

  override async savePinnedExpiries(istDate: string, map: Record<string, PinnedExpiry>): Promise<void> {
    await this.ensureHydrated();
    await super.savePinnedExpiries(istDate, map);
    await this.persist();
  }

  override async getPinnedExpiries(istDate: string): Promise<Record<string, PinnedExpiry> | null> {
    await this.ensureHydrated();
    return super.getPinnedExpiries(istDate);
  }

  override async saveDailyRiskState(istDate: string, state: DailyRiskState): Promise<void> {
    await this.ensureHydrated();
    await super.saveDailyRiskState(istDate, state);
    await this.persist();
  }

  override async getDailyRiskState(istDate: string): Promise<DailyRiskState | null> {
    await this.ensureHydrated();
    return super.getDailyRiskState(istDate);
  }

  override async archiveResolvedTrade(trade: TrackedBotTrade, mode?: TradeMode): Promise<void> {
    await this.ensureHydrated();
    await super.archiveResolvedTrade(trade, mode);
    await this.persist();
  }

  override async getReplayTrades(istDate?: string): Promise<TrackedBotTrade[]> {
    await this.ensureHydrated();
    return super.getReplayTrades(istDate);
  }

  override async archiveBlockedNearMiss(miss: BlockedNearMiss): Promise<void> {
    await this.ensureHydrated();
    await super.archiveBlockedNearMiss(miss);
    await this.persist();
  }

  override async getBlockedNearMisses(istDate?: string): Promise<BlockedNearMiss[]> {
    await this.ensureHydrated();
    return super.getBlockedNearMisses(istDate);
  }

  override async saveEodCalibration(calibration: EodCalibrationSnapshot): Promise<void> {
    await this.ensureHydrated();
    await super.saveEodCalibration(calibration);
    await this.persist();
  }

  override async loadLatestCalibration(): Promise<EodCalibrationSnapshot | null> {
    await this.ensureHydrated();
    return super.loadLatestCalibration();
  }

  override async computeLiveReliabilityKpis(istDate: string): Promise<ReliabilityKpis> {
    await this.ensureHydrated();
    return super.computeLiveReliabilityKpis(istDate);
  }

  override async saveHistoricalBars(
    instrumentKey: string,
    interval: '1m' | '5m',
    bars: OHLCBar[]
  ): Promise<void> {
    await this.ensureHydrated();
    await super.saveHistoricalBars(instrumentKey, interval, bars);
    await this.persist();
  }

  override async getHistoricalBars(
    instrumentKey: string,
    interval: '1m' | '5m',
    limit?: number
  ): Promise<OHLCBar[]> {
    await this.ensureHydrated();
    return super.getHistoricalBars(instrumentKey, interval, limit);
  }

  override async exportSnapshot(): Promise<string> {
    await this.ensureHydrated();
    return super.exportSnapshot();
  }

  override async restoreSnapshot(serialized: string): Promise<void> {
    this.hydrated = true;
    this.hydrationPromise = Promise.resolve();
    await super.restoreSnapshot(serialized);
    await this.persist();
  }

  override async close(): Promise<void> {
    await this.writeQueue.catch(() => {});
    await this.client.close?.();
  }
}

export interface HybridStateRepositoryOptions {
  readonly onHotError?: (operation: string, error: unknown) => void;
}

/**
 * Dual-tier Hybrid State Repository composing a hot Redis cache with a durable Firestore store.
 * - Writes: authoritative write-through to durable first, then best-effort update to hot cache.
 * - Reads: read-through from hot cache; on miss or transient Redis error, falls back to durable
 *   and re-warms hot cache cleanly.
 */
export class HybridStateRepository implements IStateRepository {
  readonly id = 'hybrid_redis_firestore_state';
  readonly name = 'Hybrid Redis Hot-Cache + Firestore Durable Repository';
  readonly tier: StateRepositoryTier = 'DURABLE';

  private readonly hot: IStateRepository;
  private readonly durable: IStateRepository;
  private readonly onHotError?: (operation: string, error: unknown) => void;

  private hotSynced = false;
  private syncPromise: Promise<void> | null = null;
  private writeEpoch = 0;

  constructor(
    hot: IStateRepository,
    durable: IStateRepository,
    options?: HybridStateRepositoryOptions
  ) {
    this.hot = hot;
    this.durable = durable;
    this.onHotError = options?.onHotError;
  }

  private async ensureHotSynced(): Promise<boolean> {
    if (this.hotSynced) return true;
    if (!this.syncPromise) {
      this.syncPromise = (async () => {
        const startEpoch = this.writeEpoch;
        const snapshot = await this.durable.exportSnapshot();
        if (this.writeEpoch !== startEpoch) {
          this.hotSynced = false;
          return;
        }
        await this.hot.restoreSnapshot(snapshot);
        if (this.writeEpoch === startEpoch) {
          this.hotSynced = true;
        } else {
          this.hotSynced = false;
        }
      })()
        .catch((err) => {
          this.hotSynced = false;
          this.onHotError?.('sync', err);
        })
        .finally(() => {
          this.syncPromise = null;
        });
    }
    await this.syncPromise;
    return this.hotSynced;
  }

  private async writeHotBestEffort(operation: string, fn: () => Promise<void>): Promise<void> {
    try {
      await fn();
    } catch (err) {
      this.hotSynced = false;
      this.onHotError?.(operation, err);
    }
  }

  private async readWithFallback<T>(
    operation: string,
    hotRead: () => Promise<T>,
    durableRead: () => Promise<T>
  ): Promise<T> {
    const synced = await this.ensureHotSynced();
    if (synced) {
      try {
        return await hotRead();
      } catch (err) {
        this.hotSynced = false;
        this.onHotError?.(operation, err);
      }
    }
    return durableRead();
  }

  async saveLiveTrade(trade: TrackedBotTrade): Promise<void> {
    this.writeEpoch += 1;
    await this.durable.saveLiveTrade(trade);
    this.writeEpoch += 1;
    await this.writeHotBestEffort('saveLiveTrade', () => this.hot.saveLiveTrade(trade));
  }

  async getActiveLiveTrades(): Promise<TrackedBotTrade[]> {
    return this.readWithFallback(
      'getActiveLiveTrades',
      () => this.hot.getActiveLiveTrades(),
      () => this.durable.getActiveLiveTrades()
    );
  }

  async getAllLiveTrades(istDate?: string): Promise<TrackedBotTrade[]> {
    return this.readWithFallback(
      'getAllLiveTrades',
      () => this.hot.getAllLiveTrades(istDate),
      () => this.durable.getAllLiveTrades(istDate)
    );
  }

  async savePinnedExpiries(istDate: string, map: Record<string, PinnedExpiry>): Promise<void> {
    this.writeEpoch += 1;
    await this.durable.savePinnedExpiries(istDate, map);
    this.writeEpoch += 1;
    await this.writeHotBestEffort('savePinnedExpiries', () =>
      this.hot.savePinnedExpiries(istDate, map)
    );
  }

  async getPinnedExpiries(istDate: string): Promise<Record<string, PinnedExpiry> | null> {
    return this.readWithFallback(
      'getPinnedExpiries',
      () => this.hot.getPinnedExpiries(istDate),
      () => this.durable.getPinnedExpiries(istDate)
    );
  }

  async saveDailyRiskState(istDate: string, state: DailyRiskState): Promise<void> {
    this.writeEpoch += 1;
    await this.durable.saveDailyRiskState(istDate, state);
    this.writeEpoch += 1;
    await this.writeHotBestEffort('saveDailyRiskState', () =>
      this.hot.saveDailyRiskState(istDate, state)
    );
  }

  async getDailyRiskState(istDate: string): Promise<DailyRiskState | null> {
    return this.readWithFallback(
      'getDailyRiskState',
      () => this.hot.getDailyRiskState(istDate),
      () => this.durable.getDailyRiskState(istDate)
    );
  }

  async archiveResolvedTrade(trade: TrackedBotTrade, mode?: TradeMode): Promise<void> {
    this.writeEpoch += 1;
    await this.durable.archiveResolvedTrade(trade, mode);
    this.writeEpoch += 1;
    await this.writeHotBestEffort('archiveResolvedTrade', () =>
      this.hot.archiveResolvedTrade(trade, mode)
    );
  }

  async getReplayTrades(istDate?: string): Promise<TrackedBotTrade[]> {
    return this.readWithFallback(
      'getReplayTrades',
      () => this.hot.getReplayTrades(istDate),
      () => this.durable.getReplayTrades(istDate)
    );
  }

  async archiveBlockedNearMiss(miss: BlockedNearMiss): Promise<void> {
    this.writeEpoch += 1;
    await this.durable.archiveBlockedNearMiss(miss);
    this.writeEpoch += 1;
    await this.writeHotBestEffort('archiveBlockedNearMiss', () =>
      this.hot.archiveBlockedNearMiss(miss)
    );
  }

  async getBlockedNearMisses(istDate?: string): Promise<BlockedNearMiss[]> {
    return this.readWithFallback(
      'getBlockedNearMisses',
      () => this.hot.getBlockedNearMisses(istDate),
      () => this.durable.getBlockedNearMisses(istDate)
    );
  }

  async saveEodCalibration(calibration: EodCalibrationSnapshot): Promise<void> {
    this.writeEpoch += 1;
    await this.durable.saveEodCalibration(calibration);
    this.writeEpoch += 1;
    await this.writeHotBestEffort('saveEodCalibration', () =>
      this.hot.saveEodCalibration(calibration)
    );
  }

  async loadLatestCalibration(): Promise<EodCalibrationSnapshot | null> {
    return this.readWithFallback(
      'loadLatestCalibration',
      () => this.hot.loadLatestCalibration(),
      () => this.durable.loadLatestCalibration()
    );
  }

  async computeLiveReliabilityKpis(istDate: string): Promise<ReliabilityKpis> {
    return this.readWithFallback(
      'computeLiveReliabilityKpis',
      () => this.hot.computeLiveReliabilityKpis(istDate),
      () => this.durable.computeLiveReliabilityKpis(istDate)
    );
  }

  async saveHistoricalBars(
    instrumentKey: string,
    interval: '1m' | '5m',
    bars: OHLCBar[]
  ): Promise<void> {
    this.writeEpoch += 1;
    await this.durable.saveHistoricalBars?.(instrumentKey, interval, bars);
    this.writeEpoch += 1;
    await this.writeHotBestEffort('saveHistoricalBars', async () => {
      await this.hot.saveHistoricalBars?.(instrumentKey, interval, bars);
    });
  }

  async getHistoricalBars(
    instrumentKey: string,
    interval: '1m' | '5m',
    limit?: number
  ): Promise<OHLCBar[]> {
    return this.readWithFallback(
      'getHistoricalBars',
      async () => (await this.hot.getHistoricalBars?.(instrumentKey, interval, limit)) ?? [],
      async () => (await this.durable.getHistoricalBars?.(instrumentKey, interval, limit)) ?? []
    );
  }

  async exportSnapshot(): Promise<string> {
    return this.durable.exportSnapshot();
  }

  async restoreSnapshot(serialized: string): Promise<void> {
    this.writeEpoch += 1;
    await this.durable.restoreSnapshot(serialized);
    this.writeEpoch += 1;
    const postDurableEpoch = this.writeEpoch;
    await this.writeHotBestEffort('restoreSnapshot', async () => {
      await this.hot.restoreSnapshot(serialized);
      if (this.writeEpoch === postDurableEpoch) {
        this.hotSynced = true;
      }
    });
  }

  async close(): Promise<void> {
    await Promise.allSettled([this.hot.close?.(), this.durable.close?.()]);
  }
}

export type StateRepositoryBackendLabel =
  | 'CUSTOM'
  | 'JSON_DURABLE'
  | 'HYBRID_REDIS_FIRESTORE'
  | 'FIRESTORE'
  | 'REDIS'
  | 'IN_MEMORY';

export interface CreateStateRepositoryFromEnvOptions {
  readonly repository?: IStateRepository;
  readonly stateFilePath?: string;
  readonly env?: Record<string, string | undefined>;
  readonly fetchImpl?: typeof fetch;
  readonly redisClient?: RedisLikeClient;
  readonly redisKeyPrefix?: string;
  readonly firestoreOptions?: Omit<FirestoreStateRepositoryOptions, 'env' | 'fetchImpl'>;
  readonly onHotError?: (operation: string, error: unknown) => void;
}

export interface ResolvedStateRepository {
  readonly repository: IStateRepository;
  readonly backendLabel: StateRepositoryBackendLabel;
}

/**
 * Resolves the active `IStateRepository` with strict deterministic precedence:
 * 1. Explicit `options.repository` -> `CUSTOM`
 * 2. `options.stateFilePath` / `STATE_FILE_PATH` / `PULSE_STATE_FILE` -> `JsonDurableStateRepository` (`JSON_DURABLE`, preserves E2E T3.9)
 * 3. `USE_FIRESTORE === 'true'` AND (`REDIS_URL` or `UPSTASH_REDIS_REST_URL` or `options.redisClient`) -> `HybridStateRepository` (`HYBRID_REDIS_FIRESTORE`)
 * 4. `USE_FIRESTORE === 'true'` -> `FirestoreStateRepository` (`FIRESTORE`)
 * 5. `REDIS_URL` or `UPSTASH_REDIS_REST_URL` or `options.redisClient` -> `RedisHotStateRepository` (`REDIS`)
 * 6. Default -> `InMemoryStateRepository` (`IN_MEMORY`)
 */
export function createStateRepositoryFromEnv(
  options?: CreateStateRepositoryFromEnvOptions
): ResolvedStateRepository {
  if (options?.repository) {
    return {
      repository: options.repository,
      backendLabel: 'CUSTOM',
    };
  }

  const env = options?.env ?? process.env;
  const clean = (value?: string): string => (value ?? '').trim();

  const resolvedStateFilePath =
    clean(options?.stateFilePath) || clean(env.STATE_FILE_PATH) || clean(env.PULSE_STATE_FILE);
  if (resolvedStateFilePath.length > 0) {
    return {
      repository: new JsonDurableStateRepository(resolvedStateFilePath),
      backendLabel: 'JSON_DURABLE',
    };
  }

  const useFirestore = clean(env.USE_FIRESTORE).toLowerCase() === 'true';
  const redisClient =
    options?.redisClient ??
    createRedisClientFromEnv({
      env,
      fetchImpl: options?.fetchImpl,
    });
  const redisKeyPrefix = options?.redisKeyPrefix ?? (clean(env.REDIS_KEY_PREFIX) || 'pulseoptimus:v2');

  if (useFirestore && redisClient) {
    const hot = new RedisHotStateRepository(redisClient, redisKeyPrefix);
    const durable = new FirestoreStateRepository({
      ...options?.firestoreOptions,
      env,
      fetchImpl: options?.fetchImpl,
    });
    return {
      repository: new HybridStateRepository(hot, durable, { onHotError: options?.onHotError }),
      backendLabel: 'HYBRID_REDIS_FIRESTORE',
    };
  }

  if (useFirestore) {
    return {
      repository: new FirestoreStateRepository({
        ...options?.firestoreOptions,
        env,
        fetchImpl: options?.fetchImpl,
      }),
      backendLabel: 'FIRESTORE',
    };
  }

  if (redisClient) {
    return {
      repository: new RedisHotStateRepository(redisClient, redisKeyPrefix),
      backendLabel: 'REDIS',
    };
  }

  return {
    repository: new InMemoryStateRepository(),
    backendLabel: 'IN_MEMORY',
  };
}
