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
import { buildRealCorpusFromLiveSamples, extractFeatureVector35 } from './historicalMlCorpus.ts';
import {
  predictTwoSpecialistBrainV2,
  runServerGeminiDecisionCheck,
  runServerGeminiEodReflection,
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
import { fetchUpstoxLiveOptionChain } from './upstoxOptionChain.ts';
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
  direction: 'BUY_CALL' | 'BUY_PUT';
  contract: string;
  instrumentKey: string;
  quantity: number;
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
  getRealCorpusV2: () => readonly HistoricalLabeledSetupV2[];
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
  onAiDecisionShadowAudit?: (patch: {
    decisionId: string;
    rationaleSuffix: string;
  }) => Promise<void> | void;
  onCounterfactualOutcome?: (outcome: CounterfactualOutcomeInput) => Promise<void>;
  onEnsurePostgresReady?: () => Promise<void>;
  getRealPgCorpus?: () => readonly HistoricalLabeledSetupV2[];
  onRefreshShadowVetoSummary?: () => Promise<void> | void;
}

const MAX_CONCURRENT_POSITIONS = 3; // Strict risk discipline: max 3 total open legs (prevents simultaneous 6-leg wipeouts)
const MAX_TOP10_CONCURRENT_POSITIONS = 2;
const MAX_SAME_DIRECTION_POSITIONS = 2; // Max 2 correlated CE or PE positions across ALL assets
const MAX_SAME_DIRECTION_INDICES = 1; // Never stack NIFTY + BANKNIFTY + SENSEX in the exact same direction
const WIDE_SPREAD_COOLDOWN_MS = 15 * 60_000;
const DIRECTIONAL_SL_COOLDOWN_MS = 20 * 60_000;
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
  private readonly pendingReservations = new Map<
    string,
    { group: OrchestratorAssetGroup; direction: 'BUY_CALL' | 'BUY_PUT' }
  >();
  private readonly vixHistory: Array<{ tsMs: number; vix: number }> = [];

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
  private lastMlTrainOutcome = 'AstraQ active model awaiting status hydration';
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
  private readonly symbolCooldownUntilMs = new Map<string, number>();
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
  private postgresHydrated = false;
  private pgHydrationInFlight = false;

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
    this.postgresHydrated = !deps.onEnsurePostgresReady;
    this.lastMlTrainOutcome =
      persisted?.lastMlTrainOutcome ??
      `AstraQ Champion v${activeModel.version} active`;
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

    // Only attach local OPEN position watchers immediately when no PostgreSQL hydration is pending;
    // when PostgreSQL is configured, watchers attach exclusively via markPostgresHydrated() AFTER
    // cloud ledger reconciliation so a waking container never re-closes an already-settled order.
    if (this.postgresHydrated) {
      this.recoverOpenManagedPositionsFromLedger();
    }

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
   * Unlocks order entry once initial PostgreSQL ledger/model hydration finishes.
   */
  markPostgresHydrated(): void {
    this.postgresHydrated = true;
    this.recoverOpenManagedPositionsFromLedger();
  }

  /**
   * Returns true once PostgreSQL hydration is complete (or no DB hook is configured).
   */
  isPostgresHydrated(): boolean {
    return this.postgresHydrated;
  }

  /**
   * Public hook called immediately after cloud/PostgreSQL ledger merge so any OPEN
   * positions from today are registered in O(1) exit watchers and block duplicate entries.
   */
  reconcileOpenPositionsFromLedger(): void {
    this.recoverOpenManagedPositionsFromLedger();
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
    const openAuditIds = new Set(openAudits.map((a) => a.auditId));

    // Prune any stale in-memory watcher that is already settled in PostgreSQL / ledger
    for (const [auditId, pos] of Array.from(this.managedPositions.entries())) {
      if (!openAuditIds.has(auditId)) {
        this.managedPositions.delete(auditId);
        const bucket = this.positionsByOptionKey.get(pos.instrumentKey);
        if (bucket) {
          bucket.delete(auditId);
          if (bucket.size === 0) {
            this.positionsByOptionKey.delete(pos.instrumentKey);
          }
        }
      }
    }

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
        direction: a.direction === 'BUY_PUT' ? 'BUY_PUT' : 'BUY_CALL',
        contract: `${a.symbol} ${a.strike} ${a.optionType}`,
        instrumentKey: a.instrumentKey,
        quantity: Math.max(1, a.quantity || 1),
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
    const realCorpus = buildRealCorpusFromLiveSamples(this.liveMicroSamples);
    this.latestAutoDiagnostics = runHyperparameterDebugExperiment({
      corpus: realCorpus,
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
      corpus: realCorpus,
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
   * Computes real intraday VIX % change over the last ~30 minutes from live ticks.
   */
  private getIntradayVixChangePct(currentVix: number): number {
    const nowMs = Date.now();
    this.vixHistory.push({ tsMs: nowMs, vix: currentVix });
    const cutoff = nowMs - 35 * 60_000;
    while (this.vixHistory.length > 1 && this.vixHistory[0].tsMs < cutoff) {
      this.vixHistory.shift();
    }
    if (this.vixHistory.length < 2) return 0;
    const base = this.vixHistory[0].vix;
    if (base <= 0) return 0;
    return round2(((currentVix - base) / base) * 100);
  }

  /**
   * Derives real intraday wave leg number from 5m OHLC structure (never hardcoded to 1).
   * Returns 3 (triggers EXHAUSTION_REVERSAL anti-chase block) when price is extended
   * > 2.2x ATR from VWAP or > 1.8x ATR from EMA9 after consecutive same-direction candles.
   */
  private computeIntradayWaveLegNumber(
    bars5m: ReadonlyArray<{ open: number; high: number; low: number; close: number }>,
    direction: 'BUY_CALL' | 'BUY_PUT',
    spot: number,
    realTech: { vwap: number; ema9: number; atr14: number; rsi14: number }
  ): number {
    const dirSign = direction === 'BUY_CALL' ? 1 : -1;
    const atr = Math.max(1, realTech.atr14);
    const vwapStretchAtr = ((spot - realTech.vwap) * dirSign) / atr;
    const emaStretchAtr = ((spot - realTech.ema9) * dirSign) / atr;

    const recent = bars5m.slice(-6);
    let consecutiveDirBars = 0;
    for (let i = recent.length - 1; i >= 0; i -= 1) {
      const b = recent[i];
      const movedWithTrend = dirSign > 0 ? b.close > b.open : b.close < b.open;
      if (movedWithTrend) consecutiveDirBars += 1;
      else break;
    }

    const rsiExhausted =
      (direction === 'BUY_CALL' && realTech.rsi14 >= 74) ||
      (direction === 'BUY_PUT' && realTech.rsi14 <= 26);

    if (
      vwapStretchAtr >= 2.2 ||
      (emaStretchAtr >= 1.8 && consecutiveDirBars >= 3) ||
      (rsiExhausted && consecutiveDirBars >= 3 && vwapStretchAtr >= 1.5)
    ) {
      return 3; // Triggers EXHAUSTION_REVERSAL anti-chase guard
    }
    if (vwapStretchAtr >= 1.2 || consecutiveDirBars >= 2) {
      return 2;
    }
    return 1;
  }

  /**
   * Atomic Portfolio Risk Coordinator (synchronous microsecond slot reservation).
   * Enforces max 3 concurrent legs, max 2 same-direction positions across all assets,
   * max 1 index in the same direction (no NIFTY+BANKNIFTY+SENSEX triple-stack),
   * and 20-minute directional cooldown after 2 consecutive same-direction SLs.
   */
  private tryReserveParallelSlot(
    spec: MultiAssetSpec,
    group: OrchestratorAssetGroup,
    direction: 'BUY_CALL' | 'BUY_PUT'
  ): { ok: boolean; reason?: string } {
    const sym = spec.symbol.toUpperCase();
    const ks = this.deps.executionEngine.getKillSwitchState();
    const wsStatus = this.deps.wsFeed.getStatus();

    // Critical boot safety gate: NEVER open a new trade before PostgreSQL ledger hydration finishes
    if (!this.postgresHydrated) {
      return { ok: false, reason: 'Awaiting initial PostgreSQL ledger hydration' };
    }

    if (ks.paused || ks.feedStaleBlocked || !wsStatus.liveDataActive) {
      return { ok: false, reason: 'Risk kill-switch or watchdog active' };
    }

    const totalCommitted = this.managedPositions.size + this.pendingReservations.size;
    if (totalCommitted >= MAX_CONCURRENT_POSITIONS) {
      return { ok: false, reason: `Max concurrent slots (${MAX_CONCURRENT_POSITIONS}) occupied` };
    }

    // Prevent duplicate position on same underlying symbol (check memory, in-flight, AND ledger)
    if (this.pendingReservations.has(sym)) {
      return { ok: false, reason: `${sym} execution already in flight` };
    }
    if (this.deps.executionEngine.hasOpenPositionForSymbol(sym)) {
      return { ok: false, reason: `${sym} already has an open leg in ledger` };
    }
    for (const pos of this.managedPositions.values()) {
      if (pos.symbol.toUpperCase() === sym) {
        return { ok: false, reason: `${sym} already has an open leg` };
      }
    }

    // Enforce per-symbol re-entry / wide-spread cooldown (prevents rapid whipsaw & abort spam)
    const nowMs = Date.now();
    const memCooldownUntil = this.symbolCooldownUntilMs.get(sym) ?? 0;
    if (nowMs < memCooldownUntil) {
      const minsLeft = Math.ceil((memCooldownUntil - nowMs) / 60_000);
      return { ok: false, reason: `${sym} in re-entry cooldown (${minsLeft}m left)` };
    }
    const lastClosed = this.deps.executionEngine.getLastClosedExitForSymbol(sym);
    if (lastClosed && lastClosed.exitTimestamp) {
      const exitMs = Date.parse(lastClosed.exitTimestamp);
      const cooldownMs =
        lastClosed.status === 'SL_HIT' || lastClosed.netPnlInr < 0
          ? 20 * 60_000
          : 8 * 60_000;
      if (Number.isFinite(exitMs) && nowMs - exitMs < cooldownMs) {
        const until = exitMs + cooldownMs;
        this.symbolCooldownUntilMs.set(sym, until);
        const minsLeft = Math.ceil((until - nowMs) / 60_000);
        return { ok: false, reason: `${sym} post-exit cooldown (${minsLeft}m left)` };
      }
    }

    // Enforce 20-minute directional cooldown after 2 consecutive SLs in the same direction (CE/PE)
    const dirSlStreak = this.deps.executionEngine.getConsecutiveDirectionalSlCount(direction);
    if (dirSlStreak >= 2) {
      const lastDirSlMs = this.deps.executionEngine.getLastSlTimestampMs(direction);
      if (lastDirSlMs && nowMs - lastDirSlMs < DIRECTIONAL_SL_COOLDOWN_MS) {
        const minsLeft = Math.ceil((lastDirSlMs + DIRECTIONAL_SL_COOLDOWN_MS - nowMs) / 60_000);
        return {
          ok: false,
          reason: `${direction} directional cooldown after ${dirSlStreak} consecutive SLs (${minsLeft}m left)`,
        };
      }
    }

    // Channel + Correlation Caps:
    // - Max 1 leg per index symbol channel
    // - Max 1 index leg in the same direction (prevents NIFTY+BANKNIFTY+SENSEX triple-stack)
    // - Max 2 legs total in the same direction across ALL assets
    let groupCount = 0;
    let sameDirTotal = 0;
    let sameDirIndexCount = 0;
    const isIndexGroup = group !== 'TOP10';

    for (const pos of this.managedPositions.values()) {
      if (pos.group === group) groupCount += 1;
      if (pos.direction === direction) {
        sameDirTotal += 1;
        if (pos.group !== 'TOP10') sameDirIndexCount += 1;
      }
    }
    for (const res of this.pendingReservations.values()) {
      if (res.group === group) groupCount += 1;
      if (res.direction === direction) {
        sameDirTotal += 1;
        if (res.group !== 'TOP10') sameDirIndexCount += 1;
      }
    }

    const groupCap = group === 'TOP10' ? MAX_TOP10_CONCURRENT_POSITIONS : 1;
    if (groupCount >= groupCap) {
      return { ok: false, reason: `${group} channel cap (${groupCap}) reached` };
    }
    if (isIndexGroup && sameDirIndexCount >= MAX_SAME_DIRECTION_INDICES) {
      return {
        ok: false,
        reason: `Correlation guard: already holding an index ${direction === 'BUY_PUT' ? 'PE' : 'CE'} leg`,
      };
    }
    if (sameDirTotal >= MAX_SAME_DIRECTION_POSITIONS) {
      return {
        ok: false,
        reason: `Directional cap (${MAX_SAME_DIRECTION_POSITIONS} ${direction === 'BUY_PUT' ? 'PE' : 'CE'} legs) reached`,
      };
    }

    // Atomic reservation succeeds
    this.pendingReservations.set(sym, { group, direction });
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
    const sym = pos.symbol.toUpperCase();
    const closedAudit = this.deps.executionEngine
      .getAuditRecords()
      .find((a) => a.auditId === pos.auditId);
    const isLossOrSl =
      closedAudit?.status === 'SL_HIT' || (closedAudit?.netPnlInr ?? 0) < 0;
    this.symbolCooldownUntilMs.set(sym, Date.now() + (isLossOrSl ? 15 * 60_000 : 5 * 60_000));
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

      // Require hydrated real Upstox 5m candles before scoring, logging to PostgreSQL, or trading
      // (eliminates brief post-restart heuristic spikes before real OHLC bars finish hydrating).
      if (!realTech) {
        this.assetSignals.set(spec.symbol, {
          spot: baseSpot,
          mlScorePct: 0,
          bias: 'NEUTRAL',
          approved: false,
          isRealCandles: false,
        });
        return;
      }

      const absMovePct = Math.abs(dayChangePct);
      const adx14 = realTech.adx14;
      const adxSlope = realTech.adxSlope;
      const diPlus = realTech.diPlus;
      const diMinus = realTech.diMinus;
      const rsi14 = realTech.rsi14;
      const macdHist = realTech.macdHist;
      const atr14 = realTech.atr14;
      const bbPercentB = realTech.bbPercentB;
      const ema9 = realTech.ema9;
      const vwap = realTech.vwap;
      const futuresRvol = realTech.rvol;

      // Determine directional bias symmetrically from real 5m trend structure + VWAP reclaim
      const vwapReclaimUp = baseSpot >= vwap && baseSpot >= ema9 && rsi14 >= 52 && macdHist >= 0;
      const vwapRejectDown = baseSpot <= vwap && baseSpot <= ema9 && rsi14 <= 48 && macdHist <= 0;
      const direction: 'BUY_CALL' | 'BUY_PUT' =
        vwapReclaimUp
          ? 'BUY_CALL'
          : vwapRejectDown
          ? 'BUY_PUT'
          : diPlus >= diMinus && baseSpot >= ema9
          ? 'BUY_CALL'
          : diMinus > diPlus && baseSpot < ema9
          ? 'BUY_PUT'
          : dayChangePct >= 0
          ? 'BUY_CALL'
          : 'BUY_PUT';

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
      // In confirmed strong trends (ADX >= 28 + directional DI + EMA9 alignment), sustained momentum
      // naturally pushes 5m RSI beyond 24/76; widen exhaustion cap to 14/86 in strong trends while
      // keeping strict 24–76 bands in moderate or choppy regimes.
      const strongTrendUp = adx14 >= 28 && diPlus > diMinus && baseSpot >= ema9;
      const strongTrendDown = adx14 >= 28 && diMinus > diPlus && baseSpot <= ema9;
      const rsiCallPass =
        direction === 'BUY_CALL' && rsi14 >= 52 && rsi14 <= (strongTrendUp ? 86 : 76);
      const rsiPutPass =
        direction === 'BUY_PUT' && rsi14 <= 48 && rsi14 >= (strongTrendDown ? 14 : 24);
      if (rsiCallPass || rsiPutPass) {
        gatesPassed += 1;
      }
      if ((direction === 'BUY_CALL' && macdHist > 0) || (direction === 'BUY_PUT' && macdHist < 0)) {
        gatesPassed += 1;
      }
      if (futuresRvol >= 1.05 || absMovePct >= 0.3) gatesPassed += 1;

      const resolvedDte = liveOptionQuote?.contract.dte ?? (spec.expiryCycle === 'WEEKLY' ? 2 : 9);
      const waveLegNumber = this.computeIntradayWaveLegNumber(bars5m, direction, baseSpot, realTech);
      const lastSlMs = this.deps.executionEngine.getLastSlTimestampMs(direction, istDate);
      const minsSinceLastSl = lastSlMs ? Math.max(0, Math.round((now.getTime() - lastSlMs) / 60_000)) : 180;
      const vixChangePct = this.getIntradayVixChangePct(effectiveVix);
      const effectiveRegime: MarketRegimeTag =
        waveLegNumber >= 3 ? 'EXHAUSTION_REVERSAL' : regime;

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
        waveLegNumber,
        minsSinceLastSl,
        minutesOfDayIst: Math.min(930, Math.max(555, minsOfDay)),
        indiaVix: effectiveVix,
        gatesPassed,
        dte: resolvedDte,
        vix5dChangePct: vixChangePct,
        dayOpenPrice: realTech?.dayOpen,
        prevDayHigh: realTech?.prevDayHigh,
        prevDayLow: realTech?.prevDayLow,
        prevDayClose: realTech?.prevDayClose,
        orb15High: realTech?.orb15High,
        orb15Low: realTech?.orb15Low,
      });

      const model = this.deps.getActiveModel();
      const pred = predictTwoSpecialistBrainV2(model, x35, Boolean(liveOptionQuote));
      const basePlaybook = evaluateRegimePlaybook({
        regime: effectiveRegime,
        gatesPassed,
        calibratedProbPct: pred.calibratedProbPct,
        indiaVix: effectiveVix,
        futuresRvol,
        adx14,
        waveLegNumber,
      });

      // Additional institutional guards (Phase 2):
      // 1) Sharp IV crush filter: don't buy naked options when India VIX drops >= 2.5% in 30m unless 5/5 gates & strong RVOL
      const ivCrushBlocked =
        basePlaybook.approved &&
        vixChangePct <= -2.5 &&
        (gatesPassed < 5 || futuresRvol < 1.25);
      // 2) Mid-morning reversal zone (10:30–11:30 IST): demand full 5/5 confluence before entering
      const midMorningReversalBlocked =
        basePlaybook.approved &&
        minsOfDay >= 630 &&
        minsOfDay <= 690 &&
        gatesPassed < 5;

      const playbook = ivCrushBlocked
        ? {
            ...basePlaybook,
            approved: false,
            strategyMode: 'STAND_DOWN' as const,
            effectiveSizeMultiplier: 0,
            reason: `IV-Crush Guard: India VIX fell ${vixChangePct.toFixed(2)}% in ~30m without 5/5 RVOL>=1.25 breakout confirmation.`,
          }
        : midMorningReversalBlocked
        ? {
            ...basePlaybook,
            approved: false,
            strategyMode: 'STAND_DOWN' as const,
            effectiveSizeMultiplier: 0,
            reason: `Mid-Morning Reversal Guard (10:30–11:30 IST): requires 5/5 gate confluence (got ${gatesPassed}/5).`,
          }
        : basePlaybook;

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

        // Shadow-log-only Gemini Decision 2 audit on playbook-approved setups (strictly non-blocking;
        // never alters entry approval, sizing, stop-loss, or execution timing).
        if (playbook.approved) {
          const shadowPayload: Record<string, unknown> = {
            symbol: spec.symbol,
            assetGroup: group,
            direction,
            optionType,
            spotPrice: round2(baseSpot),
            istDate,
            istTime: getIstTimeHHMMSS(now),
            minutesOfDayIst: minsOfDay,
            marketRegime: effectiveRegime,
            gatesPassed,
            calibratedProbPct: pred.calibratedProbPct,
            specialistAProb: pred.specialistAProb,
            specialistBProb: pred.specialistBProb,
            blendWeightB: pred.blendWeightB,
            waveLegNumber,
            minsSinceLastSl,
            indiaVix: round2(effectiveVix),
            vixChangePct: round2(vixChangePct),
            adx14: round2(adx14),
            rsi14: round2(rsi14),
            macdHist: round2(macdHist),
            futuresRvol: round2(futuresRvol),
            vwapDistPts: round2(baseSpot - vwap),
            bidAskSpreadPct: round2(
              liveOptionQuote?.spreadPct ?? (liveTick.spreadPct > 0 ? liveTick.spreadPct : 0)
            ),
            orderbookRatio: round2(liveOptionQuote?.orderbookRatio ?? 1),
            dte: resolvedDte,
            topContributors: pred.topContributors,
          };
          void runServerGeminiDecisionCheck(shadowPayload, {
            symbol: spec.symbol,
            istDate,
          })
            .then((gem) => {
              if (gem.ok) {
                const suffix = `[GD2_SHADOW approve=${gem.approveProbPct ?? 'NA'}% conf=${gem.approveConfidence ?? 'NA'} risk=${gem.riskTag ?? 'NA'} quality=${gem.qualityScore ?? 'NA'}/4(${gem.qualityLabel ?? 'NA'}) ${gem.latencyMs}ms]`;
                this.pushEvent(
                  'SCAN',
                  `GD2 Shadow Audit · ${spec.symbol} ${optionType}`,
                  `Approve ${gem.approveProbPct ?? '—'}% · Risk ${gem.riskTag ?? '—'} · Quality ${gem.qualityScore ?? '—'}/4 (log-only, zero execution impact).`
                );
                return this.deps.onAiDecisionShadowAudit?.({ decisionId, rationaleSuffix: suffix });
              }
              if (gem.skippedReason && gem.skippedReason !== 'SYMBOL_COOLDOWN') {
                const suffix = `[GD2_SHADOW skipped=${gem.skippedReason}${gem.error ? ` err=${gem.error.slice(0, 80)}` : ''}]`;
                return this.deps.onAiDecisionShadowAudit?.({ decisionId, rationaleSuffix: suffix });
              }
              return undefined;
            })
            .catch(() => {
              // Strictly swallow shadow-audit errors so live trading is never impacted.
            });
        }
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

      // Guard wide spreads BEFORE reserving slot & apply 15-min cooldown (eliminates 10s retry spam)
      if (liveOptionQuote.spreadPct > Math.max(1.4, spec.maxSpreadPct * 1.8)) {
        this.symbolCooldownUntilMs.set(sym, Math.max(this.symbolCooldownUntilMs.get(sym) ?? 0, Date.now() + WIDE_SPREAD_COOLDOWN_MS));
        return;
      }

      // 4. Atomic Portfolio Risk Coordinator Reservation
      const reservation = this.tryReserveParallelSlot(spec, group, direction);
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
            direction,
            contract: displayContract,
            instrumentKey: contract.instrumentKey,
            quantity: Math.max(1, orderRes.audit.quantity || contract.lotSize),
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
          this.symbolCooldownUntilMs.set(sym, Date.now() + 10 * 60_000);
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
        } else if (orderRes.audit.status === 'ABORTED_WIDE_SPREAD') {
          this.symbolCooldownUntilMs.set(
            sym,
            Math.max(this.symbolCooldownUntilMs.get(sym) ?? 0, Date.now() + WIDE_SPREAD_COOLDOWN_MS)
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
    // Ensure 24x7 PostgreSQL hydration completes BEFORE any worker opens trades (even with zero browsers open)
    if (!this.postgresHydrated && this.deps.onEnsurePostgresReady && !this.pgHydrationInFlight) {
      this.pgDaemonInitTriggered = true;
      this.pgHydrationInFlight = true;
      try {
        await this.deps.onEnsurePostgresReady();
      } catch {
        // Retry automatically on next 10s heartbeat sweep if Postgres proxy is waking up
      } finally {
        this.pgHydrationInFlight = false;
      }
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
      const accessToken = this.deps.getAccessToken?.() ?? null;
      const liveChainRes = accessToken
        ? await fetchUpstoxLiveOptionChain(accessToken, 'WEEKLY').catch(() => null)
        : null;
      const liveStrikes = liveChainRes && liveChainRes.ok ? liveChainRes.strikes : [];
      const niftyTech = computeReal5mIndicators(niftyBars, niftySpot);
      const snap = buildCompactOptionChainSnapshot({
        dateIst: istDate,
        timeIst: barTimeIst,
        spotOpen: latestBar?.open ?? niftySpot,
        spotHigh: Math.max(niftySpot, latestBar?.high ?? niftySpot),
        spotLow: Math.min(niftySpot, latestBar?.low ?? niftySpot),
        spotClose: niftySpot,
        indiaVix: vix,
        dte: liveContract?.dte ?? 0,
        futuresBasis: round2(fut - niftySpot),
        futuresVwap: niftyTech?.vwap ?? fut,
        futuresRvol: niftyTech?.rvol ?? 1.0,
        breadthPct: this.computeLiveBreadthPct(),
        liveStrikes,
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

    // 3. Fire all 13 Asset Analyst Workers in 3 staggered parallel waves (5 + 4 + 4) to prevent
    //    simultaneous Upstox REST option-quote 429 rate-limit bursts while finishing in <1 second.
    const waves = [
      ALL_ORCHESTRATED_SPECS.slice(0, 5),
      ALL_ORCHESTRATED_SPECS.slice(5, 9),
      ALL_ORCHESTRATED_SPECS.slice(9),
    ];
    for (let i = 0; i < waves.length; i += 1) {
      await Promise.allSettled(
        waves[i].map((spec) => this.runAssetAnalystWorker(spec, 'HEARTBEAT'))
      );
      if (i < waves.length - 1) {
        await new Promise((resolve) => setTimeout(resolve, 180));
      }
    }
  }

  /**
   * Dedicated O(1) Option-Tick Exit Watchers:
   * Only evaluates the open position(s) subscribed to `tick.instrumentKey`,
   * running independently in parallel with per-position exit locks.
   */
  private async handleOptionTickWatchers(tick: TickBookEntry): Promise<void> {
    if (!this.postgresHydrated) return;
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
          // Cost-aware breakeven buffer: covers round-trip brokerage/STT/GST (~₹125/leg) + live spread cushion
          const perShareCharges = Math.max(0.15, 130 / Math.max(1, pos.quantity));
          const liveSpread = Math.max(0, (tick.ask || ltp) - (tick.bid || ltp));
          const bufferPts = round2(Math.max(0.25, perShareCharges + liveSpread * 1.2));
          pos.stopLossPrice = round2(pos.entryPrice + bufferPts);
          await this.deps.executionEngine.modifyBrokerStopLoss(pos.auditId, pos.stopLossPrice, {
            triggerSource: 'BREAKEVEN_TRAIL',
            optionLtp: ltp,
            reason: `Live option reached +${gainPct.toFixed(1)}% (₹${ltp}); trailed SL to cost-aware breakeven ₹${pos.stopLossPrice} (+₹${bufferPts} charges/spread buffer).`,
          });
          this.pushEvent(
            'EXIT',
            `Trailed SL to Breakeven · ${pos.contract}`,
            `Live option reached +${gainPct.toFixed(1)}% (₹${ltp}); broker SL updated to ₹${pos.stopLossPrice} (covers charges & spread).`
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
          await this.closeManagedPosition(pos, tick.bid || ltp, 'TARGET_HIT', false);
        } else if (ltp <= pos.stopLossPrice) {
          const isTrailed = pos.profitLockTriggered || pos.breakevenTriggered;
          const status = isTrailed ? 'TRAIL_PROFIT' : 'SL_HIT';
          await this.closeManagedPosition(pos, tick.bid || ltp, status, !isTrailed);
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
    exitStatus: 'TARGET_HIT' | 'SL_HIT' | 'TRAIL_PROFIT' | 'EOD_FLAT',
    isFullSl = exitStatus === 'SL_HIT'
  ): Promise<void> {
    if (this.closingAuditIds.has(pos.auditId)) return;
    this.closingAuditIds.add(pos.auditId);

    try {
      this.unregisterManagedPosition(pos);
      const settled = await this.deps.executionEngine.settleAuditPositionAsync({
        auditId: pos.auditId,
        exitPrice,
        exitStatus,
        isFullSl,
      });
      if (!settled) return;

      this.pushEvent(
        'EXIT',
        `Closed ${pos.contract} (${settled.status.replace(/_/g, ' ')})`,
        `Cancelled SL ${settled.slOrderId} · Exit ₹${settled.exitPrice} · Net ${
          settled.netPnlInr >= 0 ? '+' : '-'
        }₹${Math.abs(settled.netPnlInr).toFixed(0)}`
      );

      // Persist genuine live-trade outcome sample, but DO NOT retrain Specialist B mid-session
      // (intraday noise retraining distorted live probabilities; EOD walk-forward handles updates cleanly).
      this.liveMicroSamples.push({
        x35: pos.featureVector35,
        y: settled.netPnlInr >= 0 ? 1 : 0,
        kind: 'LIVE_TRADE',
      });
      this.deps.onLiveSamplesChanged?.([...this.liveMicroSamples]);
    } finally {
      this.closingAuditIds.delete(pos.auditId);
    }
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

      // Use the genuine PostgreSQL forward-labeled corpus (real netPnlInr, direction, regime, premiums)
      // instead of zero-P&L liveMicroSamples fallback so walk-forward evaluation is mathematically valid.
      const pgCorpus = this.deps.getRealPgCorpus?.() ?? [];
      const realCorpus =
        pgCorpus.length >= 120
          ? pgCorpus
          : buildRealCorpusFromLiveSamples(this.liveMicroSamples, istDate);
      const nextVersion = this.deps.getNextModelVersion
        ? this.deps.getNextModelVersion(current.version)
        : current.version + 1;
      const challenger = trainTwoSpecialistBrainV2({
        corpus: realCorpus,
        liveMicrostructureSamples: this.liveMicroSamples,
        version: nextVersion,
      });

      const wf = runRollingWalkForwardBenchmark({
        corpus: realCorpus,
        approvalThresholdPct: 58,
        capitalInr: this.deps.executionEngine.getKillSwitchState().capitalInr,
      });

      const withinCap = challenger.specialistA.serializedBytes <= 61_440;
      const promoted = wf.promotionGate.passed && withinCap;
      this.lastAutoTrainIstDate = istDate;
      this.lastMlTrainIso = new Date().toISOString();

      // Always persist the real counterfactual Shadow Veto scorecard at EOD
      void this.deps.onRefreshShadowVetoSummary?.();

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
        this.lastMlTrainOutcome = `AstraQ Auto-Promoted Champion v${challenger.version} on ${realCorpus.length} real corpus samples (Net PF ${wf.aggregateGbdt.netProfitFactor.toFixed(
          2
        )}, AUC ${wf.aggregateGbdt.rocAuc.toFixed(3)}, Brier ${wf.aggregateGbdt.brierScore.toFixed(4)})`;
      } else {
        const failReason = !withinCap
          ? `Model bytes ${challenger.specialistA.serializedBytes} > 61440 cap`
          : wf.promotionGate.reasons.slice(0, 3).join(' · ') || 'OOS promotion gate not met';
        this.deps.setLatestWalkForward(wf);
        this.lastMlTrainOutcome = `AstraQ Auto-Rollback kept Champion v${current.version} (Net PF ${wf.aggregateGbdt.netProfitFactor.toFixed(
          2
        )}, AUC ${wf.aggregateGbdt.rocAuc.toFixed(3)}, Brier ${wf.aggregateGbdt.brierScore.toFixed(4)}): ${failReason}`;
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
