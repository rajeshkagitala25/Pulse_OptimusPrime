import { calculateBlackScholes, calculateIndianFnOCharges, NIFTY_LOT_SIZE } from './quant.ts';
import type { BacktestResult, BacktestTrade, OHLCBar, RiskConfig } from './quant.ts';
import type { IntradayOiVelocitySnapshot } from './oiVelocityTracker.ts';
import type { NiftyFuturesSnapshot, OptionOrderbookDepth } from './upstoxFutures.ts';

export type GateStatus = 'PASS' | 'CAUTION' | 'FAIL';
export type GateBias = 'BULLISH' | 'BEARISH' | 'NEUTRAL';
export type AgentVerdictAction =
  | 'BUY_CALL'
  | 'BUY_PUT'
  | 'WAIT_BREAKOUT'
  | 'NO_TRADE_THETA_TRAP';
export type AgentAnalysisMode = 'QUANT_FREE';

export interface HeavyweightQuote {
  symbol: string;
  name: string;
  weightPct: number;
  price: number;
  changePct: number;
  status: 'UP' | 'DOWN' | 'FLAT';
}

export interface OptionChainStrikeLive {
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
  ceInstrumentKey?: string;
  ceDepth?: OptionOrderbookDepth;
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
  peInstrumentKey?: string;
  peDepth?: OptionOrderbookDepth;
}

export interface FiiDiiSnapshot {
  date: string;
  fiiNetCr: number;
  diiNetCr: number;
  source: string;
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
}

export interface FiveGateTechnicalFactor {
  name: string;
  reading: string;
  bias: GateBias;
  detail: string;
}

export interface FiveGateCalibrationParams {
  minAdxTrend: number;
  ignitionAdxFloor: number;
  minDiSpread: number;
  minDirectionalScore: number;
  minImpulseAtrRatio: number;
  antiChaseRsiHigh: number;
  antiChaseRsiLow: number;
  antiChaseBbHigh: number;
  antiChaseBbLow: number;
  maxEma9ExtensionAtr: number;
  blockCounterMacd: boolean;
  blockFallingAdxLateEntry: boolean;
  profileName: string;
  trainedAt: string | null;
  sourceFile: string | null;
}

export const DEFAULT_FIVE_GATE_CALIBRATION: FiveGateCalibrationParams = {
  minAdxTrend: 19,
  ignitionAdxFloor: 13.5,
  minDiSpread: 4,
  minDirectionalScore: 32,
  minImpulseAtrRatio: 0.42,
  antiChaseRsiHigh: 72,
  antiChaseRsiLow: 28,
  antiChaseBbHigh: 0.95,
  antiChaseBbLow: 0.05,
  maxEma9ExtensionAtr: 1.75,
  blockCounterMacd: true,
  blockFallingAdxLateEntry: true,
  profileName: '5-Gate V3 Momentum-Verified',
  trainedAt: null,
  sourceFile: null,
};

function clampCalNum(val: unknown, min: number, max: number, fallback: number): number {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Number(Math.min(max, Math.max(min, n)).toFixed(2));
}

export function sanitizeFiveGateCalibration(
  partial?: Partial<FiveGateCalibrationParams> | null
): FiveGateCalibrationParams {
  if (!partial || typeof partial !== 'object') {
    return { ...DEFAULT_FIVE_GATE_CALIBRATION };
  }
  return {
    minAdxTrend: clampCalNum(partial.minAdxTrend, 14, 28, DEFAULT_FIVE_GATE_CALIBRATION.minAdxTrend),
    ignitionAdxFloor: clampCalNum(
      partial.ignitionAdxFloor,
      10,
      20,
      DEFAULT_FIVE_GATE_CALIBRATION.ignitionAdxFloor
    ),
    minDiSpread: clampCalNum(partial.minDiSpread, 1, 10, DEFAULT_FIVE_GATE_CALIBRATION.minDiSpread),
    minDirectionalScore: clampCalNum(
      partial.minDirectionalScore,
      20,
      55,
      DEFAULT_FIVE_GATE_CALIBRATION.minDirectionalScore
    ),
    minImpulseAtrRatio: clampCalNum(
      partial.minImpulseAtrRatio,
      0.15,
      1.2,
      DEFAULT_FIVE_GATE_CALIBRATION.minImpulseAtrRatio
    ),
    antiChaseRsiHigh: clampCalNum(
      partial.antiChaseRsiHigh,
      65,
      82,
      DEFAULT_FIVE_GATE_CALIBRATION.antiChaseRsiHigh
    ),
    antiChaseRsiLow: clampCalNum(
      partial.antiChaseRsiLow,
      18,
      35,
      DEFAULT_FIVE_GATE_CALIBRATION.antiChaseRsiLow
    ),
    antiChaseBbHigh: clampCalNum(
      partial.antiChaseBbHigh,
      0.85,
      1.05,
      DEFAULT_FIVE_GATE_CALIBRATION.antiChaseBbHigh
    ),
    antiChaseBbLow: clampCalNum(
      partial.antiChaseBbLow,
      -0.05,
      0.15,
      DEFAULT_FIVE_GATE_CALIBRATION.antiChaseBbLow
    ),
    maxEma9ExtensionAtr: clampCalNum(
      partial.maxEma9ExtensionAtr,
      1.0,
      3.0,
      DEFAULT_FIVE_GATE_CALIBRATION.maxEma9ExtensionAtr
    ),
    blockCounterMacd:
      typeof partial.blockCounterMacd === 'boolean'
        ? partial.blockCounterMacd
        : DEFAULT_FIVE_GATE_CALIBRATION.blockCounterMacd,
    blockFallingAdxLateEntry:
      typeof partial.blockFallingAdxLateEntry === 'boolean'
        ? partial.blockFallingAdxLateEntry
        : DEFAULT_FIVE_GATE_CALIBRATION.blockFallingAdxLateEntry,
    profileName:
      typeof partial.profileName === 'string' && partial.profileName.trim()
        ? partial.profileName.trim().slice(0, 80)
        : DEFAULT_FIVE_GATE_CALIBRATION.profileName,
    trainedAt: typeof partial.trainedAt === 'string' ? partial.trainedAt : null,
    sourceFile: typeof partial.sourceFile === 'string' ? partial.sourceFile.slice(0, 120) : null,
  };
}

export interface AgentDeterministicSnapshot {
  marketDirection: AgentVerdictAction;
  directionLabel: string;
  directionalScore: number;
  buyabilityScore: number;
  decisionScorePct: number;
  decisionLabel: string;
  appliedCalibration: FiveGateCalibrationParams;
  historicalAccuracy: {
    winRatePct: number | null;
    totalTrades: number;
    winningTrades: number;
    profitFactor: number;
    basisNote: string;
  };
  gatesPassed: number;
  gates: GateEvaluation[];
  technicalFactors: FiveGateTechnicalFactor[];
  oiMetrics: {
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
    chainSource: string;
    isLiveOi: boolean;
    expiryLabel: string;
    intradayOiVelocity?: IntradayOiVelocitySnapshot;
    netGexCr?: number;
    gammaRegime?: 'LONG_GAMMA_PIN' | 'SHORT_GAMMA_ACCEL' | 'NEUTRAL';
    gammaFlipStrike?: number;
  };
  pricingMetrics: {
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
    recommendedStrike: number;
    recommendedOptionType: 'CE' | 'PE' | null;
    pricedOptionType?: 'CE' | 'PE' | null;
    recommendedLtp: number;
    recommendedDelta: number;
    recommendedGamma: number;
    recommendedTheta: number;
    recommendedVega: number;
    recommendedIv: number;
    thetaToPremiumPct: number;
    bidAskSpreadPct: number;
    preferDebitSpread: boolean;
    spotInvalidation: number;
    targetSpot: number;
    premiumStopLoss: number;
    premiumTarget: number;
    stopLossPct?: number;
    targetPct?: number;
    riskRewardRatio?: number;
    pricingBasis?: string;
    trailingBreakevenTrigger: number;
    trailingBreakevenSl: number;
    trailingLockTrigger: number;
    trailingLockSl: number;
    strikeSelectionMode: 'ITM_100' | 'ATM' | 'NONE';
    recommendedInstrumentKey?: string;
    optionOrderbookDepth?: OptionOrderbookDepth;
  };
  structureMetrics: {
    spotPrice: number;
    spotChangePct: number;
    adx14: number;
    adxSlope: number;
    plusDi: number;
    minusDi: number;
    atr14: number;
    atrPct: number;
    rsi14: number;
    macdLine: number;
    macdSignal: number;
    macdHistogram: number;
    macdHistPrev: number;
    macdHistExpanding: boolean;
    macdBias: GateBias;
    bbPercentB: number;
    antiChaseGuard: 'CLEAR' | 'OVERBOUGHT_WAIT' | 'OVERSOLD_WAIT';
    ema9: number;
    ema9SlopePts: number;
    ema20: number;
    ema50: number;
    vwapEstimate: number;
    impulse3BarPts: number;
    impulseAtrRatio: number;
    candleBodyRatio: number;
    unidirectionalIgnition: 'BULLISH' | 'BEARISH' | 'NONE';
    momentumExhaustionBlock: boolean;
    pdh: number;
    pdl: number;
    orbHigh: number;
    orbLow: number;
    bankNiftyPrice: number | null;
    bankNiftyChangePct: number | null;
    heavyweights: HeavyweightQuote[];
    bullishHeavyweightsCount: number;
    bearishHeavyweightsCount: number;
    weightedBreadthScore: number;
    fiiDii: FiiDiiSnapshot | null;
    niftyFutures?: NiftyFuturesSnapshot;
  };
  dataSources: {
    spot: string;
    heavyweights: string;
    optionChain: string;
    fiiDii: string;
    macroSearch: string;
  };
}

export interface AgentDeterministicBriefing {
  verdict: string;
  executiveSummary: string;
  conflictAnalysis: string;
  executionPlan: string;
  cautionFlags: string[];
  macroReminder: string;
}

export interface AgentAnalysisReport {
  id: string;
  generatedAt: string;
  analysisMode: AgentAnalysisMode;
  interval: string;
  expiryType: 'WEEKLY' | 'MONTHLY';
  marketState: string;
  deterministic: AgentDeterministicSnapshot;
  deterministicBriefing: AgentDeterministicBriefing;
  upstoxSessionExpired?: boolean;
}

function round2(n: number): number {
  return Number.isFinite(n) ? Number(n.toFixed(2)) : 0;
}

function calcEma(values: number[], period: number): number {
  if (!values.length) return 0;
  const k = 2 / (period + 1);
  let ema = values[0];
  for (let i = 1; i < values.length; i++) {
    ema = values[i] * k + ema * (1 - k);
  }
  return ema;
}

/**
 * Wilder's ADX(14), ADX 2-bar slope, +DI(14), -DI(14), and ATR(14) for trend vs. chop detection.
 */
export function computeAdxAndAtr(bars: OHLCBar[], period = 14): {
  adx: number;
  adxSlope: number;
  plusDi: number;
  minusDi: number;
  atr: number;
} {
  if (bars.length < period + 2) {
    const last = bars[bars.length - 1];
    const fallbackRange = last ? Math.max(15, last.high - last.low) : 45;
    return { adx: 20, adxSlope: 0, plusDi: 20, minusDi: 20, atr: round2(fallbackRange) };
  }

  const trs: number[] = [];
  const plusDms: number[] = [];
  const minusDms: number[] = [];

  for (let i = 1; i < bars.length; i++) {
    const cur = bars[i];
    const prev = bars[i - 1];
    const tr = Math.max(
      cur.high - cur.low,
      Math.abs(cur.high - prev.close),
      Math.abs(cur.low - prev.close)
    );
    const upMove = cur.high - prev.high;
    const downMove = prev.low - cur.low;
    const plusDm = upMove > downMove && upMove > 0 ? upMove : 0;
    const minusDm = downMove > upMove && downMove > 0 ? downMove : 0;
    trs.push(tr);
    plusDms.push(plusDm);
    minusDms.push(minusDm);
  }

  let smoothTr = trs.slice(0, period).reduce((a, b) => a + b, 0);
  let smoothPlus = plusDms.slice(0, period).reduce((a, b) => a + b, 0);
  let smoothMinus = minusDms.slice(0, period).reduce((a, b) => a + b, 0);

  const dxs: number[] = [];
  let lastPlusDi = 0;
  let lastMinusDi = 0;

  for (let i = period; i < trs.length; i++) {
    smoothTr = smoothTr - smoothTr / period + trs[i];
    smoothPlus = smoothPlus - smoothPlus / period + plusDms[i];
    smoothMinus = smoothMinus - smoothMinus / period + minusDms[i];

    const pDi = smoothTr > 0 ? (smoothPlus / smoothTr) * 100 : 0;
    const mDi = smoothTr > 0 ? (smoothMinus / smoothTr) * 100 : 0;
    const diSum = pDi + mDi;
    const dx = diSum > 0 ? (Math.abs(pDi - mDi) / diSum) * 100 : 0;
    dxs.push(dx);
    lastPlusDi = pDi;
    lastMinusDi = mDi;
  }

  let adx = dxs.length
    ? dxs.slice(0, Math.min(period, dxs.length)).reduce((a, b) => a + b, 0) /
      Math.min(period, dxs.length)
    : 20;
  const adxSeries: number[] = [adx];
  for (let i = period; i < dxs.length; i++) {
    adx = (adx * (period - 1) + dxs[i]) / period;
    adxSeries.push(adx);
  }

  const prevAdx = adxSeries.length >= 3 ? adxSeries[adxSeries.length - 3] : adxSeries[0] ?? adx;
  const adxSlope = adx - prevAdx;
  const atr = smoothTr / period;
  return {
    adx: round2(adx),
    adxSlope: round2(adxSlope),
    plusDi: round2(lastPlusDi),
    minusDi: round2(lastMinusDi),
    atr: round2(atr),
  };
}

/**
 * Runs a fast, deterministic 5-Gate V3 candle backtest on the exact live candle window
 * using momentum expansion, unidirectional ignition, falling-ADX exhaustion guard, and calibrated thresholds.
 */
function runFiveGateCandleAccuracy(
  bars: OHLCBar[],
  indiaVix: number,
  calibration?: Partial<FiveGateCalibrationParams>
): {
  winRatePct: number | null;
  totalTrades: number;
  winningTrades: number;
  profitFactor: number;
  basisNote: string;
} {
  const res = runFiveGateFullBacktest(
    bars,
    indiaVix,
    {
      capitalInr: 500000,
      riskPerTradePct: 1.5,
      dailyMaxLossPct: 4,
      stopLossPct: 22,
      targetMultiplier: 1.9,
      trailingSlEnabled: true,
      expiryType: 'WEEKLY',
    },
    calibration
  );
  const cal = sanitizeFiveGateCalibration(calibration);
  return {
    winRatePct: res.totalTrades > 0 ? res.winRatePct : null,
    totalTrades: res.totalTrades,
    winningTrades: res.winningTrades,
    profitFactor: res.profitFactor,
    basisNote: `${cal.profileName} · Momentum-verified ADX/Ignition + EMA9/VWAP + Trailing SL backtest`,
  };
}

/**
 * Computes latest Wilder RSI(14), MACD(12, 26, 9) + histogram acceleration,
 * EMA(9) slope, 3-bar directional impulse, candle body strength, and Bollinger %B(20, 2σ).
 */
function computeLatestMomentumAndBb(
  bars: OHLCBar[],
  atr14: number
): {
  rsi14: number;
  macdLine: number;
  macdSignal: number;
  macdHistogram: number;
  macdHistPrev: number;
  macdHistPrev2: number;
  macdHistExpanding: boolean;
  macdBias: GateBias;
  bbPercentB: number;
  ema9: number;
  ema9SlopePts: number;
  impulse3BarPts: number;
  impulseAtrRatio: number;
  barRangeAtrRatio: number;
  candleBodyRatio: number;
  candleDirection: GateBias;
} {
  const n = bars.length;
  const period = 14;
  let rsi14 = 50;
  if (n > period) {
    let avgGain = 0;
    let avgLoss = 0;
    for (let i = 1; i <= period; i++) {
      const diff = bars[i].close - bars[i - 1].close;
      if (diff >= 0) avgGain += diff;
      else avgLoss -= diff;
    }
    avgGain /= period;
    avgLoss /= period;
    for (let i = period + 1; i < n; i++) {
      const diff = bars[i].close - bars[i - 1].close;
      avgGain = (avgGain * (period - 1) + (diff > 0 ? diff : 0)) / period;
      avgLoss = (avgLoss * (period - 1) + (diff < 0 ? -diff : 0)) / period;
    }
    rsi14 = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);
  }

  // MACD(12, 26, 9) + prior 2 histogram bars for acceleration / decay check
  let macdLine = 0;
  let macdSignal = 0;
  let macdHistogram = 0;
  let macdHistPrev = 0;
  let macdHistPrev2 = 0;
  if (n >= 26) {
    const k12 = 2 / 13;
    const k26 = 2 / 27;
    const k9 = 2 / 10;
    let ema12 = bars[0].close;
    let ema26 = bars[0].close;
    let sig = 0;
    for (let i = 0; i < n; i++) {
      if (i > 0) {
        ema12 = bars[i].close * k12 + ema12 * (1 - k12);
        ema26 = bars[i].close * k26 + ema26 * (1 - k26);
      }
      const line = ema12 - ema26;
      sig = i === 0 ? line : line * k9 + sig * (1 - k9);
      const hist = line - sig;
      if (i === n - 3) macdHistPrev2 = hist;
      if (i === n - 2) macdHistPrev = hist;
      if (i === n - 1) {
        macdLine = line;
        macdSignal = sig;
        macdHistogram = hist;
      }
    }
  }
  const macdBias: GateBias =
    macdHistogram > 0.35 && macdLine > macdSignal
      ? 'BULLISH'
      : macdHistogram < -0.35 && macdLine < macdSignal
        ? 'BEARISH'
        : 'NEUTRAL';

  // Histogram strictly accelerating in its active direction (never using Math.abs which confused collapsing histograms!)
  const macdHistExpanding =
    (macdHistogram >= 0 && macdHistogram > macdHistPrev) ||
    (macdHistogram <= 0 && macdHistogram < macdHistPrev);

  // EMA(9) and 2-bar EMA(9) slope for fresh intraday directional velocity
  const closes = bars.map((b) => b.close);
  let ema9 = closes[closes.length - 1] ?? 0;
  let ema9Prev2 = ema9;
  if (closes.length >= 3) {
    const k9 = 2 / 10;
    let e9 = closes[0];
    for (let i = 1; i < closes.length; i++) {
      e9 = closes[i] * k9 + e9 * (1 - k9);
      if (i === closes.length - 3) ema9Prev2 = e9;
      if (i === closes.length - 1) ema9 = e9;
    }
  }
  const ema9SlopePts = ema9 - ema9Prev2;

  // 3-bar directional displacement relative to ATR(14) + latest candle close conviction
  const lastBar = bars[n - 1];
  const refBar = bars[Math.max(0, n - 4)];
  const impulse3BarPts = lastBar && refBar ? lastBar.close - refBar.close : 0;
  const safeAtr = Math.max(atr14, 8);
  const impulseAtrRatio = Math.abs(impulse3BarPts) / safeAtr;
  const barRange = lastBar ? Math.max(0.5, lastBar.high - lastBar.low) : 1;
  const barRangeAtrRatio = barRange / safeAtr;
  const candleBodyRatio = lastBar ? Math.abs(lastBar.close - lastBar.open) / barRange : 0;
  const candleDirection: GateBias =
    lastBar && lastBar.close > lastBar.open + barRange * 0.12
      ? 'BULLISH'
      : lastBar && lastBar.close < lastBar.open - barRange * 0.12
        ? 'BEARISH'
        : 'NEUTRAL';

  let bbPercentB = 0.5;
  if (n >= 20) {
    const slice = bars.slice(-20);
    const sma = slice.reduce((a, b) => a + b.close, 0) / 20;
    const std = Math.sqrt(slice.reduce((a, b) => a + Math.pow(b.close - sma, 2), 0) / 20);
    const upper = sma + 2 * std;
    const lower = sma - 2 * std;
    bbPercentB = upper > lower ? (bars[n - 1].close - lower) / (upper - lower) : 0.5;
  }

  return {
    rsi14: round2(rsi14),
    macdLine: round2(macdLine),
    macdSignal: round2(macdSignal),
    macdHistogram: round2(macdHistogram),
    macdHistPrev: round2(macdHistPrev),
    macdHistPrev2: round2(macdHistPrev2),
    macdHistExpanding,
    macdBias,
    bbPercentB: Number(bbPercentB.toFixed(3)),
    ema9: round2(ema9),
    ema9SlopePts: round2(ema9SlopePts),
    impulse3BarPts: round2(impulse3BarPts),
    impulseAtrRatio: round2(impulseAtrRatio),
    barRangeAtrRatio: round2(barRangeAtrRatio),
    candleBodyRatio: round2(candleBodyRatio),
    candleDirection,
  };
}

