import { round2 } from './quant.ts';
import {
  getIstDateString,
  isWithinEntryWindow,
  shouldAutoFlat,
} from './sessionClock.ts';
import type { OptionSide } from './types.ts';
import type {
  DailyRiskState,
  RiskBudgetConfig,
  RiskBudgetState,
  RiskGateEvaluation,
  SessionClockType,
  TrackedBotTrade,
} from './v2Types.ts';

export const DEFAULT_RISK_BUDGET_CONFIG: RiskBudgetConfig = {
  capitalInr: 500_000,
  maxLossPerTradeInr: 5_000,
  maxDailyLossInr: 15_000,
  maxTradesPerDayGlobal: 12,
  maxTradesPerDayPerSymbol: 3,
  maxConsecutiveLosses: 3,
  maxConcurrentPerSymbol: 2,
  maxConcurrentGlobal: 15,
  maxConcurrentPerSector: 2,
  cooldownMinutes: 5,
  entryStartIst: '09:30',
  entryEndIst: '14:45',
  autoFlatIst: '15:18',
  mcxEntryStartIst: '09:00',
  mcxEntryEndIst: '23:00',
  mcxAutoFlatIst: '23:15',
  paperMode: true,
  staticIpVerified: false,
  brokerApiKeyRegistered: false,
  deliveryCutoffTradingDays: 4,
};

export interface RiskEntryProposal {
  readonly underlyingId: string;
  readonly symbol: string;
  readonly sectorCluster?: string;
  readonly sessionClock?: SessionClockType;
  readonly direction: 'LONG' | 'SHORT';
  readonly strike: number;
  readonly optionType: OptionSide;
  readonly entryLtp: number;
  readonly premiumStopLoss: number;
  readonly lotSize: number;
}

/**
 * Server-Side Hard Risk & Budget Circuit Breaker (Spec §7.2).
 * Enforces exact risk-budget lot sizing, daily loss halt, max trades global & per-symbol,
 * consecutive loss halt, entry window (`09:30–14:45 IST` NSE/BSE), duplicate guard,
 * per-symbol/direction cooldown (immediately cleared on `SUCCESS`), concurrency limits,
 * and `15:18 IST` / `23:15 IST` mandatory auto-flat sweeps.
 */
export class RiskBudgetGate {
  private config: RiskBudgetConfig;
  private istDate: string;
  private todayRealizedBotPnlInr = 0;
  private todayTradesCount = 0;
  private todayTradesBySymbol: Record<string, number> = {};
  private consecutiveLosses = 0;
  private isDailyLossHalted = false;
  private isConsecutiveLossHalted = false;
  private cooldownUntilMsByKey: Record<string, number> = {};
  private preserveRestoredStateOnce = false;
  private hasExplicitDate: boolean;

  constructor(config?: Partial<RiskBudgetConfig>, now?: Date) {
    this.config = { ...DEFAULT_RISK_BUDGET_CONFIG, ...(config ?? {}) };
    this.hasExplicitDate = Boolean(now);
    this.istDate = getIstDateString(now ?? new Date());
  }

  getConfig(): RiskBudgetConfig {
    return { ...this.config };
  }

