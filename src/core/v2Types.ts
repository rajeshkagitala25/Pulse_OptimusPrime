import type { HeavyweightQuote, OHLCBar, OptionSide, TradeDirection } from './types.ts';

export type ExchangeSegment =
  | 'NSE_INDEX'
  | 'NSE_EQ'
  | 'NSE_FO'
  | 'BSE_INDEX'
  | 'BSE_FO'
  | 'MCX_FO';

export type AssetClass = 'NSE_INDEX' | 'BSE_INDEX' | 'NSE_STOCK' | 'MCX_COMMODITY';

export type ExpiryCycle = 'WEEKLY' | 'MONTHLY' | 'BIMONTHLY';

export type SessionClockType = 'NSE_BSE' | 'MCX';

export type NseSessionStatus =
  | 'PRE_MARKET'
  | 'OPEN'
  | 'ENTRY_WINDOW'
  | 'AUTO_FLAT'
  | 'CLOSED';

export type McxSessionStatus = 'OPEN' | 'AUTO_FLAT' | 'CLOSED';

export type SessionStatus = NseSessionStatus;

export type TradeMode = 'LIVE_BOT' | 'HISTORICAL_REPLAY';

export type ProposalLifecycleStatus =
  | 'ARMED_WAITING'
  | 'CANDIDATE'
  | 'BLOCKED_NEAR_MISS'
  | 'TRIGGERED'
  | 'TRACKING'
  | 'TRAIL_BE_LOCKED'
  | 'TRAIL_PROFIT_LOCKED'
  | 'SUCCESS'
  | 'FAILED_SL'
  | 'CLOSED_PROFIT'
  | 'CLOSED_FLAT'
  | 'EXPIRED';

export type TrailingStage = 'INITIAL' | 'BE_LOCKED' | 'PROFIT_LOCKED';

export type TradeExitReason =
  | 'TARGET_HIT'
  | 'STOP_LOSS_HIT'
  | 'TRAIL_BE_HIT'
  | 'TRAIL_LOCK_HIT'
  | 'AUTO_FLAT_EOD'
  | 'MANUAL';

export type FeedHealthStatus =
  | 'CONNECTED'
  | 'RECONNECTING'
  | 'DEGRADED'
  | 'SIMULATED'
  | 'DISCONNECTED';

export interface FeedHealthReport {
  readonly status: FeedHealthStatus;
  readonly connected: boolean;
  readonly subscribedKeys: number;
  readonly lastTickAtMs: number | null;
}

export type FeedMode = 'LIVE_UPSTOX_V3' | 'SIMULATED';

export type BrokerTokenSource = 'NONE' | 'ENV' | 'UI_HOT_SWAP' | 'OAUTH';

export interface BrokerConnectionStatus {
  readonly provider: 'upstox_v3' | 'simulated' | string;
  readonly feedMode: FeedMode;
  readonly feedHealth: FeedHealthStatus;
  readonly connected: boolean;
  readonly tokenConfigured: boolean;
  /** Masked preview e.g. "eyJhbG...9xQ2" — MUST NEVER contain the raw plaintext token */
  readonly maskedToken: string | null;
  readonly tokenSource: BrokerTokenSource;
  readonly tokenUpdatedAtIso: string | null;
  readonly tokenExpiresAtIso: string | null;
  readonly oauthConfigured: boolean;
  readonly subscribedKeysCount: number;
  readonly maxKeysPerSocket: number;
  readonly wsReconnectCount: number;
  readonly lastTickAtMs: number | null;
  readonly lastError: string | null;
}

export type StateRepositoryTier = 'HOT_CACHE' | 'DURABLE' | 'HYBRID';

/**
 * Time Machine pre-trade verdict with strict blocking precedence:
 * 1. `NEGATIVE_EV` if `expectedValueInr < 0 || stopFirstPct >= targetFirstPct`
 * 2. `COIN_FLIP` if `Math.abs(targetFirstPct - stopFirstPct) <= 3 || expectedValueInr <= 0`
 * 3. `EDGE` otherwise (`targetFirstPct - stopFirstPct > 3 && expectedValueInr > 0`)
 */
export type TimeMachineVerdict = 'EDGE' | 'COIN_FLIP' | 'NEGATIVE_EV';

export interface MultiAssetSpec {
  readonly id: string;
  readonly symbol: string;
  readonly name: string;
  readonly assetClass: AssetClass;
  readonly underlyingSegment: ExchangeSegment;
  readonly optionSegment: ExchangeSegment;
  readonly expiryCycle: ExpiryCycle;
  readonly sessionClock: SessionClockType;
  readonly sectorCluster: string;
  readonly defaultLotSize: number;
  readonly strikeStep: number;
  readonly maxSpreadPct: number;
  readonly maxStrikeDistanceSteps: number; // 1 for Top 10 Stocks, 5 for Indices
  readonly fallbackSpot: number;
  readonly isFuturesUnderlying: boolean;
  readonly heavyweights?: Array<{ symbol: string; name: string; weightPct: number }>;
  readonly masterWeight: number;
  readonly underlyingInstrumentKey?: string;
  readonly expiryWeekday?: number; // 0=Sun..6=Sat
  readonly atmSubscriptionRadiusSteps?: number; // 5 for indices, 2 for Top 10 stocks
}