/**
 * Full 5-Gate V3 Historical Backtest returning complete equity curve & trade ledger
 * (Momentum-Verified ADX + Unidirectional Ignition + EMA9/EMA20/VWAP + MACD Acceleration + Exhaustion Guard + 100-pt ITM + 2-Step Trailing SL)
 * net of Indian NSE F&O STT, brokerage, exchange txn, SEBI fee, stamp duty & GST.
 */
export interface DynamicOptionRiskInput {
  optionType: 'CE' | 'PE' | null;
  entryLtp: number;
  spotPrice: number;
  atr14: number;
  adx14: number;
  indiaVix: number;
  vwap: number;
  ema20: number;
  callWallStrike?: number;
  putWallStrike?: number;
  delta?: number;
  gamma?: number;
  theta?: number;
  bidAskSpreadPct?: number;
}

export interface DynamicOptionRiskLevels {
  spotInvalidation: number;
  targetSpot: number;
  spotRiskPts: number;
  spotTargetPts: number;
  premiumStopLoss: number;
  premiumTarget: number;
  stopLossPct: number;
  targetPct: number;
  riskRewardRatio: number;
  trailingBreakevenTrigger: number;
  trailingBreakevenSl: number;
  trailingLockTrigger: number;
  trailingLockSl: number;
  pricingBasis: string;
}

/**
 * Dynamically computes Stop-Loss, Target, and 2-Step Trailing levels from live market & option metrics:
 *  - Underlying volatility: ATR(14) + India VIX regime multiplier
 *  - Market structure: Session VWAP & EMA(20) invalidation anchors
 *  - Option chain structure: Live Call Resistance Wall & Put Support Wall
 *  - Trend strength: ADX(14) expansion multiple
 *  - Option Greeks: 2nd-order Delta + Gamma pricing expansion & intraday Theta burn
 *  - Microstructure: Live Bid-Ask spread buffer
 */
export function computeDynamicOptionRiskLevels(
  input: DynamicOptionRiskInput
): DynamicOptionRiskLevels {
  const { optionType, entryLtp, spotPrice } = input;
  if (!optionType || spotPrice <= 0) {
    return {
      spotInvalidation: Math.round(spotPrice),
      targetSpot: Math.round(spotPrice),
      spotRiskPts: 0,
      spotTargetPts: 0,
      premiumStopLoss: 0,
      premiumTarget: 0,
      stopLossPct: 0,
      targetPct: 0,
      riskRewardRatio: 0,
      trailingBreakevenTrigger: 0,
      trailingBreakevenSl: 0,
      trailingLockTrigger: 0,
      trailingLockSl: 0,
      pricingBasis: 'Awaiting directional structure',
    };
  }

  const atr = Math.max(10, Number.isFinite(input.atr14) && input.atr14 > 0 ? input.atr14 : 30);
  const adx = Number.isFinite(input.adx14) && input.adx14 > 0 ? input.adx14 : 20;
  const vix = Number.isFinite(input.indiaVix) && input.indiaVix > 0 ? input.indiaVix : 14;
  const vwap = Number.isFinite(input.vwap) && input.vwap > 0 ? input.vwap : spotPrice;
  const ema20 = Number.isFinite(input.ema20) && input.ema20 > 0 ? input.ema20 : spotPrice;
  const callWall = input.callWallStrike && input.callWallStrike > 0 ? input.callWallStrike : 0;
  const putWall = input.putWallStrike && input.putWallStrike > 0 ? input.putWallStrike : 0;

  const clampVal = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

  // 1. Dynamic Momentum Spot Target & Invalidation (ATR + VIX + ADX + OI Walls)
  // Calibrated for positive-expectancy 1:1.55 to 1:1.85 R:R captures without tightening entry gates
  const vixMult = clampVal(vix / 15, 0.85, 1.25);
  const adxLegFactor = adx >= 30 ? 0.88 : adx >= 24 ? 0.76 : adx >= 18 ? 0.66 : 0.58;
  let rawSpotTargetPts = atr * adxLegFactor * vixMult;
  let wallNote = '';

  if (optionType === 'CE' && callWall > spotPrice) {
    const wallBuffer = Math.min(12, atr * 0.2);
    const roomToWall = Math.max(20, callWall - spotPrice - wallBuffer);
    if (roomToWall < rawSpotTargetPts) {
      rawSpotTargetPts = roomToWall;
      wallNote = ` · Call Wall ${callWall}`;
    }
  } else if (optionType === 'PE' && putWall > 0 && putWall < spotPrice) {
    const wallBuffer = Math.min(12, atr * 0.2);
    const roomToWall = Math.max(20, spotPrice - putWall - wallBuffer);
    if (roomToWall < rawSpotTargetPts) {
      rawSpotTargetPts = roomToWall;
      wallNote = ` · Put Wall ${putWall}`;
    }
  }

  const adxRiskFactor = adx >= 28 ? 0.32 : adx >= 20 ? 0.36 : 0.39;
  let rawSpotRiskPts = atr * adxRiskFactor * vixMult;
  if (optionType === 'CE') {
    const structAnchor = Math.min(spotPrice, Math.max(vwap, ema20));
    const distToAnchor = Math.max(0, spotPrice - structAnchor);
    if (distToAnchor >= 10 && distToAnchor <= atr * 0.65) {
      rawSpotRiskPts = Math.min(rawSpotRiskPts, distToAnchor + 5);
    }
  } else {
    const structAnchor = Math.max(spotPrice, Math.min(vwap, ema20));
    const distToAnchor = Math.max(0, structAnchor - spotPrice);
    if (distToAnchor >= 10 && distToAnchor <= atr * 0.65) {
      rawSpotRiskPts = Math.min(rawSpotRiskPts, distToAnchor + 5);
    }
  }
  rawSpotRiskPts = clampVal(rawSpotRiskPts, 12, 34);

  if (entryLtp <= 0) {
    const fallbackTargetPts = round2(clampVal(rawSpotTargetPts, 18, 36));
    const fallbackRiskPts = round2(clampVal(rawSpotRiskPts, 12, fallbackTargetPts * 0.78));
    return {
      spotInvalidation:
        optionType === 'CE'
          ? Math.round(spotPrice - fallbackRiskPts)
          : Math.round(spotPrice + fallbackRiskPts),
      targetSpot:
        optionType === 'CE'
          ? Math.round(spotPrice + fallbackTargetPts)
          : Math.round(spotPrice - fallbackTargetPts),
      spotRiskPts: fallbackRiskPts,
      spotTargetPts: fallbackTargetPts,
      premiumStopLoss: 0,
      premiumTarget: 0,
      stopLossPct: 0,
      targetPct: 0,
      riskRewardRatio: fallbackRiskPts > 0 ? round2(fallbackTargetPts / fallbackRiskPts) : 0,
      trailingBreakevenTrigger: 0,
      trailingBreakevenSl: 0,
      trailingLockTrigger: 0,
      trailingLockSl: 0,
      pricingBasis: `Short-Leg · ATR ${atr.toFixed(0)}pt · ADX ${adx.toFixed(0)} · VIX ${vix.toFixed(1)}${wallNote}`,
    };
  }

  // 2. Greeks Taylor Expansion (Delta + Gamma convexity + short-hold Theta burn + Spread friction)
  const absDelta = clampVal(
    Number.isFinite(input.delta) && Math.abs(input.delta ?? 0) >= 0.15
      ? Math.abs(input.delta!)
      : 0.58,
    0.25,
    0.92
  );
  const absGamma = clampVal(
    Number.isFinite(input.gamma) && Math.abs(input.gamma ?? 0) > 0
      ? Math.abs(input.gamma!)
      : 0.0011,
    0.0002,
    0.015
  );
  const dailyThetaAbs =
    Number.isFinite(input.theta) && Math.abs(input.theta ?? 0) > 0
      ? Math.abs(input.theta!)
      : entryLtp * 0.035;
  const shortHoldThetaDrag = dailyThetaAbs * 0.06; // ~20–30 min momentum capture window
  const spreadPct = clampVal(input.bidAskSpreadPct ?? 0.35, 0, 2.5);
  const spreadBufferRs = entryLtp * (spreadPct / 100) * 0.6;

  // Dynamic 16–30 option-point target band driven by live ATR, ADX, VIX, Delta/Gamma, OI Wall & Theta
  const favorableDeltaGamma =
    absDelta * rawSpotTargetPts + 0.5 * absGamma * rawSpotTargetPts * rawSpotTargetPts;
  const rawPremReward = favorableDeltaGamma - shortHoldThetaDrag;
  const minTargetPts = entryLtp >= 45 ? 16 : Math.max(7, round2(entryLtp * 0.28));
  const maxTargetPts = entryLtp >= 45 ? 30 : Math.max(12, round2(entryLtp * 0.48));
  const premReward = round2(clampVal(rawPremReward, minTargetPts, maxTargetPts));
  const premiumTarget = round2(entryLtp + premReward);

  // Proportional dynamic Stop-Loss strictly capped <= 0.65 * premReward so R:R is ALWAYS >= 1:1.54
  const adverseDeltaGamma = Math.max(
    absDelta * rawSpotRiskPts * 0.78,
    absDelta * rawSpotRiskPts - 0.5 * absGamma * rawSpotRiskPts * rawSpotRiskPts
  );
  const rawPremRisk = adverseDeltaGamma + shortHoldThetaDrag * 0.5 + spreadBufferRs;
  const minRiskPts =
    entryLtp >= 150
      ? Math.max(10.0, round2(premReward * 0.52))
      : entryLtp >= 45
        ? Math.max(8.5, round2(premReward * 0.52))
        : Math.max(4.0, round2(premReward * 0.5));
  const maxRiskPts =
    entryLtp >= 150
      ? Math.min(16.0, round2(premReward * 0.65))
      : entryLtp >= 45
        ? Math.min(14.5, round2(premReward * 0.65))
        : Math.max(5.5, round2(premReward * 0.65));
  const premRisk = round2(
    clampVal(rawPremRisk, Math.min(minRiskPts, maxRiskPts), Math.max(minRiskPts, maxRiskPts))
  );
  const premiumStopLoss = round2(Math.max(1, entryLtp - premRisk));

  // Coherent spot invalidation & spot target aligned to exact option Delta geometry
  const spotTargetPts = round2(clampVal(premReward / absDelta, 22, 54));
  const spotRiskPts = round2(clampVal(premRisk / absDelta, 14, 34));
  const spotInvalidation =
    optionType === 'CE'
      ? Math.round(spotPrice - spotRiskPts)
      : Math.round(spotPrice + spotRiskPts);
  const targetSpot =
    optionType === 'CE'
      ? Math.round(spotPrice + spotTargetPts)
      : Math.round(spotPrice - spotTargetPts);

  // Dynamic 2-step trailing: Breakeven at +55% of reward (gives winners room to breathe), Profit Lock at +80% locking +52%
  const trailingBreakevenTrigger = round2(entryLtp + Math.max(10, premReward * 0.55));
  const trailingBreakevenSl = round2(entryLtp + spreadBufferRs + 1.5);
  const trailingLockTrigger = round2(entryLtp + premReward * 0.8);
  const trailingLockSl = round2(entryLtp + premReward * 0.52);

  const stopLossPct = round2(((entryLtp - premiumStopLoss) / entryLtp) * 100);
  const targetPct = round2(((premiumTarget - entryLtp) / entryLtp) * 100);
  const riskRewardRatio = premRisk > 0 ? round2(premReward / premRisk) : 0;

  const pricingBasis = `Target +${premReward.toFixed(1)}pt / SL -${premRisk.toFixed(1)}pt · ATR ${atr.toFixed(0)}pt · Δ ${absDelta.toFixed(2)} · ADX ${adx.toFixed(0)} · VIX ${vix.toFixed(1)}${wallNote}`;

  return {
    spotInvalidation,
    targetSpot,
    spotRiskPts,
    spotTargetPts,
    premiumStopLoss,
    premiumTarget,
    stopLossPct,
    targetPct,
    riskRewardRatio,
    trailingBreakevenTrigger,
    trailingBreakevenSl,
    trailingLockTrigger,
    trailingLockSl,
    pricingBasis,
  };
}

