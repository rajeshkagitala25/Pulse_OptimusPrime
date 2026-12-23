/**
 * PulseOptimus_Gemini_v3 — Upgraded 35-Feature Two-Specialist Hybrid Brain,
 * Regime Playbook, Execution Audit, Recorder & Walk-Forward Types.
 *
 * Extends NiftyPulse's 25-feature contract cleanly with 10 structural/multi-TF
 * features, serialized Shallow GBDT Specialist A (~28 KB), Live Microstructure
 * Specialist B (9 live option-chain features), Platt calibration, and Firestore V2 entities.
 */

export type MarketRegimeTag =
  | 'OPENING_DRIVE'
  | 'TRENDING_EXPANSION'
  | 'MEAN_REVERSION'
  | 'HIGH_VOL_SHOCK'
  | 'LUNCH_CHOP'
  | 'EXHAUSTION_REVERSAL';

export type BrainDecisionMode = 'TWO_SPECIALIST_GBDT' | 'HYBRID_AI' | 'STRICT_QUANT_FALLBACK';

export type BrainRiskCategory =
  | 'CLEAN_SETUP'
  | 'EXHAUSTION_CHASE'
  | 'LUNCH_CHOP_TRAP'
  | 'REVENGE_REENTRY'
  | 'OI_WALL_COLLISION'
  | 'THETA_STALL_RISK';

export type PostExitForensicCategory =
  | 'MONITORING'
  | 'SL_WICK_OUT'
  | 'TRUE_REVERSAL'
  | 'THETA_STALL';

export type ExecutionMode = 'PAPER' | 'SEMI_AUTO' | 'LIVE';

export type StrategyMode =
  | 'NAKED_BUYING'
  | 'DEBIT_SPREAD'
  | 'SELECTIVE_BUY'
  | 'STAND_DOWN'
  | 'BLOCKED';

export type VixBucket = 'LOW_LT_13' | 'MID_13_17' | 'HIGH_GT_17';

/**
 * Original 25 NiftyPulse features (indices 0..24) — preserved in exact order for
 * Champion ML v9 linear baseline comparison and backward compatibility.
 */
export const BRAIN_FEATURE_NAMES_25 = [
  'adx14_norm',           // 0  [A]
  'adxSlope_norm',        // 1  [A]
  'diSpread_norm',        // 2  [A]
  'rsiDirectional_norm',  // 3  [A]
  'macdHistDir_norm',     // 4  [A]
  'atrPct_norm',          // 5  [A]
  'bbDirectionalExt_norm',// 6  [A]
  'ema9Ext_norm',         // 7  [A]
  'vwapDistDir_norm',     // 8  [A]
  'breadthDir_norm',      // 9  [B - Live]
  'nearPcrDir_norm',      // 10 [B - Live]
  'oiVelocityDir_norm',   // 11 [B - Live]
  'oiWallRoom_norm',      // 12 [B - Live]
  'gammaAccelFlag',       // 13 [B - Live]
  'futuresRvol_norm',     // 14 [B - Live]
  'futuresVwapDir_norm',  // 15 [B - Live]
  'orderbookRatio_norm',  // 16 [B - Live]
  'bidAskSpread_norm',    // 17 [B - Live]
  'waveLegNumber_norm',   // 18 [A]
  'minsSinceLastSl_norm', // 19 [A]
  'sessionSin',           // 20 [A]
  'sessionCos',           // 21 [A]
  'isLunchHour',          // 22 [A]
  'vix_norm',             // 23 [A]
  'gatesPassed_norm',     // 24 [A]
] as const;

/**
 * 10 Net-New Structural / Multi-TF Features (indices 25..34) computable
 * identically on 5-year 5m historical candles and live sessions.
 */
export const STRUCTURAL_FEATURE_NAMES_10 = [
  'tf15mEmaTrend_norm',    // 25 [A] Spot distance from 15m EMA20 in 15m ATRs
  'tf15mRsiDir_norm',      // 26 [A] Directional 15m RSI alignment
  'pdhDistAtr_norm',       // 27 [A] Distance to Previous Day High (ATRs)
  'pdlDistAtr_norm',       // 28 [A] Distance to Previous Day Low (ATRs)
  'openGapAtr_norm',       // 29 [A] Day Open minus Previous Close (ATRs)
  'orb15BreakoutDir_norm', // 30 [A] Alignment outside first 15m Opening Range
  'orb15WidthAtr_norm',    // 31 [A] Opening Range width in ATRs
  'dteNorm',               // 32 [A] Days to weekly expiry / 5
  'isExpiryDay',           // 33 [A] 1 on weekly NIFTY expiry, else 0
  'vix5dSlope_norm',       // 34 [A] 5-day India VIX change
] as const;