export interface InstrumentContract {
  readonly instrumentKey: string; // Immutable broker key e.g. NSE_FO|NIFTY26DEC25000CE
  readonly underlyingId: string;
  readonly symbol: string;
  readonly exchangeSegment: ExchangeSegment;
  readonly optionType: OptionSide | 'FUT' | 'SPOT';
  readonly strike: number | null;
  readonly expiryIso: string | null; // YYYY-MM-DD
  readonly lotSize: number;
  readonly tickSize: number;
}

export interface PinnedExpiry {
  readonly underlyingId: string;
  readonly expiryCycle: ExpiryCycle;
  readonly expiryIso: string;
  readonly expiryLabel: string;
  readonly tradingDaysToExpiry: number;
  readonly pinnedAtIst: string;
  readonly lotSize: number;
  readonly underlyingFuturesKey?: string;
}

export interface NormalizedMarketTick {
  readonly instrumentKey: string;
  readonly symbol?: string;
  readonly ltp: number;
  readonly prevClose?: number;
  readonly bid: number;
  readonly ask: number;
  readonly volume: number;
  readonly oi: number;
  readonly changeOi?: number;
  readonly iv?: number;
  readonly delta?: number;
  readonly gamma?: number;
  readonly theta?: number;
  readonly vega?: number;
  readonly timestampMs: number;
}

export interface OptionQuoteLive {
  readonly instrumentKey: string;
  readonly strike: number;
  readonly optionType: OptionSide;
  readonly expiryIso: string;
  readonly lotSize: number;
  readonly exchangeSegment: ExchangeSegment;
  readonly ltp: number;
  readonly bid: number;
  readonly ask: number;
  readonly oi: number;
  readonly changeOi: number;
  readonly iv: number;
  readonly delta: number;
  readonly gamma: number;
  readonly theta: number;
  readonly vega: number;
  readonly volume: number;
}

export interface CalibratedEngineParams {
  /** Clamped [65..78], default 68 */
  readonly minDecisionScore: number;
  /** Clamped [1.9..2.5], default 2.2 */
  readonly climaxAtrMult: number;
  /** Clamped [0.72..0.84], default 0.78 */
  readonly trailBeFraction: number;
}

export interface DynamicExitInput {
  readonly entryLtp: number;
  readonly atr14: number;
  readonly indiaVix: number;
  readonly adx14: number;
  readonly absDelta: number;
  readonly absGamma: number;
  readonly theta: number;
  readonly bidAskSpreadPct: number;
  readonly roomToOpposingWallPts: number | null;
  readonly structuralAnchorDistPts: number | null;
  readonly instrumentAtmLtp: number;
  readonly isNifty: boolean;
  readonly trailBeFraction?: number; // default 0.78
  readonly trailLockFraction?: number; // default 0.90
}

export interface DynamicExitPlan {
  readonly rawSpotTargetPts: number;
  readonly rawSpotRiskPts: number;
  readonly premiumTarget: number;
  readonly premiumStopLoss: number;
  readonly premReward: number;
  readonly premRisk: number;
  readonly riskRewardRatio: number;
  readonly trailingBreakevenTrigger: number;
  readonly trailingBreakevenSl: number;
  readonly trailingLockTrigger: number;
  readonly trailingLockSl: number;
  readonly spreadBufferRs: number;
}

export interface TimeMachineInput {
  readonly bars5m: OHLCBar[];
  readonly remainingBars: number;
  readonly entrySpot: number;
  readonly entryLtp: number;
  readonly premiumTarget: number;
  readonly premiumStopLoss: number;
  readonly delta: number;
  readonly gamma: number;
  readonly theta: number;
  readonly lotSize: number;
  readonly optionType: OptionSide;
  readonly roundTripChargesInr: number;
  readonly lots?: number; // default 1
  readonly paths?: number; // default 10_000
  readonly blockSizeBars?: number; // default 3 (3-bar block bootstrap)
  readonly fanPathCount?: number; // default 35
  readonly seed?: number; // deterministic PRNG seed for tests
  readonly direction?: 'LONG' | 'SHORT'; // inferred from optionType if omitted
  readonly underlyingId?: string;
  readonly barsPerSession?: number; // default 75 for NSE/BSE 5m sessions
}

export interface TimeMachineFanPath {
  readonly outcome: 'WIN' | 'STOP' | 'FLAT';
  readonly points: number[]; // Downsampled option premium trajectory
}

export interface TimeMachineResult {
  readonly verdict: TimeMachineVerdict;
  readonly pathsSimulated: number;
  readonly computeMs: number;
  readonly targetFirstPct: number;
  readonly stopFirstPct: number;
  readonly openAtClosePct: number;
  readonly expectedValueInr: number;
  readonly fanPaths: TimeMachineFanPath[]; // 35 downsampled paths for UI chart
  readonly historicalMatch: {
    readonly sessionsEvaluated: number;
    readonly firedCount: number;
    readonly targetHits: number;
    readonly stopHits: number;
    readonly flatCloses: number;
    readonly winRatePct: number;
  };
  readonly blockReason: string | null;
}

export type MacroEventCategory =
  | 'RBI_MPC'
  | 'US_FOMC'
  | 'INDIA_CPI'
  | 'US_CPI'
  | 'UNION_BUDGET'
  | 'GDP'
  | 'OTHER';