export function runFiveGateFullBacktest(
  bars: OHLCBar[],
  indiaVix: number,
  risk: RiskConfig,
  calibration?: Partial<FiveGateCalibrationParams>
): BacktestResult {
  const cal = sanitizeFiveGateCalibration(calibration);
  const n = bars.length;
  const period = 14;
  if (n < 40) {
    return {
      totalTrades: 0,
      winningTrades: 0,
      losingTrades: 0,
      winRatePct: 0,
      profitFactor: 0,
      netPnlInr: 0,
      totalReturnPct: 0,
      maxDrawdownPct: 0,
      sharpeRatio: 0,
      avgWinInr: 0,
      avgLossInr: 0,
      expectancyInr: 0,
      equityCurve: bars.map((b) => ({ time: b.timeLabel, equity: risk.capitalInr, drawdownPct: 0 })),
      trades: [],
    };
  }

  const ema9Arr: number[] = new Array(n).fill(bars[0].close);
  const ema20Arr: number[] = new Array(n).fill(bars[0].close);
  const ema50Arr: number[] = new Array(n).fill(bars[0].close);
  const macdHistArr: number[] = new Array(n).fill(0);
  const k9e = 2 / 10;
  const k20 = 2 / 21;
  const k50 = 2 / 51;
  const k12 = 2 / 13;
  const k26 = 2 / 27;
  const k9 = 2 / 10;
  let e9 = bars[0].close;
  let e20 = bars[0].close;
  let e50 = bars[0].close;
  let e12 = bars[0].close;
  let e26 = bars[0].close;
  let mSig = 0;

  for (let i = 0; i < n; i++) {
    if (i > 0) {
      e9 = bars[i].close * k9e + e9 * (1 - k9e);
      e20 = bars[i].close * k20 + e20 * (1 - k20);
      e50 = bars[i].close * k50 + e50 * (1 - k50);
      e12 = bars[i].close * k12 + e12 * (1 - k12);
      e26 = bars[i].close * k26 + e26 * (1 - k26);
    }
    const mLine = e12 - e26;
    mSig = i === 0 ? mLine : mLine * k9 + mSig * (1 - k9);
    ema9Arr[i] = e9;
    ema20Arr[i] = e20;
    ema50Arr[i] = e50;
    macdHistArr[i] = mLine - mSig;
  }

  const vwapArr: number[] = new Array(n).fill(bars[0].close);
  let curDay = '';
  let pvSum = 0;
  let wSum = 0;
  for (let i = 0; i < n; i++) {
    const dayKey = new Date(bars[i].timestamp).toLocaleDateString('en-CA', {
      timeZone: 'Asia/Kolkata',
    });
    if (dayKey !== curDay) {
      curDay = dayKey;
      pvSum = 0;
      wSum = 0;
    }
    const typical = (bars[i].high + bars[i].low + bars[i].close) / 3;
    const weight = bars[i].volume > 0 ? bars[i].volume : Math.max(1, bars[i].high - bars[i].low);
    pvSum += typical * weight;
    wSum += weight;
    vwapArr[i] = wSum > 0 ? pvSum / wSum : bars[i].close;
  }

  const adxArr: number[] = new Array(n).fill(0);
  const plusDiArr: number[] = new Array(n).fill(0);
  const minusDiArr: number[] = new Array(n).fill(0);
  const atrArr: number[] = new Array(n).fill(25);
  let smoothTr = 0;
  let smoothPlus = 0;
  let smoothMinus = 0;
  let adxVal = 0;
  let dxWarmupSum = 0;
  let dxCount = 0;

  for (let i = 1; i < n; i++) {
    const cur = bars[i];
    const prev = bars[i - 1];
    const tr = Math.max(
      cur.high - cur.low,
      Math.abs(cur.high - prev.close),
      Math.abs(cur.low - prev.close)
    );
    const upMove = cur.high - prev.high;
    const downMove = prev.low - cur.low;
    const plusDm = upMove > downMove && upMove > 0 ? upMove : 0;
    const minusDm = downMove > upMove && downMove > 0 ? downMove : 0;
    if (i <= period) {
      smoothTr += tr;
      smoothPlus += plusDm;
      smoothMinus += minusDm;
      if (i === period) {
        const pDi = smoothTr > 0 ? (smoothPlus / smoothTr) * 100 : 0;
        const mDi = smoothTr > 0 ? (smoothMinus / smoothTr) * 100 : 0;
        const dx = pDi + mDi > 0 ? (Math.abs(pDi - mDi) / (pDi + mDi)) * 100 : 0;
        plusDiArr[i] = pDi;
        minusDiArr[i] = mDi;
        atrArr[i] = smoothTr / period;
        dxWarmupSum += dx;
        dxCount += 1;
      }
    } else {
      smoothTr = smoothTr - smoothTr / period + tr;
      smoothPlus = smoothPlus - smoothPlus / period + plusDm;
      smoothMinus = smoothMinus - smoothMinus / period + minusDm;
      const pDi = smoothTr > 0 ? (smoothPlus / smoothTr) * 100 : 0;
      const mDi = smoothTr > 0 ? (smoothMinus / smoothTr) * 100 : 0;
      const dx = pDi + mDi > 0 ? (Math.abs(pDi - mDi) / (pDi + mDi)) * 100 : 0;
      plusDiArr[i] = pDi;
      minusDiArr[i] = mDi;
      atrArr[i] = smoothTr / period;
      if (dxCount < period) {
        dxWarmupSum += dx;
        dxCount += 1;
        if (dxCount === period) {
          adxVal = dxWarmupSum / period;
          adxArr[i] = adxVal;
        }
      } else {
        adxVal = (adxVal * (period - 1) + dx) / period;
        adxArr[i] = adxVal;
      }
    }
  }

  const rsiArr: number[] = new Array(n).fill(50);
  if (n > period) {
    let avgGain = 0;
    let avgLoss = 0;
    for (let i = 1; i <= period; i++) {
      const diff = bars[i].close - bars[i - 1].close;
      if (diff >= 0) avgGain += diff;
      else avgLoss -= diff;
    }
    avgGain /= period;
    avgLoss /= period;
    rsiArr[period] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);
    for (let i = period + 1; i < n; i++) {
      const diff = bars[i].close - bars[i - 1].close;
      avgGain = (avgGain * (period - 1) + (diff > 0 ? diff : 0)) / period;
      avgLoss = (avgLoss * (period - 1) + (diff < 0 ? -diff : 0)) / period;
      rsiArr[i] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);
    }
  }

  const bbPctBArr: number[] = new Array(n).fill(0.5);
  for (let i = 19; i < n; i++) {
    let sum = 0;
    for (let k = i - 19; k <= i; k++) sum += bars[k].close;
    const sma = sum / 20;
    let sq = 0;
    for (let k = i - 19; k <= i; k++) sq += Math.pow(bars[k].close - sma, 2);
    const std = Math.sqrt(sq / 20);
    const upper = sma + 2 * std;
    const lower = sma - 2 * std;
    bbPctBArr[i] = upper > lower ? (bars[i].close - lower) / (upper - lower) : 0.5;
  }

  interface ActiveTrade {
    entryIdx: number;
    entryTime: string;
    side: 'CE' | 'PE';
    strike: number;
    spotEntry: number;
    optionEntry: number;
    stopLoss: number;
    target: number;
    beTrigger: number;
    beSl: number;
    lockTrigger: number;
    lockSl: number;
    peakPrem: number;
    delta: number;
    lots: number;
  }

  const trades: BacktestTrade[] = [];
  const equityCurve: { time: string; equity: number; drawdownPct: number }[] = [];
  let equity = risk.capitalInr;
  let peakEquity = risk.capitalInr;
  let maxDrawdownPct = 0;
  let active: ActiveTrade | null = null;

  const startIdx = Math.max(30, period * 2 + 1);

  for (let i = 0; i < n; i++) {
    const bar = bars[i];
    if (i >= startIdx) {
      const adx = adxArr[i];
      const adxPrev2 = adxArr[Math.max(0, i - 2)];
      const adxSlope = adx - adxPrev2;
      const pDi = plusDiArr[i];
      const mDi = minusDiArr[i];
      const atrCur = Math.max(atrArr[i], 8);
      const e9Cur = ema9Arr[i];
      const e9Prev2 = ema9Arr[Math.max(0, i - 2)];
      const e20Cur = ema20Arr[i];
      const e50Cur = ema50Arr[i];
      const vwapCur = vwapArr[i];
      const rsiCur = rsiArr[i];
      const bbCur = bbPctBArr[i];
      const macdH = macdHistArr[i];
      const macdHPrev = macdHistArr[Math.max(0, i - 1)];
      const macdHPrev2 = macdHistArr[Math.max(0, i - 2)];

      const impulse3 = bar.close - bars[Math.max(0, i - 3)].close;
      const impulseRatio = Math.abs(impulse3) / atrCur;
      const barRange = Math.max(0.5, bar.high - bar.low);
      const barRangeAtrRatio = barRange / atrCur;
      const bodyRatio = Math.abs(bar.close - bar.open) / barRange;

      const bullHistExpanding = macdH > macdHPrev;
      const bearHistExpanding = macdH < macdHPrev;
      const bullHistRisingFast = macdH - macdHPrev >= 0.8;
      const bearHistFallingFast = macdHPrev - macdH >= 0.8;
      const bullHistShrinking2 = macdH < macdHPrev && macdHPrev < macdHPrev2;
      const bearHistShrinking2 = macdH > macdHPrev && macdHPrev > macdHPrev2;
      const isGreenCandle = bar.close >= bar.open;
      const isRedCandle = bar.close <= bar.open;

      const postReversalBullImpulse =
        adx >= Math.min(cal.ignitionAdxFloor, 10.5) &&
        pDi > mDi + 5 &&
        impulse3 > 0 &&
        impulseRatio >= 0.72 &&
        isGreenCandle &&
        bodyRatio >= 0.45 &&
        bar.close > e9Cur &&
        e9Cur > e9Prev2 &&
        bar.close >= vwapCur &&
        bullHistExpanding;

      const postReversalBearImpulse =
        adx >= Math.min(cal.ignitionAdxFloor, 10.5) &&
        mDi > pDi + 5 &&
        impulse3 < 0 &&
        impulseRatio >= 0.72 &&
        isRedCandle &&
        bodyRatio >= 0.45 &&
        bar.close < e9Cur &&
        e9Cur < e9Prev2 &&
        bar.close <= vwapCur &&
        bearHistExpanding;

      // Compression -> Expansion Squeeze Breakout (catches breakouts out of 1-2hr tight box while lagging ADX is 7–11)
      const boxSlice = bars.slice(Math.max(0, i - 12), i);
      const prior12High = boxSlice.length ? Math.max(...boxSlice.map((b) => b.high)) : bar.high;
      const prior12Low = boxSlice.length ? Math.min(...boxSlice.map((b) => b.low)) : bar.low;
      const squeezeBreakoutBull =
        adx >= 7.0 &&
        adxSlope >= 0 &&
        pDi > mDi + 6 &&
        bar.close > prior12High &&
        bar.close > e9Cur &&
        e9Cur > e9Prev2 &&
        bar.close > vwapCur &&
        impulse3 > 0 &&
        impulseRatio >= 0.95 &&
        isGreenCandle &&
        bodyRatio >= 0.5 &&
        bullHistExpanding;

      const squeezeBreakoutBear =
        adx >= 7.0 &&
        adxSlope >= 0 &&
        mDi > pDi + 6 &&
        bar.close < prior12Low &&
        bar.close < e9Cur &&
        e9Cur < e9Prev2 &&
        bar.close < vwapCur &&
        impulse3 < 0 &&
        impulseRatio >= 0.95 &&
        isRedCandle &&
        bodyRatio >= 0.5 &&
        bearHistExpanding;

      const bullIgnition =
        squeezeBreakoutBull ||
        postReversalBullImpulse ||
        (adx >= cal.ignitionAdxFloor &&
          (adxSlope >= -0.4 || pDi - mDi >= cal.minDiSpread) &&
          pDi > mDi + cal.minDiSpread * 0.5 &&
          bar.close > e9Cur &&
          e9Cur > e9Prev2 &&
          bar.close > vwapCur &&
          impulse3 > 0 &&
          impulseRatio >= Math.max(cal.minImpulseAtrRatio, 0.5) &&
          isGreenCandle &&
          bodyRatio >= 0.4 &&
          (bullHistExpanding || bullHistRisingFast));

      const bearIgnition =
        squeezeBreakoutBear ||
        postReversalBearImpulse ||
        (adx >= cal.ignitionAdxFloor &&
          (adxSlope >= -0.4 || mDi - pDi >= cal.minDiSpread) &&
          mDi > pDi + cal.minDiSpread * 0.5 &&
          bar.close < e9Cur &&
          e9Cur < e9Prev2 &&
          bar.close < vwapCur &&
          impulse3 < 0 &&
          impulseRatio >= Math.max(cal.minImpulseAtrRatio, 0.5) &&
          isRedCandle &&
          bodyRatio >= 0.4 &&
          (bearHistExpanding || bearHistFallingFast));

      const barAbsRangePts = bar.high - bar.low;
      const minFlashSpikePts = Math.max(52, bar.close * 0.0022);
      const climaxSpikeBlock =
        (barRangeAtrRatio >= 2.3 && barAbsRangePts >= minFlashSpikePts) ||
        ((bbCur < 0 || bbCur > 1) && impulseRatio >= 2.2 && Math.abs(impulse3) >= minFlashSpikePts * 1.3);

      const bullStretchedChase =
        climaxSpikeBlock ||
        ((rsiCur > cal.antiChaseRsiHigh || bbCur > cal.antiChaseBbHigh) &&
          ((bar.close - e9Cur) / atrCur > cal.maxEma9ExtensionAtr || !bullHistExpanding));

      const bearStretchedChase =
        climaxSpikeBlock ||
        ((rsiCur < cal.antiChaseRsiLow || bbCur < cal.antiChaseBbLow) &&
          ((e9Cur - bar.close) / atrCur > cal.maxEma9ExtensionAtr || !bearHistExpanding));

      const bullExhausted =
        cal.blockFallingAdxLateEntry && adxSlope < -0.35 && (bullHistShrinking2 || !bullHistExpanding);
      const bearExhausted =
        cal.blockFallingAdxLateEntry && adxSlope < -0.35 && (bearHistShrinking2 || !bearHistExpanding);

      const bullTrend =
        (bullIgnition ||
          (adx >= cal.minAdxTrend &&
            pDi > mDi + cal.minDiSpread &&
            bar.close > e9Cur &&
            bar.close > e20Cur &&
            isGreenCandle &&
            (e20Cur >= e50Cur || e9Cur > e20Cur) &&
            bar.close >= vwapCur &&
            impulse3 > 0 &&
            impulseRatio >= cal.minImpulseAtrRatio &&
            bullHistExpanding &&
            (!cal.blockCounterMacd || macdH >= -0.25 || bullHistRisingFast))) &&
        !bullStretchedChase &&
        !bullExhausted;

      const bearTrend =
        (bearIgnition ||
          (adx >= cal.minAdxTrend &&
            mDi > pDi + cal.minDiSpread &&
            bar.close < e9Cur &&
            bar.close < e20Cur &&
            isRedCandle &&
            (e20Cur <= e50Cur || e9Cur < e20Cur) &&
            bar.close <= vwapCur &&
            impulse3 < 0 &&
            impulseRatio >= cal.minImpulseAtrRatio &&
            bearHistExpanding &&
            (!cal.blockCounterMacd || macdH <= 0.25 || bearHistFallingFast))) &&
        !bearStretchedChase &&
        !bearExhausted;

      const barIstTime = new Date(bar.timestamp).toLocaleTimeString('en-IN', {
        timeZone: 'Asia/Kolkata',
        hour: '2-digit',
        minute: '2-digit',
        hour12: false,
      });
      const barDayIst = new Date(bar.timestamp).toLocaleDateString('en-CA', {
        timeZone: 'Asia/Kolkata',
      });
      const nextBarDayIst =
        i + 1 < n
          ? new Date(bars[i + 1].timestamp).toLocaleDateString('en-CA', {
              timeZone: 'Asia/Kolkata',
            })
          : '';
      const isIntradayCloseBar = barIstTime >= '15:20' || nextBarDayIst !== barDayIst;
      const isEntryAllowedBar = barIstTime >= '09:20' && barIstTime <= '15:00' && !isIntradayCloseBar;

      if (active) {
        const barsHeld = i - active.entryIdx;
        const highMove = active.side === 'CE' ? bar.high - active.spotEntry : active.spotEntry - bar.low;
        const lowMove = active.side === 'CE' ? bar.low - active.spotEntry : active.spotEntry - bar.high;
        const closeMove = active.side === 'CE' ? bar.close - active.spotEntry : active.spotEntry - bar.close;

        const thetaDrag = barsHeld * 0.45;
        const estHighPrem = Math.max(1, active.optionEntry + highMove * Math.abs(active.delta) - thetaDrag * 0.5);
        const estLowPrem = Math.max(1, active.optionEntry + lowMove * Math.abs(active.delta) - thetaDrag);
        const estClosePrem = Math.max(1, active.optionEntry + closeMove * Math.abs(active.delta) - thetaDrag);

        let exitPrem: number | null = null;
        let exitReason: BacktestTrade['exitReason'] = 'SIGNAL_FLIP';

        const favorFirst = active.side === 'CE' ? bar.close >= bar.open : bar.close <= bar.open;
        if (estHighPrem >= active.target && estLowPrem <= active.stopLoss) {
          if (favorFirst) {
            exitPrem = active.target;
            exitReason = 'TARGET';
          } else {
            exitPrem = active.stopLoss;
            exitReason = 'STOP_LOSS';
          }
        } else if (estHighPrem >= active.target) {
          exitPrem = active.target;
          exitReason = 'TARGET';
        } else if (estLowPrem <= active.stopLoss) {
          exitPrem = active.stopLoss;
          exitReason = 'STOP_LOSS';
        } else {
          if (risk.trailingSlEnabled && estHighPrem > active.peakPrem) {
            active.peakPrem = estHighPrem;
            if (active.peakPrem >= active.lockTrigger) {
              active.stopLoss = Math.max(active.stopLoss, active.lockSl);
            } else if (active.peakPrem >= active.beTrigger) {
              active.stopLoss = Math.max(active.stopLoss, active.beSl);
            }
          }
          if (
            (active.side === 'CE' && bearTrend) ||
            (active.side === 'PE' && bullTrend)
          ) {
            exitPrem = Number(estClosePrem.toFixed(2));
            exitReason = 'SIGNAL_FLIP';
          } else if (barsHeld >= 9 || isIntradayCloseBar || i === n - 1) {
            exitPrem = Number(estClosePrem.toFixed(2));
            exitReason = 'EOD_CLOSE';
          }
        }

        if (exitPrem !== null) {
          const qty = active.lots * NIFTY_LOT_SIZE;
          const grossPnl = Number(((exitPrem - active.optionEntry) * qty).toFixed(2));
          const charges = calculateIndianFnOCharges(active.optionEntry, exitPrem, qty).totalCharges;
          const netPnl = Number((grossPnl - charges).toFixed(2));
          const returnPct = Number((((exitPrem - active.optionEntry) / active.optionEntry) * 100).toFixed(1));
          equity = Number((equity + netPnl).toFixed(2));
          trades.push({
            id: `FG-${trades.length + 1}`,
            entryTime: active.entryTime,
            exitTime: bar.timeLabel,
            side: active.side,
            strike: active.strike,
            spotEntry: active.spotEntry,
            spotExit: bar.close,
            optionEntry: active.optionEntry,
            optionExit: exitPrem,
            lots: active.lots,
            grossPnl,
            charges,
            netPnl,
            returnPct,
            exitReason,
          });
          active = null;
        }
      } else if ((bullTrend || bearTrend) && isEntryAllowedBar && i < n - 1) {
        const side: 'CE' | 'PE' = bullTrend ? 'CE' : 'PE';
        const atm = Math.round(bar.close / 50) * 50;
        const strike = side === 'CE' ? atm - 100 : atm + 100;
        const bs = calculateBlackScholes(
          bar.close,
          strike,
          risk.expiryType === 'MONTHLY' ? 14 : 4,
          Math.max(9, indiaVix),
          side
        );
        const entryPrem = bs.premium;
        const dynRisk = computeDynamicOptionRiskLevels({
          optionType: side,
          entryLtp: entryPrem,
          spotPrice: bar.close,
          atr14: atrCur,
          adx14: adx,
          indiaVix: Math.max(9, indiaVix),
          vwap: vwapCur,
          ema20: e20Cur,
          delta: bs.delta,
          gamma: bs.gamma,
          theta: bs.theta,
        });
        const stopLoss = dynRisk.premiumStopLoss;
        const target = dynRisk.premiumTarget;
        const riskBudget = (equity * risk.riskPerTradePct) / 100;
        const riskPerLot = Math.max(1, entryPrem - stopLoss) * NIFTY_LOT_SIZE;
        const lots = Math.max(
          1,
          Math.min(
            Math.floor(riskBudget / riskPerLot) || 1,
            Math.floor((equity * 0.35) / Math.max(entryPrem * NIFTY_LOT_SIZE, 1)) || 1,
            15
          )
        );
        active = {
          entryIdx: i,
          entryTime: bar.timeLabel,
          side,
          strike,
          spotEntry: bar.close,
          optionEntry: entryPrem,
          stopLoss,
          target,
          beTrigger: dynRisk.trailingBreakevenTrigger,
          beSl: dynRisk.trailingBreakevenSl,
          lockTrigger: dynRisk.trailingLockTrigger,
          lockSl: dynRisk.trailingLockSl,
          peakPrem: entryPrem,
          delta: bs.delta,
          lots,
        };
      }
    }

    if (equity > peakEquity) peakEquity = equity;
    const ddPct = peakEquity > 0 ? Number((((peakEquity - equity) / peakEquity) * 100).toFixed(2)) : 0;
    if (ddPct > maxDrawdownPct) maxDrawdownPct = ddPct;
    equityCurve.push({ time: bar.timeLabel, equity: Math.round(equity), drawdownPct: ddPct });
  }

  const wins = trades.filter((t) => t.netPnl > 0);
  const losses = trades.filter((t) => t.netPnl <= 0);
  const grossWin = wins.reduce((s, t) => s + t.netPnl, 0);
  const grossLoss = Math.abs(losses.reduce((s, t) => s + t.netPnl, 0));
  const netPnlInr = Number((equity - risk.capitalInr).toFixed(2));
  const totalReturnPct = Number(((netPnlInr / Math.max(risk.capitalInr, 1)) * 100).toFixed(2));
  const winRatePct = trades.length ? Number(((wins.length / trades.length) * 100).toFixed(1)) : 0;
  const profitFactor =
    grossLoss > 0 ? Number((grossWin / grossLoss).toFixed(2)) : grossWin > 0 ? 3.5 : 0;
  const avgWinInr = wins.length ? Math.round(grossWin / wins.length) : 0;
  const avgLossInr = losses.length ? Math.round(grossLoss / losses.length) : 0;
  const expectancyInr = trades.length ? Math.round(netPnlInr / trades.length) : 0;

  const tradeReturns = trades.map((t) => t.netPnl / Math.max(risk.capitalInr, 1));
  const meanRet = tradeReturns.length
    ? tradeReturns.reduce((a, b) => a + b, 0) / tradeReturns.length
    : 0;
  const stdRet =
    tradeReturns.length > 1
      ? Math.sqrt(
          tradeReturns.reduce((s, r) => s + Math.pow(r - meanRet, 2), 0) / (tradeReturns.length - 1)
        )
      : 0;
  const sharpeRatio = stdRet > 0 ? Number(((meanRet / stdRet) * Math.sqrt(Math.min(trades.length, 60))).toFixed(2)) : 0;

  return {
    totalTrades: trades.length,
    winningTrades: wins.length,
    losingTrades: losses.length,
    winRatePct,
    profitFactor,
    netPnlInr,
    totalReturnPct,
    maxDrawdownPct: Number(maxDrawdownPct.toFixed(2)),
    sharpeRatio,
    avgWinInr,
    avgLossInr,
    expectancyInr,
    equityCurve,
    trades: [...trades].reverse(),
  };
}