export const BRAIN_FEATURE_NAMES_35 = [
  ...BRAIN_FEATURE_NAMES_25,
  ...STRUCTURAL_FEATURE_NAMES_10,
] as const;

/**
 * Exact 26 Price / Time / Structural / VIX feature indices routed to Specialist A (Shallow GBDT).
 */
export const SPECIALIST_A_INDICES: readonly number[] = [
  0, 1, 2, 3, 4, 5, 6, 7, 8,
  18, 19, 20, 21, 22, 23, 24,
  25, 26, 27, 28, 29, 30, 31, 32, 33, 34,
] as const;

/**
 * Exact 9 Live Option-Chain Microstructure feature indices routed to Specialist B.
 */
export const SPECIALIST_B_INDICES: readonly number[] = [
  9, 10, 11, 12, 13, 14, 15, 16, 17,
] as const;

export const SPECIALIST_A_FEATURE_NAMES: readonly string[] = SPECIALIST_A_INDICES.map(
  (i) => BRAIN_FEATURE_NAMES_35[i]
);

export const SPECIALIST_B_FEATURE_NAMES: readonly string[] = SPECIALIST_B_INDICES.map(
  (i) => BRAIN_FEATURE_NAMES_35[i]
);

/**
 * Compact flat-node representation of a Shallow GBDT decision tree (depth <= 3, <= 15 nodes).
 * Serializes ~40 trees into ~24–30 KB JSON for Firestore MlModelVaultV2 storage.
 */
export interface GbdtTreeNode {
  /** -1 indicates leaf node; otherwise 0..25 index inside Specialist A feature slice */
  f: number;
  /** Split threshold (0 for leaves) */
  t: number;
  /** Leaf score contribution (0 for internal nodes) */
  v: number;
  /** Left child index (-1 for leaves) */
  l: number;
  /** Right child index (-1 for leaves) */
  r: number;
}

export interface GbdtFeatureImportance {
  featureName: string;
  featureIndex35: number;
  gainSharePct: number;
  splitCount: number;
}

export interface GbdtModelSnapshot {
  version: number;
  numTrees: number;
  maxDepth: number;
  learningRate: number;
  l2Lambda: number;
  minChildWeight: number;
  baseLogOdds: number;
  featureIndices35: number[];
  trees: GbdtTreeNode[][];
  featureImportance: GbdtFeatureImportance[];
  trainedSamples: number;
  effectiveRecencyWeightSum: number;
  serializedBytes: number;
  trainedAt: string;
}

export interface SpecialistBModelState {
  version: number;
  featureIndices35: number[];
  weights: number[]; // length 9
  bias: number;
  liveSamplesCount: number;
  shadowVetoSamplesCount: number;
  totalMicrostructureSamples: number;
  activeBlendWeight: number; // smoothly ramps 0.0 -> 0.45 from 20 -> 120 samples
  inSampleAccuracyPct: number;
  brierScore: number;
  lastTrainedAt: string | null;
}

export interface PlattCalibrationParams {
  /** Sigmoid scale a in sigmoid(a * rawLogit + b) */
  a: number;
  /** Sigmoid intercept b in sigmoid(a * rawLogit + b) */
  b: number;
  calibrationSamples: number;
  rawBrierBefore: number;
  calibratedBrierAfter: number;
}

export interface LinearBaselineModelV9 {
  version: number;
  weights: number[]; // 25 weights
  bias: number;
  trainedSamples: number;
  inSampleAccuracyPct: number;
  brierScore: number;
}

export interface AutoEodGuardrailState {
  lastRunIstDate: string | null;
  smartSkipped: boolean;
  skipReason: string | null;
  promoted: boolean;
  rolledBack: boolean;
  rollbackReason: string | null;
  championVersion: number;
  challengerVersion: number | null;
  oosProfitFactor: number;
  oosRocAuc: number;
  oosBrierScore: number;
  oosApprovals: number;
}