export interface MacroCalendarEvent {
  readonly id: string;
  readonly title: string;
  readonly category: MacroEventCategory;
  readonly scheduledAtIso: string;
  readonly impact: 'HIGH' | 'MEDIUM' | 'LOW';
  readonly blackoutMinutesBefore?: number; // default 20
  readonly blackoutMinutesAfter?: number; // default 20
  readonly affectedSegments?: ExchangeSegment[]; // omitted/empty => all segments
}

export interface EarningsEvent {
  readonly symbol: string;
  readonly underlyingId?: string;
  readonly announcementAtIso: string;
  readonly quarterLabel?: string;
  readonly blackoutHoursBefore?: number; // default 48
  readonly blackoutHoursAfter?: number; // default 48
}

export interface NewsHeadlineItem {
  readonly id: string;
  readonly headline: string;
  readonly source: string;
  readonly publishedAtIso: string;
  readonly symbols?: string[]; // omitted/empty => market-wide
  readonly sentiment: 'POSITIVE' | 'NEGATIVE' | 'NEUTRAL';
  readonly isShock?: boolean;
}

export interface NewsGuardInput {
  readonly asset: MultiAssetSpec;
  readonly now?: Date;
  readonly pinnedExpiry?: PinnedExpiry | null;
  readonly tradingDaysToExpiry?: number;
  readonly deliveryCutoffTradingDays?: number; // default 4 (configurable 3 or 4)
  readonly macroEvents?: MacroCalendarEvent[];
  readonly earningsEvents?: EarningsEvent[];
  readonly headlines?: NewsHeadlineItem[];
  readonly holidays?: ReadonlySet<string>;
}

export interface NewsEventCheckResult {
  readonly blocked: boolean;
  readonly severity: 'CLEAR' | 'ADVISORY' | 'BLOCK';
  readonly badges: string[];
  readonly blockReason: string | null;
  readonly macroBlackoutBlocked?: boolean;
  readonly earningsBlocked?: boolean;
  readonly physicalDeliveryBlocked?: boolean;
  readonly shockDetected?: boolean;
}

export type MarketParticipantType = 'FII' | 'DII' | 'PRO' | 'CLIENT';

export interface ParticipantOiSnapshot {
  readonly istDate: string;
  readonly participant: MarketParticipantType;
  readonly futureIndexLong: number;
  readonly futureIndexShort: number;
  readonly futureIndexNet: number;
  readonly futureStockLong: number;
  readonly futureStockShort: number;
  readonly futureStockNet: number;
  readonly optionIndexCallLong: number;
  readonly optionIndexCallShort: number;
  readonly optionIndexPutLong: number;
  readonly optionIndexPutShort: number;
  readonly netBias: 'BULLISH' | 'BEARISH' | 'NEUTRAL';
  readonly source: string;
}

export interface BulkBlockDeal {
  readonly istDate: string;
  readonly symbol: string;
  readonly dealType: 'BULK' | 'BLOCK';
  readonly side: 'BUY' | 'SELL';
  readonly clientName: string;
  readonly quantity: number;
  readonly tradePrice: number;
  readonly valueCr: number;
}

export interface InstitutionalFlowContext {
  readonly istDate: string;
  readonly fetchedAt: string;
  readonly isLive: boolean;
  readonly source: string;
  readonly participants: ParticipantOiSnapshot[];
  readonly bulkBlockDeals: BulkBlockDeal[];
  readonly fiiIndexFuturesNet: number;
  readonly diiIndexFuturesNet: number;
  readonly directionalBias: 'BULLISH' | 'BEARISH' | 'NEUTRAL';
  readonly notes: string[];
}

export interface RiskBudgetConfig {
  readonly capitalInr: number;
  readonly maxLossPerTradeInr: number;
  readonly maxDailyLossInr: number;
  readonly maxTradesPerDayGlobal: number;
  readonly maxTradesPerDayPerSymbol: number;
  readonly maxConsecutiveLosses: number;
  readonly maxConcurrentPerSymbol: number;
  readonly maxConcurrentGlobal: number;
  readonly cooldownMinutes: number;
  readonly entryStartIst: string; // '09:30'
  readonly entryEndIst: string; // '14:45'
  readonly autoFlatIst: string; // '15:18'
  readonly mcxAutoFlatIst: string; // '23:15'
  readonly paperMode: boolean;
  readonly staticIpVerified?: boolean;
  readonly exchangeAlgoId?: string;
  readonly maxConcurrentPerSector?: number; // default 2
  readonly mcxEntryStartIst?: string; // default '09:00'
  readonly mcxEntryEndIst?: string; // default '23:00'
  readonly brokerApiKeyRegistered?: boolean; // SEBI April 2026 Gate 3
  readonly deliveryCutoffTradingDays?: number; // 3 or 4, default 4
}

export interface RiskGateEvaluation {
  readonly allowed: boolean;
  readonly recommendedLots: number;
  readonly maxRiskInr: number;
  readonly blockReason: string | null;
  readonly dailyLossBufferRemainingInr: number;
  readonly tradesRemainingGlobal: number;
}

