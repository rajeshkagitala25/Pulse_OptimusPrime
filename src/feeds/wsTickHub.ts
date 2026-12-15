import { performance } from 'node:perf_hooks';
import { calculateIndianFnOCharges, round2 } from '../core/quant.ts';
import type { OHLCBar } from '../core/types.ts';
import type {
  IMarketFeedAdapter,
  NormalizedMarketTick,
  ProposalLifecycleStatus,
  TrackedBotTrade,
  TradeExitReason,
} from '../core/v2Types.ts';

export interface BarCloseEvent {
  readonly instrumentKey: string;
  readonly interval: '1m' | '5m';
  readonly bar: OHLCBar;
  readonly allBars: OHLCBar[];
}

export interface TradeTransitionEvent {
  readonly trade: TrackedBotTrade;
  readonly previousStatus: ProposalLifecycleStatus;
  readonly newStatus: ProposalLifecycleStatus;
  readonly eventType: 'TRAIL_BE_LOCKED' | 'TRAIL_PROFIT_LOCKED' | 'RESOLVED';
  readonly tickLatencyMs: number;
}

interface ActiveBarBucket {
  bucketStartMs: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

function formatTimeLabel(tsMs: number): string {
  const d = new Date(tsMs);
  return d.toISOString().slice(11, 16);
}

/**
 * High-Concurrency Binary WebSocket Tick Hub (Spec §9).
 *
 * - Single persistent upstream connection via `IMarketFeedAdapter`.
 * - Enforces `maxKeysPerSocket` subscription budget.
 * - Builds 1m & 5m OHLCV bars in memory per `instrumentKey` and emits 5m close events
 *   with zero global scanning mutex.
 * - Maintains an `O(1)` lookup `Map<instrumentKey, TrackedBotTrade[]>` evaluating
 *   50–500+ concurrent live trades in `< 50 ms` p99 per tick strictly by immutable `instrumentKey`.
 */
export class WsTickHub {
  private readonly adapter: IMarketFeedAdapter;
  private readonly subscribedKeys = new Set<string>();
  private readonly tradesByKey = new Map<string, TrackedBotTrade[]>();
  private readonly tradeById = new Map<string, TrackedBotTrade>();
  private readonly latestTickByKey = new Map<string, NormalizedMarketTick>();

  private readonly bars1m = new Map<string, OHLCBar[]>();
  private readonly bars5m = new Map<string, OHLCBar[]>();
  private readonly active1m = new Map<string, ActiveBarBucket>();
  private readonly active5m = new Map<string, ActiveBarBucket>();

  private readonly barCloseListeners = new Set<(ev: BarCloseEvent) => void>();
  private readonly tradeTransitionListeners = new Set<(ev: TradeTransitionEvent) => void>();
  private readonly tickListeners = new Set<(tick: NormalizedMarketTick) => void>();

  private unsubscribeAdapterTick: (() => void) | null = null;
  private running = false;
  private readonly maxBarsRetained: number;

  constructor(adapter: IMarketFeedAdapter, options?: { maxBarsRetained?: number }) {
    this.adapter = adapter;
    this.maxBarsRetained = options?.maxBarsRetained ?? 500;
  }

  async start(): Promise<void> {
    if (this.running) return;
    await this.adapter.connect();
    const unsub = this.adapter.onTick((tick) => {
      this.processTick(tick);
    });
    this.unsubscribeAdapterTick = typeof unsub === 'function' ? unsub : null;
    this.running = true;
  }

  async stop(): Promise<void> {
    if (!this.running) return;
    this.unsubscribeAdapterTick?.();
    this.unsubscribeAdapterTick = null;
    await this.adapter.disconnect();
    this.subscribedKeys.clear();
    this.running = false;
  }

  isRunning(): boolean {
    return this.running;
  }

  getAdapter(): IMarketFeedAdapter {
    return this.adapter;
  }

  getSubscribedKeys(): string[] {
    return Array.from(this.subscribedKeys);
  }