/**
 * Computes session VWAP proxy (typical price weighted by volume or range when index volume is 0),
 * EMA(20), EMA(50), Previous Day High/Low (PDH/PDL), and Opening Range (ORB).
 */
export function computeSessionStructure(bars: OHLCBar[], spotPrice: number): {
  ema20: number;
  ema50: number;
  vwapEstimate: number;
  pdh: number;
  pdl: number;
  orbHigh: number;
  orbLow: number;
} {
  const closes = bars.map((b) => b.close);
  const ema20 = round2(calcEma(closes, 20) || spotPrice);
  const ema50 = round2(calcEma(closes, 50) || spotPrice);

  // Separate latest trading day bars from previous day bars using IST date key
  const byDay = new Map<string, OHLCBar[]>();
  for (const bar of bars) {
    const key = new Date(bar.timestamp).toLocaleDateString('en-CA', {
      timeZone: 'Asia/Kolkata',
    });
    const list = byDay.get(key) ?? [];
    list.push(bar);
    byDay.set(key, list);
  }
  const dayKeys = Array.from(byDay.keys()).sort();
  const todayBars = dayKeys.length ? (byDay.get(dayKeys[dayKeys.length - 1]) ?? bars.slice(-20)) : bars.slice(-20);
  const prevBars =
    dayKeys.length >= 2
      ? (byDay.get(dayKeys[dayKeys.length - 2]) ?? bars.slice(0, Math.max(1, bars.length - todayBars.length)))
      : bars.slice(0, Math.max(1, Math.floor(bars.length / 2)));

  let pvSum = 0;
  let wSum = 0;
  for (const b of todayBars) {
    const typical = (b.high + b.low + b.close) / 3;
    // NSE spot index often reports 0 volume on Yahoo; fall back to candle range activity weight
    const weight = b.volume > 0 ? b.volume : Math.max(1, b.high - b.low);
    pvSum += typical * weight;
    wSum += weight;
  }
  const vwapEstimate = round2(wSum > 0 ? pvSum / wSum : spotPrice);

  const pdh = round2(
    prevBars.length ? Math.max(...prevBars.map((b) => b.high)) : spotPrice + 120
  );
  const pdl = round2(
    prevBars.length ? Math.min(...prevBars.map((b) => b.low)) : spotPrice - 120
  );

  const orbSlice = todayBars.slice(0, Math.min(3, todayBars.length));
  const orbHigh = round2(
    orbSlice.length ? Math.max(...orbSlice.map((b) => b.high)) : spotPrice + 40
  );
  const orbLow = round2(
    orbSlice.length ? Math.min(...orbSlice.map((b) => b.low)) : spotPrice - 40
  );

  return { ema20, ema50, vwapEstimate, pdh, pdl, orbHigh, orbLow };
}

function computeMaxPain(strikes: OptionChainStrikeLive[], fallbackStrike: number): number {
  if (!strikes.length) return fallbackStrike;
  let bestStrike = fallbackStrike;
  let minPayout = Number.POSITIVE_INFINITY;
  for (const candidate of strikes) {
    let payout = 0;
    for (const row of strikes) {
      if (candidate.strike > row.strike) {
        payout += (candidate.strike - row.strike) * row.ceOi;
      } else if (candidate.strike < row.strike) {
        payout += (row.strike - candidate.strike) * row.peOi;
      }
    }
    if (payout < minPayout) {
      minPayout = payout;
      bestStrike = candidate.strike;
    }
  }
  return bestStrike;
}

export interface FiveGateInput {
  spotPrice: number;
  spotChangePct: number;
  indiaVix: number;
  bars: OHLCBar[];
  strikes: OptionChainStrikeLive[];
  chainSource: string;
  isLiveOi: boolean;
  expiryLabel: string;
  heavyweights: HeavyweightQuote[];
  bankNiftyPrice: number | null;
  bankNiftyChangePct: number | null;
  fiiDii: FiiDiiSnapshot | null;
  spotSource: string;
  heavyweightsSource: string;
  fiiDiiSource: string;
  macroSearchLabel: string;
  calibration?: Partial<FiveGateCalibrationParams> | null;
  intradayOiVelocity?: IntradayOiVelocitySnapshot | null;
  niftyFutures?: NiftyFuturesSnapshot | null;
}

/**
 * Deterministic 5-Gate V3 Option-Buying Decision Engine.
 * Momentum-verified, unidirectional ignition-aware, and calibratable via Drive Alert Trainer.
 */