  updateConfig(patch: Partial<RiskBudgetConfig>): RiskBudgetConfig {
    const finiteOr = (val: unknown, fallback: number): number => {
      if (val === undefined || val === null || val === '' || typeof val === 'boolean') {
        return fallback;
      }
      const n = Number(val);
      return Number.isFinite(n) ? n : fallback;
    };

    const next: RiskBudgetConfig = {
      ...this.config,
      ...patch,
      capitalInr: Math.max(50_000, finiteOr(patch.capitalInr, this.config.capitalInr)),
      maxLossPerTradeInr: Math.max(
        500,
        finiteOr(patch.maxLossPerTradeInr, this.config.maxLossPerTradeInr)
      ),
      maxDailyLossInr: Math.max(
        1_000,
        finiteOr(patch.maxDailyLossInr, this.config.maxDailyLossInr)
      ),
      maxTradesPerDayGlobal: Math.max(
        1,
        Math.round(finiteOr(patch.maxTradesPerDayGlobal, this.config.maxTradesPerDayGlobal))
      ),
      maxTradesPerDayPerSymbol: Math.max(
        1,
        Math.round(finiteOr(patch.maxTradesPerDayPerSymbol, this.config.maxTradesPerDayPerSymbol))
      ),
      maxConsecutiveLosses: Math.max(
        1,
        Math.round(finiteOr(patch.maxConsecutiveLosses, this.config.maxConsecutiveLosses))
      ),
      maxConcurrentPerSymbol: Math.max(
        1,
        Math.round(finiteOr(patch.maxConcurrentPerSymbol, this.config.maxConcurrentPerSymbol))
      ),
      maxConcurrentGlobal: Math.max(
        1,
        Math.round(finiteOr(patch.maxConcurrentGlobal, this.config.maxConcurrentGlobal))
      ),
      ...(this.config.maxConcurrentPerSector !== undefined ||
      patch.maxConcurrentPerSector !== undefined
        ? {
            maxConcurrentPerSector: Math.max(
              1,
              Math.round(
                finiteOr(patch.maxConcurrentPerSector, this.config.maxConcurrentPerSector ?? 2)
              )
            ),
          }
        : {}),
      cooldownMinutes: Math.max(
        0,
        finiteOr(patch.cooldownMinutes, this.config.cooldownMinutes)
      ),
      deliveryCutoffTradingDays: Math.max(
        1,
        Math.round(
          finiteOr(patch.deliveryCutoffTradingDays, this.config.deliveryCutoffTradingDays ?? 4)
        )
      ),
    };
    this.config = next;
    // Re-evaluate halt flags against updated caps
    this.isDailyLossHalted = this.todayRealizedBotPnlInr <= -this.config.maxDailyLossInr;
    this.isConsecutiveLossHalted = this.consecutiveLosses >= this.config.maxConsecutiveLosses;
    return this.getConfig();
  }

  private maybeRolloverDay(now: Date): void {
    this.hasExplicitDate = true;
    const today = getIstDateString(now);
    if (today !== this.istDate) {
      if (this.preserveRestoredStateOnce) {
        this.istDate = today;
        this.preserveRestoredStateOnce = false;
        return;
      }
      this.istDate = today;
      this.todayRealizedBotPnlInr = 0;
      this.todayTradesCount = 0;
      this.todayTradesBySymbol = {};
      this.consecutiveLosses = 0;
      this.isDailyLossHalted = false;
      this.isConsecutiveLossHalted = false;
      this.cooldownUntilMsByKey = {};
    } else if (this.preserveRestoredStateOnce) {
      this.preserveRestoredStateOnce = false;
    }
  }

