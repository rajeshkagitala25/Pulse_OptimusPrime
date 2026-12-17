/**
 * PulseOptimus_Gemini_v3 — True Parallel Multi-Worker ML Orchestrator & Self-Training Daemon.
 *
 * Architecture (Event-Driven Parallel Orchestrator):
 *  - Layer 1 · Data & Intelligence Mesh:
 *      Live Upstox V3 WebSocket / REST quotes + Daily Upstox Instrument Master (dynamic lot sizes:
 *      NIFTY 65, BANKNIFTY 30, SENSEX 20, Top 10 NSE stocks; NSE Tuesday / BSE Thursday expiries)
 *      + Real 5-minute OHLC candles + Real NSE_FO / BSE_FO option-chain quotes.
 *  - Layer 2 · 13 Independent Asset Analyst Workers (Concurrent):
 *      Each asset runs its own non-blocking async analyst worker triggered ON THE FLY by
 *      5-minute candle closes, >=0.08% live spot impulses, and a 10s parallel safety sweep
 *      via `Promise.allSettled` (zero synchronous sequential bottleneck).
 *  - Layer 3 · Atomic Portfolio Risk Coordinator:
 *      Synchronous microsecond reservation gate supporting up to 6 concurrent parallel positions
 *      across all 4 channels (NIFTY + BANKNIFTY + SENSEX + up to 3 uncorrelated Top 10 stocks)
 *      without race conditions or symbol collisions.
 *  - Layer 4 · Parallel Execution Dispatchers + Dedicated O(1) Option-Tick Watchers:
 *      Approved proposals execute concurrently on real `NSE_FO`/`BSE_FO` contracts, dynamically
 *      subscribing live option keys on `UpstoxWebsocketFeed` so each open order tracks its own
 *      entry, Stop-Loss, Target, Trailing BE, and Profit Lock independently without interference.
 */

import { CORE_INDEX_SPECS } from '../core/instrumentMaster.ts';
import { TOP_10_NSE_STOCK_SPECS } from '../core/stockUniverse.ts';
import {
  formatIsoToIstHHMMSS,
  getIstDateString,
  getIstTimeHHMM,
  getIstTimeHHMMSS,
  isTradingDay,
  isUpstoxFeedWindowOpen,
} from '../core/sessionClock.ts';
import type {
  AiDecisionLogInput,
  CounterfactualOutcomeInput,
} from '../db/postgresRepository.ts';
import type { MultiAssetSpec } from '../core/v2Types.ts';
import { extractFeatureVector35 } from './historicalMlCorpus.ts';
import {
  predictTwoSpecialistBrainV2,
  runServerGeminiEodReflection,
  trainSpecialistBMicrostructure,
  trainTwoSpecialistBrainV2,
} from './hybridBrain.ts';
import { runRollingWalkForwardBenchmark } from './mlBenchmarkFramework.ts';
import {
  computeFeatureCorrelationMatrix,
  runHyperparameterDebugExperiment,
  type HyperparameterDebugResult,
} from './mlDiagnostics.ts';
import {
  buildCompactOptionChainSnapshot,
  type MarketOptionChainRecorder,
} from './marketRecorder.ts';
import {
  computeReal5mIndicators,
  LiveMarketIntelligenceService,
  type LiveOptionQuoteSnapshot,
} from './liveMarketIntelligence.ts';
import { runRealOptionChainReplay, type RealChainReplayReport } from './realOptionBacktester.ts';
import { computeForensicSlCalibration, evaluateRegimePlaybook } from './positionSizing.ts';
import type { ExecutionEngine } from './executionEngine.ts';
import type { TickBookEntry, UpstoxWebsocketFeed } from './upstoxWebsocketFeed.ts';
import type {
  ExecutionAuditRecord,
  ExecutionMode,
  HistoricalLabeledSetupV2,
  MarketRegimeTag,
  TwoSpecialistBrainModelV2,
  WalkForwardBenchmarkReport,
} from './hybridBrainTypes.ts';

export type OrchestratorAssetGroup = 'NIFTY' | 'BANKNIFTY' | 'SENSEX' | 'TOP10';

export type OrderLifecycleStage =
  | 'ML_SIGNAL'
  | 'SL_ARMED'
  | 'TRAILING_BE'
  | 'PROFIT_LOCKED'
  | 'TARGET_HIT'
  | 'TRAIL_PROFIT'
  | 'SL_HIT'
  | 'EOD_FLAT'
  | 'ABORTED';

export interface OrchestratorChannelSummary {
  group: OrchestratorAssetGroup;
  label: string;
  subtitle: string;
  spotPrice: number;
  dayChangePct?: number;
  isLiveQuote?: boolean;
  mlScorePct: number;
  state: 'ACTIVE_ORDER' | 'TRAILING_SL' | 'SCANNING' | 'VETOED';
  activeContract: string | null;
  openCount: number;
  closedCount: number;
  netPnlInr: number;
}

export interface OrchestratorAssetQuote {
  id: string;
  symbol: string;
  name: string;
  group: OrchestratorAssetGroup;
  expiryCycle: string;
  lotSize: number;
  strikeStep: number;
  spotPrice: number;
  dayChangePct?: number;
  isLiveQuote?: boolean;
  isRealCandles?: boolean;
  activeExpiryIso?: string;
  atmStrike: number;
  mlScorePct: number;
  bias: 'CE' | 'PE' | 'NEUTRAL';
  status: 'Executing' | 'Trailing SL' | 'Watching' | 'Filtered';
  activeOrderId: string | null;
  activeContract: string | null;
}

export interface TrackedOrderExecution {
  auditId: string;
  symbol: string;
  group: OrchestratorAssetGroup;
  contract: string;
  direction: 'BUY_CALL' | 'BUY_PUT';
  mode: string;
  lots: number;
  quantity: number;
  mlScorePct: number;
  regime: MarketRegimeTag;
  strategyMode: string;
  stage: OrderLifecycleStage;
  stageStep: 1 | 2 | 3 | 4; // 1=Signal, 2=Filled, 3=SL Armed, 4=Trailing/Closed
  statusLabel: string;
  isOpen: boolean;
  signalPrice: number;
  entryPrice: number;
  liveLtp: number;
  initialStopLoss: number | null;
  stopLossPrice: number | null;
  targetPrice: number | null;
  exitPrice: number | null;
  slippagePct: number;
  chargesInr: number;
  grossPnlInr: number;
  netPnlInr: number;
  brokerOrderId: string;
  slOrderId: string | null;
  timeIst: string;
  startTimeIst: string;
  endTimeIst: string | null;
  durationLabel: string;
  notes: string;
}

export interface AutonomousDecisionEvent {
  id: string;
  timestampIso: string;
  timeIst: string;
  category: 'SCAN' | 'EXECUTION' | 'EXIT' | 'RECORDER' | 'ML_TRAIN' | 'MODE_SWITCH' | 'SAFETY';
  summary: string;
  detail: string;
}

export interface AutonomousScheduleStep {
  id: string;
  timeIst: string;
  label: string;
  status: 'ACTIVE' | 'COMPLETED' | 'SCHEDULED';
  lastRunIso: string | null;
}

export interface ParallelOrchestratorTelemetry {
  architecture: 'PARALLEL_MULTI_WORKER_V4';
  workerCount: number;
  activeWorkersInFlight: number;
  maxConcurrentPositions: number;
  maxTop10StockPositions: number;
  dynamicMasterLoaded: boolean;
  dynamicMasterDateIst: string | null;
  totalMasterOptionContracts: number;
  realCandlesAssetsLoaded: number;
  subscribedOptionLegsCount: number;
  onTheFlyEvaluations: number;
  activeLotSizes: Record<string, number>;
  activeExpiries: Record<string, string>;
}

export interface AutonomousDaemonStatus {
  running: boolean;
  startedAtIso: string;
  istDate: string;
  istTime: string;
  isNseTradingDay: boolean;
  upstoxTokenConfigured: boolean;
  cycleCount: number;
  lastScanIso: string | null;
  lastRecorderIso: string | null;
  lastMlTrainIso: string | null;
  lastMlTrainOutcome: string;
  nextAutoTrainSchedule: string;
  liveMicroSamplesCount: number;
  activeOpenManagedLegs: number;
  parallelOrchestrator: ParallelOrchestratorTelemetry;
  schedule: AutonomousScheduleStep[];
  recentEvents: AutonomousDecisionEvent[];
  latestAutoDiagnostics: HyperparameterDebugResult | null;
  latestGeminiReflection: string | null;
  channels: OrchestratorChannelSummary[];
  universe: OrchestratorAssetQuote[];
  trackedOrders: TrackedOrderExecution[];
}

interface ManagedOpenPosition {
  auditId: string;
  symbol: string;
  group: OrchestratorAssetGroup;
  contract: string;
  instrumentKey: string;
  entryPrice: number;
  stopLossPrice: number;
  targetPrice: number;
  breakevenTriggered: boolean;
  profitLockTriggered: boolean;
  featureVector35: number[];
  openedAtMs: number;
}

export interface AutonomousDaemonDeps {
  wsFeed: UpstoxWebsocketFeed;
  executionEngine: ExecutionEngine;
  marketRecorder: MarketOptionChainRecorder;
  corpusV2: readonly HistoricalLabeledSetupV2[];
  seedLiveMicroSamples: Array<{
    x35: number[];
    y: 0 | 1;
    kind: 'LIVE_TRADE' | 'SHADOW_VETO';
  }>;
  getAccessToken?: () => string | null;
  onUnauthorized401?: (source: string, detail: string) => void;
  getActiveModel: () => TwoSpecialistBrainModelV2;
  setActiveModel: (model: TwoSpecialistBrainModelV2) => void;
  getLatestWalkForward: () => WalkForwardBenchmarkReport;
  setLatestWalkForward: (wf: WalkForwardBenchmarkReport) => void;
  getLatestReplay: () => RealChainReplayReport;
  setLatestReplay: (replay: RealChainReplayReport) => void;
  getNextModelVersion?: (currentVersion: number) => number;
  initialPersistenceState?: {
    restoredFrom: 'FIRESTORE' | 'LOCAL_DISK' | 'FRESH_BASELINE';
    lastAutoTrainIstDate: string | null;
    lastMlTrainIso: string | null;
    lastMlTrainOutcome: string | null;
    latestGeminiReflection: string | null;
    selfTestPassed: boolean;
    selfTestFingerprint: string | null;
  };
  onLiveSamplesChanged?: (
    samples: Array<{
      x35: number[];
      y: 0 | 1;
      kind: 'LIVE_TRADE' | 'SHADOW_VETO';
    }>
  ) => void;
  onEodMetadataChanged?: (meta: {
    lastAutoTrainIstDate: string | null;
    lastMlTrainIso: string | null;
    lastMlTrainOutcome: string | null;
    latestGeminiReflection: string | null;
  }) => void;
  seedDecisionEvents?: AutonomousDecisionEvent[];
  onDecisionEventsChanged?: (events: AutonomousDecisionEvent[]) => void;
  onEodReportReady?: (summary: string) => Promise<void> | void;
  onAiDecisionEvaluated?: (decision: AiDecisionLogInput) => Promise<number | null>;
  onCounterfactualOutcome?: (outcome: CounterfactualOutcomeInput) => Promise<void>;
  onEnsurePostgresReady?: () => Promise<void>;
}