export interface TwoSpecialistBrainModelV2 {
  modelId: string;
  version: number;
  schemaVersion: 2;
  specialistA: GbdtModelSnapshot;
  specialistB: SpecialistBModelState;
  platt: PlattCalibrationParams;
  linearBaselineV9: LinearBaselineModelV9;
  guardrail: AutoEodGuardrailState;
  updatedAt: string;
}

export interface TwoSpecialistPrediction {
  specialistAProb: number;
  specialistBProb: number | null;
  blendWeightB: number;
  rawBlendedProb: number;
  calibratedProbPct: number;
  linearV9ProbPct: number;
  topContributors: Array<{ feature: string; value: number; importancePct: number }>;
  decisionMode: BrainDecisionMode;
  geminiDecisionProbPct?: number | null;
  geminiApproveConfidence?: number | null;
  geminiRiskTag?: string | null;
  geminiQualityScore?: number | null;
  geminiQualityLabel?: string | null;
  geminiQualityConfidence?: number | null;
  geminiShadowStatus?: string | null;
}

export interface HistoricalLabeledSetupV2 {
  id: string;
  dateIst: string;
  year: string;
  timestampMs: number;
  minutesOfDayIst: number;
  direction: 'BUY_CALL' | 'BUY_PUT';
  spotPrice: number;
  indiaVix: number;
  dte: number;
  isExpiryDay: boolean;
  marketRegime: MarketRegimeTag;
  waveLegNumber: number;
  gatesPassed: number;
  featureVector35: number[];
  recencyWeight: number;
  label: 0 | 1;
  grossPnlPct: number;
  netPnlPct: number;
  entryPremium: number;
  exitPremium: number;
  chargesInr: number;
  netPnlInr: number;
  holdMinutes: number;
  source: 'HISTORICAL_5Y' | 'LIVE_TRADE' | 'SHADOW_VETO' | 'RECORDED_CHAIN';
}

export interface WalkForwardFoldResult {
  foldIndex: number;
  trainStartDate: string;
  trainEndDate: string;
  testStartDate: string;
  testEndDate: string;
  trainSamples: number;
  testSamples: number;
  gbdtApprovals: number;
  gbdtWinRatePct: number;
  gbdtNetProfitFactor: number;
  gbdtRocAuc: number;
  gbdtBrier: number;
  gbdtNetExpectancyInr: number;
  linearV9Approvals: number;
  linearV9WinRatePct: number;
  linearV9NetProfitFactor: number;
  linearV9RocAuc: number;
  linearV9Brier: number;
  linearV9NetExpectancyInr: number;
}

export interface RegimeBreakdownRow {
  regime: MarketRegimeTag;
  totalSetups: number;
  gbdtApprovals: number;
  winRatePct: number;
  netProfitFactor: number;
  netExpectancyInr: number;
  totalNetPnlInr: number;
  avgSlippagePct: number;
  slWickOutRatePct: number;
}

export interface MonteCarloDrawdownStats {
  simulations: number;
  medianMaxDrawdownInr: number;
  p95MaxDrawdownInr: number;
  p99MaxDrawdownInr: number;
  p95MaxDrawdownPct: number;
  ruinProbabilityPct: number;
  equityCurveSamples: Array<{ tradeIndex: number; gbdtNetInr: number; linearV9NetInr: number; grossInr: number }>;
}

export interface WalkForwardBenchmarkReport {
  runId: string;
  ranAt: string;
  corpusSamples: number;
  foldsCount: number;
  folds: WalkForwardFoldResult[];
  aggregateGbdt: {
    approvals: number;
    winRatePct: number;
    grossProfitFactor: number;
    netProfitFactor: number;
    rocAuc: number;
    brierScore: number;
    netExpectancyInr: number;
    totalGrossPnlInr: number;
    totalChargesInr: number;
    totalNetPnlInr: number;
  };
  aggregateLinearV9: {
    approvals: number;
    winRatePct: number;
    grossProfitFactor: number;
    netProfitFactor: number;
    rocAuc: number;
    brierScore: number;
    netExpectancyInr: number;
    totalGrossPnlInr: number;
    totalChargesInr: number;
    totalNetPnlInr: number;
  };
  deltaVsLinearV9: {
    netProfitFactorDelta: number;
    rocAucDelta: number;
    brierImprovement: number;
    netPnlDeltaInr: number;
  };
  monteCarlo: MonteCarloDrawdownStats;
  regimeBreakdown: RegimeBreakdownRow[];
  promotionGate: {
    passed: boolean;
    verdict: 'PROMOTE_CHALLENGER' | 'HOLD_CHAMPION_ROLLBACK';
    reasons: string[];
  };
}