export interface RiskBudgetState {
  readonly istDate: string;
  readonly config: RiskBudgetConfig;
  readonly todayRealizedBotPnlInr: number;
  readonly todayTradesCount: number;
  readonly todayTradesBySymbol: Record<string, number>;
  readonly consecutiveLosses: number;
  readonly isDailyLossHalted: boolean;
  readonly isConsecutiveLossHalted: boolean;
  readonly dailyLossBufferRemainingInr: number;
  readonly tradesRemainingGlobal: number;
  readonly activeCountGlobal: number;
  readonly activeCountBySymbol: Record<string, number>;
  readonly activeCountBySector: Record<string, number>;
}

export interface DailyRiskState {
  readonly istDate: string;
  readonly todayRealizedBotPnlInr: number;
  readonly todayTradesCount: number;
  readonly todayTradesBySymbol: Record<string, number>;
  readonly consecutiveLosses: number;
  readonly isDailyLossHalted: boolean;
  readonly isConsecutiveLossHalted: boolean;
  /** Cooldown expiry epoch ms keyed by `${underlyingId}:${direction}` */
  readonly cooldownUntilMsByKey: Record<string, number>;
  readonly updatedAt: string;
}

export interface FiveGateV2Evaluation {
  readonly gateNumber: number;
  readonly id: string;
  readonly title: string;
  readonly status: 'PASS' | 'CAUTION' | 'FAIL';
  readonly bias: 'BULLISH' | 'BEARISH' | 'NEUTRAL';
  readonly headline: string;
  readonly detail: string;
  readonly scoreContribution: number;
  readonly hardBlock?: boolean;
}

export interface FiveGateIndicatorSnapshot {
  readonly ema9: number;
  readonly ema20: number;
  readonly ema50?: number;
  readonly vwap: number;
  readonly bbPercentB: number;
  readonly superTrendDirection: 'BULLISH' | 'BEARISH';
  readonly macdHistogram: number;
  readonly plusDi: number;
  readonly minusDi: number;
  readonly callWallStrike: number | null;
  readonly putWallStrike: number | null;
  readonly roomToOpposingWallPts: number | null;
  readonly nearAtmDeltaPcr?: number | null;
}

export interface FiveGateV2Input {
  readonly asset: MultiAssetSpec;
  readonly pinnedExpiry: PinnedExpiry;
  readonly bars5m: OHLCBar[];
  readonly optionChain: OptionQuoteLive[];
  readonly spotPrice: number;
  readonly indiaVix: number;
  readonly timestampMs?: number;
  readonly heavyweights?: HeavyweightQuote[];
  readonly benchmarkBars5m?: OHLCBar[];
  readonly relativeStrengthPctOverride?: number;
  readonly rvolOverride?: number;
  readonly priorNearAtmPcr?: number;
  readonly calibratedParams?: Partial<CalibratedEngineParams>;
  readonly institutionalFlow?: InstitutionalFlowContext | null;
  readonly minGatesToQualify?: number; // default 4
  readonly minRiskRewardRatio?: number; // default 1.10
}

export interface FiveGateCandidateResult {
  readonly underlyingId: string;
  readonly symbol: string;
  readonly assetClass: AssetClass;
  readonly timestampMs: number;
  readonly state: 'NONE' | 'ARMED_WAITING' | 'CANDIDATE';
  readonly direction: TradeDirection;
  readonly optionType: OptionSide | null;
  readonly gatesPassed: number;
  readonly totalGates: number;
  readonly decisionScorePct: number;
  readonly gates: FiveGateV2Evaluation[];
  readonly spotPrice: number;
  readonly indiaVix: number;
  readonly adx14: number;
  readonly atr14: number;
  readonly rsi14: number;
  readonly rvol: number;
  readonly relativeStrengthPct: number;
  readonly nearAtmPcr: number;
  readonly selectedOption: OptionQuoteLive | null;
  readonly exitPlan: DynamicExitPlan | null;
  readonly climaxSpikeBlocked: boolean;
  readonly antiChaseBlocked: boolean;
  readonly triggerDistancePts: number;
  readonly reason: string;
  readonly indicators?: FiveGateIndicatorSnapshot;
}

export interface ValidatedCandidate {
  readonly id: string;
  readonly candidate: FiveGateCandidateResult;
  readonly asset: MultiAssetSpec;
  readonly direction: 'LONG' | 'SHORT';
  readonly optionType: OptionSide;
  readonly selectedOption: OptionQuoteLive;
  readonly exitPlan: DynamicExitPlan;
  readonly timeMachine: TimeMachineResult;
  readonly newsCheck?: NewsEventCheckResult;
  readonly constituentGroup?: string;
  readonly masterWeight?: number;
  readonly timestampMs: number;
}

export interface ArbitrationRejection {
  readonly candidate: ValidatedCandidate;
  readonly reason: string;
  readonly conflictWithUnderlyingId?: string;
}

export interface ArbitrationDecision {
  readonly strategyId: string;
  readonly strategyName: string;
  readonly approved: ValidatedCandidate[];
  readonly rejected: ArbitrationRejection[];
  readonly summary: string;
}

export interface IMasterArbiterStrategy {
  readonly id: string;
  readonly name: string;
  readonly description?: string;
  arbitrate(
    candidates: ValidatedCandidate[],
    activeTrades: TrackedBotTrade[],
    budget: RiskBudgetState
  ): ArbitrationDecision;
}