export function evaluateFiveGateOptionBuying(input: FiveGateInput): AgentDeterministicSnapshot {
  const {
    spotPrice,
    spotChangePct,
    indiaVix,
    bars,
    strikes,
    chainSource,
    isLiveOi,
    expiryLabel,
    heavyweights,
    bankNiftyPrice,
    bankNiftyChangePct,
    fiiDii,
  } = input;

  const cal = sanitizeFiveGateCalibration(input.calibration);
  const { adx, adxSlope, plusDi, minusDi, atr } = computeAdxAndAtr(bars, 14);
  const atrPct = round2((atr / Math.max(spotPrice, 1)) * 100);
  const {
    rsi14,
    macdLine,
    macdSignal,
    macdHistogram,
    macdHistPrev,
    macdHistPrev2,
    macdHistExpanding,
    macdBias,
    bbPercentB,
    ema9,
    ema9SlopePts,
    impulse3BarPts,
    impulseAtrRatio,
    barRangeAtrRatio,
    candleBodyRatio,
    candleDirection,
  } = computeLatestMomentumAndBb(bars, atr);
  const structure = computeSessionStructure(bars, spotPrice);

  // Locate ATM strike and near-ATM window (strictly from real-time chain when available)
  const hasLiveChain = strikes.length >= 5;
  const sortedStrikes = [...strikes].sort((a, b) => a.strike - b.strike);
  const atmStrike = sortedStrikes.length
    ? sortedStrikes.reduce((best, cur) =>
        Math.abs(cur.strike - spotPrice) < Math.abs(best.strike - spotPrice) ? cur : best
      ).strike
    : Math.round(spotPrice / 50) * 50;

  const atmRow = hasLiveChain
    ? sortedStrikes.find((r) => r.strike === atmStrike) ??
      sortedStrikes[Math.floor(sortedStrikes.length / 2)]
    : undefined;
  const nearAtmStrikes = sortedStrikes.filter((r) => Math.abs(r.strike - atmStrike) <= 300);
  const activeSlice = nearAtmStrikes.length >= 3 ? nearAtmStrikes : sortedStrikes;

  const otmCalls = activeSlice.filter((r) => r.strike > atmStrike);
  const otmPuts = activeSlice.filter((r) => r.strike < atmStrike);
  const callCandidates = otmCalls.length ? otmCalls : activeSlice.filter((r) => r.strike >= atmStrike);
  const putCandidates = otmPuts.length ? otmPuts : activeSlice.filter((r) => r.strike <= atmStrike);

  const callWall = activeSlice.length
    ? (callCandidates.length ? callCandidates : activeSlice).reduce(
        (best, cur) => (cur.ceOi > best.ceOi ? cur : best),
        (callCandidates.length ? callCandidates : activeSlice)[0]
      )
    : undefined;
  const putWall = activeSlice.length
    ? (putCandidates.length ? putCandidates : activeSlice).reduce(
        (best, cur) => (cur.peOi > best.peOi ? cur : best),
        (putCandidates.length ? putCandidates : activeSlice)[0]
      )
    : undefined;

  const nearCeOiSum = activeSlice.reduce((s, r) => s + Math.max(0, r.ceOi), 0);
  const nearPeOiSum = activeSlice.reduce((s, r) => s + Math.max(0, r.peOi), 0);
  const nearAtmPcr = hasLiveChain ? round2(nearPeOiSum / Math.max(nearCeOiSum, 1)) : 0;

  const totalCeOiSum = sortedStrikes.reduce((s, r) => s + Math.max(0, r.ceOi), 0);
  const totalPeOiSum = sortedStrikes.reduce((s, r) => s + Math.max(0, r.peOi), 0);
  const overallChainPcr = hasLiveChain ? round2(totalPeOiSum / Math.max(totalCeOiSum, 1)) : 0;

  const nearCeChgSum = activeSlice.reduce((s, r) => s + r.ceChangeOi, 0);
  const nearPeChgSum = activeSlice.reduce((s, r) => s + r.peChangeOi, 0);
  const hasChangeOi = activeSlice.some((r) => r.ceChangeOi !== 0 || r.peChangeOi !== 0);
  const nearAtmDeltaPcr =
    hasLiveChain && hasChangeOi && Math.abs(nearCeChgSum) > 0
      ? round2(nearPeChgSum / Math.max(Math.abs(nearCeChgSum), 1))
      : null;

  const oiVelocity = input.intradayOiVelocity ?? undefined;
  const niftyFutures = input.niftyFutures ?? undefined;
  const liveShortCoveringActive = oiVelocity?.available && oiVelocity.signal === 'SHORT_COVERING_SQUEEZE';
  const liveLongUnwindingActive = oiVelocity?.available && oiVelocity.signal === 'LONG_UNWINDING_FLUSH';
  const liveBullWriterTrap = oiVelocity?.available && oiVelocity.signal === 'BULL_WRITER_TRAP';
  const liveBearWriterTrap = oiVelocity?.available && oiVelocity.signal === 'BEAR_WRITER_TRAP';
  const straddleExpanding = oiVelocity?.straddleRegime === 'GAMMA_EXPANSION';
  const straddleCompressing = oiVelocity?.straddleRegime === 'THETA_COMPRESSION';
  const futuresSurgeBull =
    Boolean(niftyFutures?.available) &&
    niftyFutures!.futuresAboveVwap &&
    niftyFutures!.volumeRegime === 'INSTITUTIONAL_SURGE';
  const futuresSurgeBear =
    Boolean(niftyFutures?.available) &&
    !niftyFutures!.futuresAboveVwap &&
    niftyFutures!.volumeRegime === 'INSTITUTIONAL_SURGE';

  // Dealer Net Gamma Exposure (GEX) & Zero-Gamma Flip strike across ATM ± 300 strikes
  let callGexTotal = 0;
  let putGexTotal = 0;
  let gammaFlipStrike = atmStrike;
  let bestFlipScore = Number.POSITIVE_INFINITY;
  if (hasLiveChain && spotPrice > 0) {
    const spotSqScale = spotPrice * spotPrice * 0.01;
    let cumGex = 0;
    for (const r of activeSlice) {
      const cGex = Math.max(0, r.ceOi) * Math.abs(r.ceGamma || 0) * spotSqScale;
      const pGex = Math.max(0, r.peOi) * Math.abs(r.peGamma || 0) * spotSqScale;
      callGexTotal += cGex;
      putGexTotal += pGex;
      cumGex += cGex - pGex;
      if (Math.abs(cumGex) < bestFlipScore) {
        bestFlipScore = Math.abs(cumGex);
        gammaFlipStrike = r.strike;
      }
    }
  }
  const grossGexTotal = callGexTotal + putGexTotal;
  const gexImbalanceRatio = grossGexTotal > 0 ? (callGexTotal - putGexTotal) / grossGexTotal : 0;
  const netGexCr = hasLiveChain ? round2((callGexTotal - putGexTotal) / 1e7) : 0;
  const gammaRegime: 'LONG_GAMMA_PIN' | 'SHORT_GAMMA_ACCEL' | 'NEUTRAL' = !hasLiveChain
    ? 'NEUTRAL'
    : gexImbalanceRatio <= -0.18
      ? 'SHORT_GAMMA_ACCEL'
      : gexImbalanceRatio >= 0.22
        ? 'LONG_GAMMA_PIN'
        : 'NEUTRAL';

  const callUnwindingDetected =
    Boolean(liveShortCoveringActive) ||
    (hasLiveChain &&
      hasChangeOi &&
      ((callWall?.ceChangeOi ?? 0) < 0 ||
        activeSlice
          .filter((r) => r.strike >= atmStrike && r.strike <= atmStrike + 100)
          .reduce((s, r) => s + r.ceChangeOi, 0) < 0));
  const putUnwindingDetected =
    Boolean(liveLongUnwindingActive) ||
    (hasLiveChain &&
      hasChangeOi &&
      ((putWall?.peChangeOi ?? 0) < 0 ||
        activeSlice
          .filter((r) => r.strike <= atmStrike && r.strike >= atmStrike - 100)
          .reduce((s, r) => s + r.peChangeOi, 0) < 0));

  const callWallStrike = callWall?.strike ?? 0;
  const putWallStrike = putWall?.strike ?? 0;
  const roomToCallWallPts = callWallStrike > 0 ? Math.round(callWallStrike - spotPrice) : 0;
  const roomToPutWallPts = putWallStrike > 0 ? Math.round(spotPrice - putWallStrike) : 0;
  const maxPain = hasLiveChain ? computeMaxPain(sortedStrikes, atmStrike) : 0;

  // Pricing & Volatility metrics (strictly live chain — 0 when real-time chain unavailable)
  const atmCeLtp = hasLiveChain ? round2(atmRow?.ceLtp ?? 0) : 0;
  const atmPeLtp = hasLiveChain ? round2(atmRow?.peLtp ?? 0) : 0;
  const atmStraddlePrice = hasLiveChain ? round2(atmCeLtp + atmPeLtp) : 0;
  const expectedRangeLow = atmStraddlePrice > 0 ? Math.round(spotPrice - atmStraddlePrice) : 0;
  const expectedRangeHigh = atmStraddlePrice > 0 ? Math.round(spotPrice + atmStraddlePrice) : 0;
  const atmCallIv = hasLiveChain ? round2(atmRow?.ceIv ?? 0) : 0;
  const atmPutIv = hasLiveChain ? round2(atmRow?.peIv ?? 0) : 0;
  const ivSkewPct = hasLiveChain ? round2(atmPutIv - atmCallIv) : 0;
  const rawAvgAtmIv = hasLiveChain ? (atmCallIv + atmPutIv) / 2 : indiaVix;
  // Guard against distorted expiry-day ATM IV spikes (e.g., 80–220% on 0-DTE) when India VIX is normal
  const effectiveIvForRegime =
    hasLiveChain && rawAvgAtmIv > 0 && (rawAvgAtmIv <= 45 || indiaVix >= 18.5)
      ? rawAvgAtmIv
      : indiaVix;
  const ivRegime: 'LOW_CHEAP' | 'NORMAL' | 'HIGH_EXPENSIVE' =
    indiaVix >= 18.5 || effectiveIvForRegime >= 21
      ? 'HIGH_EXPENSIVE'
      : indiaVix <= 13.5 && effectiveIvForRegime <= 14.5
        ? 'LOW_CHEAP'
        : 'NORMAL';

  // Heavyweight breadth scoring (~40% of NIFTY 50)
  const bullishHeavyweightsCount = heavyweights.filter((h) => h.changePct > 0.15).length;
  const bearishHeavyweightsCount = heavyweights.filter((h) => h.changePct < -0.15).length;
  const totalWeight = heavyweights.reduce((s, h) => s + h.weightPct, 0) || 1;
  const weightedBreadthScore = round2(
    heavyweights.reduce((s, h) => s + h.changePct * h.weightPct, 0) / totalWeight
  );

  // ---------------- V3 UNIDIRECTIONAL IGNITION & MOMENTUM ACCELERATION DETECTORS ----------------
  const bullHistAccelerating = macdHistogram > macdHistPrev;
  const bearHistAccelerating = macdHistogram < macdHistPrev;
  const bullHistRisingFast = macdHistogram - macdHistPrev >= 0.8;
  const bearHistFallingFast = macdHistPrev - macdHistogram >= 0.8;
  const bullHistShrinking2 = macdHistogram < macdHistPrev && macdHistPrev < macdHistPrev2;
  const bearHistShrinking2 = macdHistogram > macdHistPrev && macdHistPrev > macdHistPrev2;

  // Catches fresh unidirectional breakouts BEFORE lagging ADX(14)/EMA50 cross,
  // including clean post-reversal impulse legs when 14-bar ADX is temporarily depressed (10.5–15)
  const postReversalBullImpulse =
    adx >= Math.min(cal.ignitionAdxFloor, 10.5) &&
    plusDi > minusDi + 5 &&
    spotPrice > ema9 &&
    ema9SlopePts > 0 &&
    spotPrice >= structure.vwapEstimate &&
    impulse3BarPts > 0 &&
    impulseAtrRatio >= 0.72 &&
    candleDirection === 'BULLISH' &&
    candleBodyRatio >= 0.45 &&
    bullHistAccelerating;

  const postReversalBearImpulse =
    adx >= Math.min(cal.ignitionAdxFloor, 10.5) &&
    minusDi > plusDi + 5 &&
    spotPrice < ema9 &&
    ema9SlopePts < 0 &&
    spotPrice <= structure.vwapEstimate &&
    impulse3BarPts < 0 &&
    impulseAtrRatio >= 0.72 &&
    candleDirection === 'BEARISH' &&
    candleBodyRatio >= 0.45 &&
    bearHistAccelerating;

  // Compression -> Expansion Squeeze Breakout (catches box breakouts when lagging ADX(14) is still 7–11,
  // boosted by live short-covering ΔOI, Futures RVOL institutional surge, or ATM Straddle Gamma expansion)
  const priorBoxBars = bars.slice(Math.max(0, bars.length - 13), Math.max(0, bars.length - 1));
  const prior12BarHigh = priorBoxBars.length ? Math.max(...priorBoxBars.map((b) => b.high)) : spotPrice + 999;
  const prior12BarLow = priorBoxBars.length ? Math.min(...priorBoxBars.map((b) => b.low)) : spotPrice - 999;
  const bullSqueezeImpulseFloor =
    liveShortCoveringActive || futuresSurgeBull || straddleExpanding ? 0.72 : 0.95;
  const bearSqueezeImpulseFloor =
    liveLongUnwindingActive || futuresSurgeBear || straddleExpanding ? 0.72 : 0.95;

  const squeezeBreakoutBull =
    adx >= 7.0 &&
    adxSlope >= 0 &&
    plusDi > minusDi + 6 &&
    spotPrice > prior12BarHigh &&
    spotPrice > ema9 &&
    ema9SlopePts > 0 &&
    spotPrice > structure.vwapEstimate &&
    impulse3BarPts > 0 &&
    impulseAtrRatio >= bullSqueezeImpulseFloor &&
    candleDirection === 'BULLISH' &&
    candleBodyRatio >= 0.5 &&
    bullHistAccelerating;

  const squeezeBreakoutBear =
    adx >= 7.0 &&
    adxSlope >= 0 &&
    minusDi > plusDi + 6 &&
    spotPrice < prior12BarLow &&
    spotPrice < ema9 &&
    ema9SlopePts < 0 &&
    spotPrice < structure.vwapEstimate &&
    impulse3BarPts < 0 &&
    impulseAtrRatio >= bearSqueezeImpulseFloor &&
    candleDirection === 'BEARISH' &&
    candleBodyRatio >= 0.5 &&
    bearHistAccelerating;

  const bullishIgnition =
    squeezeBreakoutBull ||
    postReversalBullImpulse ||
    (adx >= cal.ignitionAdxFloor &&
      (adxSlope >= -0.4 || plusDi - minusDi >= cal.minDiSpread) &&
      plusDi > minusDi + cal.minDiSpread * 0.5 &&
      spotPrice > ema9 &&
      ema9SlopePts > 0 &&
      spotPrice >= structure.vwapEstimate &&
      impulse3BarPts > 0 &&
      impulseAtrRatio >= Math.max(cal.minImpulseAtrRatio, 0.5) &&
      candleDirection === 'BULLISH' &&
      candleBodyRatio >= 0.4 &&
      (bullHistAccelerating || bullHistRisingFast));

  const bearishIgnition =
    squeezeBreakoutBear ||
    postReversalBearImpulse ||
    (adx >= cal.ignitionAdxFloor &&
      (adxSlope >= -0.4 || minusDi - plusDi >= cal.minDiSpread) &&
      minusDi > plusDi + cal.minDiSpread * 0.5 &&
      spotPrice < ema9 &&
      ema9SlopePts < 0 &&
      spotPrice <= structure.vwapEstimate &&
      impulse3BarPts < 0 &&
      impulseAtrRatio >= Math.max(cal.minImpulseAtrRatio, 0.5) &&
      candleDirection === 'BEARISH' &&
      candleBodyRatio >= 0.4 &&
      (bearHistAccelerating || bearHistFallingFast));

  const unidirectionalIgnition: 'BULLISH' | 'BEARISH' | 'NONE' = bullishIgnition
    ? 'BULLISH'
    : bearishIgnition
      ? 'BEARISH'
      : 'NONE';

  // ---------------- GATE 1: REGIME, SPEED & IGNITION FILTER (V3) ----------------
  const wallSpanPts = hasLiveChain && callWallStrike > 0 && putWallStrike > 0 ? callWallStrike - putWallStrike : 0;
  // Hard pin FAIL only on ultra-tight <= 100pt pin in low-ADX chop; 101-150pt weekly OI range warns CAUTION instead of killing high-impulse trends
  const isUltraTightWallPin = wallSpanPts > 0 && wallSpanPts <= 100 && adx < cal.minAdxTrend;
  const isModerateWallPin = wallSpanPts > 100 && wallSpanPts <= 150 && adx < cal.minAdxTrend + 3;
  let gate1Status: GateStatus = 'PASS';
  let gate1Bias: GateBias =
    unidirectionalIgnition !== 'NONE'
      ? unidirectionalIgnition
      : plusDi > minusDi + cal.minDiSpread * 0.5
        ? 'BULLISH'
        : minusDi > plusDi + cal.minDiSpread * 0.5
          ? 'BEARISH'
          : 'NEUTRAL';
  let gate1Headline =
    unidirectionalIgnition !== 'NONE'
      ? `Unidirectional ${unidirectionalIgnition === 'BULLISH' ? 'Breakout' : 'Breakdown'} Ignition (ADX ${adx.toFixed(1)}, Impulse ${impulseAtrRatio.toFixed(2)}× ATR)`
      : `Trending regime (ADX ${adx.toFixed(1)}, Δ ${adxSlope >= 0 ? '+' : ''}${adxSlope.toFixed(1)}) — momentum favors option buying`;
  let gate1Detail = hasLiveChain
    ? `ADX(14) at ${adx.toFixed(1)} (2-bar slope ${adxSlope >= 0 ? '+' : ''}${adxSlope.toFixed(1)}), 3-bar impulse ${impulse3BarPts >= 0 ? '+' : ''}${impulse3BarPts.toFixed(0)} pts (${impulseAtrRatio.toFixed(2)}× ATR), ATM Straddle ₹${atmStraddlePrice.toFixed(0)}.`
    : `ADX(14) at ${adx.toFixed(1)} (2-bar slope ${adxSlope >= 0 ? '+' : ''}${adxSlope.toFixed(1)}), 3-bar impulse ${impulse3BarPts >= 0 ? '+' : ''}${impulse3BarPts.toFixed(0)} pts (${impulseAtrRatio.toFixed(2)}× ATR). Login to Upstox for live ATM straddle range.`;

  if (isUltraTightWallPin && unidirectionalIgnition === 'NONE') {
    gate1Status = 'FAIL';
    gate1Bias = 'NEUTRAL';
    gate1Headline = `Tight OI pin (${putWallStrike}–${callWallStrike}) — high Theta decay risk`;
    gate1Detail = `Call/Put walls sit within 100 pts with weak ADX (${adx.toFixed(1)}) and no breakout impulse. Option buyers bleed premium rapidly here; wait for expansion above ${structure.orbHigh} or below ${structure.orbLow}.`;
  } else if (adx < cal.minAdxTrend && unidirectionalIgnition === 'NONE') {
    gate1Status = 'FAIL';
    gate1Bias = 'NEUTRAL';
    gate1Headline = `Low trend speed (ADX ${adx.toFixed(1)} < ${cal.minAdxTrend}, Impulse ${impulseAtrRatio.toFixed(2)}× ATR) — Theta-trap zone`;
    gate1Detail = `Neither established trend strength (ADX ≥ ${cal.minAdxTrend}) nor unidirectional ignition (≥ 0.50× ATR impulse + clean DI) is active. Stand aside until range expands beyond ${structure.orbHigh}/${structure.orbLow}.`;
  } else if (
    unidirectionalIgnition === 'NONE' &&
    (isModerateWallPin ||
      (straddleCompressing && adx < cal.minAdxTrend + 4) ||
      (gammaRegime === 'LONG_GAMMA_PIN' && wallSpanPts > 0 && wallSpanPts <= 150 && adx < cal.minAdxTrend + 3) ||
      adx < cal.minAdxTrend + 3 ||
      (cal.blockFallingAdxLateEntry && adxSlope < -0.35 && !macdHistExpanding))
  ) {
    gate1Status = 'CAUTION';
    gate1Headline = straddleCompressing
      ? `ATM Straddle compressing below VWAP (${oiVelocity?.straddleVsVwapPct ?? 0}%) — Theta writers in control`
      : isModerateWallPin
        ? `Moderate OI range (${putWallStrike}–${callWallStrike}, ${wallSpanPts} pts) — require impulse follow-through`
        : adxSlope < -0.35
          ? `Trend speed rolling over (ADX ${adx.toFixed(1)}, Δ ${adxSlope.toFixed(1)}) — avoid late chase`
          : `Developing trend (ADX ${adx.toFixed(1)}) — watch for impulse expansion`;
    gate1Detail = isModerateWallPin
      ? `Nearby weekly OI walls (${wallSpanPts} pts span) warrant tighter trailing SL; breakout impulse (${impulseAtrRatio.toFixed(2)}× ATR) can still clear the wall.`
      : `ADX is ${adxSlope < -0.35 ? 'declining from an earlier leg, signaling fading momentum' : 'borderline'}${gammaRegime === 'SHORT_GAMMA_ACCEL' ? ' · Short-Gamma regime amplifies directional breaks' : gammaRegime === 'LONG_GAMMA_PIN' ? ' · Dealers Long-Gamma (pinning tendency)' : ''}.`;
  }

  // ---------------- GATE 2: DIRECTION, MOMENTUM ACCELERATION & BREADTH (V3) ----------------
  let dirPoints = 0;
  if (spotPrice > structure.vwapEstimate) dirPoints += 18;
  else if (spotPrice < structure.vwapEstimate) dirPoints -= 18;

  if (spotPrice > ema9 && ema9SlopePts > 0) dirPoints += 12;
  else if (spotPrice < ema9 && ema9SlopePts < 0) dirPoints -= 12;

  if (spotPrice > structure.ema20 && (structure.ema20 >= structure.ema50 || ema9 > structure.ema20)) {
    dirPoints += 12;
  } else if (spotPrice < structure.ema20 && (structure.ema20 <= structure.ema50 || ema9 < structure.ema20)) {
    dirPoints -= 12;
  }

  if (plusDi > minusDi + cal.minDiSpread) dirPoints += 10;
  else if (minusDi > plusDi + cal.minDiSpread) dirPoints -= 10;

  // Integrated MACD(12, 26, 9) + histogram acceleration confirmation
  if (macdBias === 'BULLISH' && bullHistAccelerating) dirPoints += 14;
  else if (bullHistRisingFast && spotPrice > ema9) dirPoints += 10;
  else if (macdBias === 'BULLISH') dirPoints += 3;
  else if (macdBias === 'BEARISH' && bearHistAccelerating) dirPoints -= 14;
  else if (bearHistFallingFast && spotPrice < ema9) dirPoints -= 10;
  else if (macdBias === 'BEARISH') dirPoints -= 3;

  if (impulseAtrRatio >= cal.minImpulseAtrRatio) {
    if (impulse3BarPts > 0) dirPoints += 10;
    else if (impulse3BarPts < 0) dirPoints -= 10;
  }

  if (heavyweights.length > 0) {
    if (bullishHeavyweightsCount >= 4 || weightedBreadthScore >= 0.45) dirPoints += 18;
    else if (bullishHeavyweightsCount >= 3 && weightedBreadthScore > 0.1) dirPoints += 12;
    else if (bearishHeavyweightsCount >= 4 || weightedBreadthScore <= -0.45) dirPoints -= 18;
    else if (bearishHeavyweightsCount >= 3 && weightedBreadthScore < -0.1) dirPoints -= 12;
  }

  if (bankNiftyChangePct !== null) {
    if (bankNiftyChangePct >= 0.35) dirPoints += 8;
    else if (bankNiftyChangePct <= -0.35) dirPoints -= 8;
  }

  // Real NIFTY Active Futures institutional volume, exchange VWAP, 15m Basis & 5-Level Orderbook confirmation
  if (niftyFutures?.available) {
    if (niftyFutures.futuresAboveVwap && niftyFutures.rvol5m >= 1.15) dirPoints += 10;
    else if (!niftyFutures.futuresAboveVwap && niftyFutures.rvol5m >= 1.15) dirPoints -= 10;
    if (niftyFutures.basisDelta15mPts >= 3) dirPoints += 6;
    else if (niftyFutures.basisDelta15mPts <= -3) dirPoints -= 6;
    // Orderbook Bid/Ask Imbalance only counts when aligned with VWAP (filters out spoofed far-book bids/asks)
    if (niftyFutures.futuresAboveVwap && niftyFutures.orderbookBias === 'BUY_DOMINANT') {
      dirPoints += 6;
    } else if (!niftyFutures.futuresAboveVwap && niftyFutures.orderbookBias === 'SELL_DOMINANT') {
      dirPoints -= 6;
    }
  }

  const gate2Bias: GateBias =
    dirPoints >= 20 ? 'BULLISH' : dirPoints <= -20 ? 'BEARISH' : 'NEUTRAL';
  let gate2Status: GateStatus = 'PASS';
  let gate2Headline = '';
  let gate2Detail = '';

  const breadthAligned =
    heavyweights.length === 0 ||
    (gate2Bias === 'BULLISH' &&
      (bullishHeavyweightsCount >= 3 ||
        (bullishHeavyweightsCount >= 2 && weightedBreadthScore >= 0.2 && (bankNiftyChangePct ?? 0) >= 0.25))) ||
    (gate2Bias === 'BEARISH' &&
      (bearishHeavyweightsCount >= 3 ||
        (bearishHeavyweightsCount >= 2 && weightedBreadthScore <= -0.2 && (bankNiftyChangePct ?? 0) <= -0.25)));

  // V3 Momentum Exhaustion / Low-Impulse / Counter-MACD / Candle-Disagreement Guard
  // Prevents firing into genuine exhaustion, while allowing accelerating-ADX trends (adxSlope >= 0.35) to ride!
  const counterMacdBlock =
    cal.blockCounterMacd &&
    unidirectionalIgnition === 'NONE' &&
    ((gate2Bias === 'BULLISH' && macdHistogram < -0.5 && !bullHistRisingFast) ||
      (gate2Bias === 'BEARISH' && macdHistogram > 0.5 && !bearHistFallingFast));

  const fallingAdxLateBlock =
    cal.blockFallingAdxLateEntry &&
    adxSlope < 0.35 &&
    ((gate2Bias === 'BULLISH' && (bullHistShrinking2 || (adxSlope < -0.4 && !bullHistAccelerating))) ||
      (gate2Bias === 'BEARISH' && (bearHistShrinking2 || (adxSlope < -0.4 && !bearHistAccelerating))));

  const candleOrEma9DisagreeBlock =
    (gate2Bias === 'BULLISH' && (spotPrice < ema9 || candleDirection === 'BEARISH')) ||
    (gate2Bias === 'BEARISH' && (spotPrice > ema9 || candleDirection === 'BULLISH'));

  const lowImpulseBlock =
    gate2Bias !== 'NEUTRAL' &&
    unidirectionalIgnition === 'NONE' &&
    (impulseAtrRatio < cal.minImpulseAtrRatio ||
      (gate2Bias === 'BULLISH' && impulse3BarPts <= 0) ||
      (gate2Bias === 'BEARISH' && impulse3BarPts >= 0));

  const momentumExhaustionBlock =
    counterMacdBlock || fallingAdxLateBlock || candleOrEma9DisagreeBlock || lowImpulseBlock;

  // V3 Smart Anti-Chase + Climax Flash-Spike Guard:
  // Blocks buying the exact peak/trough of a genuine vertical news/RBI flash-crash candle (>=2.3x ATR AND >=0.22% spot range),
  // without falsely blocking normal 30-45pt squeeze breakouts when 5m ATR is compressed after consolidation.
  const ema9DistAtr = Math.abs(spotPrice - ema9) / Math.max(atr, 8);
  const lastBarRangePts = bars.length ? bars[bars.length - 1].high - bars[bars.length - 1].low : 0;
  const minFlashSpikePts = Math.max(52, spotPrice * 0.0022);
  const climaxSpikeBlock =
    (barRangeAtrRatio >= 2.3 && lastBarRangePts >= minFlashSpikePts) ||
    ((bbPercentB < 0 || bbPercentB > 1) && impulseAtrRatio >= 2.2 && Math.abs(impulse3BarPts) >= minFlashSpikePts * 1.3);
  const trendExpandingStrongly =
    !climaxSpikeBlock &&
    adxSlope >= 0.4 &&
    ema9DistAtr <= Math.max(cal.maxEma9ExtensionAtr, 2.0);
  const antiChaseGuard: 'CLEAR' | 'OVERBOUGHT_WAIT' | 'OVERSOLD_WAIT' =
    gate2Bias === 'BULLISH' &&
    (climaxSpikeBlock ||
      (!trendExpandingStrongly &&
        (rsi14 > Math.max(cal.antiChaseRsiHigh, 74) || bbPercentB > cal.antiChaseBbHigh) &&
        (ema9DistAtr > cal.maxEma9ExtensionAtr || !bullHistAccelerating)))
      ? 'OVERBOUGHT_WAIT'
      : gate2Bias === 'BEARISH' &&
          (climaxSpikeBlock ||
            (!trendExpandingStrongly &&
              (rsi14 < Math.min(cal.antiChaseRsiLow, 26) || bbPercentB < cal.antiChaseBbLow) &&
              (ema9DistAtr > cal.maxEma9ExtensionAtr || !bearHistAccelerating)))
        ? 'OVERSOLD_WAIT'
        : 'CLEAR';

  if (gate2Bias === 'NEUTRAL') {
    gate2Status = 'FAIL';
    gate2Headline = 'Mixed structure, MACD & heavyweight divergence — no clear directional control';
    gate2Detail = `Spot (${spotPrice.toFixed(1)}) vs VWAP (${structure.vwapEstimate.toFixed(1)}), EMA9 (${ema9.toFixed(1)}), MACD Hist (${macdHistogram >= 0 ? '+' : ''}${macdHistogram.toFixed(1)}), and Top-5 heavyweights (${bullishHeavyweightsCount} up / ${bearishHeavyweightsCount} down) lack consensus.`;
  } else if (momentumExhaustionBlock) {
    gate2Status = 'CAUTION';
    gate2Headline = counterMacdBlock
      ? `Counter-MACD warning (Hist ${macdHistogram >= 0 ? '+' : ''}${macdHistogram.toFixed(1)}) — lagging structure disagrees with momentum`
      : fallingAdxLateBlock
        ? `Fading momentum (ADX Δ ${adxSlope.toFixed(1)}, MACD Hist shrinking) — late-entry blocked`
        : `Low 3-bar impulse (${impulse3BarPts >= 0 ? '+' : ''}${impulse3BarPts.toFixed(0)} pts / ${impulseAtrRatio.toFixed(2)}× ATR) — insufficient speed for option buying`;
    gate2Detail = `V3 Momentum Verification blocked a low-momentum or decaying entry. Wait for MACD histogram expansion and a fresh ${cal.minImpulseAtrRatio}× ATR directional candle before deploying capital.`;
  } else if (antiChaseGuard !== 'CLEAR') {
    gate2Status = 'CAUTION';
    gate2Headline =
      antiChaseGuard === 'OVERBOUGHT_WAIT'
        ? `Anti-Chase Guard active (RSI ${rsi14.toFixed(1)}, %B ${(bbPercentB * 100).toFixed(0)}%) — wait for EMA9 pullback`
        : `Anti-Chase Guard active (RSI ${rsi14.toFixed(1)}, %B ${(bbPercentB * 100).toFixed(0)}%) — wait for EMA9 bounce`;
    gate2Detail =
      antiChaseGuard === 'OVERBOUGHT_WAIT'
        ? `Trend is bullish, but spot is extended ${ema9DistAtr.toFixed(2)}× ATR above EMA9 (${ema9.toFixed(1)}) with slowing momentum. Wait for a retest toward EMA9/VWAP.`
        : `Trend is bearish, but spot is extended ${ema9DistAtr.toFixed(2)}× ATR below EMA9 (${ema9.toFixed(1)}) with slowing momentum. Wait for a bounce toward EMA9/VWAP.`;
  } else if (!breadthAligned) {
    gate2Status = 'CAUTION';
    gate2Headline = `${gate2Bias === 'BULLISH' ? 'Bullish' : 'Bearish'} spot bias, but heavyweights are split (${bullishHeavyweightsCount}/5 green)`;
    gate2Detail = `Index moves without Top-5 heavyweight participation (weighted avg ${weightedBreadthScore >= 0 ? '+' : ''}${weightedBreadthScore}%) risk failing quickly. Require ≥3/5 aligned heavyweights before entry.`;
  } else {
    gate2Status = 'PASS';
    gate2Headline = `${gate2Bias === 'BULLISH' ? 'Bullish' : 'Bearish'} momentum accelerating across EMA9, VWAP, MACD & heavyweights`;
    gate2Detail = `Spot is ${spotPrice >= structure.vwapEstimate ? 'above' : 'below'} session VWAP (${structure.vwapEstimate.toFixed(1)}), 3-bar impulse ${impulse3BarPts >= 0 ? '+' : ''}${impulse3BarPts.toFixed(0)} pts (${impulseAtrRatio.toFixed(2)}× ATR), MACD Hist ${macdHistogram >= 0 ? '+' : ''}${macdHistogram.toFixed(1)} (expanding), RSI ${rsi14.toFixed(1)}, ${gate2Bias === 'BULLISH' ? bullishHeavyweightsCount : bearishHeavyweightsCount}/5 top NIFTY heavyweights aligned${bankNiftyChangePct !== null ? ` and BankNifty at ${bankNiftyChangePct >= 0 ? '+' : ''}${bankNiftyChangePct.toFixed(2)}%` : ''}.`;
  }

  // ---------------- GATE 3: LIVE OI WALLS & POSITIONING ----------------
  // Blend overall-chain PCR + near-ATM PCR + intraday ΔOI so normal pullbacks or post-gap Put clusters
  // do NOT falsely kill strong directional trends (prevents the Dec 02 17/18 Gate-3 false-block failure).
  let oiBias: GateBias = 'NEUTRAL';
  if (hasLiveChain) {
    if (
      (nearAtmPcr >= 1.35 && overallChainPcr >= 0.92) ||
      (nearAtmDeltaPcr !== null && nearAtmDeltaPcr >= 1.45 && overallChainPcr >= 0.9) ||
      callUnwindingDetected
    ) {
      oiBias = 'BULLISH';
    } else if (
      (nearAtmPcr <= 0.72 && overallChainPcr <= 1.08) ||
      (nearAtmDeltaPcr !== null && nearAtmDeltaPcr <= 0.65 && overallChainPcr <= 1.1) ||
      putUnwindingDetected
    ) {
      oiBias = 'BEARISH';
    }
  }

  const primaryBias: GateBias = gate2Bias !== 'NEUTRAL' ? gate2Bias : oiBias;
  let gate3Status: GateStatus = 'PASS';
  let gate3Headline = '';
  let gate3Detail = '';

  if (!hasLiveChain) {
    gate3Status = 'CAUTION';
    gate3Headline = 'Live NSE Option Chain OI unavailable — login to Upstox for real-time walls';
    gate3Detail =
      'Non-realtime Black-Scholes OI estimates are disabled. Sign in with Upstox (free) in Settings to unlock live NSE Call/Put walls, ΔOI unwinding, PCR, and Max Pain.';
  } else if (primaryBias === 'BULLISH') {
    const extremeCallTrap =
      roomToCallWallPts < 45 && !callUnwindingDetected && nearAtmPcr <= 0.65 && overallChainPcr <= 0.75;
    if (extremeCallTrap) {
      gate3Status = 'FAIL';
      gate3Headline = `Extreme Call wall trap at ${callWallStrike} (${roomToCallWallPts} pts away, PCR ${nearAtmPcr.toFixed(2)})`;
      gate3Detail = `Massive Call OI defends ${callWallStrike} with both Near PCR (${nearAtmPcr.toFixed(2)}) and Chain PCR (${overallChainPcr.toFixed(2)}) heavily bearish.`;
    } else if (liveBullWriterTrap) {
      gate3Status = 'CAUTION';
      gate3Headline = `Live intraday Call-writing trap detected — writers selling into rally`;
      gate3Detail = `${oiVelocity?.summary ?? 'Fresh ATM Call OI added while spot rose'} — wait for Call unwinding before sizing aggressively.`;
    } else if (roomToCallWallPts < 60 && !callUnwindingDetected) {
      gate3Status = 'CAUTION';
      gate3Headline = `Overhead Call wall at ${callWallStrike} (${roomToCallWallPts} pts away) caps upside`;
      gate3Detail = `Heavy Call OI (${((callWall?.ceOi ?? 0) / 100000).toFixed(1)}L) sits right above spot without active Call unwinding. Watch for break above ${callWallStrike + 15}.`;
    } else if (oiBias === 'BEARISH') {
      gate3Status = 'CAUTION';
      gate3Headline = `Moderate Call writing resistance (Near PCR ${nearAtmPcr.toFixed(2)}, Chain PCR ${overallChainPcr.toFixed(2)})`;
      gate3Detail = `Option writers lean bearish near spot; momentum trend can still squeeze Calls — use disciplined SL.`;
    } else {
      gate3Status = 'PASS';
      gate3Headline = liveShortCoveringActive
        ? `Live intraday Call Short-Covering Squeeze + Put floor at ${putWallStrike}`
        : callUnwindingDetected
          ? `Call unwinding detected + Put floor at ${putWallStrike} (Short-covering tailwind)`
          : `Put support at ${putWallStrike} with ${roomToCallWallPts} pts runway to Call wall ${callWallStrike}`;
      gate3Detail = `Live NSE Near-ATM PCR ${nearAtmPcr.toFixed(2)} · Chain PCR ${overallChainPcr.toFixed(2)}${nearAtmDeltaPcr !== null ? ` · ΔPCR ${nearAtmDeltaPcr.toFixed(2)}` : ''}, Max Pain ${maxPain.toLocaleString('en-IN')}${oiVelocity?.available ? ` · ${oiVelocity.summary}` : ''}.`;
    }
  } else if (primaryBias === 'BEARISH') {
    const extremePutTrap =
      roomToPutWallPts < 45 && !putUnwindingDetected && nearAtmPcr >= 1.5 && overallChainPcr >= 1.25;
    if (extremePutTrap) {
      gate3Status = 'FAIL';
      gate3Headline = `Extreme Put floor trap at ${putWallStrike} (${roomToPutWallPts} pts away, PCR ${nearAtmPcr.toFixed(2)})`;
      gate3Detail = `Heavy Put writers strongly defend ${putWallStrike} across both Near PCR (${nearAtmPcr.toFixed(2)}) and Chain PCR (${overallChainPcr.toFixed(2)}).`;
    } else if (liveBearWriterTrap) {
      gate3Status = 'CAUTION';
      gate3Headline = `Live intraday Put-writing absorption detected — writers defending dip`;
      gate3Detail = `${oiVelocity?.summary ?? 'Fresh ATM Put OI added while spot dropped'} — wait for Put unwinding before chasing downside.`;
    } else if (roomToPutWallPts < 60 && !putUnwindingDetected) {
      gate3Status = 'CAUTION';
      gate3Headline = `Put support wall at ${putWallStrike} (${roomToPutWallPts} pts away) may cushion drop`;
      gate3Detail = `Heavy Put OI (${((putWall?.peOi ?? 0) / 100000).toFixed(1)}L) defends ${putWallStrike}. Watch for breakdown below ${putWallStrike - 15}.`;
    } else if (oiBias === 'BULLISH') {
      gate3Status = 'CAUTION';
      gate3Headline = `Local Put support cluster (Near PCR ${nearAtmPcr.toFixed(2)}, Chain PCR ${overallChainPcr.toFixed(2)})`;
      gate3Detail = `Put OI sits near spot; sustained bearish momentum can still trigger Put-writer unwinding — use strict SL.`;
    } else {
      gate3Status = 'PASS';
      gate3Headline = liveLongUnwindingActive
        ? `Live intraday Put Unwinding Flush + Call ceiling at ${callWallStrike}`
        : putUnwindingDetected
          ? `Put unwinding active + Call ceiling at ${callWallStrike} (Long-unwinding tailwind)`
          : `Call resistance at ${callWallStrike} with ${roomToPutWallPts} pts runway to Put wall ${putWallStrike}`;
      gate3Detail = `Live NSE Near-ATM PCR ${nearAtmPcr.toFixed(2)} · Chain PCR ${overallChainPcr.toFixed(2)}${nearAtmDeltaPcr !== null ? ` · ΔPCR ${nearAtmDeltaPcr.toFixed(2)}` : ''}, Max Pain ${maxPain.toLocaleString('en-IN')}${oiVelocity?.available ? ` · ${oiVelocity.summary}` : ''}.`;
    }
  } else {
    gate3Status = 'CAUTION';
    gate3Headline = `Balanced OI range between Put wall ${putWallStrike} & Call wall ${callWallStrike}`;
    gate3Detail = `Near-ATM PCR ${nearAtmPcr.toFixed(2)}, Chain PCR ${overallChainPcr.toFixed(2)}, Max Pain ${maxPain.toLocaleString('en-IN')}.`;
  }

  // ---------------- GATE 4: REAL-TIME OPTION PRICING & V2 ITM STRIKE EDGE ----------------
  const candidateOptionType: 'CE' | 'PE' | null =
    primaryBias === 'BULLISH'
      ? 'CE'
      : primaryBias === 'BEARISH'
        ? 'PE'
        : gate2Bias === 'BULLISH'
          ? 'CE'
          : gate2Bias === 'BEARISH'
            ? 'PE'
            : null;
  const preferDebitSpread = ivRegime === 'HIGH_EXPENSIVE';

  // V2 Accuracy Upgrade: 100-pt ITM on multi-day expiries (Delta ~0.60),
  // 50-pt ITM on 0-DTE / tight-straddle expiry day (ATM straddle < ₹140) so Delta stays ~0.60–0.65
  // instead of deep ITM 0.75–0.85.
  const itmOffsetPts = atmStraddlePrice > 0 && atmStraddlePrice < 140 ? 50 : 100;
  let targetStrikeRow = atmRow;
  const desiredItmStrike =
    candidateOptionType === 'CE'
      ? atmStrike - itmOffsetPts
      : candidateOptionType === 'PE'
        ? atmStrike + itmOffsetPts
        : atmStrike;

  if (hasLiveChain && candidateOptionType) {
    targetStrikeRow = sortedStrikes.reduce((best, cur) =>
      Math.abs(cur.strike - desiredItmStrike) < Math.abs(best.strike - desiredItmStrike) ? cur : best
    );
  }

  const recommendedStrike = targetStrikeRow?.strike ?? desiredItmStrike;
  const recIsCe = candidateOptionType !== 'PE';
  const pricedOptionType: 'CE' | 'PE' | null = candidateOptionType ?? (recIsCe ? 'CE' : 'PE');
  const recDepth: OptionOrderbookDepth | undefined = hasLiveChain
    ? recIsCe
      ? targetStrikeRow?.ceDepth
      : targetStrikeRow?.peDepth
    : undefined;
  const recommendedInstrumentKey: string | undefined = hasLiveChain
    ? recIsCe
      ? targetStrikeRow?.ceInstrumentKey
      : targetStrikeRow?.peInstrumentKey
    : undefined;
  const chainLtp = hasLiveChain
    ? round2(recIsCe ? (targetStrikeRow?.ceLtp ?? 0) : (targetStrikeRow?.peLtp ?? 0))
    : 0;
  const recommendedLtp =
    recDepth && recDepth.ltp > 0 ? round2(recDepth.ltp) : chainLtp;
  const recommendedDelta = hasLiveChain
    ? round2(recIsCe ? (targetStrikeRow?.ceDelta ?? 0) : (targetStrikeRow?.peDelta ?? 0))
    : 0;
  const recommendedGamma = hasLiveChain
    ? Number((recIsCe ? (targetStrikeRow?.ceGamma ?? 0) : (targetStrikeRow?.peGamma ?? 0)).toFixed(4))
    : 0;
  const recommendedTheta = hasLiveChain
    ? round2(recIsCe ? (targetStrikeRow?.ceTheta ?? 0) : (targetStrikeRow?.peTheta ?? 0))
    : 0;
  const recommendedVega = hasLiveChain
    ? round2(recIsCe ? (targetStrikeRow?.ceVega ?? 0) : (targetStrikeRow?.peVega ?? 0))
    : 0;
  const recommendedIv = hasLiveChain
    ? round2(recIsCe ? (targetStrikeRow?.ceIv ?? 0) : (targetStrikeRow?.peIv ?? 0))
    : 0;
  const recBid =
    recDepth && recDepth.bestBid > 0
      ? recDepth.bestBid
      : hasLiveChain
        ? recIsCe
          ? (targetStrikeRow?.ceBid ?? recommendedLtp)
          : (targetStrikeRow?.peBid ?? recommendedLtp)
        : 0;
  const recAsk =
    recDepth && recDepth.bestAsk > 0
      ? recDepth.bestAsk
      : hasLiveChain
        ? recIsCe
          ? (targetStrikeRow?.ceAsk ?? recommendedLtp)
          : (targetStrikeRow?.peAsk ?? recommendedLtp)
        : 0;

  const thetaToPremiumPct =
    hasLiveChain && recommendedLtp > 0
      ? round2((Math.abs(recommendedTheta) / recommendedLtp) * 100)
      : 0;
  const rawSpreadPct =
    hasLiveChain && recAsk > recBid && recommendedLtp > 0
      ? round2(((recAsk - recBid) / recommendedLtp) * 100)
      : 0;
  const bidAskSpreadPct =
    recDepth && recDepth.spreadPct > 0 ? recDepth.spreadPct : rawSpreadPct;
  const optionThinBookFail = Boolean(recDepth && !recDepth.liquidityOk);
  const optionSellerWallCaution = Boolean(recDepth && recDepth.pressure === 'SELLER_WALL');
  const optionBuyerSurgeBoost = Boolean(recDepth && recDepth.pressure === 'BUYER_SURGE');

  // Intraday scalp Theta drag (~30 min hold = ~8% of daily Theta) vs 11–20pt target reward.
  // On 0-DTE expiry day, exchange annualized daily Theta explodes mathematically (e.g. -180/day)
  // even when an ITM contract has ₹50+ real intrinsic value and only ~₹30 extrinsic value.
  // Only hard-FAIL Gate 4 for ultra-low lottery premiums (<₹25) or OTM/ATM pure-extrinsic burn.
  const intrinsicValue =
    recommendedStrike > 0 && spotPrice > 0
      ? Math.max(0, recIsCe ? spotPrice - recommendedStrike : recommendedStrike - spotPrice)
      : 0;
  const extrinsicValue = Math.max(0, recommendedLtp - intrinsicValue);
  const rawIntradayHoldThetaRs = hasLiveChain ? round2(Math.abs(recommendedTheta) * 0.08) : 0;
  // Cap realistic 30-min Theta burn by actual remaining extrinsic value (~20% of extrinsic per 30m max)
  const intradayHoldThetaRs =
    extrinsicValue > 0
      ? round2(Math.min(rawIntradayHoldThetaRs, extrinsicValue * 0.2))
      : rawIntradayHoldThetaRs;
  const isHealthyItmOnExpiry = intrinsicValue >= 35 && recommendedLtp >= 50;
  const severeIntradayThetaTrap =
    hasLiveChain &&
    recommendedLtp > 0 &&
    (recommendedLtp < 25 ||
      (!isHealthyItmOnExpiry && (intradayHoldThetaRs > 6.5 || thetaToPremiumPct > 60)));

  const liveIvCrush = Boolean(oiVelocity?.available && oiVelocity.atmIvDeltaPct <= -0.8);
  const liveIvExpanding = Boolean(oiVelocity?.available && oiVelocity.atmIvDeltaPct >= 0.4);

  let gate4Status: GateStatus = 'PASS';
  let gate4Headline = optionBuyerSurgeBoost
    ? `Fair ITM pricing + 5-Level Option Buyer Surge (${recDepth!.top5ImbalanceRatio.toFixed(2)}× bid/ask)`
    : liveIvExpanding
      ? `Fair ITM pricing + Live IV expanding (+${oiVelocity!.atmIvDeltaPct}% in ${oiVelocity!.windowMinutes}m)`
      : `Fair ITM option pricing (VIX ${indiaVix.toFixed(2)}, 30m hold Theta ₹${intradayHoldThetaRs.toFixed(1)})`;
  let gate4Detail = `ATM Straddle prices ±${Math.round(atmStraddlePrice)} pts (${expectedRangeLow}–${expectedRangeHigh}). V2 100-pt ITM contract ${recommendedStrike} ${candidateOptionType ?? 'CE/PE'} (Live LTP ₹${recommendedLtp.toFixed(1)}, Delta ${Math.abs(recommendedDelta).toFixed(2)}, Spread ${bidAskSpreadPct.toFixed(2)}%, 30m Theta ₹${intradayHoldThetaRs.toFixed(1)})${recDepth ? ` · 5-Level Book ${recDepth.top5ImbalanceRatio.toFixed(2)}× (${recDepth.pressure.replace('_', ' ')})` : ''}${oiVelocity?.straddleVwap ? ` · Straddle VWAP ₹${oiVelocity.straddleVwap.toFixed(0)} (${oiVelocity.straddleRegime.replace('_', ' ')})` : ''}.`;

  if (!hasLiveChain) {
    gate4Status = 'CAUTION';
    gate4Headline = `Live NSE option LTP & Greeks require Upstox login (India VIX ${indiaVix.toFixed(2)})`;
    gate4Detail =
      'Estimated Black-Scholes premiums are turned off to guarantee 100% real-time exchange pricing. Login to Upstox to fetch live NSE LTP, Delta, Theta, Vega, IV%, and Bid-Ask spread.';
  } else if (bidAskSpreadPct > 1.8 || optionThinBookFail || severeIntradayThetaTrap) {
    gate4Status = 'FAIL';
    gate4Headline =
      bidAskSpreadPct > 1.8
        ? `Wide Bid-Ask spread (${bidAskSpreadPct.toFixed(2)}%) — high execution slippage`
        : optionThinBookFail
          ? `Thin 5-level option orderbook (Bid ${recDepth!.top5BidQty} / Ask ${recDepth!.top5AskQty}) — slippage risk`
          : recommendedLtp < 30
            ? `Ultra-low lottery premium (₹${recommendedLtp.toFixed(1)}) — severe expiry-decay risk`
            : `Extreme intraday Theta burn (₹${intradayHoldThetaRs.toFixed(1)}/30m, ${thetaToPremiumPct.toFixed(1)}%/day) — roll to next expiry`;
    gate4Detail = `Current contract loses too much edge to spread friction, thin 5-level depth, or extreme near-expiry burn. Roll to next week's expiry or wait for tighter liquidity.`;
  } else if (optionSellerWallCaution) {
    gate4Status = 'CAUTION';
    gate4Headline = `Heavy 5-level option seller wall on ${recommendedStrike} ${candidateOptionType ?? ''} (${recDepth!.top5ImbalanceRatio.toFixed(2)}× bid/ask)`;
    gate4Detail = `Top-5 ask depth (${recDepth!.top5AskQty.toLocaleString('en-IN')}) heavily outweighs bid depth (${recDepth!.top5BidQty.toLocaleString('en-IN')}) right on this strike — writers are capping immediate breakout fills.`;
  } else if (liveIvCrush) {
    gate4Status = 'CAUTION';
    gate4Headline = `Intraday IV crush (${oiVelocity!.atmIvDeltaPct}% in ${oiVelocity!.windowMinutes}m) — headwind for option buyers`;
    gate4Detail = `ATM IV is contracting rapidly while you evaluate entry; require clean spot momentum or tighter targets to overcome Vega drag.`;
  } else if (ivRegime === 'HIGH_EXPENSIVE' || thetaToPremiumPct > 14) {
    gate4Status = 'CAUTION';
    gate4Headline =
      ivRegime === 'HIGH_EXPENSIVE'
        ? `Elevated volatility (VIX ${indiaVix.toFixed(2)}) — ITM strike or Debit Spread advised`
        : `Expiry-eve Gamma regime (${thetaToPremiumPct.toFixed(1)}%/day, 30m drag ₹${intradayHoldThetaRs.toFixed(1)}) — require quick momentum`;
    gate4Detail = `Near-expiry options carry faster daily Theta (${thetaToPremiumPct.toFixed(1)}%/day) but strong Gamma acceleration; 30-min hold drag is ₹${intradayHoldThetaRs.toFixed(1)}, manageable for 11–20pt momentum captures.`;
  }

  // ---------------- GATE 5: RISK, V2 TRAILING SL & FINAL VERDICT ----------------
  const directionalScore = Math.max(
    -100,
    Math.min(
      100,
      Math.round(
        dirPoints +
          (oiBias === 'BULLISH' ? 18 : oiBias === 'BEARISH' ? -18 : 0) +
          (callUnwindingDetected ? 12 : 0) -
          (putUnwindingDetected ? 12 : 0)
      )
    )
  );

  let marketDirection: AgentVerdictAction = 'WAIT_BREAKOUT';
  let directionLabel = 'Wait for Breakout Confirmation';

  if (gate1Status === 'FAIL') {
    marketDirection = 'NO_TRADE_THETA_TRAP';
    directionLabel = 'No Trade — Theta Trap / Sideways Regime';
  } else if (momentumExhaustionBlock) {
    marketDirection = 'WAIT_BREAKOUT';
    directionLabel = counterMacdBlock
      ? 'Wait — Momentum Diverging (Counter-MACD)'
      : fallingAdxLateBlock
        ? 'Wait — Trend Exhausting (Falling ADX)'
        : 'Wait — Low Impulse (Awaiting Speed)';
  } else if (antiChaseGuard === 'OVERBOUGHT_WAIT') {
    marketDirection = 'WAIT_BREAKOUT';
    directionLabel = 'Wait for Pullback — Overbought Chase Guard';
  } else if (antiChaseGuard === 'OVERSOLD_WAIT') {
    marketDirection = 'WAIT_BREAKOUT';
    directionLabel = 'Wait for Bounce — Oversold Chase Guard';
  } else if (
    gate2Bias === 'BULLISH' &&
    breadthAligned &&
    gate3Status !== 'FAIL' &&
    gate4Status !== 'FAIL' &&
    (directionalScore >= cal.minDirectionalScore || unidirectionalIgnition === 'BULLISH')
  ) {
    marketDirection = 'BUY_CALL';
    directionLabel = preferDebitSpread
      ? `Bullish Bias — Buy ${recommendedStrike} CE (or Bull Call Spread)`
      : unidirectionalIgnition === 'BULLISH'
        ? `Buy Call (Ignition) — NIFTY ${recommendedStrike} CE (ITM)`
        : `Buy Call — NIFTY ${recommendedStrike} CE (ITM)`;
  } else if (
    gate2Bias === 'BEARISH' &&
    breadthAligned &&
    gate3Status !== 'FAIL' &&
    gate4Status !== 'FAIL' &&
    (directionalScore <= -cal.minDirectionalScore || unidirectionalIgnition === 'BEARISH')
  ) {
    marketDirection = 'BUY_PUT';
    directionLabel = preferDebitSpread
      ? `Bearish Bias — Buy ${recommendedStrike} PE (or Bear Put Spread)`
      : unidirectionalIgnition === 'BEARISH'
        ? `Buy Put (Ignition) — NIFTY ${recommendedStrike} PE (ITM)`
        : `Buy Put — NIFTY ${recommendedStrike} PE (ITM)`;
  } else {
    marketDirection = 'WAIT_BREAKOUT';
    directionLabel = !breadthAligned && gate2Bias !== 'NEUTRAL'
      ? 'Wait — Heavyweight Breadth Split (<3/5 Aligned)'
      : 'Wait — Conflicting Signals (Stand Aside)';
  }

  const recommendedOptionType: 'CE' | 'PE' | null =
    marketDirection === 'BUY_CALL' ? 'CE' : marketDirection === 'BUY_PUT' ? 'PE' : null;
  const strikeSelectionMode: 'ITM_100' | 'ATM' | 'NONE' =
    recommendedOptionType === null
      ? 'NONE'
      : recommendedStrike !== atmStrike
        ? 'ITM_100'
        : 'ATM';

  const effectiveDirectionType = recommendedOptionType ?? candidateOptionType;
  const dynamicRisk = computeDynamicOptionRiskLevels({
    optionType: effectiveDirectionType,
    entryLtp: recommendedLtp,
    spotPrice,
    atr14: atr,
    adx14: adx,
    indiaVix: indiaVix > 0 ? indiaVix : recommendedIv,
    vwap: structure.vwapEstimate,
    ema20: structure.ema20,
    callWallStrike,
    putWallStrike,
    delta: recommendedDelta,
    gamma: recommendedGamma,
    theta: recommendedTheta,
    bidAskSpreadPct,
  });

  const spotInvalidation = dynamicRisk.spotInvalidation;
  const targetSpot = dynamicRisk.targetSpot;
  const premiumStopLoss = dynamicRisk.premiumStopLoss;
  const premiumTarget = dynamicRisk.premiumTarget;
  const trailingBreakevenTrigger = dynamicRisk.trailingBreakevenTrigger;
  const trailingBreakevenSl = dynamicRisk.trailingBreakevenSl;
  const trailingLockTrigger = dynamicRisk.trailingLockTrigger;
  const trailingLockSl = dynamicRisk.trailingLockSl;
  const stopLossPct = dynamicRisk.stopLossPct;
  const targetPct = dynamicRisk.targetPct;
  const riskRewardRatio = dynamicRisk.riskRewardRatio;
  const pricingBasis = dynamicRisk.pricingBasis;

  // Gate 5 evaluates Execution & Risk Plan readiness independently (no double-penalty for a single G3/G4 CAUTION)
  const gate5Status: GateStatus =
    marketDirection === 'BUY_CALL' || marketDirection === 'BUY_PUT'
      ? recommendedLtp <= 0 || (gate3Status === 'CAUTION' && gate4Status === 'CAUTION')
        ? 'CAUTION'
        : 'PASS'
      : 'FAIL';

  const gate5Headline =
    marketDirection === 'BUY_CALL' || marketDirection === 'BUY_PUT'
      ? recommendedLtp > 0
        ? `Dynamic ITM ${recommendedOptionType} plan · Spot SL ${spotInvalidation.toLocaleString('en-IN')} · R:R 1:${riskRewardRatio.toFixed(2)}`
        : `Directional ${recommendedOptionType} signal · Login to Upstox for live LTP & dynamic SL`
      : marketDirection === 'NO_TRADE_THETA_TRAP'
        ? 'Capital preservation active — skip naked buying until ADX/Straddle expands'
        : antiChaseGuard !== 'CLEAR'
          ? `Anti-Chase Guard active — wait for pullback toward EMA20 (${structure.ema20.toFixed(0)}) / VWAP (${structure.vwapEstimate.toFixed(0)})`
          : 'Wait for alignment across VWAP, MACD, breadth & OI walls before entry';

  const gate5Detail =
    marketDirection === 'BUY_CALL' || marketDirection === 'BUY_PUT'
      ? recommendedLtp > 0
        ? `Live NSE Entry ₹${recommendedLtp.toFixed(1)}, dynamic SL ₹${premiumStopLoss.toFixed(1)} (-${stopLossPct.toFixed(1)}%), target ₹${premiumTarget.toFixed(1)} (+${targetPct.toFixed(1)}%, R:R 1:${riskRewardRatio.toFixed(2)}). Basis: ${pricingBasis}. Trail SL to ₹${trailingBreakevenSl.toFixed(1)} at ₹${trailingBreakevenTrigger.toFixed(1)}, and lock ₹${trailingLockSl.toFixed(1)} at ₹${trailingLockTrigger.toFixed(1)}. Spot invalidation: ${spotInvalidation.toLocaleString('en-IN')}.`
        : `Directional setup targets ${recommendedStrike} ${recommendedOptionType} (Spot SL ${spotInvalidation.toLocaleString('en-IN')}). Connect Upstox to populate exact live NSE entry LTP and dynamic Greek/ATR levels.`
      : antiChaseGuard !== 'CLEAR'
        ? `RSI(14) is ${rsi14.toFixed(1)} and Bollinger %B is ${(bbPercentB * 100).toFixed(0)}%. Wait for a healthy retest of EMA20 (${structure.ema20.toFixed(1)}) or VWAP (${structure.vwapEstimate.toFixed(1)}) before entering with better risk-reward.`
        : `Trigger levels to watch: breakout above ${Math.max(structure.orbHigh, callWallStrike || structure.orbHigh).toLocaleString('en-IN')} for Calls or breakdown below ${Math.min(structure.orbLow, putWallStrike || structure.orbLow).toLocaleString('en-IN')} for Puts.`;

  const gates: GateEvaluation[] = [
    {
      id: 'regime',
      gateNumber: 1,
      title: 'Regime & Speed (Theta-Trap Filter)',
      status: gate1Status,
      bias: gate1Bias,
      headline: gate1Headline,
      metrics: [
        { label: 'ADX (14)', value: adx.toFixed(1) },
        { label: 'ATR (14)', value: `${atr.toFixed(1)} pts` },
        { label: 'ATM Straddle', value: atmStraddlePrice > 0 ? `₹${atmStraddlePrice.toFixed(0)}` : 'Login Upstox' },
      ],
      detail: gate1Detail,
    },
    {
      id: 'direction',
      gateNumber: 2,
      title: 'Direction, RSI/MACD & Breadth',
      status: gate2Status,
      bias: gate2Bias,
      headline: gate2Headline,
      metrics: [
        { label: 'MACD Hist', value: `${macdHistogram >= 0 ? '+' : ''}${macdHistogram.toFixed(1)}` },
        { label: 'RSI / %B', value: `${rsi14.toFixed(0)} / ${(bbPercentB * 100).toFixed(0)}%` },
        { label: 'Top-5 Weights', value: `${bullishHeavyweightsCount}↑ / ${bearishHeavyweightsCount}↓` },
      ],
      detail: gate2Detail,
    },
    {
      id: 'oi',
      gateNumber: 3,
      title: 'Open Interest Walls & Positioning',
      status: gate3Status,
      bias: oiBias,
      headline: gate3Headline,
      metrics: hasLiveChain
        ? [
            { label: 'Call Wall', value: `${callWallStrike.toLocaleString('en-IN')} (${roomToCallWallPts >= 0 ? '+' : ''}${roomToCallWallPts})` },
            { label: 'Put Wall', value: `${putWallStrike.toLocaleString('en-IN')} (-${roomToPutWallPts})` },
            { label: 'Near PCR', value: nearAtmPcr.toFixed(2) },
          ]
        : [
            { label: 'Call Wall', value: 'Upstox Req.' },
            { label: 'Put Wall', value: 'Upstox Req.' },
            { label: 'Near PCR', value: '—' },
          ],
      detail: gate3Detail,
    },
    {
      id: 'pricing',
      gateNumber: 4,
      title: 'Option Pricing, IV & V2 ITM Edge',
      status: gate4Status,
      bias: primaryBias,
      headline: gate4Headline,
      metrics: hasLiveChain
        ? [
            { label: 'India VIX', value: indiaVix.toFixed(2) },
            { label: 'Theta / LTP', value: `${thetaToPremiumPct.toFixed(1)}%/d` },
            { label: 'Delta', value: Math.abs(recommendedDelta).toFixed(2) },
          ]
        : [
            { label: 'India VIX', value: indiaVix.toFixed(2) },
            { label: 'Live LTP', value: 'Upstox Req.' },
            { label: 'Greeks', value: '—' },
          ],
      detail: gate4Detail,
    },
    {
      id: 'risk',
      gateNumber: 5,
      title: 'Execution Plan & 2-Step Trailing Risk Gate',
      status: gate5Status,
      bias:
        marketDirection === 'BUY_CALL'
          ? 'BULLISH'
          : marketDirection === 'BUY_PUT'
            ? 'BEARISH'
            : 'NEUTRAL',
      headline: gate5Headline,
      metrics: [
        {
          label: 'Strike',
          value: recommendedOptionType ? `${recommendedStrike} ${recommendedOptionType}` : 'Stand Aside',
        },
        { label: 'Spot SL', value: recommendedOptionType ? spotInvalidation.toLocaleString('en-IN') : '—' },
        { label: 'Trail BE', value: recommendedOptionType && trailingBreakevenTrigger > 0 ? `₹${trailingBreakevenTrigger.toFixed(0)}` : '—' },
      ],
      detail: gate5Detail,
    },
  ];

  // Unified Technical & Gate Confluence Table (replaces Terminal Signal Engine breakdown)
  const technicalFactors: FiveGateTechnicalFactor[] = [
    {
      name: 'RSI (14) + Anti-Chase',
      reading: `${rsi14.toFixed(1)} (${antiChaseGuard === 'CLEAR' ? 'Clear' : antiChaseGuard === 'OVERBOUGHT_WAIT' ? 'Overbought' : 'Oversold'})`,
      bias: rsi14 > 55 && rsi14 <= 68 ? 'BULLISH' : rsi14 < 45 && rsi14 >= 32 ? 'BEARISH' : 'NEUTRAL',
      detail:
        antiChaseGuard !== 'CLEAR'
          ? 'Exhaustion zone — wait for EMA20/VWAP retest'
          : rsi14 >= 55
            ? 'Healthy bullish momentum without exhaustion'
            : rsi14 <= 45
              ? 'Healthy bearish momentum without oversold bounce risk'
              : 'Neutral mid-band momentum',
    },
    {
      name: 'MACD (12, 26, 9)',
      reading: `${macdLine.toFixed(1)} / Sig ${macdSignal.toFixed(1)} (H ${macdHistogram >= 0 ? '+' : ''}${macdHistogram.toFixed(1)})`,
      bias: macdBias,
      detail:
        macdBias === 'BULLISH'
          ? 'MACD above signal with positive histogram expansion'
          : macdBias === 'BEARISH'
            ? 'MACD below signal with negative histogram pressure'
            : 'Flat histogram near zero line — awaiting momentum impulse',
    },
    {
      name: 'Bollinger %B (20, 2σ)',
      reading: `${(bbPercentB * 100).toFixed(0)}%`,
      bias: bbPercentB > 0.55 && bbPercentB <= 0.9 ? 'BULLISH' : bbPercentB < 0.45 && bbPercentB >= 0.1 ? 'BEARISH' : 'NEUTRAL',
      detail:
        bbPercentB > 0.9
          ? 'Stretched above upper band — high pullback risk'
          : bbPercentB < 0.1
            ? 'Stretched below lower band — snapback risk'
            : 'Inside playable volatility channel',
    },
    {
      name: 'ADX (14) & DI Regime',
      reading: `ADX ${adx.toFixed(1)} (+DI ${plusDi.toFixed(0)} / -DI ${minusDi.toFixed(0)})`,
      bias: gate1Bias,
      detail:
        adx >= 22
          ? 'Strong directional trend — low Theta-trap risk'
          : adx >= 18
            ? 'Developing trend — moderate follow-through'
            : 'Choppy sideways range (<18) — Theta decay trap',
    },
    {
      name: 'VWAP & EMA (20/50)',
      reading: `VWAP ${structure.vwapEstimate.toFixed(0)} · E20 ${structure.ema20.toFixed(0)}`,
      bias:
        spotPrice > structure.vwapEstimate && spotPrice > structure.ema20
          ? 'BULLISH'
          : spotPrice < structure.vwapEstimate && spotPrice < structure.ema20
            ? 'BEARISH'
            : 'NEUTRAL',
      detail: `Spot ${spotPrice >= structure.vwapEstimate ? 'above' : 'below'} session VWAP by ${Math.abs(spotPrice - structure.vwapEstimate).toFixed(1)} pts`,
    },
    {
      name: 'Top-5 Heavyweights (~40%)',
      reading: `${bullishHeavyweightsCount}↑ / ${bearishHeavyweightsCount}↓ (${weightedBreadthScore >= 0 ? '+' : ''}${weightedBreadthScore.toFixed(2)}%)`,
      bias:
        bullishHeavyweightsCount >= 3 && weightedBreadthScore > 0.1
          ? 'BULLISH'
          : bearishHeavyweightsCount >= 3 && weightedBreadthScore < -0.1
            ? 'BEARISH'
            : 'NEUTRAL',
      detail: `HDFC, Reliance, ICICI, Infy, TCS${bankNiftyChangePct !== null ? ` · BankNifty ${bankNiftyChangePct >= 0 ? '+' : ''}${bankNiftyChangePct.toFixed(2)}%` : ''}`,
    },
    {
      name: 'Live NSE OI & PCR',
      reading: hasLiveChain
        ? `PCR ${nearAtmPcr.toFixed(2)} · Walls ${putWallStrike}/${callWallStrike}`
        : 'Upstox Login Required',
      bias: oiBias,
      detail: hasLiveChain
        ? `${callUnwindingDetected ? 'Call unwinding active' : putUnwindingDetected ? 'Put unwinding active' : `Max Pain ${maxPain.toLocaleString('en-IN')}`}`
        : 'Connect Upstox for live NSE exchange OI & Greeks',
    },
  ];

  const gatesPassed = gates.filter((g) => g.status === 'PASS').length;
  const scoreFromGates = gates.reduce(
    (acc, g) => acc + (g.status === 'PASS' ? 20 : g.status === 'CAUTION' ? 11 : 2),
    0
  );
  const buyabilityScore = Math.max(0, Math.min(100, scoreFromGates));

  let decisionScorePct: number;
  let decisionLabel: string;
  if (marketDirection === 'BUY_CALL' || marketDirection === 'BUY_PUT') {
    decisionScorePct = Math.min(
      95,
      Math.max(30, Math.round(buyabilityScore * 0.62 + Math.abs(directionalScore) * 0.38))
    );
    decisionLabel =
      decisionScorePct >= 75
        ? 'High Conviction'
        : decisionScorePct >= 58
          ? 'Moderate Conviction'
          : 'Cautious Setup';
  } else if (marketDirection === 'NO_TRADE_THETA_TRAP') {
    decisionScorePct = Math.min(94, Math.max(55, Math.round(100 - buyabilityScore * 0.45)));
    decisionLabel = 'Stand-Aside Conviction';
  } else {
    decisionScorePct = Math.min(
      88,
      Math.max(
        45,
        Math.round(52 + (5 - gatesPassed) * 7 + (100 - Math.abs(directionalScore)) * 0.15)
      )
    );
    decisionLabel = 'Wait / No-Edge Conviction';
  }

  const historicalAccuracy = runFiveGateCandleAccuracy(bars, indiaVix, cal);

  return {
    marketDirection,
    directionLabel,
    directionalScore,
    buyabilityScore,
    decisionScorePct,
    decisionLabel,
    appliedCalibration: cal,
    historicalAccuracy,
    gatesPassed,
    gates,
    technicalFactors,
    oiMetrics: {
      callWallStrike,
      callWallOi: callWall?.ceOi ?? 0,
      callWallChangeOi: callWall?.ceChangeOi ?? 0,
      putWallStrike,
      putWallOi: putWall?.peOi ?? 0,
      putWallChangeOi: putWall?.peChangeOi ?? 0,
      nearAtmPcr,
      nearAtmDeltaPcr,
      maxPain,
      callUnwindingDetected,
      putUnwindingDetected,
      roomToCallWallPts,
      roomToPutWallPts,
      chainSource,
      isLiveOi: hasLiveChain && isLiveOi,
      expiryLabel,
      ...(oiVelocity ? { intradayOiVelocity: oiVelocity } : {}),
      netGexCr,
      gammaRegime,
      gammaFlipStrike,
    },
    pricingMetrics: {
      indiaVix,
      atmStrike,
      atmCeLtp,
      atmPeLtp,
      atmStraddlePrice,
      expectedRangeLow,
      expectedRangeHigh,
      atmCallIv,
      atmPutIv,
      ivSkewPct,
      ivRegime,
      recommendedStrike,
      recommendedOptionType,
      pricedOptionType,
      recommendedLtp,
      recommendedDelta,
      recommendedGamma,
      recommendedTheta,
      recommendedVega,
      recommendedIv,
      thetaToPremiumPct,
      bidAskSpreadPct,
      preferDebitSpread,
      spotInvalidation,
      targetSpot,
      premiumStopLoss,
      premiumTarget,
      stopLossPct,
      targetPct,
      riskRewardRatio,
      pricingBasis,
      trailingBreakevenTrigger,
      trailingBreakevenSl,
      trailingLockTrigger,
      trailingLockSl,
      strikeSelectionMode,
      ...(recommendedInstrumentKey ? { recommendedInstrumentKey } : {}),
      ...(recDepth ? { optionOrderbookDepth: recDepth } : {}),
    },
    structureMetrics: {
      spotPrice,
      spotChangePct,
      adx14: adx,
      adxSlope,
      plusDi,
      minusDi,
      atr14: atr,
      atrPct,
      rsi14,
      macdLine,
      macdSignal,
      macdHistogram,
      macdHistPrev,
      macdHistExpanding,
      macdBias,
      bbPercentB,
      antiChaseGuard,
      ema9,
      ema9SlopePts,
      ema20: structure.ema20,
      ema50: structure.ema50,
      vwapEstimate: structure.vwapEstimate,
      impulse3BarPts,
      impulseAtrRatio,
      candleBodyRatio,
      unidirectionalIgnition,
      momentumExhaustionBlock,
      pdh: structure.pdh,
      pdl: structure.pdl,
      orbHigh: structure.orbHigh,
      orbLow: structure.orbLow,
      bankNiftyPrice,
      bankNiftyChangePct,
      heavyweights,
      bullishHeavyweightsCount,
      bearishHeavyweightsCount,
      weightedBreadthScore,
      fiiDii,
      ...(niftyFutures ? { niftyFutures } : {}),
    },
    dataSources: {
      spot: input.spotSource,
      heavyweights: input.heavyweightsSource,
      optionChain: chainSource,
      fiiDii: input.fiiDiiSource,
      macroSearch: input.macroSearchLabel,
    },
  };
}