  async syncSubscriptions(desiredKeys: readonly string[]): Promise<void> {
    const desired = new Set(desiredKeys);
    if (desired.size > this.adapter.maxKeysPerSocket) {
      throw new Error(
        `[WsTickHub] Requested ${desired.size} keys exceeds adapter maxKeysPerSocket (${this.adapter.maxKeysPerSocket}).`
      );
    }

    const toAdd: string[] = [];
    const toRemove: string[] = [];

    for (const k of desired) {
      if (!this.subscribedKeys.has(k)) toAdd.push(k);
    }
    for (const k of this.subscribedKeys) {
      if (!desired.has(k)) toRemove.push(k);
    }

    if (toRemove.length > 0) {
      await this.adapter.unsubscribe(toRemove);
      for (const k of toRemove) this.subscribedKeys.delete(k);
    }
    if (toAdd.length > 0) {
      await this.adapter.subscribe(toAdd);
      for (const k of toAdd) this.subscribedKeys.add(k);
    }
  }

  registerTrackedTrade(trade: TrackedBotTrade): void {
    this.tradeById.set(trade.id, trade);
    const list = this.tradesByKey.get(trade.instrumentKey) ?? [];
    const idx = list.findIndex((t) => t.id === trade.id);
    if (idx >= 0) list[idx] = trade;
    else list.push(trade);
    this.tradesByKey.set(trade.instrumentKey, list);
  }

  unregisterTrackedTrade(tradeId: string): boolean {
    const trade = this.tradeById.get(tradeId);
    if (!trade) return false;
    this.tradeById.delete(tradeId);
    const list = this.tradesByKey.get(trade.instrumentKey);
    if (list) {
      const filtered = list.filter((t) => t.id !== tradeId);
      if (filtered.length === 0) this.tradesByKey.delete(trade.instrumentKey);
      else this.tradesByKey.set(trade.instrumentKey, filtered);
    }
    return true;
  }

  getActiveTrackedTrades(): TrackedBotTrade[] {
    return Array.from(this.tradeById.values()).filter(
      (t) =>
        t.status === 'TRIGGERED' ||
        t.status === 'TRACKING' ||
        t.status === 'TRAIL_BE_LOCKED' ||
        t.status === 'TRAIL_PROFIT_LOCKED'
    );
  }

  getLatestTick(instrumentKey: string): NormalizedMarketTick | undefined {
    return this.latestTickByKey.get(instrumentKey);
  }

  seedBars(instrumentKey: string, interval: '1m' | '5m', bars: OHLCBar[]): void {
    const map = interval === '1m' ? this.bars1m : this.bars5m;
    map.set(instrumentKey, [...bars.slice(-this.maxBarsRetained)]);
  }

  getBars(instrumentKey: string, interval: '1m' | '5m'): OHLCBar[] {
    const map = interval === '1m' ? this.bars1m : this.bars5m;
    return map.get(instrumentKey) ?? [];
  }

  onBarClose(listener: (ev: BarCloseEvent) => void): () => void {
    this.barCloseListeners.add(listener);
    return () => this.barCloseListeners.delete(listener);
  }

  onTradeTransition(listener: (ev: TradeTransitionEvent) => void): () => void {
    this.tradeTransitionListeners.add(listener);
    return () => this.tradeTransitionListeners.delete(listener);
  }

  onTick(listener: (tick: NormalizedMarketTick) => void): () => void {
    this.tickListeners.add(listener);
    return () => this.tickListeners.delete(listener);
  }