export interface ArmedProposal {
  readonly id: string;
  readonly underlyingId: string;
  readonly symbol: string;
  readonly assetClass: AssetClass;
  readonly direction: 'LONG' | 'SHORT';
  readonly gatesPassed: number;
  readonly decisionScorePct: number;
  readonly spotPrice: number;
  readonly triggerDistancePts: number;
  readonly headline: string;
  readonly armedAt: string;
}

export interface TrackedBotTrade {
  readonly id: string;
  readonly mode: TradeMode;
  readonly underlyingId: string;
  readonly symbol: string;
  readonly assetClass: AssetClass;
  readonly sectorCluster: string;
  readonly direction: 'LONG' | 'SHORT';
  readonly optionType: OptionSide;
  // Immutable Contract Integrity fields (never match ticks by strike alone)
  readonly instrumentKey: string;
  readonly exchangeSegment: ExchangeSegment;
  readonly expiryIso: string;
  readonly strike: number;
  readonly lotSize: number;
  readonly lots: number;
  readonly quantity: number;
  readonly entrySpot: number;
  readonly entryPremium: number;
  currentPremium: number;
  peakPremium: number;
  worstPremium: number;
  readonly initialStopLoss: number;
  activeStopLoss: number;
  readonly targetPremium: number;
  readonly trailingBreakevenTrigger: number;
  readonly trailingBreakevenSl: number;
  readonly trailingLockTrigger: number;
  readonly trailingLockSl: number;
  trailingStage: TrailingStage;
  status: ProposalLifecycleStatus;
  readonly decisionScorePct: number;
  readonly gatesPassed: number;
  readonly timeMachine: TimeMachineResult;
  readonly newsBadges: string[];
  readonly triggeredAt: string;
  resolvedAt?: string;
  exitPremium?: number;
  exitReason?: TradeExitReason;
  grossPnlInr?: number;
  chargesInr?: number;
  netPnlInr?: number;
  lastTickAtMs: number;
  lastTickLatencyMs?: number;
  readonly istDate?: string; // YYYY-MM-DD (Asia/Kolkata)
  readonly slippageInr?: number;
  readonly humanTicketId?: string;
}

export interface BlockedNearMiss {
  readonly id: string;
  readonly underlyingId: string;
  readonly symbol: string;
  readonly assetClass: AssetClass;
  readonly direction: 'LONG' | 'SHORT';
  readonly strike: number | null;
  readonly optionType: OptionSide | null;
  readonly expiryIso: string | null;
  readonly entryLtp: number | null;
  readonly computedStopLoss: number | null;
  readonly computedTarget: number | null;
  readonly decisionScorePct: number;
  readonly gatesPassed: number;
  readonly blockedAtStage: 'NEWS_GUARD' | 'TIME_MACHINE' | 'MASTER_ARBITER' | 'RISK_BUDGET_GATE' | 'FIVE_GATE';
  readonly blockReason: string;
  readonly timeMachine?: TimeMachineResult;
  readonly timestamp: string;
}

export interface HumanOrderTicket {
  readonly ticketId: string;
  readonly tradeId: string;
  readonly instrumentKey: string;
  readonly symbol: string;
  readonly side: 'BUY';
  readonly lots: number;
  readonly quantity: number;
  readonly limitPrice: number;
  readonly stopLoss: number;
  readonly target: number;
  readonly riskGatePassed: boolean;
  readonly staticIpVerified: boolean;
  readonly exchangeAlgoId: string;
  status: 'AWAITING_HUMAN_APPROVAL' | 'APPROVED_SUBMITTED' | 'REJECTED' | 'EXPIRED';
  readonly createdAt: string;
  decidedAt?: string;
}

/**
 * Canonical LIVE_BOT-only Reliability KPIs (never includes HISTORICAL_REPLAY).
 * Invariants:
 *   todaySuccessCount = todayTargetHits + todayClosedProfitCount
 *   todayResolvedTotal = todaySuccessCount + todayFailedSlCount + todayClosedFlatCount
 *   todayReliabilityPct = todayResolvedTotal === 0 ? 0 : round2((todaySuccessCount / todayResolvedTotal) * 100)
 *   overallSuccessCount = overallTargetHits + overallClosedProfitCount
 *   overallResolvedTotal = overallSuccessCount + overallFailedSlCount + overallClosedFlatCount
 *   overallReliabilityPct = overallResolvedTotal === 0 ? 0 : round2((overallSuccessCount / overallResolvedTotal) * 100)
 */
export interface ReliabilityKpis {
  readonly todaySuccessCount: number;
  readonly todayClosedProfitCount: number;
  readonly todayFailedSlCount: number;
  readonly todayClosedFlatCount: number;
  readonly todayResolvedTotal: number;
  readonly todaySuccessRatioPct: number;
  readonly todaySlRatePct: number;
  readonly todayReliabilityPct: number;
  readonly todayNetPaperPnlInr: number;
  readonly overallSuccessCount: number;
  readonly overallClosedProfitCount: number;
  readonly overallFailedSlCount: number;
  readonly overallClosedFlatCount: number;
  readonly overallResolvedTotal: number;
  readonly overallSuccessRatioPct: number;
  readonly overallSlRatePct: number;
  readonly overallReliabilityPct: number;
  readonly overallNetPaperPnlInr: number;
}