  evaluateEntry(
    proposal: RiskEntryProposal,
    activeTrades: readonly TrackedBotTrade[],
    now: Date = new Date(),
    holidays?: ReadonlySet<string>
  ): RiskGateEvaluation {
    this.maybeRolloverDay(now);

    const dailyLossBufferRemainingInr = round2(
      Math.max(0, this.config.maxDailyLossInr + this.todayRealizedBotPnlInr)
    );
    const tradesRemainingGlobal = Math.max(
      0,
      this.config.maxTradesPerDayGlobal - this.todayTradesCount
    );

    const block = (reason: string): RiskGateEvaluation => ({
      allowed: false,
      recommendedLots: 0,
      maxRiskInr: 0,
      blockReason: reason,
      dailyLossBufferRemainingInr,
      tradesRemainingGlobal,
    });

    // 1. Entry time window check (09:30–14:45 IST NSE/BSE, 09:00–23:00 IST MCX)
    const clockType: SessionClockType = proposal.sessionClock ?? 'NSE_BSE';
    if (!isWithinEntryWindow(clockType, this.config, now, holidays)) {
      return block(
        clockType === 'MCX'
          ? `Outside MCX entry window (${this.config.mcxEntryStartIst ?? '09:00'}–${this.config.mcxEntryEndIst ?? '23:00'} IST)`
          : `Outside NSE/BSE entry window (${this.config.entryStartIst}–${this.config.entryEndIst} IST)`
      );
    }

    // 2. Daily Loss Circuit Breaker
    if (this.isDailyLossHalted || this.todayRealizedBotPnlInr <= -this.config.maxDailyLossInr) {
      this.isDailyLossHalted = true;
      return block(
        `Daily loss cap reached (realized ₹${this.todayRealizedBotPnlInr.toFixed(0)} <= -₹${this.config.maxDailyLossInr})`
      );
    }

    // 3. Consecutive Loss Halt
    if (
      this.isConsecutiveLossHalted ||
      this.consecutiveLosses >= this.config.maxConsecutiveLosses
    ) {
      this.isConsecutiveLossHalted = true;
      return block(
        `Consecutive loss halt active (${this.consecutiveLosses}/${this.config.maxConsecutiveLosses} losses)`
      );
    }

    // 4. Max Trades Per Day (Global & Per-Symbol)
    if (this.todayTradesCount >= this.config.maxTradesPerDayGlobal) {
      return block(
        `Max global daily trades reached (${this.todayTradesCount}/${this.config.maxTradesPerDayGlobal})`
      );
    }
    const symCount = this.todayTradesBySymbol[proposal.underlyingId] ?? 0;
    if (symCount >= this.config.maxTradesPerDayPerSymbol) {
      return block(
        `Max daily trades reached for ${proposal.symbol} (${symCount}/${this.config.maxTradesPerDayPerSymbol})`
      );
    }

    // 5. Active Concurrency & Duplicate Guard
    const liveActive = activeTrades.filter(
      (t) =>
        t.status === 'TRIGGERED' ||
        t.status === 'TRACKING' ||
        t.status === 'TRAIL_BE_LOCKED' ||
        t.status === 'TRAIL_PROFIT_LOCKED'
    );

    if (liveActive.length >= this.config.maxConcurrentGlobal) {
      return block(
        `Max concurrent global trades reached (${liveActive.length}/${this.config.maxConcurrentGlobal})`
      );
    }

    const activeForSymbol = liveActive.filter((t) => t.underlyingId === proposal.underlyingId);
    if (activeForSymbol.length >= this.config.maxConcurrentPerSymbol) {
      return block(
        `Max concurrent trades reached for ${proposal.symbol} (${activeForSymbol.length}/${this.config.maxConcurrentPerSymbol})`
      );
    }

    const isDuplicate = liveActive.some(
      (t) =>
        t.underlyingId === proposal.underlyingId &&
        t.direction === proposal.direction &&
        t.strike === proposal.strike &&
        t.optionType === proposal.optionType
    );
    if (isDuplicate) {
      return block(
        `Duplicate active contract (${proposal.symbol} ${proposal.direction} ${proposal.strike} ${proposal.optionType})`
      );
    }

    // 6. Per-Symbol/Direction Cooldown
    const cooldownKey = `${proposal.underlyingId}:${proposal.direction}`;
    const cooldownUntil = this.cooldownUntilMsByKey[cooldownKey] ?? 0;
    if (now.getTime() < cooldownUntil) {
      const remSec = Math.ceil((cooldownUntil - now.getTime()) / 1000);
      return block(`Cooldown active for ${cooldownKey} (${remSec}s remaining)`);
    }

    // 7. Exact Risk-Budget Lot Sizing (Spec §7.2)
    const slRiskPerUnit = proposal.entryLtp - proposal.premiumStopLoss;
    if (!Number.isFinite(slRiskPerUnit) || slRiskPerUnit <= 0) {
      return block('Invalid stop-loss geometry: premiumStopLoss must be below entryLtp');
    }

    const riskPerLot = slRiskPerUnit * proposal.lotSize;
    const recommendedLots = Math.floor(this.config.maxLossPerTradeInr / riskPerLot);
    if (recommendedLots < 1) {
      return block('1 lot SL risk exceeds maxLossPerTradeInr');
    }

    const maxRiskInr = round2(recommendedLots * riskPerLot);

    return {
      allowed: true,
      recommendedLots,
      maxRiskInr,
      blockReason: null,
      dailyLossBufferRemainingInr,
      tradesRemainingGlobal,
    };
  }

