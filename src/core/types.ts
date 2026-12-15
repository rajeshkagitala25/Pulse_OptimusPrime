export type TradeDirection = 'LONG' | 'SHORT' | 'WAIT' | 'NO_TRADE';
export type OptionSide = 'CE' | 'PE';
export type GateStatus = 'PASS' | 'CAUTION' | 'FAIL';
export type GateBias = 'BULLISH' | 'BEARISH' | 'NEUTRAL';
export type ExpiryType = 'WEEKLY' | 'MONTHLY';
export type CandleInterval = '5m' | '15m' | '1h' | '1d';
export type MarketSessionState = 'OPEN' | 'PRE_OPEN' | 'CLOSED';
export type ScenarioPreset =
  | 'LIVE'
  | 'BULLISH_CONSENSUS'
  | 'BEARISH_BREAKDOWN'
  | 'BANK_DIVERGENCE'
  | 'THETA_TRAP';

export interface OHLCBar {
  timestamp: number;
  timeLabel: string;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export interface ConstituentSpec {
  symbol: string;
  name: string;
  weightPct: number;
}

export interface HeavyweightQuote {
  symbol: string;
  name: string;
  weightPct: number;
  price: number;
  changePct: number;
  status: 'UP' | 'DOWN' | 'FLAT';
}

export interface OptionChainStrike {
  strike: number;
  ceLtp: number;
  ceOi: number;
  ceChangeOi: number;
  ceIv: number;
  ceDelta: number;
  ceGamma: number;
  ceTheta: number;
  ceVega: number;
  ceBid: number;
  ceAsk: number;
  ceVolume: number;
  peLtp: number;
  peOi: number;
  peChangeOi: number;
  peIv: number;
  peDelta: number;
  peGamma: number;
  peTheta: number;
  peVega: number;
  peBid: number;
  peAsk: number;
  peVolume: number;
}

export interface FiiDiiSnapshot {
  date: string;
  fiiNetCr: number;
  diiNetCr: number;
  source: string;
}

/**
 * Declarative specification for a market/index worker agent.
 * Registering a new index (e.g., FINNIFTY, MIDCPNIFTY, SPX) requires only a MarketConfig.
 */
export interface MarketConfig {
  id: string;
  name: string;
  shortName: string;
  exchange: 'NSE' | 'BSE' | string;
  yahooSymbol: string;
  upstoxInstrumentKey?: string;
  nseOptionSymbol?: string;
  lotSize: number;
  strikeStep: number;
  /** Default ITM offset in points (V2 ITM Edge: e.g. 100 for NIFTY, 200 for BANKNIFTY/SENSEX) */
  itmOffsetPts: number;
  /** Maximum Call-Put wall span considered a tight OI pin (Theta trap) */
  tightWallPinPts: number;
  /** Minimum runway to overhead/underlying OI wall before flagging caution */
  minWallRunwayPts: number;
  /** Strike distance around ATM used for near-ATM PCR & wall analysis */
  nearAtmRadiusPts: number;
  /** Relative importance weight inside the Master Agent's weighted consensus strategy */
  masterWeight: number;
  /** Weekly expiry weekday (0=Sun .. 6=Sat) */
  weeklyExpiryWeekday: number;
  /** Reference spot price used only when live upstream feeds are unavailable */
  fallbackBaseSpot: number;
  /** Major index constituents tracked for Gate 2 Heavyweight Breadth */
  heavyweights: ConstituentSpec[];
  /** Optional cross-index ticker for Gate 2 confirmation (e.g., BankNifty for Nifty 50) */
  crossIndexRef?: {
    label: string;
    yahooSymbol: string;
  };
}

export interface SpotBarsResult {
  spotPrice: number;
  previousClose: number;
  spotChangePct: number;
  indiaVix: number;
  marketState: MarketSessionState;
  bars: OHLCBar[];
  heavyweights: HeavyweightQuote[];
  crossIndexPrice: number | null;
  crossIndexChangePct: number | null;
  crossIndexLabel: string | null;
  spotSource: string;
  heavyweightsSource: string;
  isLive: boolean;
}

export interface OptionChainResult {
  strikes: OptionChainStrike[];
  expiryLabel: string;
  underlyingSpot: number | null;
  source: string;
  isLiveOi: boolean;
}

export interface DataFetchOptions {
  interval: CandleInterval;
  range?: string;
  expiryType: ExpiryType;
  upstoxAccessToken?: string | null;
  scenario?: ScenarioPreset;
}

/**
 * Pluggable Data Source interfaces.
 * Lower `priority` runs first; failures automatically cascade to the next compatible source.
 */
export interface ISpotAndBarsSource {
  readonly id: string;
  readonly name: string;
  readonly priority: number;
  supportsMarket(market: MarketConfig): boolean;
  fetchSpotAndBars(market: MarketConfig, options: DataFetchOptions): Promise<SpotBarsResult | null>;
}

export interface IOptionChainSource {
  readonly id: string;
  readonly name: string;
  readonly priority: number;
  supportsMarket(market: MarketConfig): boolean;
  fetchOptionChain(
    market: MarketConfig,
    spotPrice: number,
    indiaVix: number,
    options: DataFetchOptions
  ): Promise<OptionChainResult | null>;
}

export interface IMacroFlowSource {
  readonly id: string;
  readonly name: string;
  readonly priority: number;
  fetchFiiDii(options: DataFetchOptions): Promise<FiiDiiSnapshot | null>;
}

export interface MarketDataBundle {
  market: MarketConfig;
  spotPrice: number;
  previousClose: number;
  spotChangePct: number;
  indiaVix: number;
  marketState: MarketSessionState;
  bars: OHLCBar[];
  strikes: OptionChainStrike[];
  expiryLabel: string;
  heavyweights: HeavyweightQuote[];
  crossIndexLabel: string | null;
  crossIndexPrice: number | null;
  crossIndexChangePct: number | null;
  fiiDii: FiiDiiSnapshot | null;
  sources: {
    spot: string;
    heavyweights: string;
    optionChain: string;
    fiiDii: string;
  };
  isLiveSpot: boolean;
  isLiveOi: boolean;
}

export interface GateMetric {
  label: string;
  value: string;
}

export interface GateEvaluation {
  id: string;
  gateNumber: number;
  title: string;
  status: GateStatus;
  bias: GateBias;
  headline: string;
  metrics: GateMetric[];
  detail: string;
  /** Optional directional score contribution (-100..+100) from this gate */
  scoreContribution?: number;
  /** Optional hard veto reason (e.g., Theta trap or severe decay) */
  hardBlock?: boolean;
}

export interface ComputedTechnicalMetrics {
  adx14: number;
  plusDi: number;
  minusDi: number;
  atr14: number;
  atrPct: number;
  rsi14: number;
  bbPercentB: number;
  ema20: number;
  ema50: number;
  vwapEstimate: number;
  pdh: number;
  pdl: number;
  orbHigh: number;
  orbLow: number;
  bullishHeavyweightsCount: number;
  bearishHeavyweightsCount: number;
  weightedBreadthScore: number;
}

export interface ComputedOiMetrics {
  atmStrike: number;
  callWallStrike: number;
  callWallOi: number;
  callWallChangeOi: number;
  putWallStrike: number;
  putWallOi: number;
  putWallChangeOi: number;
  nearAtmPcr: number;
  nearAtmDeltaPcr: number | null;
  maxPain: number;
  callUnwindingDetected: boolean;
  putUnwindingDetected: boolean;
  roomToCallWallPts: number;
  roomToPutWallPts: number;
  wallSpanPts: number;
}

export interface ComputedPricingMetrics {
  indiaVix: number;
  atmStrike: number;
  atmCeLtp: number;
  atmPeLtp: number;
  atmStraddlePrice: number;
  expectedRangeLow: number;
  expectedRangeHigh: number;
  atmCallIv: number;
  atmPutIv: number;
  ivSkewPct: number;
  ivRegime: 'LOW_CHEAP' | 'NORMAL' | 'HIGH_EXPENSIVE';
}

export interface TradeExecutionPlan {
  direction: TradeDirection;
  directionLabel: string;
  recommendedOptionType: OptionSide | null;
  recommendedStrike: number;
  strikeSelectionMode: 'ITM' | 'ATM' | 'NONE';
  recommendedLtp: number;
  recommendedDelta: number;
  recommendedTheta: number;
  thetaToPremiumPct: number;
  bidAskSpreadPct: number;
  preferDebitSpread: boolean;
  spotInvalidation: number;
  targetSpot: number;
  premiumStopLoss: number;
  premiumTarget: number;
  trailingBreakevenTrigger: number;
  trailingBreakevenSl: number;
  trailingLockTrigger: number;
  trailingLockSl: number;
  lotSize: number;
  estimatedLotCostInr: number;
}

/**
 * Shared mutable blackboard context passed through the ordered Gate Pipeline.
 * Custom gates can inspect earlier gate results and publish custom metadata into `extensions`.
 */
export interface GateContext {
  data: MarketDataBundle;
  technical: ComputedTechnicalMetrics;
  oi: ComputedOiMetrics;
  pricing: ComputedPricingMetrics;
  priorGates: GateEvaluation[];
  state: {
    dirPoints: number;
    directionalScore: number;
    primaryBias: GateBias;
    breadthAligned: boolean;
    antiChaseGuard: 'CLEAR' | 'OVERBOUGHT_WAIT' | 'OVERSOLD_WAIT';
    oiBias: GateBias;
    executionPlan?: TradeExecutionPlan;
  };
  extensions: Record<string, unknown>;
}

/**
 * Pluggable Gate interface.
 * Implement this interface and register it in `GateRegistry` to extend worker analysis.
 */
export interface IGate {
  readonly id: string;
  readonly order: number;
  readonly title: string;
  readonly description: string;
  evaluate(ctx: GateContext): GateEvaluation;
}

export interface HistoricalAccuracySnapshot {
  winRatePct: number | null;
  totalTrades: number;
  winningTrades: number;
  profitFactor: number;
  basisNote: string;
}

export interface WorkerSetupReport {
  workerId: string;
  market: MarketConfig;
  generatedAt: string;
  latencyMs: number;
  interval: CandleInterval;
  expiryType: ExpiryType;
  marketState: MarketSessionState;
  direction: TradeDirection;
  directionLabel: string;
  directionalScore: number; // -100 to +100
  buyabilityScore: number; // 0 to 100
  convictionPct: number; // 0 to 100
  convictionLabel: string;
  gatesPassed: number;
  totalGates: number;
  gates: GateEvaluation[];
  technical: ComputedTechnicalMetrics & {
    spotPrice: number;
    spotChangePct: number;
    antiChaseGuard: 'CLEAR' | 'OVERBOUGHT_WAIT' | 'OVERSOLD_WAIT';
    heavyweights: HeavyweightQuote[];
    crossIndexLabel: string | null;
    crossIndexPrice: number | null;
    crossIndexChangePct: number | null;
    fiiDii: FiiDiiSnapshot | null;
  };
  oi: ComputedOiMetrics & {
    chainSource: string;
    isLiveOi: boolean;
    expiryLabel: string;
  };
  pricing: ComputedPricingMetrics;
  executionPlan: TradeExecutionPlan;
  historicalAccuracy: HistoricalAccuracySnapshot;
  dataSources: MarketDataBundle['sources'];
  summary: string;
  cautionFlags: string[];
  error?: string;
}

export interface WorkerRunRequest {
  interval: CandleInterval;
  expiryType: ExpiryType;
  upstoxAccessToken?: string | null;
  scenario?: ScenarioPreset;
}

/**
 * Pluggable Worker Agent interface.
 * Any custom market agent can implement IWorkerAgent and be registered in WorkerRegistry.
 */
export interface IWorkerAgent {
  readonly id: string;
  readonly market: MarketConfig;
  analyze(request: WorkerRunRequest): Promise<WorkerSetupReport>;
}

export interface MasterAllocation {
  workerId: string;
  marketName: string;
  direction: TradeDirection;
  actionable: boolean;
  rank: number;
  allocationPct: number;
  allocatedCapitalInr: number;
  recommendedLots: number;
  contractLabel: string;
  convictionPct: number;
  rationale: string;
}

export interface CrossMarketDiagnostic {
  bullishWorkers: string[];
  bearishWorkers: string[];
  waitWorkers: string[];
  noTradeWorkers: string[];
  consensusRatioPct: number;
  weightedDirectionalScore: number;
  alignmentState:
    | 'SYNCHRONIZED_LONG'
    | 'SYNCHRONIZED_SHORT'
    | 'MIXED_DIVERGENCE'
    | 'RANGE_BOUND_WAIT'
    | 'THETA_TRAP_LOCKOUT';
  divergenceWarnings: string[];
}

export interface MasterStrategyContext {
  workers: WorkerSetupReport[];
  diagnostics: CrossMarketDiagnostic;
  capitalInr: number;
  riskPerTradePct: number;
}

export interface MasterStrategyDecision {
  masterDirection: TradeDirection;
  masterHeadline: string;
  masterConvictionPct: number;
  confidenceLabel: string;
  topPickWorkerId: string | null;
  allocations: MasterAllocation[];
  executiveSummary: string;
  conflictAnalysis: string;
  riskDirectives: string[];
}

/**
 * Pluggable Master Decision Strategy interface.
 * Implement and register in `MasterStrategyRegistry` to add new portfolio-level decision rules.
 */
export interface IMasterDecisionStrategy {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  decide(ctx: MasterStrategyContext): MasterStrategyDecision;
}

export interface MasterRunOptions {
  strategyId?: string;
  workerIds?: string[];
  interval?: CandleInterval;
  expiryType?: ExpiryType;
  capitalInr?: number;
  riskPerTradePct?: number;
  upstoxAccessToken?: string | null;
  scenario?: ScenarioPreset;
}

export interface MasterDecisionReport {
  id: string;
  generatedAt: string;
  totalLatencyMs: number;
  strategy: {
    id: string;
    name: string;
    description: string;
  };
  scenario: ScenarioPreset;
  interval: CandleInterval;
  expiryType: ExpiryType;
  capitalInr: number;
  decision: MasterStrategyDecision;
  diagnostics: CrossMarketDiagnostic;
  workerReports: WorkerSetupReport[];
  failedWorkers: Array<{ workerId: string; marketName: string; error: string }>;
}

export interface RegistrySnapshot {
  workers: Array<{
    id: string;
    name: string;
    exchange: string;
    yahooSymbol: string;
    lotSize: number;
    strikeStep: number;
    itmOffsetPts: number;
    masterWeight: number;
    heavyweightsCount: number;
  }>;
  gates: Array<{
    id: string;
    order: number;
    title: string;
    description: string;
  }>;
  dataSources: {
    spotAndBars: Array<{ id: string; name: string; priority: number }>;
    optionChain: Array<{ id: string; name: string; priority: number }>;
    macroFlow: Array<{ id: string; name: string; priority: number }>;
  };
  masterStrategies: Array<{
    id: string;
    name: string;
    description: string;
  }>;
}