export interface EodCalibrationSnapshot {
  readonly istDate: string;
  readonly generatedAt: string;
  readonly tradesAnalyzed: number;
  readonly blockedAnalyzed: number;
  readonly dailyReliabilityPct: number;
  readonly netPnlInr: number;
  readonly recommendedMinDecisionScore: number; // Clamped [65..78]
  readonly recommendedClimaxAtrMult: number; // Clamped [1.9..2.5]
  readonly recommendedTrailBeFraction: number; // Clamped [0.72..0.84]
  readonly notes: string[];
}

export type NotificationEventType =
  | 'PRE_MARKET_0908'
  | 'ORB_0930'
  | 'SIGNAL_TRIGGERED'
  | 'TRAIL_LOCKED'
  | 'TRADE_RESOLVED'
  | 'AUTO_FLAT_WARNING_1510'
  | 'EOD_SUMMARY_1531'
  | 'RISK_HALT';

export interface NotificationMessage {
  readonly eventType: NotificationEventType;
  readonly title: string;
  readonly body: string;
  readonly timestamp: string;
  readonly istDate: string;
  readonly symbol?: string;
  readonly severity?: 'INFO' | 'SUCCESS' | 'WARNING' | 'CRITICAL';
  readonly metadata?: Record<string, string | number | boolean | null>;
}

export interface EodWorkbookResult {
  readonly istDate: string;
  readonly fileName: string;
  readonly mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
  /** Node Buffer extends Uint8Array; using Uint8Array keeps v2Types.ts browser-safe */
  readonly buffer: Uint8Array;
  readonly sheetNames: string[];
  readonly rowCounts: Record<string, number>;
  readonly tradesCount: number;
  readonly blockedCount: number;
  readonly generatedAt: string;
}

export interface INotifier {
  readonly id: string;
  readonly name: string;
  readonly channel?: 'TELEGRAM' | 'WEBHOOK' | 'CONSOLE' | 'MEMORY' | string;
  readonly enabled?: boolean;
  send(message: NotificationMessage): Promise<void>;
  sendWorkbook?(workbook: EodWorkbookResult, caption?: string): Promise<void>;
  sendDocument?(
    fileName: string,
    content: Uint8Array,
    caption?: string,
    mimeType?: string
  ): Promise<void>;
}

export interface TelegramDeliveryStatus {
  readonly configured: boolean;
  readonly enabled: boolean;
  readonly sentCount: number;
  readonly failedCount: number;
  readonly lastDeliveredAtIso: string | null;
  /** Sanitized delivery error string — MUST NEVER contain TELEGRAM_BOT_TOKEN */
  readonly lastError: string | null;
}

export interface IMarketFeedAdapter {
  readonly id: string;
  readonly name: string;
  readonly supportsMcxOptionChain: boolean;
  readonly maxKeysPerSocket: number;
  connect(): Promise<void>;
  disconnect(): Promise<void>;
  subscribe(instrumentKeys: string[]): Promise<void>;
  unsubscribe(instrumentKeys: string[]): Promise<void>;
  onTick(handler: (tick: NormalizedMarketTick) => void): void | (() => void);
  getHealth(): FeedHealthStatus | FeedHealthReport;
  fetchInstrumentMaster(segment: 'NSE' | 'BSE' | 'MCX', refDate?: Date): Promise<InstrumentContract[]>;
  fetchHistoricalBars(instrumentKey: string, interval: '1m' | '5m', tradingDays: number): Promise<OHLCBar[]>;
  fetchOptionChain?(underlyingId: string, expiryIso: string): Promise<OptionQuoteLive[]>;
}

export interface ILiveTokenFeedAdapter extends IMarketFeedAdapter {
  setAccessToken(
    token: string | null,
    options?: {
      readonly source?: BrokerTokenSource;
      readonly reconnect?: boolean;
    }
  ): Promise<BrokerConnectionStatus>;
  clearAccessToken(): Promise<BrokerConnectionStatus>;
  getBrokerStatus(): BrokerConnectionStatus;
  exchangeOAuthCode?(params: {
    readonly code: string;
    readonly redirectUri: string;
    readonly apiKey?: string;
    readonly apiSecret?: string;
  }): Promise<{
    readonly accessToken: string;
    readonly extendedToken?: string;
    readonly userId?: string;
    readonly userName?: string;
  }>;
  onStatusChange?(handler: (status: BrokerConnectionStatus) => void): () => void;
}