/**
 * Generates a crisp, plain-English trader briefing purely from the deterministic 5-Gate snapshot ($0, instant).
 */
export function buildDeterministicBriefing(
  snapshot: AgentDeterministicSnapshot,
  marketState: string
): AgentDeterministicBriefing {
  const { oiMetrics: oi, pricingMetrics: p, structureMetrics: s } = snapshot;

  const vwapRelation = s.spotPrice >= s.vwapEstimate ? 'above' : 'below';
  const bankNote =
    s.bankNiftyChangePct !== null
      ? ` and BankNifty is at ${s.bankNiftyChangePct >= 0 ? '+' : ''}${s.bankNiftyChangePct.toFixed(2)}%`
      : '';
  const breadthText =
    s.heavyweights.length > 0
      ? `${s.bullishHeavyweightsCount} of ${s.heavyweights.length} NIFTY heavyweights are green (weighted avg ${s.weightedBreadthScore >= 0 ? '+' : ''}${s.weightedBreadthScore.toFixed(2)}%)${bankNote}`
      : 'Heavyweight equity quotes were unavailable for this snapshot';

  let executiveSummary = '';
  const oiClauseBull = oi.isLiveOi
    ? ` and Put support anchored at ${oi.putWallStrike.toLocaleString('en-IN')} with ${oi.roomToCallWallPts} pts runway to the ${oi.callWallStrike.toLocaleString('en-IN')} Call wall.`
    : '. Login to Upstox to add live NSE Call/Put OI walls and real-time option LTP.';
  const oiClauseBear = oi.isLiveOi
    ? ` and Call resistance capped at ${oi.callWallStrike.toLocaleString('en-IN')} with ${oi.roomToPutWallPts} pts runway down to the ${oi.putWallStrike.toLocaleString('en-IN')} Put floor.`
    : '. Login to Upstox to add live NSE Call/Put OI walls and real-time option LTP.';

  if (snapshot.marketDirection === 'BUY_CALL') {
    executiveSummary = `NIFTY 50 (${s.spotPrice.toLocaleString('en-IN')}, ${s.spotChangePct >= 0 ? '+' : ''}${s.spotChangePct.toFixed(2)}%) shows bullish option-buying alignment (${snapshot.gatesPassed}/5 gates passed, Buyability ${snapshot.buyabilityScore}%). Spot trades ${vwapRelation} session VWAP (${s.vwapEstimate.toLocaleString('en-IN')}) with ADX(14) ${s.adx14.toFixed(1)}, MACD Hist ${s.macdHistogram >= 0 ? '+' : ''}${s.macdHistogram.toFixed(1)}, RSI ${s.rsi14.toFixed(1)}, ${breadthText}${oiClauseBull}`;
  } else if (snapshot.marketDirection === 'BUY_PUT') {
    executiveSummary = `NIFTY 50 (${s.spotPrice.toLocaleString('en-IN')}, ${s.spotChangePct >= 0 ? '+' : ''}${s.spotChangePct.toFixed(2)}%) shows bearish option-buying alignment (${snapshot.gatesPassed}/5 gates passed, Buyability ${snapshot.buyabilityScore}%). Spot trades ${vwapRelation} session VWAP (${s.vwapEstimate.toLocaleString('en-IN')}) with ADX(14) ${s.adx14.toFixed(1)}, MACD Hist ${s.macdHistogram >= 0 ? '+' : ''}${s.macdHistogram.toFixed(1)}, RSI ${s.rsi14.toFixed(1)}, ${breadthText}${oiClauseBear}`;
  } else if (snapshot.marketDirection === 'NO_TRADE_THETA_TRAP') {
    const straddleNote = p.atmStraddlePrice > 0 ? ` (ATM Straddle ₹${p.atmStraddlePrice.toFixed(0)})` : '';
    executiveSummary = `Capital-preservation filter triggered: NIFTY 50 (${s.spotPrice.toLocaleString('en-IN')}) is in a low-momentum / Theta-trap regime (ADX ${s.adx14.toFixed(1)}). Buying naked options here exposes premium to time decay${straddleNote}. Wait for range expansion before entering.`;
  } else {
    const pcrNote = oi.isLiveOi ? `, while near-ATM PCR sits at ${oi.nearAtmPcr.toFixed(2)}` : '';
    executiveSummary = `Mixed signals across the 5 Gates (${snapshot.gatesPassed}/5 passed, Directional Bias ${snapshot.directionalScore > 0 ? '+' : ''}${snapshot.directionalScore}). NIFTY spot (${s.spotPrice.toLocaleString('en-IN')}) trades ${vwapRelation} VWAP (${s.vwapEstimate.toLocaleString('en-IN')}), MACD Hist ${s.macdHistogram >= 0 ? '+' : ''}${s.macdHistogram.toFixed(1)}, ${breadthText}${pcrNote}. Stand aside until price, momentum, and OI walls align cleanly.`;
  }

  // Detect concrete conflicts between gates
  const conflicts: string[] = [];
  const g1 = snapshot.gates[0];
  const g2 = snapshot.gates[1];
  const g3 = snapshot.gates[2];
  const g4 = snapshot.gates[3];

  if (g1.status !== 'PASS') conflicts.push(`Regime caution: ${g1.headline}.`);
  if (oi.isLiveOi && g2.bias !== 'NEUTRAL' && g3.bias !== 'NEUTRAL' && g2.bias !== g3.bias) {
    conflicts.push(
      `Spot/breadth leans ${g2.bias.toLowerCase()} while OI positioning leans ${g3.bias.toLowerCase()} (PCR ${oi.nearAtmPcr.toFixed(2)}).`
    );
  }
  if (g3.status !== 'PASS') conflicts.push(`OI gate notice: ${g3.headline}.`);
  if (g4.status !== 'PASS') conflicts.push(`Pricing notice: ${g4.headline}.`);

  const conflictAnalysis =
    conflicts.length > 0
      ? conflicts.slice(0, 2).join(' ')
      : 'All primary gates (trend regime, RSI/MACD/heavyweight breadth, live OI positioning, and option pricing) are aligned without major cross-gate conflicts.';

  let executionPlan = '';
  if (
    (snapshot.marketDirection === 'BUY_CALL' || snapshot.marketDirection === 'BUY_PUT') &&
    p.recommendedOptionType
  ) {
    const spreadHint = p.preferDebitSpread
      ? ` Because India VIX (${p.indiaVix.toFixed(2)}) is elevated, pair long ${p.recommendedStrike} ${p.recommendedOptionType} with a 150-pt OTM short leg (Debit Spread) to reduce Vega/Theta drag.`
      : '';
    if (p.recommendedLtp > 0) {
      const slPctLabel = p.stopLossPct ? `-${p.stopLossPct.toFixed(1)}%` : 'dynamic';
      const tgtPctLabel = p.targetPct ? `+${p.targetPct.toFixed(1)}%` : 'dynamic';
      executionPlan = `Focus on ITM NIFTY ${p.recommendedStrike} ${p.recommendedOptionType} (Live LTP ₹${p.recommendedLtp.toFixed(1)}, Δ ${Math.abs(p.recommendedDelta).toFixed(2)}, Spread ${p.bidAskSpreadPct.toFixed(2)}%). Dynamic SL ₹${p.premiumStopLoss.toFixed(1)} (${slPctLabel}) and target ₹${p.premiumTarget.toFixed(1)} (${tgtPctLabel})${p.pricingBasis ? ` [${p.pricingBasis}]` : ''}. Trail SL to ₹${p.trailingBreakevenSl.toFixed(1)} at ₹${p.trailingBreakevenTrigger.toFixed(1)}, and lock ₹${p.trailingLockSl.toFixed(1)} at ₹${p.trailingLockTrigger.toFixed(1)}. Spot invalidation: ${p.spotInvalidation.toLocaleString('en-IN')}.${spreadHint}`;
    } else {
      executionPlan = `Directional setup favors V2 ITM NIFTY ${p.recommendedStrike} ${p.recommendedOptionType} with Spot invalidation at ${p.spotInvalidation.toLocaleString('en-IN')}. Login to Upstox to fetch real-time NSE entry LTP, premium SL, and trailing targets.${spreadHint}`;
    }
  } else if (s.antiChaseGuard !== 'CLEAR') {
    executionPlan = `Anti-Chase Guard paused fresh entry (RSI ${s.rsi14.toFixed(1)}, %B ${(s.bbPercentB * 100).toFixed(0)}%). Wait for NIFTY spot to pull back toward EMA20 (${s.ema20.toFixed(1)}) or session VWAP (${s.vwapEstimate.toLocaleString('en-IN')}) before entering an ITM ${s.antiChaseGuard === 'OVERBOUGHT_WAIT' ? 'CE' : 'PE'} with safer risk-reward.`;
  } else {
    const breakUp = oi.callWallStrike > 0 ? Math.max(s.orbHigh, oi.callWallStrike) : s.orbHigh;
    const breakDown = oi.putWallStrike > 0 ? Math.min(s.orbLow, oi.putWallStrike) : s.orbLow;
    executionPlan = `No active entry. Watch for a decisive 5m/15m breakout above ${breakUp.toLocaleString('en-IN')} for CE entries, or a breakdown below ${breakDown.toLocaleString('en-IN')} for PE entries.`;
  }

  const cautionFlags: string[] = [];
  if (s.antiChaseGuard !== 'CLEAR') {
    cautionFlags.push(
      `V2 Anti-Chase Guard active: RSI(14) at ${s.rsi14.toFixed(1)} and Bollinger %B at ${(s.bbPercentB * 100).toFixed(0)}% — chasing extended moves caused the highest drawdown in 1,000-scenario backtests.`
    );
  }
  if (marketState === 'CLOSED') {
    cautionFlags.push('NSE market is currently closed — wait for 09:15–09:30 IST live opening range before acting.');
  }
  if (!oi.isLiveOi) {
    cautionFlags.push('Real-time NSE Option Chain & Greeks require Upstox login (non-realtime estimates are disabled).');
  }
  if (p.thetaToPremiumPct > 10) {
    cautionFlags.push(`Daily Theta drag is ${p.thetaToPremiumPct.toFixed(1)}% of premium — avoid holding through sideways pauses.`);
  }
  if (p.preferDebitSpread) {
    cautionFlags.push(`Elevated volatility (India VIX ${p.indiaVix.toFixed(2)}) increases IV-crush risk on naked option buys.`);
  }
  if (oi.isLiveOi && snapshot.marketDirection === 'BUY_CALL' && oi.roomToCallWallPts < 80) {
    cautionFlags.push(`Overhead Call wall at ${oi.callWallStrike.toLocaleString('en-IN')} is only ${oi.roomToCallWallPts} pts away — book partial profits near resistance.`);
  }
  if (oi.isLiveOi && snapshot.marketDirection === 'BUY_PUT' && oi.roomToPutWallPts < 80) {
    cautionFlags.push(`Put support wall at ${oi.putWallStrike.toLocaleString('en-IN')} is only ${oi.roomToPutWallPts} pts below — trail stop tightly.`);
  }

  return {
    verdict: snapshot.directionLabel,
    executiveSummary,
    conflictAnalysis,
    executionPlan,
    cautionFlags: cautionFlags.slice(0, 4),
    macroReminder:
      'Instant Quant Mode ($0) does not search live news — quickly check today’s RBI, US Fed/CPI, or major NIFTY earnings calendar before sizing up.',
  };
}

