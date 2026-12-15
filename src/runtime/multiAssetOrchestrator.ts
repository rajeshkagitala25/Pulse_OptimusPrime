import { EodSelfTrainer } from '../core/eodSelfTrainer.ts';
import { evaluateFiveGateV2 } from '../core/fiveGateEngine.ts';
import { CORE_INDEX_SPECS, InstrumentMasterService } from '../core/instrumentMaster.ts';
import { MasterArbiter } from '../core/masterArbiter.ts';
import { calculateBlackScholes, calculateIndianFnOCharges, round2 } from '../core/quant.ts';
import { DEFAULT_RISK_BUDGET_CONFIG, RiskBudgetGate } from '../core/riskBudgetGate.ts';
import {
  getIstDateString,
  getSessionStatus,
  isWithinEntryWindow,
  remainingFiveMinuteBarsUntilFlat,
} from '../core/sessionClock.ts';
import { TOP_10_NSE_STOCK_SPECS } from '../core/stockUniverse.ts';
import { TimeMachineEngine } from '../core/timeMachineEngine.ts';
import type { HeavyweightQuote, OHLCBar, OptionSide } from '../core/types.ts';
import type {
  ArmedProposal,
  AutonomousSchedulerStatus,
  BlockedNearMiss,
  BrokerConnectionStatus,
  BrokerTokenSource,
  EodCalibrationSnapshot,
  EodWorkbookResult,
  HumanOrderTicket,
  ILiveTokenFeedAdapter,
  IMarketFeedAdapter,
  IStateRepository,
  LiveCockpitState,
  MultiAssetSpec,
  OptionQuoteLive,
  PinnedExpiry,
  RiskBudgetConfig,
  SchedulerMilestoneId,
  TrackedBotTrade,
  ValidatedCandidate,
  WsServerEvent,
} from '../core/v2Types.ts';
import { InstitutionalFlowService } from '../feeds/institutionalFlow.ts';
import { SimulatedFeedAdapter, sanitizeErrorMessage } from '../feeds/marketFeedAdapter.ts';
import { NewsEventGuard } from '../feeds/newsEventGuard.ts';
import { INDIA_VIX_INSTRUMENT_KEY } from '../feeds/upstoxInstrumentMaster.ts';
import { WsTickHub } from '../feeds/wsTickHub.ts';
import type { BarCloseEvent } from '../feeds/wsTickHub.ts';
import {
  AutonomousScheduler,
  type TriggerMilestoneOptions,
  type TriggerMilestoneResult,
} from './autonomousScheduler.ts';
import { PaperOrderLedger } from './paperOrderLedger.ts';
import { InMemoryStateRepository } from './stateRepository.ts';
import { TelegramReporter } from './telegramReporter.ts';

export interface MultiAssetOrchestratorOptions {
  readonly adapter?: IMarketFeedAdapter;
  readonly repository?: IStateRepository;
  readonly riskConfig?: Partial<RiskBudgetConfig>;
  readonly includeTop10Stocks?: boolean;
  readonly extraAssets?: readonly MultiAssetSpec[];
  readonly reporter?: TelegramReporter;
  readonly newsGuard?: NewsEventGuard;
  readonly institutionalFlow?: InstitutionalFlowService;
  readonly schedulerEnabled?: boolean;
  readonly schedulerTickIntervalMs?: number;
  readonly holidays?: ReadonlySet<string> | Iterable<string>;
  readonly persistenceBackend?: string;
  readonly nowFn?: () => Date;
}

function isLiveTokenAdapter(adapter: IMarketFeedAdapter): adapter is ILiveTokenFeedAdapter {
  return (
    typeof (adapter as Partial<ILiveTokenFeedAdapter>).setAccessToken === 'function' &&
    typeof (adapter as Partial<ILiveTokenFeedAdapter>).clearAccessToken === 'function' &&
    typeof (adapter as Partial<ILiveTokenFeedAdapter>).getBrokerStatus === 'function'
  );
}