export interface IStateRepository {
  readonly id: string;
  readonly name?: string;
  readonly tier?: StateRepositoryTier;
  saveLiveTrade(trade: TrackedBotTrade): Promise<void>;
  getActiveLiveTrades(): Promise<TrackedBotTrade[]>;
  getAllLiveTrades(istDate?: string): Promise<TrackedBotTrade[]>;
  savePinnedExpiries(istDate: string, map: Record<string, PinnedExpiry>): Promise<void>;
  getPinnedExpiries(istDate: string): Promise<Record<string, PinnedExpiry> | null>;
  saveDailyRiskState(istDate: string, state: DailyRiskState): Promise<void>;
  getDailyRiskState(istDate: string): Promise<DailyRiskState | null>;
  archiveResolvedTrade(trade: TrackedBotTrade, mode?: TradeMode): Promise<void>;
  getReplayTrades(istDate?: string): Promise<TrackedBotTrade[]>;
  archiveBlockedNearMiss(miss: BlockedNearMiss): Promise<void>;
  getBlockedNearMisses(istDate?: string): Promise<BlockedNearMiss[]>;
  saveEodCalibration(calibration: EodCalibrationSnapshot): Promise<void>;
  loadLatestCalibration(): Promise<EodCalibrationSnapshot | null>;
  computeLiveReliabilityKpis(istDate: string): Promise<ReliabilityKpis>;
  saveHistoricalBars?(instrumentKey: string, interval: '1m' | '5m', bars: OHLCBar[]): Promise<void>;
  getHistoricalBars?(instrumentKey: string, interval: '1m' | '5m', limit?: number): Promise<OHLCBar[]>;
  exportSnapshot(): Promise<string>;
  restoreSnapshot(serialized: string): Promise<void>;
  close?(): Promise<void>;
}

export interface IInstrumentScanner {
  readonly id: string;
  readonly name: string;
  readonly description?: string;
  readonly priority?: number; // Lower runs first (default 100)
  readonly enabled?: boolean; // Default true
  readonly supportedAssetClasses: readonly AssetClass[];
  supportsAsset(asset: MultiAssetSpec): boolean;
  getUniverse?(): readonly MultiAssetSpec[];
  scan(input: FiveGateV2Input): FiveGateCandidateResult | Promise<FiveGateCandidateResult>;
}

export interface V2RegistrySnapshot {
  readonly activeIds: {
    readonly feedAdapterId: string | null;
    readonly masterArbiterId: string | null;
    readonly stateRepositoryId: string | null;
    readonly notifierId: string | null;
    readonly instrumentScannerId: string | null;
  };
  readonly counts: {
    readonly feedAdapters: number;
    readonly masterArbiters: number;
    readonly stateRepositories: number;
    readonly notifiers: number;
    readonly instrumentScanners: number;
  };
  readonly feedAdapters: Array<{
    readonly id: string;
    readonly name: string;
    readonly supportsMcxOptionChain: boolean;
    readonly maxKeysPerSocket: number;
    readonly health: FeedHealthStatus;
    readonly active: boolean;
  }>;
  readonly masterArbiters: Array<{
    readonly id: string;
    readonly name: string;
    readonly description: string;
    readonly active: boolean;
  }>;
  readonly stateRepositories: Array<{
    readonly id: string;
    readonly name: string;
    readonly tier: StateRepositoryTier;
    readonly active: boolean;
  }>;
  readonly notifiers: Array<{
    readonly id: string;
    readonly name: string;
    readonly channel: string;
    readonly enabled: boolean;
    readonly active: boolean;
  }>;
  readonly instrumentScanners: Array<{
    readonly id: string;
    readonly name: string;
    readonly description: string;
    readonly priority: number;
    readonly enabled: boolean;
    readonly supportedAssetClasses: AssetClass[];
    readonly universeCount: number;
    readonly active: boolean;
  }>;
}

export interface BarCloseEvent {
  readonly instrumentKey: string;
  readonly interval: '1m' | '5m';
  readonly bar: OHLCBar;
  readonly bars: readonly OHLCBar[];
}

export interface TickEvaluationDelta {
  readonly tradeId: string;
  readonly instrumentKey: string;
  readonly symbol: string;
  readonly currentPremium: number;
  readonly peakPremium: number;
  readonly worstPremium: number;
  readonly activeStopLoss: number;
  readonly trailingStage: TrailingStage;
  readonly status: ProposalLifecycleStatus;
  readonly unrealizedPnlInr: number;
  readonly lastTickAtMs: number;
  readonly lastTickLatencyMs: number;
  readonly stateChanged: boolean;
}

export type TradeTransitionKind =
  | 'TRAIL_BE_LOCKED'
  | 'TRAIL_PROFIT_LOCKED'
  | 'TARGET_HIT'
  | 'STOP_LOSS_HIT'
  | 'TRAIL_STOP_HIT'
  | 'AUTO_FLAT_EOD'
  | 'MANUAL_CLOSE';

export interface TradeTransitionEvent {
  readonly tradeId: string;
  readonly instrumentKey: string;
  readonly symbol: string;
  readonly kind: TradeTransitionKind;
  readonly previousStatus: ProposalLifecycleStatus;
  readonly nextStatus: ProposalLifecycleStatus;
  readonly previousTrailingStage: TrailingStage;
  readonly nextTrailingStage: TrailingStage;
  readonly triggerLtp: number;
  readonly activeStopLoss: number;
  readonly timestampMs: number;
  readonly trade: TrackedBotTrade;
}

export type SchedulerMilestoneId =
  | 'MASTER_LOAD_0845'
  | 'EXPIRY_PIN_0900'
  | 'PRE_MARKET_0908'
  | 'MARKET_OPEN_0915'
  | 'ORB_ENTRY_OPEN_0930'
  | 'INTRADAY_SCAN_5M'
  | 'AUTO_FLAT_WARNING_1510'
  | 'AUTO_FLAT_1518'
  | 'EOD_SELF_TRAIN_1531'
  | 'MCX_AUTO_FLAT_2315';