  /**
   * Event-driven O(1) tick ingestion: updates 1m/5m bar builders and evaluates all open
   * trades subscribed to `tick.instrumentKey` (never matching by strike alone).
   */
  processTick(tick: NormalizedMarketTick): {
    latencyMs: number;
    transitions: TradeTransitionEvent[];
  } {
    const t0 = performance.now();
    this.latestTickByKey.set(tick.instrumentKey, tick);

    // 1. Update in-memory 1m & 5m OHLCV bar builders
    this.updateBarBucket(tick, '1m', 60_000, this.active1m, this.bars1m);
    this.updateBarBucket(tick, '5m', 300_000, this.active5m, this.bars5m);

    // 2. O(1) lookup of active trades strictly by immutable instrumentKey
    const transitions: TradeTransitionEvent[] = [];
    const trades = this.tradesByKey.get(tick.instrumentKey);

    if (trades && trades.length > 0) {
      for (const trade of [...trades]) {
        if (
          trade.status !== 'TRIGGERED' &&
          trade.status !== 'TRACKING' &&
          trade.status !== 'TRAIL_BE_LOCKED' &&
          trade.status !== 'TRAIL_PROFIT_LOCKED'
        ) {
          continue;
        }

        const prevStatus = trade.status;
        if (trade.status === 'TRIGGERED') {
          trade.status = 'TRACKING';
        }

        const ltp = round2(tick.ltp);
        trade.currentPremium = ltp;
        if (ltp > trade.peakPremium) trade.peakPremium = ltp;
        if (ltp < trade.worstPremium) trade.worstPremium = ltp;
        trade.lastTickAtMs = tick.timestampMs;

        // Evaluate exit conditions first: Target Hit -> Stop-Loss Hit
        if (ltp >= trade.targetPremium) {
          this.finalizeTrade(trade, ltp, 'SUCCESS', 'TARGET_HIT', tick.timestampMs);
          const latencyMs = round2(performance.now() - t0);
          trade.lastTickLatencyMs = latencyMs;
          const ev: TradeTransitionEvent = {
            trade,
            previousStatus: prevStatus,
            newStatus: trade.status,
            eventType: 'RESOLVED',
            tickLatencyMs: latencyMs,
          };
          transitions.push(ev);
          this.emitTradeTransition(ev);
          this.unregisterTrackedTrade(trade.id);
          continue;
        }

        // Check monotonic late trailing upgrades (Step 1: 78% BE -> Step 2: 90% Profit Lock)
        if (
          ltp >= trade.trailingLockTrigger &&
          trade.trailingStage !== 'PROFIT_LOCKED'
        ) {
          trade.trailingStage = 'PROFIT_LOCKED';
          trade.activeStopLoss = Math.max(trade.activeStopLoss, trade.trailingLockSl);
          trade.status = 'TRAIL_PROFIT_LOCKED';
          const latencyMs = round2(performance.now() - t0);
          trade.lastTickLatencyMs = latencyMs;
          const ev: TradeTransitionEvent = {
            trade,
            previousStatus: prevStatus,
            newStatus: trade.status,
            eventType: 'TRAIL_PROFIT_LOCKED',
            tickLatencyMs: latencyMs,
          };
          transitions.push(ev);
          this.emitTradeTransition(ev);
        } else if (
          ltp >= trade.trailingBreakevenTrigger &&
          trade.trailingStage === 'INITIAL'
        ) {
          trade.trailingStage = 'BE_LOCKED';
          trade.activeStopLoss = Math.max(trade.activeStopLoss, trade.trailingBreakevenSl);
          trade.status = 'TRAIL_BE_LOCKED';
          const latencyMs = round2(performance.now() - t0);
          trade.lastTickLatencyMs = latencyMs;
          const ev: TradeTransitionEvent = {
            trade,
            previousStatus: prevStatus,
            newStatus: trade.status,
            eventType: 'TRAIL_BE_LOCKED',
            tickLatencyMs: latencyMs,
          };
          transitions.push(ev);
          this.emitTradeTransition(ev);
        }

        // Check active stop-loss hit (initial SL => FAILED_SL; trailed SL => CLOSED_PROFIT)
        if (ltp <= trade.activeStopLoss) {
          const isTrailed =
            trade.trailingStage === 'BE_LOCKED' || trade.trailingStage === 'PROFIT_LOCKED';
          const resolvedStatus: ProposalLifecycleStatus = isTrailed ? 'CLOSED_PROFIT' : 'FAILED_SL';
          const exitReason: TradeExitReason =
            trade.trailingStage === 'PROFIT_LOCKED'
              ? 'TRAIL_LOCK_HIT'
              : trade.trailingStage === 'BE_LOCKED'
                ? 'TRAIL_BE_HIT'
                : 'STOP_LOSS_HIT';
          this.finalizeTrade(trade, ltp, resolvedStatus, exitReason, tick.timestampMs);
          const latencyMs = round2(performance.now() - t0);
          trade.lastTickLatencyMs = latencyMs;
          const ev: TradeTransitionEvent = {
            trade,
            previousStatus: prevStatus,
            newStatus: trade.status,
            eventType: 'RESOLVED',
            tickLatencyMs: latencyMs,
          };
          transitions.push(ev);
          this.emitTradeTransition(ev);
          this.unregisterTrackedTrade(trade.id);
          continue;
        }

        trade.lastTickLatencyMs = round2(performance.now() - t0);
      }
    }

    for (const listener of this.tickListeners) {
      listener(tick);
    }

    return {
      latencyMs: round2(performance.now() - t0),
      transitions,
    };
  }