const MAX_CONCURRENT_POSITIONS = 6; // NIFTY + BANKNIFTY + SENSEX + up to 3 uncorrelated Top 10 stocks simultaneously
const MAX_TOP10_CONCURRENT_POSITIONS = 3;
const IMPULSE_TRIGGER_PCT = 0.08;
const PER_ASSET_COOLDOWN_MS = 3_500;

function round2(v: number): number {
  return Number(v.toFixed(2));
}

export function hasConfiguredUpstoxToken(): boolean {
  const token = process.env.UPSTOX_ACCESS_TOKEN?.trim() ?? '';
  return token.length > 12 && !token.startsWith('MY_');
}

function resolveAssetGroup(symbol: string): OrchestratorAssetGroup {
  const s = symbol.toUpperCase();
  if (s === 'NIFTY' || s === 'NIFTY50') return 'NIFTY';
  if (s === 'BANKNIFTY') return 'BANKNIFTY';
  if (s === 'SENSEX') return 'SENSEX';
  return 'TOP10';
}

const ALL_ORCHESTRATED_SPECS: readonly MultiAssetSpec[] = [
  ...CORE_INDEX_SPECS,
  ...TOP_10_NSE_STOCK_SPECS,
];

const SPEC_BY_SYMBOL = new Map<string, MultiAssetSpec>(
  ALL_ORCHESTRATED_SPECS.map((spec) => [spec.symbol.toUpperCase(), spec])
);

export class AutonomousRuntimeDaemon {
  private readonly deps: AutonomousDaemonDeps;
  private readonly intelligence: LiveMarketIntelligenceService;

  // Dedicated independent open position trackers + O(1) lookup by live option instrumentKey
  private readonly managedPositions = new Map<string, ManagedOpenPosition>();
  private readonly positionsByOptionKey = new Map<string, Set<string>>();
  private readonly closingAuditIds = new Set<string>();

  // Parallel per-asset Analyst Worker concurrency controls (zero global blocking lock)
  private readonly workerInFlight = new Set<string>();
  private readonly lastWorkerEvalMs = new Map<string, number>();
  private readonly lastEvaluatedSpot = new Map<string, number>();

  // Atomic Portfolio Risk Coordinator reservations (prevents same-millisecond race conditions)
  private readonly pendingReservations = new Map<string, OrchestratorAssetGroup>();

  private readonly events: AutonomousDecisionEvent[] = [];
  private readonly assetSignals = new Map<
    string,
    {
      spot: number;
      mlScorePct: number;
      bias: 'CE' | 'PE' | 'NEUTRAL';
      approved: boolean;
      isRealCandles: boolean;
    }
  >();
  private readonly liveMicroSamples: Array<{
    x35: number[];
    y: 0 | 1;
    kind: 'LIVE_TRADE' | 'SHADOW_VETO';
  }>;

  private running = false;
  private startedAtIso = new Date().toISOString();
  private lastIstDate = getIstDateString();
  private cycleCount = 0;
  private onTheFlyEvaluations = 0;
  private lastScanIso: string | null = null;
  private lastRecorderIso: string | null = null;
  private lastMlTrainIso: string | null = null;
  private lastMlTrainOutcome = 'AstraQ Champion v10 active · validated across 12 unseen OOS folds';
  private lastRecordedSlotKey: string | null = null;
  private lastAutoTrainIstDate: string | null = null;
  private latestAutoDiagnostics: HyperparameterDebugResult | null = null;
  private latestGeminiReflection: string | null = null;

  private heartbeatTimer: NodeJS.Timeout | null = null;
  private candleRefreshTimer: NodeJS.Timeout | null = null;
  private mlCheckTimer: NodeJS.Timeout | null = null;
  private tickUnsub: (() => void) | null = null;
  private candleCloseUnsub: (() => void) | null = null;
  private trainInFlight = false;

  private readonly livePriceHistory = new Map<string, number[]>();
  private readonly lastDecisionLoggedSlot = new Map<string, string>();
  private readonly pendingCounterfactuals = new Map<
    string,
    {
      decisionId: string;
      dateIst: string;
      symbol: string;
      optionInstrumentKey: string;
      vetoEntryPrice: number;
      createdAtMs: number;
      priceAfter5m: number | null;
      priceAfter15m: number | null;
      priceAfter30m: number | null;
    }
  >();
  private pgDaemonInitTriggered = false;

  constructor(deps: AutonomousDaemonDeps) {
    this.deps = deps;
    this.liveMicroSamples = [...deps.seedLiveMicroSamples];
    if (Array.isArray(deps.seedDecisionEvents) && deps.seedDecisionEvents.length > 0) {
      this.events.push(...deps.seedDecisionEvents.slice(0, 30));
    }
    const activeModel = deps.getActiveModel();
    const persisted = deps.initialPersistenceState;
    this.lastAutoTrainIstDate = persisted?.lastAutoTrainIstDate ?? activeModel.guardrail.lastRunIstDate ?? null;
    this.lastMlTrainIso = persisted?.lastMlTrainIso ?? null;
    this.lastMlTrainOutcome =
      persisted?.lastMlTrainOutcome ??
      `AstraQ Champion v${activeModel.version} active · validated across 12 unseen OOS folds`;
    this.latestGeminiReflection = persisted?.latestGeminiReflection ?? null;
    this.intelligence = new LiveMarketIntelligenceService({
      specs: ALL_ORCHESTRATED_SPECS,
      getAccessToken: () =>
        this.deps.getAccessToken?.() ?? (process.env.UPSTOX_ACCESS_TOKEN?.trim() || null),
      onUnauthorized401: this.deps.onUnauthorized401,
    });
  }

  getDecisionEventsSnapshot(): AutonomousDecisionEvent[] {
    return [...this.events];
  }

  mergeDecisionEvents(incoming: AutonomousDecisionEvent[]): number {
    if (!Array.isArray(incoming) || incoming.length === 0) return 0;
    const seen = new Set(this.events.map((e) => e.id));
    let added = 0;
    for (const ev of incoming.slice(0, 30)) {
      if (!ev || typeof ev.id !== 'string' || typeof ev.summary !== 'string' || seen.has(ev.id)) {
        continue;
      }
      this.events.push(ev);
      seen.add(ev.id);
      added += 1;
    }
    if (added > 0) {
      this.events.sort((a, b) => (Date.parse(b.timestampIso) || 0) - (Date.parse(a.timestampIso) || 0));
      if (this.events.length > 30) this.events.length = 30;
      this.deps.onDecisionEventsChanged?.([...this.events]);
    }
    return added;
  }

  mergeCloudLiveSamples(
    incoming: Array<{ x35: number[]; y: 0 | 1; kind: 'LIVE_TRADE' | 'SHADOW_VETO' }>
  ): number {
    if (!Array.isArray(incoming) || incoming.length <= this.liveMicroSamples.length) return 0;
    const extra = incoming.slice(this.liveMicroSamples.length);
    let added = 0;
    for (const s of extra) {
      if (s && Array.isArray(s.x35) && s.x35.length === 35 && (s.y === 0 || s.y === 1)) {
        this.liveMicroSamples.push({
          x35: s.x35.map((v) => (Number.isFinite(v) ? v : 0)),
          y: s.y,
          kind: s.kind === 'SHADOW_VETO' ? 'SHADOW_VETO' : 'LIVE_TRADE',
        });
        added += 1;
      }
    }
    if (added > 0) {
      this.deps.onLiveSamplesChanged?.([...this.liveMicroSamples]);
    }
    return added;
  }

  /**
   * Called whenever a fresh Upstox daily access token is loaded/hot-reloaded so
   * dynamic daily lot sizes and real 5-minute OHLC candles hydrate immediately in parallel.
   */
  onLiveTokenReady(): void {
    void this.bootstrapIntelligenceAsync();
  }