export interface SchedulerMilestoneRecord {
  readonly id: SchedulerMilestoneId;
  readonly timeIst: string; // e.g. '08:45'
  readonly label: string; // e.g. 'Master Load'
  readonly completedAtIso: string | null;
  readonly status: 'PENDING' | 'COMPLETED' | 'SKIPPED' | 'ERROR';
  readonly detail?: string;
}

export interface AutonomousSchedulerStatus {
  readonly enabled: boolean;
  readonly running: boolean;
  readonly paused: boolean;
  readonly istDate: string;
  readonly istTimeHHMM: string;
  readonly nseSessionStatus: NseSessionStatus;
  readonly mcxSessionStatus: McxSessionStatus;
  readonly lastScanIso: string | null;
  readonly scanCountToday: number;
  readonly nextMilestone: {
    readonly id: SchedulerMilestoneId;
    readonly timeIst: string;
    readonly label: string;
  } | null;
  readonly completedMilestonesToday: SchedulerMilestoneId[];
  readonly milestones: SchedulerMilestoneRecord[];
  readonly lastError: string | null;
}

export interface LiveCockpitState {
  readonly timestamp: string;
  readonly istDate: string;
  readonly nseSessionStatus: NseSessionStatus;
  readonly mcxSessionStatus: McxSessionStatus;
  readonly feedAdapterId: string;
  readonly feedHealth: FeedHealthStatus;
  readonly subscribedKeysCount: number;
  readonly pinnedExpiries: Record<string, PinnedExpiry>;
  readonly spots: Record<string, { spot: number; changePct: number; vix: number }>;
  readonly kpis: ReliabilityKpis;
  readonly riskConfig: RiskBudgetConfig;
  readonly dailyLossBufferRemainingInr: number;
  readonly dailyRealizedPnlInr: number;
  readonly consecutiveLosses: number;
  readonly isDailyLossHalted: boolean;
  readonly activeStrategyId: string;
  readonly todayTradesTaken: number;
  readonly armedProposals: ArmedProposal[];
  readonly activeTrades: TrackedBotTrade[];
  readonly resolvedTrades: TrackedBotTrade[];
  readonly blockedNearMisses: BlockedNearMiss[];
  readonly pendingHumanTickets: HumanOrderTicket[];
  readonly latestCalibration: EodCalibrationSnapshot | null;
  // Phase A Autonomous Runtime Telemetry (optional on interface for backward compatibility)
  readonly feedMode?: FeedMode;
  readonly brokerStatus?: BrokerConnectionStatus;
  readonly schedulerStatus?: AutonomousSchedulerStatus;
  readonly persistenceBackend?: string;
  readonly telegramEnabled?: boolean;
}

export type WsServerEvent =
  | {
      readonly type: 'SNAPSHOT';
      readonly timestampMs: number;
      readonly payload: LiveCockpitState;
    }
  | {
      readonly type: 'TICK_DELTA';
      readonly timestampMs: number;
      readonly spots?: Record<string, { spot: number; changePct: number; vix: number }>;
      readonly tradeDeltas: TickEvaluationDelta[];
    }
  | {
      readonly type: 'PROPOSAL_EVENT';
      readonly timestampMs: number;
      readonly kind: 'ARMED';
      readonly payload: ArmedProposal;
    }
  | {
      readonly type: 'PROPOSAL_EVENT';
      readonly timestampMs: number;
      readonly kind: 'TRIGGERED' | 'RESOLVED';
      readonly payload: TrackedBotTrade;
    }
  | {
      readonly type: 'PROPOSAL_EVENT';
      readonly timestampMs: number;
      readonly kind: 'BLOCKED';
      readonly payload: BlockedNearMiss;
    }
  | {
      readonly type: 'KPI_UPDATE';
      readonly timestampMs: number;
      readonly payload: ReliabilityKpis;
    }
  | {
      readonly type: 'RISK_UPDATE';
      readonly timestampMs: number;
      readonly payload: {
        readonly riskConfig: RiskBudgetConfig;
        readonly dailyLossBufferRemainingInr: number;
        readonly todayTradesTaken: number;
        readonly dailyRealizedPnlInr: number;
        readonly consecutiveLosses: number;
        readonly isDailyLossHalted: boolean;
      };
    }
  | {
      readonly type: 'TICKET_UPDATE';
      readonly timestampMs: number;
      readonly payload: HumanOrderTicket;
    }
  | {
      readonly type: 'HEARTBEAT';
      readonly timestampMs: number;
      readonly feedHealth: FeedHealthStatus;
      readonly subscribedKeysCount: number;
    }
  | {
      readonly type: 'BROKER_STATUS_UPDATE';
      readonly timestampMs: number;
      readonly payload: BrokerConnectionStatus;
    }
  | {
      readonly type: 'SCHEDULER_UPDATE';
      readonly timestampMs: number;
      readonly payload: AutonomousSchedulerStatus;
    };

export type WsClientCommand =
  | { readonly type: 'REQUEST_SNAPSHOT' }
  | { readonly type: 'PING'; readonly clientTimeMs?: number }
  | {
      readonly type: 'SUBSCRIBE_FILTER';
      readonly assetClass?: AssetClass | 'ALL';
      readonly underlyingId?: string;
    };