  /**
   * Forces an active trade flat (used for 15:18 IST / 23:15 IST mandatory auto-flat).
   */
  forceAutoFlatTrade(tradeId: string, nowMs = Date.now()): TradeTransitionEvent | null {
    const trade = this.tradeById.get(tradeId);
    if (!trade) return null;
    const prevStatus = trade.status;
    const exitPrice = this.latestTickByKey.get(trade.instrumentKey)?.ltp ?? trade.currentPremium;
    this.finalizeTrade(trade, exitPrice, 'CLOSED_FLAT', 'AUTO_FLAT_EOD', nowMs);
    this.unregisterTrackedTrade(tradeId);
    const ev: TradeTransitionEvent = {
      trade,
      previousStatus: prevStatus,
      newStatus: 'CLOSED_FLAT',
      eventType: 'RESOLVED',
      tickLatencyMs: 0,
    };
    this.emitTradeTransition(ev);
    return ev;
  }

  private finalizeTrade(
    trade: TrackedBotTrade,
    exitPremium: number,
    status: ProposalLifecycleStatus,
    exitReason: TradeExitReason,
    nowMs: number
  ): void {
    const cleanExit = round2(Math.max(0.05, exitPremium));
    const charges = calculateIndianFnOCharges(trade.entryPremium, cleanExit, trade.quantity);
    const grossPnl = round2((cleanExit - trade.entryPremium) * trade.quantity);
    const slippage = trade.slippageInr ?? 0;
    const netPnl = round2(grossPnl - charges.totalCharges - slippage);

    trade.status = status;
    trade.exitPremium = cleanExit;
    trade.currentPremium = cleanExit;
    trade.exitReason = exitReason;
    trade.resolvedAt = new Date(nowMs).toISOString();
    trade.grossPnlInr = grossPnl;
    trade.chargesInr = charges.totalCharges;
    trade.netPnlInr = netPnl;
  }

  private updateBarBucket(
    tick: NormalizedMarketTick,
    interval: '1m' | '5m',
    bucketMs: number,
    activeMap: Map<string, ActiveBarBucket>,
    historyMap: Map<string, OHLCBar[]>
  ): void {
    const bucketStartMs = Math.floor(tick.timestampMs / bucketMs) * bucketMs;
    const existing = activeMap.get(tick.instrumentKey);

    if (!existing) {
      activeMap.set(tick.instrumentKey, {
        bucketStartMs,
        open: tick.ltp,
        high: tick.ltp,
        low: tick.ltp,
        close: tick.ltp,
        volume: Math.max(0, tick.volume),
      });
      return;
    }

    if (bucketStartMs > existing.bucketStartMs) {
      // Finalize previous bar and emit close event
      const closedBar: OHLCBar = {
        timestamp: existing.bucketStartMs,
        timeLabel: formatTimeLabel(existing.bucketStartMs),
        open: round2(existing.open),
        high: round2(existing.high),
        low: round2(existing.low),
        close: round2(existing.close),
        volume: Math.round(existing.volume),
      };
      const arr = historyMap.get(tick.instrumentKey) ?? [];
      arr.push(closedBar);
      if (arr.length > this.maxBarsRetained) arr.shift();
      historyMap.set(tick.instrumentKey, arr);

      activeMap.set(tick.instrumentKey, {
        bucketStartMs,
        open: tick.ltp,
        high: tick.ltp,
        low: tick.ltp,
        close: tick.ltp,
        volume: Math.max(0, tick.volume),
      });

      const ev: BarCloseEvent = {
        instrumentKey: tick.instrumentKey,
        interval,
        bar: closedBar,
        allBars: arr,
      };
      for (const listener of this.barCloseListeners) {
        listener(ev);
      }
      return;
    }

    // Same bucket: update OHLCV
    if (tick.ltp > existing.high) existing.high = tick.ltp;
    if (tick.ltp < existing.low) existing.low = tick.ltp;
    existing.close = tick.ltp;
    existing.volume += Math.max(0, tick.volume);
  }

  private emitTradeTransition(ev: TradeTransitionEvent): void {
    for (const listener of this.tradeTransitionListeners) {
      listener(ev);
    }
  }
}