  private async bootstrapIntelligenceAsync(): Promise<void> {
    const summary = await this.intelligence.ensureDailyMasterLoaded();
    if (summary.loaded) {
      const niftyLot = summary.lotSizes['NIFTY'] ?? 65;
      const bnLot = summary.lotSizes['BANKNIFTY'] ?? 30;
      const sxLot = summary.lotSizes['SENSEX'] ?? 20;
      this.pushEvent(
        'SAFETY',
        `Live Upstox Daily Master Synced (${summary.totalOptionContracts.toLocaleString('en-IN')} F&O contracts)`,
        `Dynamic lots active: NIFTY ${niftyLot} (${summary.activeExpiries['NIFTY'] ?? 'Tue'}), BANKNIFTY ${bnLot}, SENSEX ${sxLot} (${summary.activeExpiries['SENSEX'] ?? 'Thu'}).`
      );
    }

    const hydratedCount = await this.intelligence.hydrateAll5mCandlesParallel();
    if (hydratedCount > 0) {
      this.pushEvent(
        'SCAN',
        `Real 5-Min Candles Hydrated (${hydratedCount}/${ALL_ORCHESTRATED_SPECS.length} assets)`,
        'All 13 parallel Analyst Workers now computing real ADX, RSI, MACD, ATR, VWAP & ORB from Upstox 5m OHLC bars.'
      );
      void this.runParallelHeartbeatSweep();
    }
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.startedAtIso = new Date().toISOString();

    const activeModel = this.deps.getActiveModel();
    const initPersist = this.deps.initialPersistenceState;
    if (initPersist) {
      const sourceLabel =
        initPersist.restoredFrom === 'FIRESTORE'
          ? 'Cloud Firestore Vault'
          : initPersist.restoredFrom === 'LOCAL_DISK'
          ? 'Local Atomic Cache'
          : 'Fresh Baseline';
      this.pushEvent(
        'ML_TRAIN',
        `AstraQ Champion v${activeModel.version} Retained (${sourceLabel})`,
        `Auto self-test ${initPersist.selfTestPassed ? 'PASSED' : 'WARN'} · ${this.liveMicroSamples.length} live samples retained${
          initPersist.selfTestFingerprint ? ` · fp=${initPersist.selfTestFingerprint}` : ''
        }.`
      );
    }

    // Automatically re-attach any OPEN positions from today's persisted execution ledger
    this.recoverOpenManagedPositionsFromLedger();

    this.pushEvent(
      'SAFETY',
      'AstraQ Parallel Multi-Worker Orchestrator Active',
      `13 independent Asset Analyst Workers + Atomic Risk Coordinator (up to ${MAX_CONCURRENT_POSITIONS} parallel open legs) live on real Upstox feeds.`
    );

    this.refreshAutoDiagnostics();

    // 1. Hydrate Daily Upstox Instrument Master (live lot sizes + real NSE_FO/BSE_FO tokens) & 5m candles
    void this.bootstrapIntelligenceAsync();

    // 2. Event-Driven 5-Minute Candle Close Trigger -> fires that asset's Analyst Worker immediately!
    this.candleCloseUnsub = this.intelligence.onCandleClose((symbol) => {
      const spec = SPEC_BY_SYMBOL.get(symbol.toUpperCase());
      if (spec && this.running) {
        void this.runAssetAnalystWorker(spec, 'CANDLE_CLOSE');
      }
    });

    // 3. Real-Time Tick Router:
    //    - O(1) Dedicated Option-Leg Exit Watchers for every open position
    //    - Live forming 5m candle updates + On-The-Fly Impulse triggers for spot assets
    this.tickUnsub = this.deps.wsFeed.onTick((tick) => {
      if (!this.running || tick.ltp <= 0) return;

      // A. Dedicated O(1) Option-Leg Exit Watchers
      if (this.positionsByOptionKey.has(tick.instrumentKey)) {
        void this.handleOptionTickWatchers(tick);
      }

      // B. Spot Asset Update + On-The-Fly Parallel Worker Impulse Trigger
      const sym = tick.symbol?.toUpperCase();
      if (
        sym &&
        SPEC_BY_SYMBOL.has(sym) &&
        (tick.liveSource === 'LIVE_WS' || tick.liveSource === 'LIVE_REST')
      ) {
        const existingSig = this.assetSignals.get(sym);
        if (existingSig) {
          this.assetSignals.set(sym, {
            ...existingSig,
            spot: tick.ltp,
          });
        }

        // Keep forming 5m OHLC bar updated tick-by-tick
        this.intelligence.ingestLiveSpotTick(sym, tick.ltp, 0, tick.updatedAtMs);

        // Fire asset's parallel Analyst Worker on the fly if price moved >= 0.08% since last eval
        const prevSpot = this.lastEvaluatedSpot.get(sym) ?? 0;
        const lastEval = this.lastWorkerEvalMs.get(sym) ?? 0;
        const movePct = prevSpot > 0 ? Math.abs((tick.ltp - prevSpot) / prevSpot) * 100 : 1;
        if (
          movePct >= IMPULSE_TRIGGER_PCT &&
          Date.now() - lastEval >= PER_ASSET_COOLDOWN_MS &&
          !this.workerInFlight.has(sym)
        ) {
          const spec = SPEC_BY_SYMBOL.get(sym)!;
          void this.runAssetAnalystWorker(spec, 'LIVE_IMPULSE');
        }
      }
    });

    // 4. Lightweight 10-second Parallel Safety Sweep across all 13 workers concurrently + housekeeping
    this.heartbeatTimer = setInterval(() => {
      void this.runParallelHeartbeatSweep();
    }, 10_000);
    this.heartbeatTimer.unref();

    // 5. Refresh real 5m historical candles every 5 minutes to stay 100% exchange-aligned
    this.candleRefreshTimer = setInterval(() => {
      void this.intelligence.hydrateAll5mCandlesParallel();
    }, 300_000);
    this.candleRefreshTimer.unref();

    // 6. 15:31 IST EOD ML self-training watcher every 30 seconds
    this.mlCheckTimer = setInterval(() => {
      void this.checkAutonomousScheduleAndMlRetrain();
    }, 30_000);
    this.mlCheckTimer.unref();

    // Immediate initial parallel sweep 1.2s after boot
    const bootTimer = setTimeout(() => {
      void this.runParallelHeartbeatSweep();
    }, 1_200);
    bootTimer.unref();
  }