  recordTradeOpened(trade: TrackedBotTrade, now: Date = new Date()): void {
    this.maybeRolloverDay(now);
    this.todayTradesCount += 1;
    this.todayTradesBySymbol[trade.underlyingId] =
      (this.todayTradesBySymbol[trade.underlyingId] ?? 0) + 1;
    const cooldownKey = `${trade.underlyingId}:${trade.direction}`;
    if (this.config.cooldownMinutes > 0) {
      this.cooldownUntilMsByKey[cooldownKey] =
        now.getTime() + this.config.cooldownMinutes * 60_000;
    }
  }

  recordTradeClosed(trade: TrackedBotTrade, now: Date = new Date()): void {
    this.maybeRolloverDay(now);
    const netPnl = trade.netPnlInr ?? 0;
    this.todayRealizedBotPnlInr = round2(this.todayRealizedBotPnlInr + netPnl);

    const cooldownKey = `${trade.underlyingId}:${trade.direction}`;
    if (trade.status === 'SUCCESS') {
      // Spec §7.2: Immediately clear cooldown on SUCCESS to allow multi-entry trend capture
      delete this.cooldownUntilMsByKey[cooldownKey];
      this.consecutiveLosses = 0;
      this.isConsecutiveLossHalted = false;
    } else if (trade.status === 'CLOSED_PROFIT') {
      this.consecutiveLosses = 0;
      this.isConsecutiveLossHalted = false;
    } else if (trade.status === 'FAILED_SL' || netPnl < 0) {
      if (this.config.cooldownMinutes > 0) {
        this.cooldownUntilMsByKey[cooldownKey] =
          now.getTime() + this.config.cooldownMinutes * 60_000;
      }
      this.consecutiveLosses += 1;
      if (this.consecutiveLosses >= this.config.maxConsecutiveLosses) {
        this.isConsecutiveLossHalted = true;
      }
    }

    if (this.todayRealizedBotPnlInr <= -this.config.maxDailyLossInr) {
      this.isDailyLossHalted = true;
    }
  }

  /**
   * Returns active trades that must be auto-flattened at 15:18 IST (NSE/BSE) or 23:15 IST (MCX),
   * transitioning each matched trade in-place to `CLOSED_FLAT` (`AUTO_FLAT_EOD`).
   */
  sweepAutoFlat(
    activeTrades: readonly TrackedBotTrade[],
    now: Date = new Date(),
    holidays?: ReadonlySet<string>
  ): TrackedBotTrade[] {
    const nseFlat = shouldAutoFlat('NSE_BSE', this.config, now, holidays);
    const mcxFlat = shouldAutoFlat('MCX', this.config, now, holidays);

    const toFlatten = activeTrades.filter((t) => {
      if (
        t.status !== 'TRIGGERED' &&
        t.status !== 'TRACKING' &&
        t.status !== 'TRAIL_BE_LOCKED' &&
        t.status !== 'TRAIL_PROFIT_LOCKED'
      ) {
        return false;
      }
      const isMcx = t.assetClass === 'MCX_COMMODITY' || t.exchangeSegment === 'MCX_FO';
      return isMcx ? mcxFlat : nseFlat;
    });

    const resolvedIso = now.toISOString();
    for (const trade of toFlatten) {
      trade.status = 'CLOSED_FLAT';
      trade.exitReason = 'AUTO_FLAT_EOD';
      trade.resolvedAt = resolvedIso;
      if (trade.exitPremium === undefined) {
        trade.exitPremium = trade.currentPremium;
      }
    }
    return toFlatten;
  }