function buildSimulatedScenarioBars(
  baseSpot: number,
  direction: 'LONG' | 'SHORT',
  barsCount = 180
): OHLCBar[] {
  const stepMs = 300_000;
  const now = Date.now();
  const unit = baseSpot * 0.0014;
  const sign = direction === 'LONG' ? 1 : -1;
  const bars: OHLCBar[] = [];
  let price = baseSpot;

  for (let i = 0; i < barsCount; i++) {
    const ts = now - (barsCount - i) * stepMs;
    const cycle = i % 5;
    const stepMove = (cycle === 2 || cycle === 4 ? -0.45 : 0.62) * unit * sign;
    const open = round2(price);
    const close = round2(Math.max(5, open + stepMove));
    const wick = Math.max(0.5, unit * 0.35);
    const high = round2(Math.max(open, close) + wick);
    const low = round2(Math.max(1, Math.min(open, close) - wick));
    const volume = i === barsCount - 1 ? 360_000 : 150_000;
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

function buildScenarioOptionChain(
  master: InstrumentMasterService,
  spec: MultiAssetSpec,
  spot: number,
  pinned: PinnedExpiry,
  direction: 'LONG' | 'SHORT',
  vix = 14.2
): OptionQuoteLive[] {
  const atm = Math.round(spot / spec.strikeStep) * spec.strikeStep;
  const radius = spec.atmSubscriptionRadiusSteps ?? 5;
  const quotes: OptionQuoteLive[] = [];

  for (let i = -radius; i <= radius; i++) {
    const strike = atm + i * spec.strikeStep;
    if (strike <= 0) continue;
    for (const opt of ['CE', 'PE'] as const) {
      const bs = calculateBlackScholes(spot, strike, 4, vix, opt as OptionSide);
      const halfSpread = round2(bs.premium * 0.0018);
      const baseOi = spec.defaultLotSize * 50_000;
      const isBull = direction === 'LONG';
      const oiMult =
        opt === 'CE'
          ? isBull
            ? i === radius
              ? 3.2
              : 0.65
            : i === 2
              ? 2.8
              : 1.2
          : isBull
            ? i === -2
              ? 2.8
              : 1.2
            : i === -radius
              ? 3.2
              : 0.65;
      quotes.push({
        instrumentKey: master.buildOptionInstrumentKey(spec, pinned.expiryIso, strike, opt),
        strike,
        optionType: opt,
        expiryIso: pinned.expiryIso,
        lotSize: pinned.lotSize || spec.defaultLotSize,
        exchangeSegment: spec.optionSegment,
        ltp: bs.premium,
        bid: round2(Math.max(0.05, bs.premium - halfSpread)),
        ask: round2(bs.premium + halfSpread),
        oi: Math.round(baseOi * oiMult),
        changeOi:
          opt === 'CE'
            ? isBull
              ? -140_000
              : 240_000
            : isBull
              ? 260_000
              : -150_000,
        iv: bs.iv,
        delta: bs.delta,
        gamma: bs.gamma,
        theta: bs.theta,
        vega: bs.vega,
        volume: 280_000,
      });
    }
  }
  return quotes;
}

/**
 * End-to-End 10-Stage Multi-Asset Autonomous Trading & Real-Time Tracking Orchestrator (Spec §2.1).
 */
export class MultiAssetOrchestrator {
  readonly master: InstrumentMasterService;
  readonly adapter: IMarketFeedAdapter;
  readonly tickHub: WsTickHub;
  readonly timeMachine: TimeMachineEngine;
  readonly arbiter: MasterArbiter;
  readonly riskGate: RiskBudgetGate;
  readonly newsGuard: NewsEventGuard;
  readonly ledger: PaperOrderLedger;
  readonly repository: IStateRepository;
  readonly eodTrainer: EodSelfTrainer;
  readonly reporter: TelegramReporter;
  readonly institutionalFlow: InstitutionalFlowService;
  readonly scheduler: AutonomousScheduler;

  private readonly armedByUnderlying = new Map<string, ArmedProposal>();
  private readonly spotsByUnderlying: Record<string, { spot: number; changePct: number; vix: number }> = {};
  private readonly wsListeners = new Set<(event: WsServerEvent) => void>();
  private readonly schedulerEnabled: boolean;
  private readonly persistenceBackend: string;
  private readonly holidays?: ReadonlySet<string>;
  private readonly nowFn: () => Date;
  private readonly lastSubscribedAtmByUnderlying = new Map<string, number>();
  private readonly evaluatingUnderlyings = new Set<string>();
  private readonly pendingTransitions = new Set<Promise<void>>();
  private readonly prevCloseByUnderlying = new Map<string, number>();
  private readonly liveSpotReceivedByUnderlying = new Set<string>();
  private readonly priorNearAtmPcrByUnderlying = new Map<string, number>();
  private priorPcrIstDate: string | null = null;
  private currentIndiaVix = 14.2;
  private resubscribeInFlight = false;
  private resubscribePending = false;
  private latestCalibration: EodCalibrationSnapshot | null = null;
  private pinnedExpiries: Record<string, PinnedExpiry> = {};
  private started = false;
  private hydratedFromRepo = false;
  private hydrationPromise: Promise<TrackedBotTrade[]> | null = null;
  private unsubTransition: (() => void) | null = null;
  private unsubTick: (() => void) | null = null;
  private unsubBarClose: (() => void) | null = null;
  private unsubBrokerStatus: (() => void) | null = null;

  constructor(options?: MultiAssetOrchestratorOptions) {
    const initialAssets: MultiAssetSpec[] = [
      ...CORE_INDEX_SPECS,
      ...(options?.includeTop10Stocks !== false ? TOP_10_NSE_STOCK_SPECS : []),
      ...(options?.extraAssets ?? []),
    ];

    this.master = new InstrumentMasterService(initialAssets);
    this.adapter = options?.adapter ?? new SimulatedFeedAdapter(initialAssets);
    this.tickHub = new WsTickHub(this.adapter);
    this.timeMachine = new TimeMachineEngine({ poolSize: 2 });
    this.arbiter = new MasterArbiter();
    this.riskGate = new RiskBudgetGate({
      ...DEFAULT_RISK_BUDGET_CONFIG,
      ...(options?.riskConfig ?? {}),
    });
    this.newsGuard = options?.newsGuard ?? new NewsEventGuard();
    this.ledger = new PaperOrderLedger();
    this.repository = options?.repository ?? new InMemoryStateRepository();
    this.eodTrainer = new EodSelfTrainer();
    this.reporter = options?.reporter ?? new TelegramReporter();
    this.institutionalFlow = options?.institutionalFlow ?? new InstitutionalFlowService();
    this.schedulerEnabled = options?.schedulerEnabled ?? false;
    this.persistenceBackend = options?.persistenceBackend ?? this.repository.id;
    this.holidays = options?.holidays
      ? options.holidays instanceof Set
        ? options.holidays
        : new Set(options.holidays)
      : undefined;
    this.nowFn = options?.nowFn ?? (() => new Date());

    for (const a of initialAssets) {
      this.spotsByUnderlying[a.id] = { spot: a.fallbackSpot, changePct: 0, vix: this.currentIndiaVix };
    }

    this.scheduler = new AutonomousScheduler({
      enabled: this.schedulerEnabled,
      tickIntervalMs: options?.schedulerTickIntervalMs,
      nowProvider: this.nowFn,
      holidays: this.holidays,
      getRiskConfig: () => this.riskGate.getConfig(),
      onStatusChange: (status) => {
        this.emitWs({
          type: 'SCHEDULER_UPDATE',
          timestampMs: Date.now(),
          payload: status,
        });
      },
      handlers: {
        MASTER_LOAD_0845: async (now) => {
          const contracts = await this.master.loadDailyMaster(this.adapter, now);
          await this.syncDynamicSubscriptions(getIstDateString(now));
          return `Loaded ${contracts.length} contracts`;
        },
        EXPIRY_PIN_0900: async (now) => {
          const istDate = getIstDateString(now);
          this.pinnedExpiries = this.master.pinDailyExpiries(istDate, now, this.holidays);
          await this.repository.savePinnedExpiries(istDate, this.pinnedExpiries);
          await this.syncDynamicSubscriptions(istDate);
          return `Pinned ${Object.keys(this.pinnedExpiries).length} expiries`;
        },
        PRE_MARKET_0908: async (now) => {
          const istDate = getIstDateString(now);
          try {
            await this.institutionalFlow.loadDailyContext(now);
          } catch {
            // Non-fatal: InstitutionalFlowService falls back to NEUTRAL when offline
          }
          const broker = this.getBrokerStatus();
          const cfg = this.riskGate.getConfig();
          const expirySummary = Object.values(this.pinnedExpiries)
            .slice(0, 5)
            .map((e) => `${e.underlyingId}:${e.expiryIso}`)
            .join(', ');
          await this.safeNotify(
            'PRE_MARKET_0908',
            `Pre-Market Ready (${istDate})`,
            `Feed: ${broker.feedMode} | Assets: ${this.master.listAssets().length} | Capital: Rs ${cfg.capitalInr} | Daily Loss Cap: Rs ${cfg.maxDailyLossInr} | Expiries: ${expirySummary || 'pending'}`,
            istDate
          );
          return `Pre-market summary sent (${broker.feedMode})`;
        },
        MARKET_OPEN_0915: async (now) => {
          const istDate = getIstDateString(now);
          if (!this.tickHub.isRunning()) {
            await this.tickHub.start();
          }
          await this.syncDynamicSubscriptions(istDate);
          const warmed = await this.warmUpLiveMarketData(now);
          return `Market open active (warmed ${warmed} assets, VIX ${this.currentIndiaVix})`;
        },
        ORB_ENTRY_OPEN_0930: async (now) => {
          const istDate = getIstDateString(now);
          const cfg = this.riskGate.getConfig();
          await this.safeNotify(
            'ORB_0930',
            `ORB Entry Window Open (${istDate})`,
            `Window ${cfg.entryStartIst}-${cfg.entryEndIst} IST active. Mode: ${cfg.paperMode ? 'PAPER' : 'LIVE HITL'} | Feed: ${this.getBrokerStatus().feedMode}`,
            istDate
          );
          return 'ORB entry window open';
        },
        INTRADAY_SCAN_5M: async (now) => {
          const istDate = getIstDateString(now);
          let scanned = 0;
          for (const asset of this.master.listAssets()) {
            const key = this.master.getUnderlyingInstrumentKey(asset, istDate);
            const bars = this.tickHub.getBars(key, '5m');
            if (bars.length >= 20) {
              await this.evaluateLiveUnderlying(asset, key, bars, now, false);
              scanned += 1;
            }
          }
          return `Scanned ${scanned} assets`;
        },
        AUTO_FLAT_WARNING_1510: async (now) => {
          const istDate = getIstDateString(now);
          const openNse = this.getEligibleAutoFlatTrades('NSE_BSE', istDate);
          await this.safeNotify(
            'AUTO_FLAT_WARNING_1510',
            `Auto-Flat Warning (${istDate} 15:10 IST)`,
            `${openNse.length} open NSE/BSE position(s) will be auto-squared off at ${this.riskGate.getConfig().autoFlatIst} IST.`,
            istDate,
            'WARNING'
          );
          return `Warned on ${openNse.length} open NSE/BSE trades`;
        },
        AUTO_FLAT_1518: async (now) => {
          const count = await this.executeAutoFlat('NSE_BSE', now);
          const cockpit = await this.getCockpitState(now);
          this.emitWs({ type: 'SNAPSHOT', payload: cockpit, timestampMs: now.getTime() });
          return `Flattened ${count} NSE/BSE trade(s)`;
        },
        EOD_SELF_TRAIN_1531: async (now) => {
          const istDate = getIstDateString(now);
          const cal = await this.runEodCalibration(now);
          const wb = await this.generateEodWorkbook(now);
          const kpis = await this.repository.computeLiveReliabilityKpis(istDate);
          await this.safeNotify(
            'EOD_SUMMARY_1531',
            `EOD Digest & Self-Train (${istDate})`,
            `Resolved: ${kpis.todayResolvedTotal} | Reliability: ${kpis.todayReliabilityPct}% | Net P&L: Rs ${kpis.todayNetPaperPnlInr} | Rec MinScore: ${cal.recommendedMinDecisionScore}`,
            istDate
          );
          try {
            await this.reporter.sendWorkbook(wb, `PulseOptimus EOD Report (${istDate})`);
          } catch {
            // TelegramReporter is offline-safe; guard against unexpected transport throws
          }
          return `Calibrated (score=${cal.recommendedMinDecisionScore}) & archived ${wb.fileName}`;
        },
        MCX_AUTO_FLAT_2315: async (now) => {
          const count = await this.executeAutoFlat('MCX', now);
          const cockpit = await this.getCockpitState(now);
          this.emitWs({ type: 'SNAPSHOT', payload: cockpit, timestampMs: now.getTime() });
          return `Flattened ${count} MCX trade(s)`;
        },
      },
    });

    this.attachBrokerStatusListener();
  }

  private attachBrokerStatusListener(): void {
    if (this.unsubBrokerStatus) return;
    if (isLiveTokenAdapter(this.adapter) && this.adapter.onStatusChange) {
      this.unsubBrokerStatus = this.adapter.onStatusChange((status) => {
        this.emitWs({
          type: 'BROKER_STATUS_UPDATE',
          timestampMs: Date.now(),
          payload: status,
        });
      });
    }
  }

  private async flushPendingTransitions(): Promise<void> {
    while (this.pendingTransitions.size > 0) {
      await Promise.allSettled(Array.from(this.pendingTransitions));
    }
  }

  onEvent(listener: (event: WsServerEvent) => void): () => void {
    this.wsListeners.add(listener);
    return () => this.wsListeners.delete(listener);
  }

  private emitWs(event: WsServerEvent): void {
    for (const listener of this.wsListeners) {
      listener(event);
    }
  }

  private async safeNotify(
    eventType:
      | 'PRE_MARKET_0908'
      | 'ORB_0930'
      | 'SIGNAL_TRIGGERED'
      | 'TRAIL_LOCKED'
      | 'TRADE_RESOLVED'
      | 'AUTO_FLAT_WARNING_1510'
      | 'EOD_SUMMARY_1531'
      | 'RISK_HALT',
    title: string,
    body: string,
    istDate: string,
    severity: 'INFO' | 'SUCCESS' | 'WARNING' | 'CRITICAL' = 'INFO',
    symbol?: string
  ): Promise<void> {
    try {
      await this.reporter.send(
        this.reporter.formatEventMessage(eventType, title, body, {
          istDate,
          severity,
          symbol,
        })
      );
    } catch {
      // Never allow notification errors to disrupt live tick or scheduler execution
    }
  }

  updateRiskConfig(patch: Partial<RiskBudgetConfig>): RiskBudgetConfig {
    const updated = this.riskGate.updateConfig(patch);
    const riskState = this.riskGate.getState(this.tickHub.getActiveTrackedTrades());
    this.emitWs({
      type: 'RISK_UPDATE',
      timestampMs: Date.now(),
      payload: {
        riskConfig: updated,
        dailyLossBufferRemainingInr: riskState.dailyLossBufferRemainingInr,
        todayTradesTaken: riskState.todayTradesCount,
        dailyRealizedPnlInr: riskState.todayRealizedBotPnlInr,
        consecutiveLosses: riskState.consecutiveLosses,
        isDailyLossHalted: riskState.isDailyLossHalted,
      },
    });
    return updated;
  }

  async hydrateFromRepository(now: Date = new Date()): Promise<TrackedBotTrade[]> {
    if (this.hydratedFromRepo) {
      return this.tickHub.getActiveTrackedTrades();
    }
    if (!this.hydrationPromise) {
      this.hydrationPromise = (async () => {
        const istDate = getIstDateString(now);

        const savedExpiries = await this.repository.getPinnedExpiries(istDate);
        if (savedExpiries) {
          this.master.restorePinnedExpiries(istDate, savedExpiries);
          this.pinnedExpiries = savedExpiries;
        }

        const savedRisk = await this.repository.getDailyRiskState(istDate);
        if (savedRisk) {
          this.riskGate.restoreState(savedRisk);
        }

        this.latestCalibration = await this.repository.loadLatestCalibration();

        const activeTrades = await this.repository.getActiveLiveTrades();
        for (const t of activeTrades) {
          this.tickHub.registerTrackedTrade(t);
        }
        this.hydratedFromRepo = true;
        return activeTrades;
      })().catch((err) => {
        this.hydrationPromise = null;
        throw err;
      });
    }
    return this.hydrationPromise;
  }

  private async syncDynamicSubscriptions(istDate: string): Promise<void> {
    const spotMap = Object.fromEntries(
      Object.entries(this.spotsByUnderlying).map(([k, v]) => [k, v.spot])
    );
    const activeTrades = this.tickHub.getActiveTrackedTrades();
    const subKeys = this.master.computeSubscriptionKeys(spotMap, istDate, activeTrades);
    if (
      !subKeys.includes(INDIA_VIX_INSTRUMENT_KEY) &&
      subKeys.length < this.adapter.maxKeysPerSocket
    ) {
      subKeys.push(INDIA_VIX_INSTRUMENT_KEY);
    }

    for (const asset of this.master.listAssets()) {
      const spot = this.spotsByUnderlying[asset.id]?.spot ?? asset.fallbackSpot;
      const atm = Math.round(spot / asset.strikeStep) * asset.strikeStep;
      this.lastSubscribedAtmByUnderlying.set(asset.id, atm);
    }

    await this.tickHub.syncSubscriptions(subKeys);
  }

  private async requestResubscribe(istDate: string): Promise<void> {
    if (this.resubscribeInFlight) {
      this.resubscribePending = true;
      return;
    }
    this.resubscribeInFlight = true;
    try {
      await this.syncDynamicSubscriptions(istDate);
    } catch {
      // Non-fatal: keep existing subscriptions active on transient adapter error
    } finally {
      this.resubscribeInFlight = false;
      if (this.resubscribePending) {
        this.resubscribePending = false;
        void this.requestResubscribe(istDate);
      }
    }
  }

  async start(now: Date = new Date()): Promise<void> {
    if (this.started) return;
    this.started = true;
    const istDate = getIstDateString(now);

    try {
      this.attachBrokerStatusListener();
      await this.tickHub.start();
      await this.master.loadDailyMaster(this.adapter, now);

      // Recover persisted pinned expiries, daily risk state, active trades, and latest calibration
      await this.hydrateFromRepository(now);
      if (Object.keys(this.pinnedExpiries).length === 0) {
        this.pinnedExpiries = this.master.pinDailyExpiries(istDate, now, this.holidays);
        await this.repository.savePinnedExpiries(istDate, this.pinnedExpiries);
      }

      await this.syncDynamicSubscriptions(istDate);

      this.unsubTransition = this.tickHub.onTradeTransition((ev) => {
        const tradeIstDate = ev.trade.istDate || getIstDateString();
        let wasHalted = false;
        let isNowHalted = false;

        // Update synchronous in-memory risk gate accounting immediately BEFORE any async persistence await
        if (ev.eventType === 'RESOLVED') {
          wasHalted = this.riskGate.getState(this.tickHub.getActiveTrackedTrades()).isDailyLossHalted;
          this.riskGate.recordTradeClosed(ev.trade);
          isNowHalted = this.riskGate.getState(this.tickHub.getActiveTrackedTrades()).isDailyLossHalted;
        }

        const task = (async () => {
          try {
            try {
              await this.repository.saveLiveTrade(ev.trade);
            } catch {
              // Isolate transient persistence failure so live tick tracking & notifications continue
            }

            if (ev.eventType === 'RESOLVED') {
              try {
                await this.repository.archiveResolvedTrade(ev.trade, ev.trade.mode);
              } catch {
                // Isolate transient persistence failure
              }
              try {
                await this.repository.saveDailyRiskState(tradeIstDate, this.riskGate.exportDailyState());
              } catch {
                // Isolate transient persistence failure
              }
              try {
                const kpis = await this.repository.computeLiveReliabilityKpis(tradeIstDate);
                this.emitWs({ type: 'KPI_UPDATE', timestampMs: Date.now(), payload: kpis });
              } catch {
                // Isolate transient persistence failure
              }
              this.emitWs({
                type: 'PROPOSAL_EVENT',
                kind: 'RESOLVED',
                payload: ev.trade,
                timestampMs: Date.now(),
              });
              await this.safeNotify(
                'TRADE_RESOLVED',
                `${ev.trade.symbol} ${ev.trade.strike}${ev.trade.optionType} ${ev.trade.status}`,
                `Exit: ${ev.trade.exitReason ?? ev.trade.status} @ Rs ${ev.trade.exitPremium ?? ev.trade.currentPremium} | Net P&L: Rs ${ev.trade.netPnlInr ?? 0}`,
                tradeIstDate,
                ev.trade.status === 'FAILED_SL' ? 'WARNING' : 'SUCCESS',
                ev.trade.symbol
              );
              if (!wasHalted && isNowHalted) {
                await this.safeNotify(
                  'RISK_HALT',
                  `Daily Loss Halt Activated (${tradeIstDate})`,
                  `Max daily loss cap reached. New entries paused for the remainder of the session.`,
                  tradeIstDate,
                  'CRITICAL'
                );
              }
            } else {
              this.emitWs({
                type: 'TICK_DELTA',
                timestampMs: Date.now(),
                tradeDeltas: [
                  {
                    tradeId: ev.trade.id,
                    instrumentKey: ev.trade.instrumentKey,
                    symbol: ev.trade.symbol,
                    currentPremium: ev.trade.currentPremium,
                    peakPremium: ev.trade.peakPremium,
                    worstPremium: ev.trade.worstPremium,
                    activeStopLoss: ev.trade.activeStopLoss,
                    trailingStage: ev.trade.trailingStage,
                    status: ev.trade.status,
                    unrealizedPnlInr: round2(
                      (ev.trade.currentPremium - ev.trade.entryPremium) * ev.trade.quantity
                    ),
                    lastTickAtMs: ev.trade.lastTickAtMs,
                    lastTickLatencyMs: ev.tickLatencyMs,
                    stateChanged: true,
                  },
                ],
              });
              await this.safeNotify(
                'TRAIL_LOCKED',
                `${ev.trade.symbol} ${ev.trade.strike}${ev.trade.optionType} ${ev.eventType}`,
                `LTP: Rs ${ev.trade.currentPremium} | New Trailing SL: Rs ${ev.trade.activeStopLoss} (${ev.trade.trailingStage})`,
                tradeIstDate,
                'INFO',
                ev.trade.symbol
              );
            }
          } catch {
            // Final safety net: never allow an unhandled rejection on live tick transition
          }
        })();

        this.pendingTransitions.add(task);
        void task.finally(() => {
          this.pendingTransitions.delete(task);
        });
      });

      this.unsubTick = this.tickHub.onTick((tick) => {
        let spotUpdated = false;

        if (tick.instrumentKey === INDIA_VIX_INSTRUMENT_KEY && tick.ltp > 0) {
          this.currentIndiaVix = round2(tick.ltp);
          for (const entry of Object.values(this.spotsByUnderlying)) {
            entry.vix = this.currentIndiaVix;
          }
          spotUpdated = true;
        } else if (tick.ltp > 0) {
          const underlyingId = this.master.findUnderlyingByInstrumentKey(tick.instrumentKey);
          if (underlyingId) {
            const contract = this.master.getContractByInstrumentKey(tick.instrumentKey);
            const isUnderlying =
              !contract || contract.optionType === 'SPOT' || contract.optionType === 'FUT';
            const asset = isUnderlying ? this.master.getAsset(underlyingId) : undefined;
            if (asset) {
              const spot = round2(tick.ltp);
              if (
                typeof tick.prevClose === 'number' &&
                Number.isFinite(tick.prevClose) &&
                tick.prevClose > 0
              ) {
                this.prevCloseByUnderlying.set(underlyingId, round2(tick.prevClose));
              }
              this.liveSpotReceivedByUnderlying.add(underlyingId);
              const changePct = this.computeChangePct(asset, spot);
              this.spotsByUnderlying[underlyingId] = {
                spot,
                changePct,
                vix: this.currentIndiaVix,
              };
              spotUpdated = true;

              const newAtm = Math.round(spot / asset.strikeStep) * asset.strikeStep;
              const prevAtm = this.lastSubscribedAtmByUnderlying.get(underlyingId);
              if (prevAtm !== undefined && Math.abs(newAtm - prevAtm) >= asset.strikeStep) {
                this.lastSubscribedAtmByUnderlying.set(underlyingId, newAtm);
                void this.requestResubscribe(getIstDateString(new Date(tick.timestampMs)));
              }
            }
          }
        }

        const matching = this.tickHub
          .getActiveTrackedTrades()
          .filter((t) => t.instrumentKey === tick.instrumentKey);
        if (matching.length === 0 && !spotUpdated) return;
        this.emitWs({
          type: 'TICK_DELTA',
          timestampMs: tick.timestampMs,
          ...(spotUpdated ? { spots: { ...this.spotsByUnderlying } } : {}),
          tradeDeltas: matching.map((t) => ({
            tradeId: t.id,
            instrumentKey: t.instrumentKey,
            symbol: t.symbol,
            currentPremium: t.currentPremium,
            peakPremium: t.peakPremium,
            worstPremium: t.worstPremium,
            activeStopLoss: t.activeStopLoss,
            trailingStage: t.trailingStage,
            status: t.status,
            unrealizedPnlInr: round2((t.currentPremium - t.entryPremium) * t.quantity),
            lastTickAtMs: t.lastTickAtMs,
            lastTickLatencyMs: t.lastTickLatencyMs ?? 0,
            stateChanged: false,
          })),
        });
      });

      this.unsubBarClose = this.tickHub.onBarClose((ev) => {
        this.handleBarClose(ev).catch(() => {
          // Guarded against unhandled rejections from async bar-close evaluation
        });
      });

      if (this.schedulerEnabled) {
        this.scheduler.start();
      }
    } catch (err) {
      this.started = false;
      throw err;
    }
  }

  async stop(): Promise<void> {
    this.scheduler.stop();
    this.unsubTransition?.();
    this.unsubTick?.();
    this.unsubBarClose?.();
    this.unsubBrokerStatus?.();
    this.unsubTransition = null;
    this.unsubTick = null;
    this.unsubBarClose = null;
    this.unsubBrokerStatus = null;
    await this.flushPendingTransitions();
    if (this.started) {
      this.started = false;
      await this.tickHub.stop();
    }
    await this.timeMachine.close();
  }

  /**
   * Full graceful teardown including durable state repository flush/socket close.
   */
  async close(): Promise<void> {
    await this.stop();
    await this.repository.close?.();
  }

  private getEligibleAutoFlatTrades(
    clockType: 'NSE_BSE' | 'MCX',
    currentIstDate: string
  ): TrackedBotTrade[] {
    return this.tickHub.getActiveTrackedTrades().filter((t) => {
      const isMcx = t.assetClass === 'MCX_COMMODITY' || t.exchangeSegment === 'MCX_FO';
      if (clockType === 'MCX' ? !isMcx : isMcx) return false;
      // Date-scoped guard: never flatten future-dated fixtures (preserves T3.9 crash-recovery)
      return !t.istDate || t.istDate <= currentIstDate;
    });
  }

  async executeAutoFlat(clockType: 'NSE_BSE' | 'MCX', now: Date = this.nowFn()): Promise<number> {
    const currentIstDate = getIstDateString(now);
    const eligible = this.getEligibleAutoFlatTrades(clockType, currentIstDate);
    let flattened = 0;
    for (const trade of eligible) {
      const ev = this.tickHub.forceAutoFlatTrade(trade.id, now.getTime());
      if (ev) {
        flattened += 1;
      }
    }
    await this.flushPendingTransitions();
    return flattened;
  }

  private async handleBarClose(ev: BarCloseEvent): Promise<void> {
    if (ev.interval !== '5m' || !this.started || this.scheduler.isPaused()) return;

    const underlyingId = this.master.findUnderlyingByInstrumentKey(ev.instrumentKey);
    if (!underlyingId) return;

    const contract = this.master.getContractByInstrumentKey(ev.instrumentKey);
    if (contract && contract.optionType !== 'SPOT' && contract.optionType !== 'FUT') {
      return;
    }

    const asset = this.master.getAsset(underlyingId);
    if (!asset) return;

    if (this.evaluatingUnderlyings.has(underlyingId)) return;
    this.evaluatingUnderlyings.add(underlyingId);

    try {
      const now =
        Number.isFinite(ev.bar.timestamp) && ev.bar.timestamp > 0
          ? new Date(ev.bar.timestamp + 300_000)
          : this.nowFn();
      if (!isWithinEntryWindow(asset.sessionClock, now, this.riskGate.getConfig(), this.holidays)) {
        return;
      }
      await this.evaluateLiveUnderlying(asset, ev.instrumentKey, ev.allBars, now, true);
    } catch {
      // Isolate transient persistence/worker errors so live bar-close never causes UnhandledPromiseRejection
    } finally {
      this.evaluatingUnderlyings.delete(underlyingId);
    }
  }

  private computeChangePct(asset: MultiAssetSpec, spot: number): number {
    const refClose = this.prevCloseByUnderlying.get(asset.id) ?? asset.fallbackSpot;
    return refClose > 0 ? round2(((spot - refClose) / refClose) * 100) : 0;
  }

  private extractPriorSessionClose(bars: OHLCBar[], currentIstDate: string): number | null {
    for (let i = bars.length - 1; i >= 0; i--) {
      const bar = bars[i];
      if (!Number.isFinite(bar.timestamp) || !Number.isFinite(bar.close) || bar.close <= 0) {
        continue;
      }
      if (getIstDateString(new Date(bar.timestamp)) < currentIstDate) {
        return round2(bar.close);
      }
    }
    return null;
  }

  private buildLiveHeavyweights(asset: MultiAssetSpec): HeavyweightQuote[] {
    if (!asset.heavyweights || asset.heavyweights.length === 0) {
      return [];
    }
    const quotes: HeavyweightQuote[] = [];
    for (const hw of asset.heavyweights) {
      if (!this.liveSpotReceivedByUnderlying.has(hw.symbol)) {
        continue;
      }
      const snap = this.spotsByUnderlying[hw.symbol];
      if (!snap || !Number.isFinite(snap.spot) || snap.spot <= 0) {
        continue;
      }
      const status: HeavyweightQuote['status'] =
        snap.changePct > 0.15 ? 'UP' : snap.changePct < -0.15 ? 'DOWN' : 'FLAT';
      quotes.push({
        symbol: hw.symbol,
        name: hw.name,
        weightPct: hw.weightPct,
        price: snap.spot,
        changePct: snap.changePct,
        status,
      });
    }
    return quotes;
  }

  private getBenchmarkBars5m(asset: MultiAssetSpec, istDate: string): OHLCBar[] | undefined {
    if (asset.assetClass !== 'NSE_STOCK') {
      return undefined;
    }
    const nifty = this.master.getAsset('NIFTY50');
    if (!nifty) {
      return undefined;
    }
    const niftyKey = this.master.getUnderlyingInstrumentKey(nifty, istDate);
    const bars = this.tickHub.getBars(niftyKey, '5m');
    return bars.length >= 20 ? bars : undefined;
  }

  async warmUpLiveMarketData(now: Date = this.nowFn()): Promise<number> {
    const istDate = getIstDateString(now);

    // 1. Refresh daily institutional flow (best-effort, offline-safe)
    try {
      await this.institutionalFlow.loadDailyContext(now);
    } catch {
      // Non-fatal
    }

    // 2. Seed live India VIX from historical/intraday candles when live feed is active
    if (this.getBrokerStatus().feedMode !== 'SIMULATED') {
      try {
        const vixBars = await this.adapter.fetchHistoricalBars(INDIA_VIX_INSTRUMENT_KEY, '5m', 2);
        const latestVix = vixBars[vixBars.length - 1]?.close;
        if (typeof latestVix === 'number' && Number.isFinite(latestVix) && latestVix > 0) {
          this.currentIndiaVix = round2(latestVix);
          for (const entry of Object.values(this.spotsByUnderlying)) {
            entry.vix = this.currentIndiaVix;
          }
        }
      } catch {
        // Non-fatal: live WS ticks will update currentIndiaVix once market opens
      }
    }

    // 3. Warm 5m bars & previous-session closes for ALL enabled assets (indices + Top-10 stocks)
    let warmed = 0;
    for (const asset of this.master.listAssets()) {
      const key = this.master.getUnderlyingInstrumentKey(asset, istDate);
      if (this.tickHub.getBars(key, '5m').length < 20) {
        try {
          const bars = await this.adapter.fetchHistoricalBars(key, '5m', 2);
          if (bars.length > 0) {
            this.tickHub.seedBars(key, '5m', bars);
            warmed += 1;
            const priorClose = this.extractPriorSessionClose(bars, istDate);
            if (priorClose !== null && !this.prevCloseByUnderlying.has(asset.id)) {
              this.prevCloseByUnderlying.set(asset.id, priorClose);
            }
            const latestClose = bars[bars.length - 1]?.close;
            if (typeof latestClose === 'number' && Number.isFinite(latestClose) && latestClose > 0) {
              const spot = round2(latestClose);
              this.liveSpotReceivedByUnderlying.add(asset.id);
              this.spotsByUnderlying[asset.id] = {
                spot,
                changePct: this.computeChangePct(asset, spot),
                vix: this.currentIndiaVix,
              };
            }
          }
        } catch {
          // Non-fatal warm-up miss; live ticks will still build 5m bars
        }
      }
    }
    return warmed;
  }

  private async evaluateLiveUnderlying(
    asset: MultiAssetSpec,
    underlyingKey: string,
    initialBars: OHLCBar[],
    now: Date,
    recordScan: boolean
  ): Promise<void> {
    const istDate = getIstDateString(now);
    if (this.priorPcrIstDate !== istDate) {
      this.priorNearAtmPcrByUnderlying.clear();
      this.priorPcrIstDate = istDate;
    }

    let bars5m = initialBars;
    if (bars5m.length < 20) {
      try {
        const fetched = await this.adapter.fetchHistoricalBars(underlyingKey, '5m', 3);
        if (fetched.length > bars5m.length) {
          this.tickHub.seedBars(underlyingKey, '5m', fetched);
          bars5m = fetched;
        }
      } catch {
        // Proceed with whatever bars are available
      }
    }
    if (bars5m.length < 20) return;

    const priorCloseFromBars = this.extractPriorSessionClose(bars5m, istDate);
    if (priorCloseFromBars !== null && !this.prevCloseByUnderlying.has(asset.id)) {
      this.prevCloseByUnderlying.set(asset.id, priorCloseFromBars);
    }

    let pinned = this.master.getPinnedExpiry(asset.id, istDate);
    if (!pinned) {
      this.pinnedExpiries = this.master.pinDailyExpiries(istDate, now, this.holidays);
      pinned = this.pinnedExpiries[asset.id];
      if (!pinned) return;
      await this.repository.savePinnedExpiries(istDate, this.pinnedExpiries);
    }

    const spot = round2(bars5m[bars5m.length - 1].close);
    this.liveSpotReceivedByUnderlying.add(asset.id);
    this.spotsByUnderlying[asset.id] = {
      spot,
      changePct: this.computeChangePct(asset, spot),
      vix: this.currentIndiaVix,
    };

    let optionChain: OptionQuoteLive[] = [];
    if (this.adapter.fetchOptionChain) {
      try {
        optionChain = await this.adapter.fetchOptionChain(asset.id, pinned.expiryIso);
      } catch {
        optionChain = [];
      }
    }
    if (optionChain.length > 0) {
      optionChain = optionChain.map((q) => {
        const liveTick = this.tickHub.getLatestTick(q.instrumentKey);
        if (!liveTick || liveTick.ltp <= 0) return q;
        return {
          ...q,
          ltp: liveTick.ltp,
          bid: liveTick.bid ?? q.bid,
          ask: liveTick.ask ?? q.ask,
          oi: liveTick.oi > 0 ? liveTick.oi : q.oi,
          changeOi: liveTick.changeOi ?? q.changeOi,
          iv: liveTick.iv ?? q.iv,
          delta: liveTick.delta ?? q.delta,
          gamma: liveTick.gamma ?? q.gamma,
          theta: liveTick.theta ?? q.theta,
          vega: liveTick.vega ?? q.vega,
        };
      });
    } else {
      const feedMode = this.getBrokerStatus().feedMode;
      const allowSyntheticFallback =
        feedMode === 'SIMULATED' ||
        (asset.assetClass === 'MCX_COMMODITY' && !this.adapter.supportsMcxOptionChain);
      if (!allowSyntheticFallback) {
        return;
      }
      const lastIdx = bars5m.length - 1;
      const refIdx = Math.max(0, lastIdx - 5);
      const fallbackDir: 'LONG' | 'SHORT' =
        bars5m[lastIdx].close >= bars5m[refIdx].close ? 'LONG' : 'SHORT';
      optionChain = buildScenarioOptionChain(
        this.master,
        asset,
        spot,
        pinned,
        fallbackDir,
        this.currentIndiaVix
      );
    }

    const calibratedParams = this.latestCalibration
      ? {
          minDecisionScore: this.latestCalibration.recommendedMinDecisionScore,
          climaxAtrMult: this.latestCalibration.recommendedClimaxAtrMult,
          trailBeFraction: this.latestCalibration.recommendedTrailBeFraction,
        }
      : undefined;

    const liveHeavyweights = this.buildLiveHeavyweights(asset);
    const benchmarkBars5m = this.getBenchmarkBars5m(asset, istDate);
    const priorNearAtmPcr = this.priorNearAtmPcrByUnderlying.get(asset.id);
    const institutionalFlow = this.institutionalFlow.getLatest();

    const evalRes = evaluateFiveGateV2({
      asset,
      pinnedExpiry: pinned,
      bars5m,
      optionChain,
      spotPrice: spot,
      indiaVix: this.currentIndiaVix,
      timestampMs: now.getTime(),
      ...(liveHeavyweights.length > 0 ? { heavyweights: liveHeavyweights } : {}),
      ...(benchmarkBars5m ? { benchmarkBars5m } : {}),
      ...(priorNearAtmPcr !== undefined ? { priorNearAtmPcr } : {}),
      ...(institutionalFlow ? { institutionalFlow } : {}),
      calibratedParams,
    });

    if (Number.isFinite(evalRes.nearAtmPcr) && evalRes.nearAtmPcr > 0) {
      this.priorNearAtmPcrByUnderlying.set(asset.id, evalRes.nearAtmPcr);
    }

    if (recordScan) {
      this.scheduler.recordIntradayScan(now, `${asset.id} (${evalRes.state})`);
    }

    if (
      evalRes.state === 'ARMED_WAITING' &&
      (evalRes.direction === 'LONG' || evalRes.direction === 'SHORT')
    ) {
      const arm: ArmedProposal = {
        id: `ARM-${asset.id}-${now.getTime()}`,
        underlyingId: asset.id,
        symbol: asset.symbol,
        assetClass: asset.assetClass,
        direction: evalRes.direction,
        gatesPassed: evalRes.gatesPassed,
        decisionScorePct: evalRes.decisionScorePct,
        spotPrice: spot,
        triggerDistancePts: evalRes.triggerDistancePts,
        headline: evalRes.reason,
        armedAt: now.toISOString(),
      };
      this.armedByUnderlying.set(asset.id, arm);
      this.emitWs({
        type: 'PROPOSAL_EVENT',
        kind: 'ARMED',
        payload: arm,
        timestampMs: now.getTime(),
      });
      return;
    }

    if (
      evalRes.state !== 'CANDIDATE' ||
      !evalRes.selectedOption ||
      !evalRes.exitPlan ||
      !evalRes.optionType
    ) {
      return;
    }

    const direction = evalRes.direction as 'LONG' | 'SHORT';

    const newsRes = this.newsGuard.evaluate({
      asset,
      now,
      pinnedExpiry: pinned,
      deliveryCutoffTradingDays: this.riskGate.getConfig().deliveryCutoffTradingDays ?? 4,
    });
    if (newsRes.blocked) {
      const miss: BlockedNearMiss = {
        id: `BLK-${asset.id}-${now.getTime()}`,
        underlyingId: asset.id,
        symbol: asset.symbol,
        assetClass: asset.assetClass,
        direction,
        strike: evalRes.selectedOption.strike,
        optionType: evalRes.optionType,
        expiryIso: pinned.expiryIso,
        entryLtp: evalRes.selectedOption.ltp,
        computedStopLoss: evalRes.exitPlan.premiumStopLoss,
        computedTarget: evalRes.exitPlan.premiumTarget,
        decisionScorePct: evalRes.decisionScorePct,
        gatesPassed: evalRes.gatesPassed,
        blockedAtStage: 'NEWS_GUARD',
        blockReason: newsRes.blockReason ?? 'Blocked by NewsEventGuard',
        timestamp: now.toISOString(),
      };
      await this.repository.archiveBlockedNearMiss(miss);
      this.emitWs({ type: 'PROPOSAL_EVENT', kind: 'BLOCKED', payload: miss, timestampMs: now.getTime() });
      return;
    }

    const charges = calculateIndianFnOCharges(
      evalRes.selectedOption.ltp,
      evalRes.exitPlan.premiumTarget,
      evalRes.selectedOption.lotSize
    );
    const remBars = Math.max(
      10,
      remainingFiveMinuteBarsUntilFlat(asset.sessionClock, now, this.riskGate.getConfig(), this.holidays)
    );
    const tm = await this.timeMachine.evaluate({
      bars5m,
      remainingBars: remBars,
      entrySpot: spot,
      entryLtp: evalRes.selectedOption.ltp,
      premiumTarget: evalRes.exitPlan.premiumTarget,
      premiumStopLoss: evalRes.exitPlan.premiumStopLoss,
      delta: evalRes.selectedOption.delta,
      gamma: evalRes.selectedOption.gamma,
      theta: evalRes.selectedOption.theta,
      lotSize: evalRes.selectedOption.lotSize,
      optionType: evalRes.optionType,
      roundTripChargesInr: charges.totalCharges,
    });
    if (tm.verdict !== 'EDGE') {
      const miss: BlockedNearMiss = {
        id: `BLK-${asset.id}-${now.getTime()}`,
        underlyingId: asset.id,
        symbol: asset.symbol,
        assetClass: asset.assetClass,
        direction,
        strike: evalRes.selectedOption.strike,
        optionType: evalRes.optionType,
        expiryIso: pinned.expiryIso,
        entryLtp: evalRes.selectedOption.ltp,
        computedStopLoss: evalRes.exitPlan.premiumStopLoss,
        computedTarget: evalRes.exitPlan.premiumTarget,
        decisionScorePct: evalRes.decisionScorePct,
        gatesPassed: evalRes.gatesPassed,
        blockedAtStage: 'TIME_MACHINE',
        blockReason: tm.blockReason ?? `Time Machine ${tm.verdict}`,
        timeMachine: tm,
        timestamp: now.toISOString(),
      };
      await this.repository.archiveBlockedNearMiss(miss);
      this.emitWs({ type: 'PROPOSAL_EVENT', kind: 'BLOCKED', payload: miss, timestampMs: now.getTime() });
      return;
    }

    const validated: ValidatedCandidate = {
      id: `VAL-${asset.id}-${now.getTime()}`,
      candidate: evalRes,
      asset,
      direction,
      optionType: evalRes.optionType,
      selectedOption: evalRes.selectedOption,
      exitPlan: evalRes.exitPlan,
      timeMachine: tm,
      newsCheck: newsRes,
      masterWeight: asset.masterWeight,
      timestampMs: now.getTime(),
    };

    const currentActive = this.tickHub.getActiveTrackedTrades();
    const arbDecision = this.arbiter.arbitrate(
      [validated],
      currentActive,
      this.riskGate.getState(currentActive)
    );
    if (arbDecision.approved.length === 0) {
      const rej = arbDecision.rejected[0];
      const miss: BlockedNearMiss = {
        id: `BLK-${asset.id}-${now.getTime()}`,
        underlyingId: asset.id,
        symbol: asset.symbol,
        assetClass: asset.assetClass,
        direction,
        strike: evalRes.selectedOption.strike,
        optionType: evalRes.optionType,
        expiryIso: pinned.expiryIso,
        entryLtp: evalRes.selectedOption.ltp,
        computedStopLoss: evalRes.exitPlan.premiumStopLoss,
        computedTarget: evalRes.exitPlan.premiumTarget,
        decisionScorePct: evalRes.decisionScorePct,
        gatesPassed: evalRes.gatesPassed,
        blockedAtStage: 'MASTER_ARBITER',
        blockReason: rej?.reason ?? 'Rejected by MasterArbiter',
        timeMachine: tm,
        timestamp: now.toISOString(),
      };
      await this.repository.archiveBlockedNearMiss(miss);
      this.emitWs({ type: 'PROPOSAL_EVENT', kind: 'BLOCKED', payload: miss, timestampMs: now.getTime() });
      return;
    }

    const cand = arbDecision.approved[0];
    const riskEval = this.riskGate.evaluateEntry(
      {
        underlyingId: cand.asset.id,
        symbol: cand.asset.symbol,
        sectorCluster: cand.asset.sectorCluster,
        sessionClock: cand.asset.sessionClock,
        direction: cand.direction,
        strike: cand.selectedOption.strike,
        optionType: cand.optionType,
        entryLtp: cand.selectedOption.ltp,
        premiumStopLoss: cand.exitPlan.premiumStopLoss,
        lotSize: cand.selectedOption.lotSize,
      },
      this.tickHub.getActiveTrackedTrades(),
      now
    );
    if (!riskEval.allowed) {
      const miss: BlockedNearMiss = {
        id: `BLK-${cand.asset.id}-${now.getTime()}`,
        underlyingId: cand.asset.id,
        symbol: cand.asset.symbol,
        assetClass: cand.asset.assetClass,
        direction: cand.direction,
        strike: cand.selectedOption.strike,
        optionType: cand.optionType,
        expiryIso: cand.selectedOption.expiryIso,
        entryLtp: cand.selectedOption.ltp,
        computedStopLoss: cand.exitPlan.premiumStopLoss,
        computedTarget: cand.exitPlan.premiumTarget,
        decisionScorePct: cand.candidate.decisionScorePct,
        gatesPassed: cand.candidate.gatesPassed,
        blockedAtStage: 'RISK_BUDGET_GATE',
        blockReason: riskEval.blockReason ?? 'Blocked by RiskBudgetGate',
        timeMachine: cand.timeMachine,
        timestamp: now.toISOString(),
      };
      await this.repository.archiveBlockedNearMiss(miss);
      this.emitWs({ type: 'PROPOSAL_EVENT', kind: 'BLOCKED', payload: miss, timestampMs: now.getTime() });
      return;
    }

    const freshestOptTick = this.tickHub.getLatestTick(cand.selectedOption.instrumentKey);
    const executionOption: OptionQuoteLive =
      freshestOptTick && freshestOptTick.ltp > 0
        ? {
            ...cand.selectedOption,
            ltp: freshestOptTick.ltp,
            bid: freshestOptTick.bid > 0 ? freshestOptTick.bid : cand.selectedOption.bid,
            ask: freshestOptTick.ask > 0 ? freshestOptTick.ask : cand.selectedOption.ask,
            oi: freshestOptTick.oi > 0 ? freshestOptTick.oi : cand.selectedOption.oi,
            changeOi: freshestOptTick.changeOi ?? cand.selectedOption.changeOi,
            iv: freshestOptTick.iv ?? cand.selectedOption.iv,
            delta: freshestOptTick.delta ?? cand.selectedOption.delta,
            gamma: freshestOptTick.gamma ?? cand.selectedOption.gamma,
            theta: freshestOptTick.theta ?? cand.selectedOption.theta,
            vega: freshestOptTick.vega ?? cand.selectedOption.vega,
          }
        : cand.selectedOption;
    const freshestSpotTick = this.tickHub.getLatestTick(underlyingKey);
    const executionSpot =
      freshestSpotTick && freshestSpotTick.ltp > 0
        ? round2(freshestSpotTick.ltp)
        : cand.candidate.spotPrice;

    const trade = this.ledger.openPaperTrade({
      asset: cand.asset,
      direction: cand.direction,
      option: executionOption,
      exitPlan: cand.exitPlan,
      lots: riskEval.recommendedLots,
      entrySpot: executionSpot,
      decisionScorePct: cand.candidate.decisionScorePct,
      gatesPassed: cand.candidate.gatesPassed,
      timeMachine: cand.timeMachine,
      newsBadges: cand.newsCheck?.badges ?? [],
      mode: 'LIVE_BOT',
      now,
    });

    this.riskGate.recordTradeOpened(trade, now);
    this.tickHub.registerTrackedTrade(trade);
    await this.repository.saveLiveTrade(trade);
    await this.repository.saveDailyRiskState(istDate, this.riskGate.exportDailyState());
    this.armedByUnderlying.delete(cand.asset.id);
    await this.requestResubscribe(istDate);

    const cfg = this.riskGate.getConfig();
    if (!cfg.paperMode && cfg.staticIpVerified && cfg.exchangeAlgoId) {
      const ticket = this.ledger.createHumanOrderTicket(trade, cfg, true);
      this.emitWs({ type: 'TICKET_UPDATE', payload: ticket, timestampMs: now.getTime() });
    }

    this.emitWs({
      type: 'PROPOSAL_EVENT',
      kind: 'TRIGGERED',
      payload: trade,
      timestampMs: now.getTime(),
    });
    void this.safeNotify(
      'SIGNAL_TRIGGERED',
      `TRIGGERED: ${trade.symbol} ${trade.strike}${trade.optionType} (${trade.direction})`,
      `Entry: Rs ${trade.entryPremium} | SL: Rs ${trade.initialStopLoss} | Target: Rs ${trade.targetPremium} | Lots: ${trade.lots} | Score: ${trade.decisionScorePct}%`,
      istDate,
      'INFO',
      trade.symbol
    );
  }

  getBrokerStatus(): BrokerConnectionStatus {
    if (isLiveTokenAdapter(this.adapter)) {
      const status = this.adapter.getBrokerStatus();
      return {
        ...status,
        subscribedKeysCount: this.tickHub.getSubscribedKeys().length,
      };
    }
    const rawHealth = this.adapter.getHealth();
    const feedHealth = typeof rawHealth === 'string' ? rawHealth : rawHealth.status;
    const connected = typeof rawHealth === 'string' ? rawHealth !== 'DISCONNECTED' : rawHealth.connected;
    return {
      provider: this.adapter.id,
      feedMode: 'SIMULATED',
      feedHealth,
      connected,
      tokenConfigured: false,
      maskedToken: null,
      tokenSource: 'NONE',
      tokenUpdatedAtIso: null,
      tokenExpiresAtIso: null,
      oauthConfigured: false,
      subscribedKeysCount: this.tickHub.getSubscribedKeys().length,
      maxKeysPerSocket: this.adapter.maxKeysPerSocket,
      wsReconnectCount: 0,
      lastTickAtMs: typeof rawHealth === 'string' ? null : rawHealth.lastTickAtMs,
      lastError: null,
    };
  }

  async setBrokerAccessToken(
    token: string,
    options?: {
      readonly source?: BrokerTokenSource;
      readonly reconnect?: boolean;
      readonly refreshMaster?: boolean;
    }
  ): Promise<BrokerConnectionStatus> {
    if (!isLiveTokenAdapter(this.adapter)) {
      throw new Error(`Active feed adapter "${this.adapter.id}" does not support runtime token hot-swap`);
    }
    const status = await this.adapter.setAccessToken(token, {
      source: options?.source ?? 'UI_HOT_SWAP',
      reconnect: options?.reconnect ?? true,
    });
    const now = this.nowFn();
    if (options?.refreshMaster) {
      await this.master.loadDailyMaster(this.adapter, now);
      if (this.started) {
        await this.syncDynamicSubscriptions(getIstDateString(now));
      }
    }
    if (status.feedMode === 'LIVE_UPSTOX_V3' && options?.reconnect !== false) {
      try {
        await this.warmUpLiveMarketData(now);
      } catch {
        // Non-fatal: live WebSocket ticks will still build bars & update VIX
      }
    }
    const enriched = {
      ...status,
      subscribedKeysCount: this.tickHub.getSubscribedKeys().length,
    };
    this.emitWs({
      type: 'BROKER_STATUS_UPDATE',
      timestampMs: Date.now(),
      payload: enriched,
    });
    return enriched;
  }

  async clearBrokerAccessToken(): Promise<BrokerConnectionStatus> {
    if (!isLiveTokenAdapter(this.adapter)) {
      return this.getBrokerStatus();
    }
    const status = await this.adapter.clearAccessToken();
    const enriched = {
      ...status,
      subscribedKeysCount: this.tickHub.getSubscribedKeys().length,
    };
    this.emitWs({
      type: 'BROKER_STATUS_UPDATE',
      timestampMs: Date.now(),
      payload: enriched,
    });
    return enriched;
  }

  async exchangeUpstoxOAuthCode(params: {
    readonly code: string;
    readonly redirectUri: string;
    readonly apiKey?: string;
    readonly apiSecret?: string;
  }): Promise<{
    readonly status: BrokerConnectionStatus;
    readonly userId?: string;
    readonly userName?: string;
  }> {
    if (!isLiveTokenAdapter(this.adapter) || !this.adapter.exchangeOAuthCode) {
      throw new Error(`Active feed adapter "${this.adapter.id}" does not support Upstox OAuth exchange`);
    }
    const exchanged = await this.adapter.exchangeOAuthCode(params);
    let status: BrokerConnectionStatus;
    try {
      status = await this.setBrokerAccessToken(exchanged.accessToken, {
        source: 'OAUTH',
        reconnect: true,
        refreshMaster: true,
      });
    } catch (err) {
      throw new Error(
        sanitizeErrorMessage(err, [
          exchanged.accessToken,
          params.code,
          params.apiSecret,
          process.env.UPSTOX_ACCESS_TOKEN,
          process.env.UPSTOX_API_SECRET,
        ])
      );
    }
    return {
      status,
      userId: exchanged.userId,
      userName: exchanged.userName,
    };
  }

  getSchedulerStatus(now?: Date): AutonomousSchedulerStatus {
    return this.scheduler.getStatus(now);
  }

  pauseScheduler(): AutonomousSchedulerStatus {
    return this.scheduler.pause();
  }

  resumeScheduler(): AutonomousSchedulerStatus {
    return this.scheduler.resume();
  }

  async triggerSchedulerMilestone(
    milestoneId: SchedulerMilestoneId,
    options?: TriggerMilestoneOptions
  ): Promise<TriggerMilestoneResult> {
    return this.scheduler.triggerMilestone(milestoneId, options);
  }

  /**
   * Executes a full deterministic v2.0 simulation cycle across core indices & top stocks
   * (Stages 3 -> 4 -> 5 -> 6 -> 6b -> 7 -> 8 -> 9) for live cockpit demos and E2E testing.
   */
  async runSimulationCycle(options?: {
    scenario?: 'BULLISH_CONSENSUS' | 'BEARISH_BREAKDOWN' | 'BANK_DIVERGENCE';
    underlyingIds?: string[];
    now?: Date;
    strategyId?: string;
    seed?: number;
  }): Promise<{
    triggered: TrackedBotTrade[];
    blocked: BlockedNearMiss[];
    armed: ArmedProposal[];
    cockpit: LiveCockpitState;
  }> {
    // Use an in-window IST timestamp by default so simulation works regardless of wall-clock hour
    const now = options?.now ?? new Date('2026-12-07T05:00:00.000Z'); // 10:30 IST Monday
    const istDate = getIstDateString(now);
    if (!this.started) {
      await this.start(now);
    }

    const scenario = options?.scenario ?? 'BULLISH_CONSENSUS';
    const targetIds = options?.underlyingIds ?? ['NIFTY50', 'BANKNIFTY', 'SENSEX', 'RELIANCE', 'INFY'];
    const pinnedMap = this.master.pinDailyExpiries(istDate, now);
    this.pinnedExpiries = pinnedMap;

    const validated: ValidatedCandidate[] = [];
    const blocked: BlockedNearMiss[] = [];
    const armed: ArmedProposal[] = [];

    const calibratedParams = this.latestCalibration
      ? {
          minDecisionScore: this.latestCalibration.recommendedMinDecisionScore,
          climaxAtrMult: this.latestCalibration.recommendedClimaxAtrMult,
          trailBeFraction: this.latestCalibration.recommendedTrailBeFraction,
        }
      : undefined;

    for (const id of targetIds) {
      const asset = this.master.getAsset(id);
      const pinned = pinnedMap[id];
      if (!asset || !pinned) continue;

      const dir: 'LONG' | 'SHORT' =
        scenario === 'BEARISH_BREAKDOWN'
          ? 'SHORT'
          : scenario === 'BANK_DIVERGENCE' && id === 'BANKNIFTY'
            ? 'SHORT'
            : 'LONG';

      const bars = buildSimulatedScenarioBars(asset.fallbackSpot, dir, 180);
      const spot = bars[bars.length - 1].close;
      this.spotsByUnderlying[id] = {
        spot,
        changePct: round2(((spot - asset.fallbackSpot) / asset.fallbackSpot) * 100),
        vix: dir === 'SHORT' ? 16.2 : 13.9,
      };

      const chain = buildScenarioOptionChain(
        this.master,
        asset,
        spot,
        pinned,
        dir,
        this.spotsByUnderlying[id].vix
      );

      const heavyweights = (asset.heavyweights ?? []).map((h) => ({
        symbol: h.symbol,
        name: h.name,
        weightPct: h.weightPct,
        price: 1500,
        changePct: dir === 'LONG' ? 1.15 : -1.15,
        status: (dir === 'LONG' ? 'UP' : 'DOWN') as 'UP' | 'DOWN',
      }));

      // Stage 3 & 5: 5-Gate V2 + Dynamic Exit Planner
      const evalRes = evaluateFiveGateV2({
        asset,
        pinnedExpiry: pinned,
        bars5m: bars,
        optionChain: chain,
        spotPrice: spot,
        indiaVix: this.spotsByUnderlying[id].vix,
        timestampMs: now.getTime(),
        heavyweights,
        rvolOverride: asset.assetClass === 'NSE_STOCK' ? 2.1 : undefined,
        relativeStrengthPctOverride:
          asset.assetClass === 'NSE_STOCK' ? (dir === 'LONG' ? 1.2 : -1.2) : undefined,
        calibratedParams,
      });

      if (evalRes.state === 'ARMED_WAITING' && (evalRes.direction === 'LONG' || evalRes.direction === 'SHORT')) {
        const arm: ArmedProposal = {
          id: `ARM-${id}-${now.getTime()}`,
          underlyingId: id,
          symbol: asset.symbol,
          assetClass: asset.assetClass,
          direction: evalRes.direction,
          gatesPassed: evalRes.gatesPassed,
          decisionScorePct: evalRes.decisionScorePct,
          spotPrice: spot,
          triggerDistancePts: evalRes.triggerDistancePts,
          headline: evalRes.reason,
          armedAt: now.toISOString(),
        };
        this.armedByUnderlying.set(id, arm);
        armed.push(arm);
        continue;
      }

      if (evalRes.state !== 'CANDIDATE' || !evalRes.selectedOption || !evalRes.exitPlan || !evalRes.optionType) {
        continue;
      }

      // Stage 4: News, Macro & Earnings Event Guard
      const newsRes = this.newsGuard.evaluate({
        asset,
        now,
        pinnedExpiry: pinned,
        deliveryCutoffTradingDays: this.riskGate.getConfig().deliveryCutoffTradingDays ?? 4,
      });
      if (newsRes.blocked) {
        const miss: BlockedNearMiss = {
          id: `BLK-${id}-${now.getTime()}`,
          underlyingId: id,
          symbol: asset.symbol,
          assetClass: asset.assetClass,
          direction: evalRes.direction as 'LONG' | 'SHORT',
          strike: evalRes.selectedOption.strike,
          optionType: evalRes.optionType,
          expiryIso: pinned.expiryIso,
          entryLtp: evalRes.selectedOption.ltp,
          computedStopLoss: evalRes.exitPlan.premiumStopLoss,
          computedTarget: evalRes.exitPlan.premiumTarget,
          decisionScorePct: evalRes.decisionScorePct,
          gatesPassed: evalRes.gatesPassed,
          blockedAtStage: 'NEWS_GUARD',
          blockReason: newsRes.blockReason ?? 'Blocked by NewsEventGuard',
          timestamp: now.toISOString(),
        };
        blocked.push(miss);
        await this.repository.archiveBlockedNearMiss(miss);
        continue;
      }

      // Stage 6: Time Machine 10,000-Path Block-Bootstrap Monte Carlo
      const charges = calculateIndianFnOCharges(
        evalRes.selectedOption.ltp,
        evalRes.exitPlan.premiumTarget,
        evalRes.selectedOption.lotSize
      );
      const remBars = Math.max(
        10,
        remainingFiveMinuteBarsUntilFlat(asset.sessionClock, now, this.riskGate.getConfig())
      );
      const tm = await this.timeMachine.evaluate({
        bars5m: bars,
        remainingBars: remBars,
        entrySpot: spot,
        entryLtp: evalRes.selectedOption.ltp,
        premiumTarget: evalRes.exitPlan.premiumTarget,
        premiumStopLoss: evalRes.exitPlan.premiumStopLoss,
        delta: evalRes.selectedOption.delta,
        gamma: evalRes.selectedOption.gamma,
        theta: evalRes.selectedOption.theta,
        lotSize: evalRes.selectedOption.lotSize,
        optionType: evalRes.optionType,
        roundTripChargesInr: charges.totalCharges,
        seed: options?.seed ?? 20261205,
      });

      if (tm.verdict !== 'EDGE') {
        const miss: BlockedNearMiss = {
          id: `BLK-${id}-${now.getTime()}`,
          underlyingId: id,
          symbol: asset.symbol,
          assetClass: asset.assetClass,
          direction: evalRes.direction as 'LONG' | 'SHORT',
          strike: evalRes.selectedOption.strike,
          optionType: evalRes.optionType,
          expiryIso: pinned.expiryIso,
          entryLtp: evalRes.selectedOption.ltp,
          computedStopLoss: evalRes.exitPlan.premiumStopLoss,
          computedTarget: evalRes.exitPlan.premiumTarget,
          decisionScorePct: evalRes.decisionScorePct,
          gatesPassed: evalRes.gatesPassed,
          blockedAtStage: 'TIME_MACHINE',
          blockReason: tm.blockReason ?? `Time Machine ${tm.verdict}`,
          timeMachine: tm,
          timestamp: now.toISOString(),
        };
        blocked.push(miss);
        await this.repository.archiveBlockedNearMiss(miss);
        continue;
      }

      validated.push({
        id: `VAL-${id}-${now.getTime()}`,
        candidate: evalRes,
        asset,
        direction: evalRes.direction as 'LONG' | 'SHORT',
        optionType: evalRes.optionType,
        selectedOption: evalRes.selectedOption,
        exitPlan: evalRes.exitPlan,
        timeMachine: tm,
        newsCheck: newsRes,
        masterWeight: asset.masterWeight,
        timestampMs: now.getTime(),
      });
    }

    // Stage 6b: Master Cross-Asset Arbiter
    const currentActive = this.tickHub.getActiveTrackedTrades();
    const budgetState = this.riskGate.getState(currentActive);
    const arbDecision = this.arbiter.arbitrate(
      validated,
      currentActive,
      budgetState,
      options?.strategyId
    );

    for (const rej of arbDecision.rejected) {
      const c = rej.candidate;
      const miss: BlockedNearMiss = {
        id: `BLK-${c.asset.id}-${now.getTime()}`,
        underlyingId: c.asset.id,
        symbol: c.asset.symbol,
        assetClass: c.asset.assetClass,
        direction: c.direction,
        strike: c.selectedOption.strike,
        optionType: c.optionType,
        expiryIso: c.selectedOption.expiryIso,
        entryLtp: c.selectedOption.ltp,
        computedStopLoss: c.exitPlan.premiumStopLoss,
        computedTarget: c.exitPlan.premiumTarget,
        decisionScorePct: c.candidate.decisionScorePct,
        gatesPassed: c.candidate.gatesPassed,
        blockedAtStage: 'MASTER_ARBITER',
        blockReason: rej.reason,
        timeMachine: c.timeMachine,
        timestamp: now.toISOString(),
      };
      blocked.push(miss);
      await this.repository.archiveBlockedNearMiss(miss);
    }

    // Stage 7 & 8: Risk Budget Gate + Paper Ledger + Tick Hub Registration
    const triggered: TrackedBotTrade[] = [];
    for (const cand of arbDecision.approved) {
      const activeNow = this.tickHub.getActiveTrackedTrades();
      const riskEval = this.riskGate.evaluateEntry(
        {
          underlyingId: cand.asset.id,
          symbol: cand.asset.symbol,
          sectorCluster: cand.asset.sectorCluster,
          sessionClock: cand.asset.sessionClock,
          direction: cand.direction,
          strike: cand.selectedOption.strike,
          optionType: cand.optionType,
          entryLtp: cand.selectedOption.ltp,
          premiumStopLoss: cand.exitPlan.premiumStopLoss,
          lotSize: cand.selectedOption.lotSize,
        },
        activeNow,
        now
      );

      if (!riskEval.allowed) {
        const miss: BlockedNearMiss = {
          id: `BLK-${cand.asset.id}-${now.getTime()}`,
          underlyingId: cand.asset.id,
          symbol: cand.asset.symbol,
          assetClass: cand.asset.assetClass,
          direction: cand.direction,
          strike: cand.selectedOption.strike,
          optionType: cand.optionType,
          expiryIso: cand.selectedOption.expiryIso,
          entryLtp: cand.selectedOption.ltp,
          computedStopLoss: cand.exitPlan.premiumStopLoss,
          computedTarget: cand.exitPlan.premiumTarget,
          decisionScorePct: cand.candidate.decisionScorePct,
          gatesPassed: cand.candidate.gatesPassed,
          blockedAtStage: 'RISK_BUDGET_GATE',
          blockReason: riskEval.blockReason ?? 'Blocked by RiskBudgetGate',
          timeMachine: cand.timeMachine,
          timestamp: now.toISOString(),
        };
        blocked.push(miss);
        await this.repository.archiveBlockedNearMiss(miss);
        continue;
      }

      const trade = this.ledger.openPaperTrade({
        asset: cand.asset,
        direction: cand.direction,
        option: cand.selectedOption,
        exitPlan: cand.exitPlan,
        lots: riskEval.recommendedLots,
        entrySpot: cand.candidate.spotPrice,
        decisionScorePct: cand.candidate.decisionScorePct,
        gatesPassed: cand.candidate.gatesPassed,
        timeMachine: cand.timeMachine,
        newsBadges: cand.newsCheck?.badges ?? [],
        mode: 'LIVE_BOT',
        now,
      });

      this.riskGate.recordTradeOpened(trade, now);
      this.tickHub.registerTrackedTrade(trade);
      await this.repository.saveLiveTrade(trade);
      await this.repository.saveDailyRiskState(istDate, this.riskGate.exportDailyState());
      this.armedByUnderlying.delete(cand.asset.id);
      triggered.push(trade);

      // Optional SEBI 3-Gate live ticket when paperMode === false
      const cfg = this.riskGate.getConfig();
      if (!cfg.paperMode && cfg.staticIpVerified && cfg.exchangeAlgoId) {
        const ticket = this.ledger.createHumanOrderTicket(trade, cfg, true);
        this.emitWs({ type: 'TICKET_UPDATE', payload: ticket, timestampMs: now.getTime() });
      }

      this.emitWs({
        type: 'PROPOSAL_EVENT',
        kind: 'TRIGGERED',
        payload: trade,
        timestampMs: now.getTime(),
      });
    }

    const cockpit = await this.getCockpitState(now);
    this.emitWs({ type: 'SNAPSHOT', payload: cockpit, timestampMs: now.getTime() });
    return { triggered, blocked, armed, cockpit };
  }

  async runEodCalibration(now: Date = new Date()): Promise<EodCalibrationSnapshot> {
    const istDate = getIstDateString(now);
    const allLive = await this.repository.getAllLiveTrades();
    const blocked = await this.repository.getBlockedNearMisses(istDate);
    const flow = await this.institutionalFlow.fetchDailyContext(now);
    const cal = this.eodTrainer.calibrate({
      istDate,
      resolvedLiveTrades: allLive,
      blockedNearMisses: blocked,
      previousCalibration: this.latestCalibration,
      institutionalFlow: flow,
    });
    this.latestCalibration = cal;
    await this.repository.saveEodCalibration(cal);
    return cal;
  }

  async generateEodWorkbook(now: Date = new Date()): Promise<EodWorkbookResult> {
    const istDate = getIstDateString(now);
    const kpis = await this.repository.computeLiveReliabilityKpis(istDate);
    const liveTrades = await this.repository.getAllLiveTrades();
    const blockedNearMisses = await this.repository.getBlockedNearMisses(istDate);
    return this.reporter.generateEodWorkbook({
      istDate,
      kpis,
      liveTrades,
      blockedNearMisses,
      calibration: this.latestCalibration,
    });
  }

  async approveTicket(ticketId: string): Promise<HumanOrderTicket> {
    const ticket = await this.ledger.approveSingleTicket(ticketId, this.riskGate.getConfig());
    this.emitWs({ type: 'TICKET_UPDATE', payload: ticket, timestampMs: Date.now() });
    return ticket;
  }

  rejectTicket(ticketId: string): HumanOrderTicket {
    const ticket = this.ledger.rejectSingleTicket(ticketId);
    this.emitWs({ type: 'TICKET_UPDATE', payload: ticket, timestampMs: Date.now() });
    return ticket;
  }

  async getCockpitState(now: Date = new Date()): Promise<LiveCockpitState> {
    if (!this.started && !this.hydratedFromRepo) {
      await this.hydrateFromRepository(now);
    }
    const istDate = getIstDateString(now);
    const cfg = this.riskGate.getConfig();
    const allLive = await this.repository.getAllLiveTrades();
    const activeTrades = this.tickHub.getActiveTrackedTrades();
    const resolvedTrades = allLive.filter(
      (t) =>
        t.status === 'SUCCESS' ||
        t.status === 'CLOSED_PROFIT' ||
        t.status === 'FAILED_SL' ||
        t.status === 'CLOSED_FLAT'
    );
    const kpis = await this.repository.computeLiveReliabilityKpis(istDate);
    const blockedNearMisses = await this.repository.getBlockedNearMisses(istDate);
    const riskState = this.riskGate.getState(activeTrades);
    const rawHealth = this.adapter.getHealth();
    const brokerStatus = this.getBrokerStatus();
    const schedulerStatus = this.scheduler.getStatus(now);

    return {
      timestamp: now.toISOString(),
      istDate,
      nseSessionStatus: getSessionStatus('NSE_BSE', now, cfg, this.holidays),
      mcxSessionStatus: getSessionStatus('MCX', now, cfg, this.holidays),
      feedAdapterId: this.adapter.id,
      feedHealth: typeof rawHealth === 'string' ? rawHealth : rawHealth.status,
      subscribedKeysCount: this.tickHub.getSubscribedKeys().length,
      spots: { ...this.spotsByUnderlying },
      kpis,
      riskConfig: cfg,
      dailyLossBufferRemainingInr: riskState.dailyLossBufferRemainingInr,
      todayTradesTaken: riskState.todayTradesCount,
      dailyRealizedPnlInr: riskState.todayRealizedBotPnlInr,
      consecutiveLosses: riskState.consecutiveLosses,
      isDailyLossHalted: riskState.isDailyLossHalted,
      activeStrategyId: this.arbiter.getActiveStrategyId(),
      pinnedExpiries: { ...this.pinnedExpiries },
      armedProposals: Array.from(this.armedByUnderlying.values()),
      activeTrades,
      resolvedTrades,
      blockedNearMisses,
      pendingHumanTickets: this.ledger.listPendingTickets(),
      latestCalibration: this.latestCalibration,
      feedMode: brokerStatus.feedMode,
      brokerStatus,
      schedulerStatus,
      persistenceBackend: this.persistenceBackend,
      telegramEnabled: this.reporter.getDeliveryStatus().enabled,
    };
  }
}