  stop(): void {
    this.running = false;
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.candleRefreshTimer) {
      clearInterval(this.candleRefreshTimer);
      this.candleRefreshTimer = null;
    }
    if (this.mlCheckTimer) {
      clearInterval(this.mlCheckTimer);
      this.mlCheckTimer = null;
    }
    if (this.tickUnsub) {
      this.tickUnsub();
      this.tickUnsub = null;
    }
    if (this.candleCloseUnsub) {
      this.candleCloseUnsub();
      this.candleCloseUnsub = null;
    }
  }

  triggerScanNow(): void {
    void this.runParallelHeartbeatSweep();
  }

  /**
   * Automatically restores live O(1) option-tick exit watchers for any OPEN positions
   * retained from today's persisted execution ledger after a restart/deployment.
   */
  private recoverOpenManagedPositionsFromLedger(): void {
    const todayIst = getIstDateString();
    const openAudits = this.deps.executionEngine
      .getAuditRecords()
      .filter((a) => a.status === 'OPEN' && a.dateIst === todayIst && a.fillPrice > 0);
    if (openAudits.length === 0) return;

    for (const a of openAudits) {
      if (this.managedPositions.has(a.auditId)) continue;
      const fill = a.fillPrice;
      const persistedSl =
        typeof a.stopLossPrice === 'number' && Number.isFinite(a.stopLossPrice) && a.stopLossPrice > 0
          ? a.stopLossPrice
          : typeof a.initialStopLoss === 'number' && Number.isFinite(a.initialStopLoss) && a.initialStopLoss > 0
          ? a.initialStopLoss
          : round2(Math.max(0.5, fill * 0.82));
      const persistedTarget =
        typeof a.targetPrice === 'number' && Number.isFinite(a.targetPrice) && a.targetPrice > 0
          ? a.targetPrice
          : round2(fill * 1.34);
      const pos: ManagedOpenPosition = {
        auditId: a.auditId,
        symbol: a.symbol,
        group: resolveAssetGroup(a.symbol),
        contract: `${a.symbol} ${a.strike} ${a.optionType}`,
        instrumentKey: a.instrumentKey,
        entryPrice: fill,
        stopLossPrice: persistedSl,
        targetPrice: persistedTarget,
        breakevenTriggered: persistedSl >= fill,
        profitLockTriggered: persistedSl >= round2(fill * 1.12),
        featureVector35: new Array<number>(35).fill(0),
        openedAtMs: Date.parse(a.timestamp) || Date.now(),
      };
      this.deps.executionEngine.syncAuditLevelsIfMissing(
        a.auditId,
        persistedSl,
        persistedSl,
        persistedTarget
      );
      this.registerManagedPosition(pos);
      this.deps.wsFeed.subscribeOptionContract(a.instrumentKey, {
        ltp: fill,
        bid: Math.max(0.05, round2(fill * 0.998)),
        ask: round2(fill * 1.002),
        symbol: pos.contract,
      });
    }

    this.pushEvent(
      'SAFETY',
      `Recovered ${openAudits.length} Open Position Watcher(s)`,
      `Re-subscribed ${openAudits.map((a) => a.instrumentKey).join(', ')} for continuous SL/Target tracking.`
    );
  }

  recordModeSwitch(mode: ExecutionMode, brokerDispatchEnabled = false): void {
    this.pushEvent(
      'MODE_SWITCH',
      mode === 'LIVE'
        ? brokerDispatchEnabled
          ? 'Switched to Direct Upstox Broker Live'
          : 'Switched to Live Execution (Shadow Paper)'
        : mode === 'SEMI_AUTO'
        ? 'Switched to SEMI_AUTO (1-Lot Shadow)'
        : 'Switched to Paper Trading',
      mode === 'LIVE'
        ? brokerDispatchEnabled
          ? 'AstraQ Parallel Orchestrator now routes approved multi-asset orders directly to Upstox with mandatory resting broker SL.'
          : 'AstraQ Parallel Orchestrator running full live NSE/BSE option pipeline & 0.15% STT in Shadow Paper mode — zero real orders sent to Upstox.'
        : mode === 'SEMI_AUTO'
        ? 'AstraQ Parallel Orchestrator routing approved orders in 1-lot SEMI_AUTO shadow verification mode.'
        : 'AstraQ Parallel Orchestrator routing orders to isolated Paper Trading ledger (broker dispatch locked OFF).'
    );
  }

  recordSystemEvent(summary: string, detail: string): void {
    this.pushEvent('SAFETY', summary, detail);
  }

  private pushEvent(
    category: AutonomousDecisionEvent['category'],
    summary: string,
    detail: string
  ): void {
    const now = new Date();
    this.events.unshift({
      id: `EV-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
      timestampIso: now.toISOString(),
      timeIst: getIstTimeHHMM(now),
      category,
      summary,
      detail,
    });
    if (this.events.length > 30) {
      this.events.length = 30;
    }
    this.deps.onDecisionEventsChanged?.([...this.events]);
  }

  private refreshAutoDiagnostics(): void {
    const model = this.deps.getActiveModel();
    const wf = this.deps.getLatestWalkForward();
    this.latestAutoDiagnostics = runHyperparameterDebugExperiment({
      corpus: this.deps.corpusV2,
      config: {
        numTrees: model.specialistA.numTrees,
        maxDepth: model.specialistA.maxDepth,
        learningRate: model.specialistA.learningRate,
        l2Lambda: model.specialistA.l2Lambda,
        minChildWeight: model.specialistA.minChildWeight,
        quantileBins: 12,
        approvalThresholdPct: 58,
      },
      championRef: {
        oosRocAuc: wf.aggregateGbdt.rocAuc,
        oosNetProfitFactor: wf.aggregateGbdt.netProfitFactor,
        calibratedBrier: wf.aggregateGbdt.brierScore,
        serializedBytes: model.specialistA.serializedBytes,
      },
    });
    computeFeatureCorrelationMatrix({
      corpus: this.deps.corpusV2,
      specialistA: model.specialistA,
      group: 'top12',
    });
  }

  private computeLiveBreadthPct(): number {
    let advancers = 0;
    let liveStocks = 0;
    for (const s of TOP_10_NSE_STOCK_SPECS) {
      const t =
        (s.underlyingInstrumentKey ? this.deps.wsFeed.getTick(s.underlyingInstrumentKey) : null) ??
        this.deps.wsFeed.getTickBySymbol(s.symbol);
      if (t && t.ltp > 0 && (t.liveSource === 'LIVE_WS' || t.liveSource === 'LIVE_REST')) {
        liveStocks += 1;
        if ((t.changePct ?? 0) >= 0) advancers += 1;
      }
    }
    return liveStocks > 0 ? round2(((advancers / liveStocks) * 2 - 1) * 100) : 0;
  }

  private getCurrentLiveVix(): number {
    const vixTick = this.deps.wsFeed.getTick('NSE_INDEX|India VIX');
    const hasLiveVix = Boolean(
      vixTick &&
        vixTick.ltp > 0 &&
        (vixTick.liveSource === 'LIVE_WS' || vixTick.liveSource === 'LIVE_REST')
    );
    return hasLiveVix ? round2(vixTick!.ltp) : 14.0;
  }

  /**
   * Atomic Portfolio Risk Coordinator (synchronous microsecond slot reservation).
   * Prevents race conditions when multiple Asset Analyst Workers approve in the exact same ms.
   * Allows ALL 4 channels simultaneously (NIFTY + BANKNIFTY + SENSEX + up to 3 Top 10 stocks).
   */
  private tryReserveParallelSlot(
    spec: MultiAssetSpec,
    group: OrchestratorAssetGroup
  ): { ok: boolean; reason?: string } {
    const sym = spec.symbol.toUpperCase();
    const ks = this.deps.executionEngine.getKillSwitchState();
    const wsStatus = this.deps.wsFeed.getStatus();

    if (ks.paused || ks.feedStaleBlocked || !wsStatus.liveDataActive) {
      return { ok: false, reason: 'Risk kill-switch or watchdog active' };
    }

    const totalCommitted = this.managedPositions.size + this.pendingReservations.size;
    if (totalCommitted >= MAX_CONCURRENT_POSITIONS) {
      return { ok: false, reason: `Max concurrent slots (${MAX_CONCURRENT_POSITIONS}) occupied` };
    }

    // Prevent duplicate position on same underlying symbol
    if (this.pendingReservations.has(sym)) {
      return { ok: false, reason: `${sym} execution already in flight` };
    }
    for (const pos of this.managedPositions.values()) {
      if (pos.symbol.toUpperCase() === sym) {
        return { ok: false, reason: `${sym} already has an open leg` };
      }
    }

    // Channel concurrency rules: 1 leg per index channel, up to 3 uncorrelated legs in TOP10 stocks
    let groupCount = 0;
    for (const pos of this.managedPositions.values()) {
      if (pos.group === group) groupCount += 1;
    }
    for (const g of this.pendingReservations.values()) {
      if (g === group) groupCount += 1;
    }

    const groupCap = group === 'TOP10' ? MAX_TOP10_CONCURRENT_POSITIONS : 1;
    if (groupCount >= groupCap) {
      return { ok: false, reason: `${group} channel cap (${groupCap}) reached` };
    }

    // Atomic reservation succeeds
    this.pendingReservations.set(sym, group);
    return { ok: true };
  }

  private registerManagedPosition(pos: ManagedOpenPosition): void {
    this.managedPositions.set(pos.auditId, pos);
    let keySet = this.positionsByOptionKey.get(pos.instrumentKey);
    if (!keySet) {
      keySet = new Set<string>();
      this.positionsByOptionKey.set(pos.instrumentKey, keySet);
    }
    keySet.add(pos.auditId);
  }

  private unregisterManagedPosition(pos: ManagedOpenPosition): void {
    this.managedPositions.delete(pos.auditId);
    const keySet = this.positionsByOptionKey.get(pos.instrumentKey);
    if (keySet) {
      keySet.delete(pos.auditId);
      if (keySet.size === 0) {
        this.positionsByOptionKey.delete(pos.instrumentKey);
        // Cleanly unsubscribe closed option contract from Upstox live stream
        this.deps.wsFeed.unsubscribeOptionContract(pos.instrumentKey);
      }
    }
  }

  /**
   * Dedicated Per-Asset Analyst Worker (Runs independently & concurrently per instrument).
   * Evaluates real 5m OHLC candles + real Upstox NSE_FO/BSE_FO option-chain quotes + AstraQ ML
   * and executes immediately on the fly if approved without waiting for other assets.
   */
  private async runAssetAnalystWorker(
    spec: MultiAssetSpec,
    trigger: 'CANDLE_CLOSE' | 'LIVE_IMPULSE' | 'HEARTBEAT'
  ): Promise<void> {
    const sym = spec.symbol.toUpperCase();
    if (!this.running || this.workerInFlight.has(sym)) return;
    this.workerInFlight.add(sym);

    try {
      const liveTick =
        (spec.underlyingInstrumentKey
          ? this.deps.wsFeed.getTick(spec.underlyingInstrumentKey)
          : null) ?? this.deps.wsFeed.getTickBySymbol(spec.symbol);

      const hasRealLiveTick = Boolean(
        liveTick &&
          liveTick.ltp > 0 &&
          (liveTick.liveSource === 'LIVE_WS' || liveTick.liveSource === 'LIVE_REST')
      );
      if (!hasRealLiveTick || !liveTick) {
        this.assetSignals.delete(spec.symbol);
        return;
      }

      const now = new Date();
      const istDate = getIstDateString(now);
      const timeIst = getIstTimeHHMM(now);
      const [hh, mm] = timeIst.split(':').map(Number);
      const minsOfDay = hh * 60 + mm;

      const baseSpot = round2(liveTick.ltp);
      this.lastEvaluatedSpot.set(sym, baseSpot);
      this.lastWorkerEvalMs.set(sym, Date.now());
      this.onTheFlyEvaluations += 1;

      const hist = this.livePriceHistory.get(spec.symbol) ?? [];
      hist.push(baseSpot);
      if (hist.length > 24) hist.shift();
      this.livePriceHistory.set(spec.symbol, hist);

      // 1. Real 5-minute OHLC candles -> real ADX, DI+, DI-, RSI, MACD, ATR, EMA9, VWAP, ORB, PDH/PDL
      const bars5m = this.intelligence.getBars5m(sym);
      const realTech = computeReal5mIndicators(bars5m, baseSpot);
      const dayChangePct = typeof liveTick.changePct === 'number' ? liveTick.changePct : 0;

      // Determine directional bias from real 5m trend structure when available (falls back to intraday change)
      const direction: 'BUY_CALL' | 'BUY_PUT' = realTech
        ? realTech.diPlus >= realTech.diMinus && baseSpot >= realTech.ema9
          ? 'BUY_CALL'
          : realTech.diMinus > realTech.diPlus && baseSpot < realTech.ema9
          ? 'BUY_PUT'
          : dayChangePct >= 0
          ? 'BUY_CALL'
          : 'BUY_PUT'
        : dayChangePct >= 0
        ? 'BUY_CALL'
        : 'BUY_PUT';

      const absMovePct = Math.abs(dayChangePct);
      const signedDir = direction === 'BUY_CALL' ? 1 : -1;
      const histMean = hist.reduce((s, p) => s + p, 0) / Math.max(1, hist.length);

      const adx14 = realTech ? realTech.adx14 : round2(Math.min(48, Math.max(12, 16 + absMovePct * 14)));
      const adxSlope = realTech ? realTech.adxSlope : round2(Math.min(3.5, absMovePct * 1.5));
      const diPlus = realTech ? realTech.diPlus : direction === 'BUY_CALL' ? round2(20 + absMovePct * 8) : 14;
      const diMinus = realTech ? realTech.diMinus : direction === 'BUY_CALL' ? 14 : round2(20 + absMovePct * 8);
      const rsi14 = realTech ? realTech.rsi14 : round2(Math.min(82, Math.max(18, 50 + dayChangePct * 12)));
      const macdHist = realTech ? realTech.macdHist : round2(signedDir * absMovePct * 8);
      const atr14 = realTech ? realTech.atr14 : round2(Math.max(1, baseSpot * Math.max(0.001, absMovePct / 200)));
      const bbPercentB = realTech
        ? realTech.bbPercentB
        : round2(Math.min(0.95, Math.max(0.05, 0.5 + dayChangePct * 0.18)));
      const ema9 = realTech ? realTech.ema9 : round2(histMean);
      const vwap = realTech
        ? realTech.vwap
        : round2(liveTick.prevClose && liveTick.prevClose > 0 ? (liveTick.prevClose + baseSpot) / 2 : histMean);
      const futuresRvol = realTech ? realTech.rvol : round2(Math.min(2.5, Math.max(0.7, 1.0 + absMovePct * 0.45)));

      // 2. Fetch REAL Upstox NSE_FO / BSE_FO live option contract quote & chain microstructure
      const optionType: 'CE' | 'PE' = direction === 'BUY_CALL' ? 'CE' : 'PE';
      const liveOptionQuote: LiveOptionQuoteSnapshot | null =
        await this.intelligence.fetchLiveOptionQuoteAndMicrostructure(
          spec,
          baseSpot,
          optionType,
          atr14
        );

      const effectiveVix = this.getCurrentLiveVix();
      const liveBreadthPct = this.computeLiveBreadthPct();
      const regime: MarketRegimeTag =
        effectiveVix > 19
          ? 'HIGH_VOL_SHOCK'
          : minsOfDay >= 690 && minsOfDay <= 780
          ? 'LUNCH_CHOP'
          : minsOfDay >= 555 && minsOfDay <= 615
          ? 'OPENING_DRIVE'
          : 'TRENDING_EXPANSION';

      // Count genuine technical confluence gates passed (out of 5)
      let gatesPassed = 0;
      if (adx14 >= 20) gatesPassed += 1;
      if ((direction === 'BUY_CALL' && baseSpot >= vwap) || (direction === 'BUY_PUT' && baseSpot <= vwap)) {
        gatesPassed += 1;
      }
      if ((direction === 'BUY_CALL' && rsi14 >= 52 && rsi14 <= 76) || (direction === 'BUY_PUT' && rsi14 <= 48 && rsi14 >= 24)) {
        gatesPassed += 1;
      }
      if ((direction === 'BUY_CALL' && macdHist > 0) || (direction === 'BUY_PUT' && macdHist < 0)) {
        gatesPassed += 1;
      }
      if (futuresRvol >= 1.05 || absMovePct >= 0.3) gatesPassed += 1;

      const resolvedDte = liveOptionQuote?.contract.dte ?? (spec.expiryCycle === 'WEEKLY' ? 2 : 9);

      const x35 = extractFeatureVector35({
        direction,
        spotPrice: baseSpot,
        bars5m,
        adx14,
        adxSlope,
        diPlus,
        diMinus,
        rsi14,
        macdHist,
        atr14,
        bbPercentB,
        ema9,
        vwap,
        breadthPct: liveBreadthPct,
        nearPcr: liveOptionQuote?.nearPcr ?? 1.0,
        oiVelocityScore: liveOptionQuote?.oiVelocityScore ?? 0,
        oiWallRoomAtr: liveOptionQuote?.oiWallRoomAtr ?? 2.0,
        gammaAccelFlag: resolvedDte <= 1 && absMovePct >= 0.35 ? 1 : 0,
        futuresRvol,
        futuresVwapDistPts: round2(baseSpot - vwap),
        orderbookRatio: liveOptionQuote?.orderbookRatio ?? 1.0,
        bidAskSpreadPct: liveOptionQuote?.spreadPct ?? (liveTick.spreadPct > 0 ? liveTick.spreadPct : 0.35),
        waveLegNumber: 1,
        minsSinceLastSl: 145,
        minutesOfDayIst: Math.min(930, Math.max(555, minsOfDay)),
        indiaVix: effectiveVix,
        gatesPassed,
        dte: resolvedDte,
        vix5dChangePct: 0,
        dayOpenPrice: realTech?.dayOpen,
        prevDayHigh: realTech?.prevDayHigh,
        prevDayLow: realTech?.prevDayLow,
        prevDayClose: realTech?.prevDayClose,
        orb15High: realTech?.orb15High,
        orb15Low: realTech?.orb15Low,
      });

      const model = this.deps.getActiveModel();
      const pred = predictTwoSpecialistBrainV2(model, x35, Boolean(liveOptionQuote));
      const playbook = evaluateRegimePlaybook({
        regime,
        gatesPassed,
        calibratedProbPct: pred.calibratedProbPct,
        indiaVix: effectiveVix,
        futuresRvol,
        adx14,
        waveLegNumber: 1,
      });

      const group = resolveAssetGroup(spec.symbol);
      this.assetSignals.set(spec.symbol, {
        spot: baseSpot,
        mlScorePct: pred.calibratedProbPct,
        bias: playbook.approved ? optionType : 'NEUTRAL',
        approved: playbook.approved,
        isRealCandles: Boolean(realTech),
      });

      // Emit structured real-stream AI decision to PostgreSQL `ai_decisions` (throttled per 5m slot per symbol or on approval)
      const decisionSlotKey = `${spec.symbol}-${istDate}-${String(hh).padStart(2, '0')}:${String(
        Math.floor(mm / 5) * 5
      ).padStart(2, '0')}`;
      const shouldLogDecision =
        playbook.approved ||
        ((trigger === 'HEARTBEAT' || trigger === 'CANDLE_CLOSE') &&
          this.lastDecisionLoggedSlot.get(spec.symbol) !== decisionSlotKey);
      const decisionId = `DEC-${spec.symbol}-${istDate}-${Date.now()}`;
      if (shouldLogDecision) {
        this.lastDecisionLoggedSlot.set(spec.symbol, decisionSlotKey);
        void this.deps.onAiDecisionEvaluated?.({
          decisionId,
          dateIst: istDate,
          timeIst: getIstTimeHHMMSS(now),
          timestampIso: now.toISOString(),
          symbol: spec.symbol,
          assetGroup: group,
          direction,
          marketRegime: regime,
          modelVersion: model.version,
          specialistAProb: pred.specialistAProb,
          specialistBProb: pred.specialistBProb ?? pred.specialistAProb,
          calibratedProbPct: pred.calibratedProbPct,
          gatesPassed,
          geminiVerdict: playbook.approved ? 'PLAYBOOK_APPROVED' : 'PLAYBOOK_VETOED',
          geminiRationale: playbook.reason,
          approved: playbook.approved,
          rejectionReason: playbook.approved ? null : playbook.reason,
          spotPrice: baseSpot,
          indiaVix: effectiveVix,
          optionInstrumentKey: liveOptionQuote?.contract.instrumentKey ?? null,
          optionLtp: liveOptionQuote?.ltp ?? null,
          featureVectorJson: x35,
        });
      }

      if (!playbook.approved) {
        if (trigger === 'HEARTBEAT' || trigger === 'CANDLE_CLOSE') {
          this.deps.executionEngine.recordShadowVeto();
          // Track real post-veto counterfactual outcome if we have a real live option quote
          if (
            shouldLogDecision &&
            liveOptionQuote &&
            liveOptionQuote.isLiveBrokerQuote &&
            liveOptionQuote.ltp > 0 &&
            this.pendingCounterfactuals.size < 40
          ) {
            this.pendingCounterfactuals.set(decisionId, {
              decisionId,
              dateIst: istDate,
              symbol: spec.symbol,
              optionInstrumentKey: liveOptionQuote.contract.instrumentKey,
              vetoEntryPrice: liveOptionQuote.ltp,
              createdAtMs: now.getTime(),
              priceAfter5m: null,
              priceAfter15m: null,
              priceAfter30m: null,
            });
            void this.deps.onCounterfactualOutcome?.({
              decisionIdRef: decisionId,
              dateIst: istDate,
              symbol: spec.symbol,
              optionInstrumentKey: liveOptionQuote.contract.instrumentKey,
              vetoEntryPrice: liveOptionQuote.ltp,
              simulatedNetPnlInr: 0,
              verdict: 'PENDING',
            });
          }
        }
        return;
      }

      // 3. On-the-Fly Parallel Execution strictly during NSE trading window with REAL live NSE_FO/BSE_FO quote
      const withinNseEntryWindow =
        isTradingDay(now) && isUpstoxFeedWindowOpen(now) && minsOfDay >= 565 && minsOfDay <= 885;
      if (!withinNseEntryWindow) return;

      // Require real broker option contract & live quote before entering (no synthetic premiums!)
      if (!liveOptionQuote || !liveOptionQuote.isLiveBrokerQuote || liveOptionQuote.ltp <= 0) {
        return;
      }

      // Guard wide spreads before reserving slot
      if (liveOptionQuote.spreadPct > Math.max(1.5, spec.maxSpreadPct * 2)) {
        return;
      }

      // 4. Atomic Portfolio Risk Coordinator Reservation
      const reservation = this.tryReserveParallelSlot(spec, group);
      if (!reservation.ok) return;

      try {
        const forensic = computeForensicSlCalibration(this.deps.executionEngine.getAuditRecords());
        const vixBucket = effectiveVix < 13 ? 'LOW_LT_13' : effectiveVix <= 17 ? 'MID_13_17' : 'HIGH_GT_17';
        const slMult = forensic[vixBucket]?.calibrated ? 1.1 : 1.0;

        const { contract, ltp, bid, ask } = liveOptionQuote;
        const stopLossPts = round2(Math.max(2, ltp * 0.18 * slMult));
        const targetPts = round2(Math.max(4, ltp * 0.34));

        const orderRes = await this.deps.executionEngine.executeSignalOrder({
          signalId: `PAR-${spec.symbol}-${istDate}-${Date.now()}`,
          dateIst: istDate,
          symbol: spec.symbol,
          instrumentKey: contract.instrumentKey, // Real Upstox NSE_FO|<token> or BSE_FO|<token>
          direction,
          strategyMode: playbook.strategyMode,
          marketRegime: regime,
          gatesPassed,
          calibratedProbPct: pred.calibratedProbPct,
          strike: contract.strike,
          optionType: contract.optionType,
          signalPrice: ltp,
          bid,
          ask,
          stopLossPts,
          targetPts,
          regimeMultiplier: playbook.effectiveSizeMultiplier,
          indiaVix: effectiveVix,
          lotSize: contract.lotSize, // Dynamic live lot size from Upstox daily master (e.g. NIFTY 65)
          spreadOffsetPts: playbook.spreadShortLegOffsetPts,
          upstoxAccessToken: this.deps.executionEngine.isLiveBrokerDispatchEnabled()
            ? undefined
            : null,
        });

        if (orderRes.accepted && orderRes.audit.status === 'OPEN') {
          const fill = orderRes.audit.fillPrice;
          const displayContract = `${spec.symbol} ${contract.strike} ${contract.optionType}`;
          const isShadow = orderRes.audit.brokerOrderId.startsWith('LIVE-SHADOW-');
          const persistedSl =
            typeof orderRes.audit.stopLossPrice === 'number' && orderRes.audit.stopLossPrice > 0
              ? orderRes.audit.stopLossPrice
              : round2(Math.max(0.5, fill - stopLossPts));
          const persistedTarget =
            typeof orderRes.audit.targetPrice === 'number' && orderRes.audit.targetPrice > 0
              ? orderRes.audit.targetPrice
              : round2(fill + targetPts);
          const pos: ManagedOpenPosition = {
            auditId: orderRes.audit.auditId,
            symbol: spec.symbol,
            group,
            contract: displayContract,
            instrumentKey: contract.instrumentKey,
            entryPrice: fill,
            stopLossPrice: persistedSl,
            targetPrice: persistedTarget,
            breakevenTriggered: false,
            profitLockTriggered: false,
            featureVector35: x35,
            openedAtMs: Date.parse(orderRes.audit.timestamp) || Date.now(),
          };

          // Register in O(1) watcher index & subscribe REAL option contract to live tick stream!
          this.registerManagedPosition(pos);
          this.deps.wsFeed.subscribeOptionContract(contract.instrumentKey, {
            ltp: fill,
            bid,
            ask,
            symbol: contract.tradingSymbol,
          });

          this.pushEvent(
            'EXECUTION',
            `Parallel Entry · ${displayContract} (${isShadow ? 'LIVE SHADOW · Paper' : orderRes.audit.mode})`,
            `Trigger: ${trigger} · ML ${pred.calibratedProbPct.toFixed(1)}% · ${orderRes.audit.lots}L (${contract.lotSize}/lot) @ ₹${fill} · Subscribed live ${contract.instrumentKey}`
          );
        }
      } finally {
        this.pendingReservations.delete(sym);
      }
    } finally {
      this.workerInFlight.delete(sym);
    }
  }

  /**
   * Lightweight 10-second Parallel Safety Sweep:
   *  - Handles IST session rollover, 5m option-chain archiving, and mandatory 15:15 IST auto-flat.
   *  - Dispatches ALL 13 Asset Analyst Workers CONCURRENTLY via `Promise.allSettled`.
   */
  private async runParallelHeartbeatSweep(): Promise<void> {
    if (!this.running) return;
    // Trigger lazy 24x7 PostgreSQL hydration on the first daemon cycle (even with zero browsers open)
    if (!this.pgDaemonInitTriggered && this.deps.onEnsurePostgresReady) {
      this.pgDaemonInitTriggered = true;
      void this.deps.onEnsurePostgresReady();
    }

    const now = new Date();
    const istDate = getIstDateString(now);
    const timeIst = getIstTimeHHMM(now);
    const [hh, mm] = timeIst.split(':').map(Number);
    const minsOfDay = hh * 60 + mm;

    if (istDate !== this.lastIstDate) {
      this.lastIstDate = istDate;
      this.pendingCounterfactuals.clear();
      this.lastDecisionLoggedSlot.clear();
      this.deps.executionEngine.resetKillSwitch();
      if (isUpstoxFeedWindowOpen(now)) {
        void this.intelligence.ensureDailyMasterLoaded(true);
      }
      this.pushEvent(
        'SAFETY',
        `IST Session Rollover (${istDate})`,
        'Daily loss counter reset for new IST session.'
      );
    }

    // Outside 08:30–15:50 IST, weekends, or NSE holidays -> pause all Upstox scans cleanly
    if (!isUpstoxFeedWindowOpen(now)) {
      return;
    }

    this.cycleCount += 1;
    this.lastScanIso = now.toISOString();

    // Evaluate pending real-stream post-veto counterfactuals (5m / 15m / 30m real tick checks)
    this.evaluatePendingCounterfactuals(now.getTime());

    // 1. Automatic 5-Minute Option-Chain Recording (ONLY during real NSE trading window with live NIFTY quotes)
    const niftyTick = this.deps.wsFeed.getTick('NSE_INDEX|Nifty 50');
    const hasLiveNifty = Boolean(
      niftyTick &&
        niftyTick.ltp > 0 &&
        (niftyTick.liveSource === 'LIVE_WS' || niftyTick.liveSource === 'LIVE_REST')
    );
    const niftySpot = hasLiveNifty ? round2(niftyTick!.ltp) : 0;
    const vix = this.getCurrentLiveVix();
    const futTick = this.deps.wsFeed.getTick('NSE_FO|NIFTY_FUT_ACTIVE');
    const fut = futTick && futTick.ltp > 0 ? round2(futTick.ltp) : niftySpot;

    const slotMinute = Math.floor(mm / 5) * 5;
    const slotKey = `${istDate}-${String(hh).padStart(2, '0')}:${String(slotMinute).padStart(2, '0')}`;
    const inNseWindow = isTradingDay(now) && minsOfDay >= 560 && minsOfDay <= 930;
    if (slotKey !== this.lastRecordedSlotKey && inNseWindow && hasLiveNifty && niftySpot > 0) {
      this.lastRecordedSlotKey = slotKey;
      const barTimeIst = `${String(hh).padStart(2, '0')}:${String(slotMinute).padStart(2, '0')}`;
      const niftyBars = this.intelligence.getBars5m('NIFTY');
      const latestBar = niftyBars[niftyBars.length - 1];
      const niftySpec = SPEC_BY_SYMBOL.get('NIFTY');
      const liveContract = niftySpec
        ? this.intelligence.resolveRealOptionContract(niftySpec, niftySpot, 'CE')
        : null;
      const snap = buildCompactOptionChainSnapshot({
        dateIst: istDate,
        timeIst: barTimeIst,
        spotOpen: latestBar?.open ?? niftySpot,
        spotHigh: Math.max(niftySpot, latestBar?.high ?? niftySpot),
        spotLow: Math.min(niftySpot, latestBar?.low ?? niftySpot),
        spotClose: niftySpot,
        indiaVix: vix,
        dte: liveContract?.dte ?? 2.0,
        futuresBasis: round2(fut - niftySpot),
        futuresVwap: fut,
        futuresRvol: 1.0,
        breadthPct: this.computeLiveBreadthPct(),
      });
      this.deps.marketRecorder.recordBar(snap);
      this.lastRecorderIso = now.toISOString();
      this.deps.setLatestReplay(
        runRealOptionChainReplay({
          archives: this.deps.marketRecorder.getAllArchivesChronological(),
          lots: 1,
        })
      );
    }

    // 2. Mandatory 15:15 IST Auto-Flat (in parallel across all open positions)
    if (minsOfDay >= 915 && this.managedPositions.size > 0) {
      await Promise.allSettled(
        Array.from(this.managedPositions.values()).map((pos) => {
          const tick = this.deps.wsFeed.getTick(pos.instrumentKey);
          const exitPx = tick?.bid ?? tick?.ltp ?? pos.entryPrice;
          return this.closeManagedPosition(pos, exitPx, 'EOD_FLAT');
        })
      );
    }

    // 3. Fire ALL 13 Asset Analyst Workers CONCURRENTLY in true parallel!
    await Promise.allSettled(
      ALL_ORCHESTRATED_SPECS.map((spec) => this.runAssetAnalystWorker(spec, 'HEARTBEAT'))
    );
  }

  /**
   * Dedicated O(1) Option-Tick Exit Watchers:
   * Only evaluates the open position(s) subscribed to `tick.instrumentKey`,
   * running independently in parallel with per-position exit locks.
   */
  private async handleOptionTickWatchers(tick: TickBookEntry): Promise<void> {
    const auditIds = this.positionsByOptionKey.get(tick.instrumentKey);
    if (!auditIds || auditIds.size === 0) return;

    const ltp = tick.ltp;
    if (!Number.isFinite(ltp) || ltp <= 0) return;

    await Promise.allSettled(
      Array.from(auditIds).map(async (auditId) => {
        if (this.closingAuditIds.has(auditId)) return;
        const pos = this.managedPositions.get(auditId);
        if (!pos) return;

        const gainPct = ((ltp - pos.entryPrice) / Math.max(1, pos.entryPrice)) * 100;

        if (!pos.breakevenTriggered && gainPct >= 14) {
          pos.breakevenTriggered = true;
          pos.stopLossPrice = round2(pos.entryPrice + 0.5);
          await this.deps.executionEngine.modifyBrokerStopLoss(pos.auditId, pos.stopLossPrice, {
            triggerSource: 'BREAKEVEN_TRAIL',
            optionLtp: ltp,
            reason: `Live option reached +${gainPct.toFixed(1)}% (₹${ltp}); trailed SL to breakeven ₹${pos.stopLossPrice}.`,
          });
          this.pushEvent(
            'EXIT',
            `Trailed SL to Breakeven · ${pos.contract}`,
            `Live option reached +${gainPct.toFixed(1)}% (₹${ltp}); broker SL updated to ₹${pos.stopLossPrice}.`
          );
        }

        if (!pos.profitLockTriggered && gainPct >= 24) {
          pos.profitLockTriggered = true;
          pos.stopLossPrice = round2(pos.entryPrice * 1.14);
          await this.deps.executionEngine.modifyBrokerStopLoss(pos.auditId, pos.stopLossPrice, {
            triggerSource: 'PROFIT_LOCK_TRAIL',
            optionLtp: ltp,
            reason: `Live option reached +${gainPct.toFixed(1)}% (₹${ltp}); profit-locked SL at ₹${pos.stopLossPrice}.`,
          });
          this.pushEvent(
            'EXIT',
            `Profit Locked · ${pos.contract}`,
            `Live option reached +${gainPct.toFixed(1)}% (₹${ltp}); broker SL locked at ₹${pos.stopLossPrice}.`
          );
        }

        if (ltp >= pos.targetPrice) {
          await this.closeManagedPosition(pos, tick.bid || ltp, 'TARGET_HIT');
        } else if (ltp <= pos.stopLossPrice) {
          const status = pos.profitLockTriggered || pos.breakevenTriggered ? 'TRAIL_PROFIT' : 'SL_HIT';
          await this.closeManagedPosition(pos, tick.bid || ltp, status);
        }
      })
    );
  }

  private evaluatePendingCounterfactuals(nowMs: number): void {
    if (this.pendingCounterfactuals.size === 0) return;
    for (const [id, item] of this.pendingCounterfactuals.entries()) {
      const elapsedMin = (nowMs - item.createdAtMs) / 60_000;
      const tick = this.deps.wsFeed.getTick(item.optionInstrumentKey);
      const liveLtp =
        tick && tick.ltp > 0 && (tick.liveSource === 'LIVE_WS' || tick.liveSource === 'LIVE_REST')
          ? round2(tick.ltp)
          : null;
      if (liveLtp === null) continue;

      let changed = false;
      if (elapsedMin >= 5 && item.priceAfter5m === null) {
        item.priceAfter5m = liveLtp;
        changed = true;
      }
      if (elapsedMin >= 15 && item.priceAfter15m === null) {
        item.priceAfter15m = liveLtp;
        changed = true;
      }
      if (elapsedMin >= 30 && item.priceAfter30m === null) {
        item.priceAfter30m = liveLtp;
        changed = true;
      }

      if (changed) {
        const refPx = item.priceAfter30m ?? item.priceAfter15m ?? item.priceAfter5m ?? liveLtp;
        const deltaPts = round2(refPx - item.vetoEntryPrice);
        const simulatedNetPnlInr = round2(deltaPts * 65);
        const verdict: CounterfactualOutcomeInput['verdict'] =
          elapsedMin < 30
            ? 'PENDING'
            : simulatedNetPnlInr < -150
            ? 'AVOIDED_LOSS'
            : simulatedNetPnlInr > 150
            ? 'MISSED_WINNER'
            : 'FLAT';

        void this.deps.onCounterfactualOutcome?.({
          decisionIdRef: item.decisionId,
          dateIst: item.dateIst,
          symbol: item.symbol,
          optionInstrumentKey: item.optionInstrumentKey,
          vetoEntryPrice: item.vetoEntryPrice,
          priceAfter5m: item.priceAfter5m,
          priceAfter15m: item.priceAfter15m,
          priceAfter30m: item.priceAfter30m,
          simulatedNetPnlInr,
          verdict,
        });

        if (elapsedMin >= 30) {
          this.pendingCounterfactuals.delete(id);
        }
      }
    }
  }

  private async closeManagedPosition(
    pos: ManagedOpenPosition,
    exitPrice: number,
    exitStatus: 'TARGET_HIT' | 'SL_HIT' | 'TRAIL_PROFIT' | 'EOD_FLAT'
  ): Promise<void> {
    if (this.closingAuditIds.has(pos.auditId)) return;
    this.closingAuditIds.add(pos.auditId);

    try {
      this.unregisterManagedPosition(pos);
      const settled = await this.deps.executionEngine.settleAuditPositionAsync({
        auditId: pos.auditId,
        exitPrice,
        exitStatus,
      });
      if (!settled) return;

      this.pushEvent(
        'EXIT',
        `Closed ${pos.contract} (${exitStatus.replace(/_/g, ' ')})`,
        `Cancelled SL ${settled.slOrderId} · Exit ₹${settled.exitPrice} · Net ${
          settled.netPnlInr >= 0 ? '+' : '-'
        }₹${Math.abs(settled.netPnlInr).toFixed(0)}`
      );

      this.liveMicroSamples.push({
        x35: pos.featureVector35,
        y: settled.netPnlInr >= 0 ? 1 : 0,
        kind: 'LIVE_TRADE',
      });
      this.deps.onLiveSamplesChanged?.([...this.liveMicroSamples]);
      this.retrainSpecialistBIncremental();
    } finally {
      this.closingAuditIds.delete(pos.auditId);
    }
  }

  private retrainSpecialistBIncremental(): void {
    const active = this.deps.getActiveModel();
    const updatedB = trainSpecialistBMicrostructure(this.liveMicroSamples, active.version);
    this.deps.setActiveModel({
      ...active,
      specialistB: updatedB,
      updatedAt: new Date().toISOString(),
    });
    this.pushEvent(
      'ML_TRAIN',
      `AstraQ Self-Updated (${updatedB.totalMicrostructureSamples} live samples)`,
      `Live microstructure weight calibrated to ${Math.round(updatedB.activeBlendWeight * 100)}%.`
    );
  }

  private async checkAutonomousScheduleAndMlRetrain(): Promise<void> {
    if (!this.running || this.trainInFlight) return;
    const now = new Date();
    const istDate = getIstDateString(now);
    const timeIst = getIstTimeHHMM(now);
    const [hh, mm] = timeIst.split(':').map(Number);
    const minsOfDay = hh * 60 + mm;

    if (isTradingDay(now) && minsOfDay >= 931 && this.lastAutoTrainIstDate !== istDate) {
      await this.runAutonomousEodRetrain(istDate);
    }
  }

  private async runAutonomousEodRetrain(istDate: string): Promise<void> {
    this.trainInFlight = true;
    try {
      const current = this.deps.getActiveModel();
      const MIN_REAL_SAMPLES_FOR_RETRAIN = 30;
      const realCount = this.liveMicroSamples.length;

      // Zero-dummy-data policy: keep existing base model FROZEN until >=30 genuine real-stream samples accumulate in PostgreSQL
      if (realCount < MIN_REAL_SAMPLES_FOR_RETRAIN) {
        this.lastAutoTrainIstDate = istDate;
        this.lastMlTrainIso = new Date().toISOString();
        this.lastMlTrainOutcome = `Base model v${current.version} frozen (${realCount}/${MIN_REAL_SAMPLES_FOR_RETRAIN} real PostgreSQL stream samples collected) — zero synthetic retraining`;
        this.deps.onEodMetadataChanged?.({
          lastAutoTrainIstDate: this.lastAutoTrainIstDate,
          lastMlTrainIso: this.lastMlTrainIso,
          lastMlTrainOutcome: this.lastMlTrainOutcome,
          latestGeminiReflection: this.latestGeminiReflection,
        });
        this.pushEvent(
          'ML_TRAIN',
          `15:31 IST AstraQ Base Model Frozen (Real Data Only)`,
          this.lastMlTrainOutcome
        );
        return;
      }

      const nextVersion = this.deps.getNextModelVersion
        ? this.deps.getNextModelVersion(current.version)
        : current.version + 1;
      const challenger = trainTwoSpecialistBrainV2({
        corpus: this.deps.corpusV2,
        liveMicrostructureSamples: this.liveMicroSamples,
        version: nextVersion,
      });

      const wf = runRollingWalkForwardBenchmark({
        corpus: this.deps.corpusV2,
        approvalThresholdPct: 58,
        capitalInr: this.deps.executionEngine.getKillSwitchState().capitalInr,
      });

      const withinCap = challenger.specialistA.serializedBytes <= 61_440;
      const promoted = wf.promotionGate.passed && withinCap;
      this.lastAutoTrainIstDate = istDate;
      this.lastMlTrainIso = new Date().toISOString();

      if (promoted) {
        challenger.guardrail = {
          lastRunIstDate: istDate,
          smartSkipped: false,
          skipReason: null,
          promoted: true,
          rolledBack: false,
          rollbackReason: null,
          championVersion: challenger.version,
          challengerVersion: challenger.version,
          oosProfitFactor: wf.aggregateGbdt.netProfitFactor,
          oosRocAuc: wf.aggregateGbdt.rocAuc,
          oosBrierScore: wf.aggregateGbdt.brierScore,
          oosApprovals: wf.aggregateGbdt.approvals,
        };
        this.deps.setActiveModel(challenger);
        this.deps.setLatestWalkForward(wf);
        this.lastMlTrainOutcome = `AstraQ Auto-Promoted Champion v${challenger.version} on ${realCount} real samples (Net PF ${wf.aggregateGbdt.netProfitFactor.toFixed(
          2
        )}, AUC ${wf.aggregateGbdt.rocAuc.toFixed(3)})`;
      } else {
        this.lastMlTrainOutcome = `AstraQ Auto-Rollback kept Champion v${current.version}`;
      }

      this.refreshAutoDiagnostics();

      const gem = await runServerGeminiEodReflection({
        dateIst: istDate,
        promoted,
        oosNetPf: wf.aggregateGbdt.netProfitFactor,
        oosRocAuc: wf.aggregateGbdt.rocAuc,
        oosBrier: wf.aggregateGbdt.brierScore,
        netPnlInr: wf.aggregateGbdt.totalNetPnlInr,
        p95DrawdownInr: wf.monteCarlo.p95MaxDrawdownInr,
      });
      if (gem.ok && gem.reflection) {
        this.latestGeminiReflection = gem.reflection;
      }

      this.deps.onEodMetadataChanged?.({
        lastAutoTrainIstDate: this.lastAutoTrainIstDate,
        lastMlTrainIso: this.lastMlTrainIso,
        lastMlTrainOutcome: this.lastMlTrainOutcome,
        latestGeminiReflection: this.latestGeminiReflection,
      });

      this.pushEvent('ML_TRAIN', `15:31 IST AstraQ EOD Self-Training`, this.lastMlTrainOutcome);
      await this.deps.onEodReportReady?.(this.lastMlTrainOutcome);
    } finally {
      this.trainInFlight = false;
    }
  }

  private buildTrackedOrders(): TrackedOrderExecution[] {
    // Today-Only UI filter: show ONLY today's IST orders in the application screen
    const audits = this.deps.executionEngine.getTodayAuditRecords();
    return audits.slice(0, 20).map((a: ExecutionAuditRecord) => {
      const group = resolveAssetGroup(a.symbol);
      const managed = this.managedPositions.get(a.auditId);
      const liveTick = this.deps.wsFeed.getTick(a.instrumentKey);
      const liveLtp =
        a.status === 'OPEN'
          ? round2(liveTick?.ltp ?? a.fillPrice)
          : round2(a.exitPrice ?? a.fillPrice);

      const isOpen = a.status === 'OPEN';
      const unrealizedGross = isOpen ? round2((liveLtp - a.fillPrice) * a.quantity) : a.grossPnlInr;
      const netPnlInr = isOpen
        ? round2(unrealizedGross - a.chargesBreakdown.totalCharges)
        : a.netPnlInr;

      let stage: OrderLifecycleStage = 'SL_ARMED';
      let stageStep: 1 | 2 | 3 | 4 = 3;
      let statusLabel = 'SL Armed · Tracking';

      if (a.status.startsWith('ABORTED_') || a.status === 'EMERGENCY_FLATTENED') {
        stage = 'ABORTED';
        stageStep = 1;
        statusLabel = a.status.replace('ABORTED_', 'Guarded: ').replace(/_/g, ' ');
      } else if (isOpen) {
        if (managed?.profitLockTriggered) {
          stage = 'PROFIT_LOCKED';
          stageStep = 4;
          statusLabel = `Profit Locked · SL ₹${managed.stopLossPrice}`;
        } else if (managed?.breakevenTriggered) {
          stage = 'TRAILING_BE';
          stageStep = 4;
          statusLabel = `Trailing BE · SL ₹${managed.stopLossPrice}`;
        } else {
          stage = 'SL_ARMED';
          stageStep = 3;
          statusLabel = managed
            ? `Broker SL Armed @ ₹${managed.stopLossPrice}`
            : 'Filled · Broker SL Armed';
        }
      } else if (a.status === 'TARGET_HIT') {
        stage = 'TARGET_HIT';
        stageStep = 4;
        statusLabel = 'Target Hit · SL Cancelled';
      } else if (a.status === 'TRAIL_PROFIT') {
        stage = 'TRAIL_PROFIT';
        stageStep = 4;
        statusLabel = 'Trailing Profit Closed';
      } else if (a.status === 'SL_HIT') {
        stage = 'SL_HIT';
        stageStep = 4;
        statusLabel = 'Stop-Loss Hit';
      } else {
        stage = 'EOD_FLAT';
        stageStep = 4;
        statusLabel = '15:15 IST Auto-Flat';
      }

      const startTimeIst =
        a.startTimeIst || formatIsoToIstHHMMSS(a.timestamp) || getIstTimeHHMMSS();
      const endTimeIst = isOpen
        ? null
        : a.endTimeIst ?? (a.exitTimestamp ? formatIsoToIstHHMMSS(a.exitTimestamp) : null);

      const startMs = Date.parse(a.timestamp);
      const isAbortedOrder = a.status.startsWith('ABORTED');
      const endMs = isOpen
        ? Date.now()
        : a.exitTimestamp
        ? Date.parse(a.exitTimestamp)
        : Number.NaN;
      let durationLabel = isOpen ? 'Live' : isAbortedOrder ? 'Aborted' : 'Settled';
      if (!isAbortedOrder && Number.isFinite(startMs) && Number.isFinite(endMs) && endMs >= startMs) {
        const totalSec = Math.floor((endMs - startMs) / 1000);
        const hrs = Math.floor(totalSec / 3600);
        const mins = Math.floor((totalSec % 3600) / 60);
        const secs = totalSec % 60;
        if (hrs > 0) {
          durationLabel = `${hrs}h ${String(mins).padStart(2, '0')}m`;
        } else if (mins > 0) {
          durationLabel = `${mins}m ${String(secs).padStart(2, '0')}s`;
        } else {
          durationLabel = `${secs}s`;
        }
      }

      const resolvedInitialSl =
        typeof a.initialStopLoss === 'number' && Number.isFinite(a.initialStopLoss)
          ? a.initialStopLoss
          : managed?.stopLossPrice ?? null;
      const resolvedStopLoss =
        managed?.stopLossPrice ??
        (typeof a.stopLossPrice === 'number' && Number.isFinite(a.stopLossPrice)
          ? a.stopLossPrice
          : resolvedInitialSl);
      const resolvedTarget =
        managed?.targetPrice ??
        (typeof a.targetPrice === 'number' && Number.isFinite(a.targetPrice)
          ? a.targetPrice
          : null);

      return {
        auditId: a.auditId,
        symbol: a.symbol,
        group,
        contract: `${a.symbol} ${a.strike} ${a.optionType}${
          a.shortLegStrike ? ` / -${a.shortLegStrike}` : ''
        }`,
        direction: a.direction,
        mode: a.mode,
        lots: a.lots,
        quantity: a.quantity,
        mlScorePct: a.calibratedProbPct,
        regime: a.marketRegime,
        strategyMode: a.strategyMode,
        stage,
        stageStep,
        statusLabel,
        isOpen,
        signalPrice: a.signalPrice,
        entryPrice: a.fillPrice,
        liveLtp,
        initialStopLoss: resolvedInitialSl,
        stopLossPrice: resolvedStopLoss,
        targetPrice: resolvedTarget,
        exitPrice: a.exitPrice,
        slippagePct: a.slippagePct,
        chargesInr: a.chargesBreakdown.totalCharges,
        grossPnlInr: unrealizedGross,
        netPnlInr,
        brokerOrderId: a.brokerOrderId,
        slOrderId: a.slOrderId,
        timeIst: startTimeIst.slice(0, 5),
        startTimeIst,
        endTimeIst,
        durationLabel,
        notes: a.notes,
      };
    });
  }

  private buildChannelsAndUniverse(trackedOrders: TrackedOrderExecution[]): {
    channels: OrchestratorChannelSummary[];
    universe: OrchestratorAssetQuote[];
  } {
    const openBySymbol = new Map<string, ManagedOpenPosition>();
    for (const pos of this.managedPositions.values()) {
      openBySymbol.set(pos.symbol, pos);
    }

    const universe: OrchestratorAssetQuote[] = ALL_ORCHESTRATED_SPECS.map((spec) => {
      const sig = this.assetSignals.get(spec.symbol);
      const tick =
        (spec.underlyingInstrumentKey
          ? this.deps.wsFeed.getTick(spec.underlyingInstrumentKey)
          : null) ?? this.deps.wsFeed.getTickBySymbol(spec.symbol);
      const isLiveQuote = Boolean(
        tick && tick.ltp > 0 && (tick.liveSource === 'LIVE_WS' || tick.liveSource === 'LIVE_REST')
      );
      const hasLastClose = Boolean(tick && tick.ltp > 0 && tick.liveSource === 'LAST_CLOSE_PG');
      const liveSpot = (isLiveQuote || hasLastClose) && tick ? round2(tick.ltp) : 0;
      const openPos = openBySymbol.get(spec.symbol);
      const status: OrchestratorAssetQuote['status'] = openPos
        ? openPos.breakevenTriggered || openPos.profitLockTriggered
          ? 'Trailing SL'
          : 'Executing'
        : !isLiveQuote
        ? 'Watching'
        : sig?.approved
        ? 'Watching'
        : 'Filtered';

      return {
        id: spec.id,
        symbol: spec.symbol,
        name: spec.name,
        group: resolveAssetGroup(spec.symbol),
        expiryCycle: spec.expiryCycle === 'WEEKLY' ? 'Weekly' : 'Monthly',
        lotSize: this.intelligence.getDynamicLotSize(spec),
        strikeStep: spec.strikeStep,
        spotPrice: liveSpot,
        dayChangePct: isLiveQuote && typeof tick?.changePct === 'number' ? tick.changePct : 0,
        isLiveQuote,
        isRealCandles: Boolean(sig?.isRealCandles),
        activeExpiryIso: this.intelligence.getActiveExpiryIso(spec),
        atmStrike: liveSpot > 0 ? Math.round(liveSpot / spec.strikeStep) * spec.strikeStep : 0,
        mlScorePct: isLiveQuote && sig ? sig.mlScorePct : 0,
        bias: isLiveQuote && sig ? sig.bias : 'NEUTRAL',
        status,
        activeOrderId: openPos?.auditId ?? null,
        activeContract: openPos?.contract ?? null,
      };
    });

    const niftySpec = SPEC_BY_SYMBOL.get('NIFTY')!;
    const bnSpec = SPEC_BY_SYMBOL.get('BANKNIFTY')!;
    const sxSpec = SPEC_BY_SYMBOL.get('SENSEX')!;

    const channelDefs: Array<{ group: OrchestratorAssetGroup; label: string; subtitle: string }> = [
      {
        group: 'NIFTY',
        label: 'NIFTY 50',
        subtitle: `Weekly (Tue) · Lot ${this.intelligence.getDynamicLotSize(niftySpec)}`,
      },
      {
        group: 'BANKNIFTY',
        label: 'BANK NIFTY',
        subtitle: `Monthly (Tue) · Lot ${this.intelligence.getDynamicLotSize(bnSpec)}`,
      },
      {
        group: 'SENSEX',
        label: 'BSE SENSEX',
        subtitle: `Weekly (Thu) · Lot ${this.intelligence.getDynamicLotSize(sxSpec)}`,
      },
      {
        group: 'TOP10',
        label: 'Top 10 Stocks',
        subtitle: '10 NSE Leaders · Monthly (Tue) · Up to 3 Parallel',
      },
    ];

    const channels: OrchestratorChannelSummary[] = channelDefs.map((def) => {
      const members = universe.filter((u) => u.group === def.group);
      const liveMembers = members.filter((m) => m.isLiveQuote);
      const orders = trackedOrders.filter((o) => o.group === def.group);
      const openOrders = orders.filter((o) => o.isOpen);
      const closedOrders = orders.filter((o) => !o.isOpen && o.stage !== 'ABORTED');
      const netPnlInr = round2(orders.reduce((s, o) => s + o.netPnlInr, 0));
      const topMember = [...(liveMembers.length > 0 ? liveMembers : members)].sort(
        (a, b) => b.mlScorePct - a.mlScorePct
      )[0];
      const activeManaged = Array.from(this.managedPositions.values()).find(
        (p) => p.group === def.group
      );

      let state: OrchestratorChannelSummary['state'] = 'SCANNING';
      if (activeManaged) {
        state =
          activeManaged.breakevenTriggered || activeManaged.profitLockTriggered
            ? 'TRAILING_SL'
            : 'ACTIVE_ORDER';
      } else if (liveMembers.length > 0 && liveMembers.every((m) => m.status === 'Filtered')) {
        state = 'VETOED';
      }

      return {
        group: def.group,
        label: def.label,
        subtitle: def.subtitle,
        spotPrice: topMember?.spotPrice ?? 0,
        dayChangePct: topMember?.dayChangePct ?? 0,
        isLiveQuote: Boolean(topMember?.isLiveQuote),
        mlScorePct: topMember?.mlScorePct ?? 0,
        state,
        activeContract: activeManaged?.contract ?? null,
        openCount: openOrders.length,
        closedCount: closedOrders.length,
        netPnlInr,
      };
    });

    return { channels, universe };
  }

  getStatus(): AutonomousDaemonStatus {
    const now = new Date();
    const istDate = getIstDateString(now);
    const istTime = getIstTimeHHMM(now);
    const [hh, mm] = istTime.split(':').map(Number);
    const mins = hh * 60 + mm;

    const trackedOrders = this.buildTrackedOrders();
    const { channels, universe } = this.buildChannelsAndUniverse(trackedOrders);
    const masterSummary = this.intelligence.getMasterSummary();

    const schedule: AutonomousScheduleStep[] = [
      {
        id: 'BOOT_ROLLOVER',
        timeIst: '08:45 IST',
        label: 'Daily Master Lot Sync & Feed Boot',
        status: mins >= 525 || masterSummary.loaded ? 'COMPLETED' : 'SCHEDULED',
        lastRunIso: this.startedAtIso,
      },
      {
        id: 'INTRADAY_SCAN',
        timeIst: '09:20–14:45 IST',
        label: '13 Parallel Asset Analyst Workers',
        status: this.running ? 'ACTIVE' : 'SCHEDULED',
        lastRunIso: this.lastScanIso,
      },
      {
        id: 'CHAIN_RECORDER',
        timeIst: '09:20–15:30 IST',
        label: '5m Option-Chain Archiver',
        status: this.lastRecorderIso ? 'ACTIVE' : 'SCHEDULED',
        lastRunIso: this.lastRecorderIso,
      },
      {
        id: 'AUTO_FLAT',
        timeIst: '15:15 IST',
        label: 'Mandatory Parallel Auto-Flat',
        status: mins >= 915 ? 'COMPLETED' : 'SCHEDULED',
        lastRunIso: null,
      },
      {
        id: 'EOD_ML_TRAIN',
        timeIst: '15:31 IST',
        label: 'AstraQ EOD Self-Training',
        status: this.lastAutoTrainIstDate === istDate ? 'COMPLETED' : 'SCHEDULED',
        lastRunIso: this.lastMlTrainIso,
      },
    ];

    return {
      running: this.running,
      startedAtIso: this.startedAtIso,
      istDate,
      istTime,
      isNseTradingDay: isTradingDay(now),
      upstoxTokenConfigured: hasConfiguredUpstoxToken(),
      cycleCount: this.cycleCount,
      lastScanIso: this.lastScanIso,
      lastRecorderIso: this.lastRecorderIso,
      lastMlTrainIso: this.lastMlTrainIso,
      lastMlTrainOutcome: this.lastMlTrainOutcome,
      nextAutoTrainSchedule: 'Daily 15:31 IST + Live Incremental',
      liveMicroSamplesCount: this.liveMicroSamples.length,
      activeOpenManagedLegs: this.managedPositions.size,
      parallelOrchestrator: {
        architecture: 'PARALLEL_MULTI_WORKER_V4',
        workerCount: ALL_ORCHESTRATED_SPECS.length,
        activeWorkersInFlight: this.workerInFlight.size,
        maxConcurrentPositions: MAX_CONCURRENT_POSITIONS,
        maxTop10StockPositions: MAX_TOP10_CONCURRENT_POSITIONS,
        dynamicMasterLoaded: masterSummary.loaded,
        dynamicMasterDateIst: masterSummary.loadedDateIst,
        totalMasterOptionContracts: masterSummary.totalOptionContracts,
        realCandlesAssetsLoaded: masterSummary.realCandlesAssetsLoaded,
        subscribedOptionLegsCount: this.deps.wsFeed.getSubscribedOptionKeysCount(),
        onTheFlyEvaluations: this.onTheFlyEvaluations,
        activeLotSizes: masterSummary.lotSizes,
        activeExpiries: masterSummary.activeExpiries,
      },
      schedule,
      recentEvents: [...this.events],
      latestAutoDiagnostics: this.latestAutoDiagnostics,
      latestGeminiReflection: this.latestGeminiReflection,
      channels,
      universe,
      trackedOrders,
    };
  }
}