  getState(activeTrades: readonly TrackedBotTrade[] = []): RiskBudgetState {
    const activeCountBySymbol: Record<string, number> = {};
    const activeCountBySector: Record<string, number> = {};
    let activeCountGlobal = 0;

    for (const t of activeTrades) {
      if (
        t.status === 'TRIGGERED' ||
        t.status === 'TRACKING' ||
        t.status === 'TRAIL_BE_LOCKED' ||
        t.status === 'TRAIL_PROFIT_LOCKED'
      ) {
        activeCountGlobal += 1;
        activeCountBySymbol[t.underlyingId] = (activeCountBySymbol[t.underlyingId] ?? 0) + 1;
        activeCountBySector[t.sectorCluster] = (activeCountBySector[t.sectorCluster] ?? 0) + 1;
      }
    }

    return {
      istDate: this.istDate,
      config: this.getConfig(),
      todayRealizedBotPnlInr: this.todayRealizedBotPnlInr,
      todayTradesCount: this.todayTradesCount,
      todayTradesBySymbol: { ...this.todayTradesBySymbol },
      consecutiveLosses: this.consecutiveLosses,
      isDailyLossHalted: this.isDailyLossHalted,
      isConsecutiveLossHalted: this.isConsecutiveLossHalted,
      dailyLossBufferRemainingInr: round2(
        Math.max(0, this.config.maxDailyLossInr + this.todayRealizedBotPnlInr)
      ),
      tradesRemainingGlobal: Math.max(
        0,
        this.config.maxTradesPerDayGlobal - this.todayTradesCount
      ),
      activeCountGlobal,
      activeCountBySymbol,
      activeCountBySector,
    };
  }

  exportDailyState(): DailyRiskState {
    return {
      istDate: this.istDate,
      todayRealizedBotPnlInr: this.todayRealizedBotPnlInr,
      todayTradesCount: this.todayTradesCount,
      todayTradesBySymbol: { ...this.todayTradesBySymbol },
      consecutiveLosses: this.consecutiveLosses,
      isDailyLossHalted: this.isDailyLossHalted,
      isConsecutiveLossHalted: this.isConsecutiveLossHalted,
      cooldownUntilMsByKey: { ...this.cooldownUntilMsByKey },
      updatedAt: new Date().toISOString(),
    };
  }

  restoreState(
    state: Partial<DailyRiskState> & { readonly dailyRealizedPnlInr?: number }
  ): void {
    const prevIstDate = this.istDate;
    this.preserveRestoredStateOnce =
      !state.istDate || (!this.hasExplicitDate && state.istDate === prevIstDate);
    if (state.istDate) {
      this.istDate = state.istDate;
    }
    const aliasPnl = state.dailyRealizedPnlInr;
    this.todayRealizedBotPnlInr =
      typeof aliasPnl === 'number' && Number.isFinite(aliasPnl)
        ? aliasPnl
        : typeof state.todayRealizedBotPnlInr === 'number' &&
            Number.isFinite(state.todayRealizedBotPnlInr)
          ? state.todayRealizedBotPnlInr
          : 0;
    this.todayTradesCount = state.todayTradesCount ?? 0;
    this.todayTradesBySymbol = { ...(state.todayTradesBySymbol ?? {}) };
    this.consecutiveLosses = state.consecutiveLosses ?? 0;
    this.isDailyLossHalted =
      this.todayRealizedBotPnlInr <= -this.config.maxDailyLossInr ||
      (aliasPnl === undefined && Boolean(state.isDailyLossHalted));
    this.isConsecutiveLossHalted =
      this.consecutiveLosses >= this.config.maxConsecutiveLosses ||
      Boolean(state.isConsecutiveLossHalted);
    this.cooldownUntilMsByKey = { ...(state.cooldownUntilMsByKey ?? {}) };
  }
}