export interface ExecutionAuditRecord {
  auditId: string;
  clientOrderId: string;
  brokerOrderId: string;
  slOrderId: string | null;
  hedgeOrderId: string | null;
  mode: ExecutionMode;
  dateIst: string;
  timestamp: string;
  /** Exact IST start/entry wall-clock time ('HH:mm:ss') */
  startTimeIst?: string;
  /** Exact UTC ISO timestamp when position settled/closed (null while OPEN) */
  exitTimestamp?: string | null;
  /** Exact IST end/exit wall-clock time ('HH:mm:ss', null while OPEN) */
  endTimeIst?: string | null;
  symbol: string;
  instrumentKey: string;
  direction: 'BUY_CALL' | 'BUY_PUT';
  strategyMode: StrategyMode;
  marketRegime: MarketRegimeTag;
  gatesPassed: number;
  calibratedProbPct: number;
  strike: number;
  shortLegStrike: number | null;
  optionType: 'CE' | 'PE';
  lots: number;
  quantity: number;
  signalPrice: number;
  fillPrice: number;
  /** Initial protective Stop-Loss price set at entry (persisted permanently) */
  initialStopLoss?: number | null;
  /** Current (or final when closed) Stop-Loss price including any trailing updates */
  stopLossPrice?: number | null;
  /** Target price set at entry (persisted permanently) */
  targetPrice?: number | null;
  exitPrice: number | null;
  bidAskSpreadPct: number;
  repriceAttempts: number;
  slippagePts: number;
  slippagePct: number;
  chargesBreakdown: {
    brokerage: number;
    stt: number;
    exchangeTxn: number;
    sebiCharges: number;
    stampDuty: number;
    gst: number;
    totalCharges: number;
  };
  grossPnlInr: number;
  netPnlInr: number;
  status:
    | 'OPEN'
    | 'TARGET_HIT'
    | 'SL_HIT'
    | 'TRAIL_PROFIT'
    | 'EOD_FLAT'
    | 'EMERGENCY_FLATTENED'
    | 'ABORTED_WIDE_SPREAD'
    | 'ABORTED_EXCESSIVE_SLIPPAGE'
    | 'ABORTED_KILL_SWITCH'
    | 'ABORTED_STALE_FEED';
  forensicTag: PostExitForensicCategory;
  vixAtEntry: number;
  notes: string;
}

export interface KillSwitchState {
  paused: boolean;
  triggeredReasons: string[];
  dailyRealizedLossInr: number;
  dailyRealizedLossPct: number;
  maxDailyLossPct: number;
  consecutiveFullSlCount: number;
  maxConsecutiveSl: number;
  consecutiveSlippageBreachCount: number;
  maxConsecutiveSlippageBreaches: number;
  maxSlippageBreachPct: number;
  feedStaleBlocked: boolean;
  lastFeedTickAgeMs: number;
  capitalInr: number;
  rolling5dDrawdownPct: number;
  drawdownThrottleActive: boolean;
  lastUpdatedAt: string;
}

export interface MarketArchiveMeta {
  dateIst: string;
  barsRecorded: number;
  expectedBars: number;
  completenessPct: number;
  firstBarIst: string | null;
  lastBarIst: string | null;
  spotOpen: number;
  spotHigh: number;
  spotLow: number;
  spotClose: number;
  avgVix: number;
  avgSpreadPct: number;
  approxBytes: number;
  storageKey: string;
  updatedAt: string;
}

export interface RegimePerformanceDoc {
  regimeId: MarketRegimeTag;
  rolling30dTrades: number;
  winRatePct: number;
  netExpectancyInr: number;
  netProfitFactor: number;
  slWickOutRatePct: number;
  activeRegimeMultiplier: number;
  slAtrWideningPct: number;
  beDelayPct: number;
  updatedAt: string;
}

export interface ShadowVetoAuditSummary {
  totalVetoes: number;
  correctVetoes: number;
  missedWinners: number;
  stalledVetoes: number;
  netInrSaved: number;
  vetoAccuracyPct: number;
}
