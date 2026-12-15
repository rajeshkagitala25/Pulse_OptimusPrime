export interface OHLCBar {
  timestamp: number;
  timeLabel: string;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export interface IndicatorPoint extends OHLCBar {
  rsi: number | null;
  macd: number | null;
  macdSignal: number | null;
  macdHistogram: number | null;
  bbUpper: number | null;
  bbMiddle: number | null;
  bbLower: number | null;
  bbPercentB: number | null;
  bbBandwidth: number | null;
  ema20: number | null;
  ema50: number | null;
}

export interface StrategyConfig {
  rsiPeriod: number;
  rsiOversold: number;
  rsiOverbought: number;
  macdFast: number;
  macdSlow: number;
  macdSignal: number;
  bbPeriod: number;
  bbStdDev: number;
}

export interface RiskConfig {
  capitalInr: number;
  riskPerTradePct: number;
  dailyMaxLossPct: number;
  stopLossPct: number;
  targetMultiplier: number;
  trailingSlEnabled: boolean;
  expiryType: 'WEEKLY' | 'MONTHLY';
}

export interface OptionGreeks {
  premium: number;
  delta: number;
  gamma: number;
  theta: number;
  vega: number;
  iv: number;
}

export interface OptionChainRow {
  strike: number;
  isAtm: boolean;
  ce: OptionGreeks & { oi: number; oiChangePct: number; volume: number };
  pe: OptionGreeks & { oi: number; oiChangePct: number; volume: number };
}

export type SignalAction = 'BUY_CALL' | 'BUY_PUT' | 'NEUTRAL';

export interface IndicatorFactor {
  name: string;
  reading: string;
  bias: 'BULLISH' | 'BEARISH' | 'NEUTRAL';
  weight: number;
  rationale: string;
}

export interface SignalDecision {
  action: SignalAction;
  optionType: 'CE' | 'PE' | null;
  convictionScore: number; // 0 to 100
  spotPrice: number;
  suggestedStrike: number;
  expiryLabel: string;
  entryPremium: number;
  stopLossPremium: number;
  target1Premium: number;
  target2Premium: number;
  riskRewardRatio: number;
  lotSize: number;
  recommendedLots: number;
  capitalRequired: number;
  maxRiskInr: number;
  greeks: OptionGreeks;
  factors: IndicatorFactor[];
  summary: string;
  generatedAt: string;
}

export interface BacktestTrade {
  id: string;
  entryTime: string;
  exitTime: string;
  side: 'CE' | 'PE';
  strike: number;
  spotEntry: number;
  spotExit: number;
  optionEntry: number;
  optionExit: number;
  lots: number;
  grossPnl: number;
  charges: number;
  netPnl: number;
  returnPct: number;
  exitReason: 'TARGET' | 'STOP_LOSS' | 'SIGNAL_FLIP' | 'EOD_CLOSE';
}

export interface BacktestResult {
  totalTrades: number;
  winningTrades: number;
  losingTrades: number;
  winRatePct: number;
  profitFactor: number;
  netPnlInr: number;
  totalReturnPct: number;
  maxDrawdownPct: number;
  sharpeRatio: number;
  avgWinInr: number;
  avgLossInr: number;
  expectancyInr: number;
  equityCurve: { time: string; equity: number; drawdownPct: number }[];
  trades: BacktestTrade[];
}

export interface PortfolioPosition {
  id: string;
  symbol: string;
  optionType: 'CE' | 'PE';
  strike: number;
  expiry: string;
  lots: number;
  lotSize: number;
  entryPremium: number;
  entrySpot: number;
  stopLoss: number;
  target: number;
  openedAt: string;
  status: 'OPEN' | 'CLOSED';
  exitPremium?: number;
  closedAt?: string;
  strategyNote: string;
}

export interface AlertRule {
  id: string;
  label: string;
  metric:
    | 'SPOT_ABOVE'
    | 'SPOT_BELOW'
    | 'VIX_ABOVE'
    | 'PCR_ABOVE'
    | 'PCR_BELOW'
    | 'RSI_ABOVE'
    | 'RSI_BELOW'
    | 'MACD_BULL_CROSS'
    | 'MACD_BEAR_CROSS';
  threshold: number;
  active: boolean;
  pushEnabled: boolean;
  lastTriggeredAt?: string;
}

export interface AlertNotification {
  id: string;
  title: string;
  body: string;
  severity: 'bullish' | 'bearish' | 'neutral';
  timestamp: string;
  read: boolean;
  source?: 'RULE' | 'AI_5GATE';
}

export interface AiAlertLogItem {
  id: string;
  timestamp: string;
  analysisMode: 'QUANT_FREE';
  interval: string;
  expiryLabel: string;
  marketDirection: 'BUY_CALL' | 'BUY_PUT' | 'WAIT_BREAKOUT' | 'NO_TRADE_THETA_TRAP';
  verdict: string;
  spotPrice: number;
  recommendedStrike: number;
  recommendedOptionType: 'CE' | 'PE' | null;
  recommendedLtp: number;
  premiumStopLoss: number;
  premiumTarget: number;
  trailingBreakevenTrigger: number;
  trailingBreakevenSl: number;
  trailingLockTrigger: number;
  trailingLockSl: number;
  spotInvalidation: number;
  decisionScorePct: number;
  gatesPassed: number;
  isLiveOi: boolean;
  summary: string;
}

export type WidgetId =
  | 'signal'
  | 'chart'
  | 'risk'
  | 'chain'
  | 'regime'
  | 'backtest_snapshot';

export const NIFTY_LOT_SIZE = 65;

export const DEFAULT_STRATEGY_CONFIG: StrategyConfig = {
  rsiPeriod: 14,
  rsiOversold: 35,
  rsiOverbought: 65,
  macdFast: 12,
  macdSlow: 26,
  macdSignal: 9,
  bbPeriod: 20,
  bbStdDev: 2,
};

export const DEFAULT_RISK_CONFIG: RiskConfig = {
  capitalInr: 500000,
  riskPerTradePct: 1.5,
  dailyMaxLossPct: 4.0,
  stopLossPct: 22,
  targetMultiplier: 2.2,
  trailingSlEnabled: true,
  expiryType: 'WEEKLY',
};

// Standard normal CDF & PDF for Black-Scholes
function normPdf(x: number): number {
  return Math.exp(-0.5 * x * x) / Math.sqrt(2 * Math.PI);
}

function normCdf(x: number): number {
  const a1 = 0.254829592;
  const a2 = -0.284496736;
  const a3 = 1.421413741;
  const a4 = -1.453152027;
  const a5 = 1.061405429;
  const p = 0.3275911;
  const sign = x < 0 ? -1 : 1;
  const absX = Math.abs(x) / Math.sqrt(2);
  const t = 1.0 / (1.0 + p * absX);
  const y = 1.0 - (((((a5 * t + a4) * t + a3) * t + a2) * t + a1) * t) * Math.exp(-absX * absX);
  return 0.5 * (1.0 + sign * y);
}

export function calculateBlackScholes(
  spot: number,
  strike: number,
  daysToExpiry: number,
  ivPct: number,
  type: 'CE' | 'PE',
  riskFreeRate = 0.068
): OptionGreeks {
  const T = Math.max(daysToExpiry, 0.25) / 365;
  const sigma = Math.max(ivPct / 100, 0.05);
  const sqrtT = Math.sqrt(T);
  const d1 = (Math.log(spot / strike) + (riskFreeRate + 0.5 * sigma * sigma) * T) / (sigma * sqrtT);
  const d2 = d1 - sigma * sqrtT;

  const pdfD1 = normPdf(d1);
  const cdfD1 = normCdf(d1);
  const cdfD2 = normCdf(d2);
  const discount = Math.exp(-riskFreeRate * T);

  let premium: number;
  let delta: number;
  let thetaAnnual: number;

  if (type === 'CE') {
    premium = spot * cdfD1 - strike * discount * cdfD2;
    delta = cdfD1;
    thetaAnnual = -(spot * pdfD1 * sigma) / (2 * sqrtT) - riskFreeRate * strike * discount * cdfD2;
  } else {
    premium = strike * discount * normCdf(-d2) - spot * normCdf(-d1);
    delta = cdfD1 - 1;
    thetaAnnual = -(spot * pdfD1 * sigma) / (2 * sqrtT) + riskFreeRate * strike * discount * normCdf(-d2);
  }

  const gamma = pdfD1 / (spot * sigma * sqrtT);
  const vega = (spot * pdfD1 * sqrtT) / 100; // per 1% IV move

  return {
    premium: Math.max(1.05, Number(premium.toFixed(2))),
    delta: Number(delta.toFixed(3)),
    gamma: Number(gamma.toFixed(5)),
    theta: Number((thetaAnnual / 365).toFixed(2)),
    vega: Number(vega.toFixed(2)),
    iv: Number(ivPct.toFixed(2)),
  };
}

export function getNextExpiryInfo(expiryType: 'WEEKLY' | 'MONTHLY'): { label: string; daysToExpiry: number } {
  const now = new Date();
  const target = new Date(now);
  if (expiryType === 'WEEKLY') {
    // NSE NIFTY weekly expiry: Tuesday (2) per post-Sep 2025 SEBI/NSE schedule
    const day = now.getDay();
    let diff = (2 - day + 7) % 7;
    if (diff === 0 && now.getHours() >= 15) diff = 7;
    target.setDate(now.getDate() + diff);
  } else {
    // Last Tuesday (2) of current or next month (NSE monthly F&O expiry)
    const year = now.getFullYear();
    const month = now.getMonth();
    const lastDay = new Date(year, month + 1, 0);
    while (lastDay.getDay() !== 2) {
      lastDay.setDate(lastDay.getDate() - 1);
    }
    if (lastDay <= now) {
      const nextLast = new Date(year, month + 2, 0);
      while (nextLast.getDay() !== 2) {
        nextLast.setDate(nextLast.getDate() - 1);
      }
      target.setTime(nextLast.getTime());
    } else {
      target.setTime(lastDay.getTime());
    }
  }
  const days = Math.max(1, Math.ceil((target.getTime() - now.getTime()) / (1000 * 60 * 60 * 24)));
  const label = target.toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' });
  return { label, daysToExpiry: days };
}

export function buildOptionChain(
  spot: number,
  indiaVix: number,
  expiryType: 'WEEKLY' | 'MONTHLY'
): { rows: OptionChainRow[]; pcr: number; maxPain: number; atmStrike: number; expiryLabel: string } {
  const atmStrike = Math.round(spot / 50) * 50;
  const { label: expiryLabel, daysToExpiry } = getNextExpiryInfo(expiryType);
  const rows: OptionChainRow[] = [];

  let totalPutOi = 0;
  let totalCallOi = 0;

  for (let offset = -5; offset <= 5; offset++) {
    const strike = atmStrike + offset * 50;
    const moneyness = (strike - spot) / spot;
    // Volatility smile skew: OTM puts carry slightly higher IV than equidistant OTM calls
    const ceIv = Math.max(8.5, indiaVix * (1 + Math.abs(moneyness) * 1.4 - (moneyness > 0 ? 0.03 : 0)));
    const peIv = Math.max(9.0, indiaVix * (1 + Math.abs(moneyness) * 1.85 + (moneyness < 0 ? 0.05 : 0)));

    const ceGreeks = calculateBlackScholes(spot, strike, daysToExpiry, ceIv, 'CE');
    const peGreeks = calculateBlackScholes(spot, strike, daysToExpiry, peIv, 'PE');

    // Deterministic OI distribution peaked near round 100/500 strikes and ATM
    const isRound100 = strike % 100 === 0 ? 1.55 : 0.85;
    const isRound500 = strike % 500 === 0 ? 1.35 : 1.0;
    const distDecay = Math.exp(-Math.pow(offset / 3.4, 2));
    const ceOi = Math.round((4200000 + (offset > 0 ? 2100000 : 400000)) * distDecay * isRound100 * isRound500);
    const peOi = Math.round((4400000 + (offset < 0 ? 2300000 : 350000)) * distDecay * isRound100 * isRound500);

    totalCallOi += ceOi;
    totalPutOi += peOi;

    const ceOiChg = Number((((offset >= 0 ? 4.2 : -2.1) + Math.sin(strike * 0.03) * 3.1)).toFixed(1));
    const peOiChg = Number((((offset <= 0 ? 5.1 : -1.8) + Math.cos(strike * 0.03) * 2.8)).toFixed(1));

    rows.push({
      strike,
      isAtm: strike === atmStrike,
      ce: {
        ...ceGreeks,
        oi: ceOi,
        oiChangePct: ceOiChg,
        volume: Math.round(ceOi * 2.3),
      },
      pe: {
        ...peGreeks,
        oi: peOi,
        oiChangePct: peOiChg,
        volume: Math.round(peOi * 2.15),
      },
    });
  }

  // Compute Max Pain strike
  let minPainValue = Number.POSITIVE_INFINITY;
  let maxPain = atmStrike;
  for (const candidate of rows) {
    let pain = 0;
    for (const r of rows) {
      if (candidate.strike > r.strike) {
        pain += (candidate.strike - r.strike) * r.ce.oi;
      } else if (candidate.strike < r.strike) {
        pain += (r.strike - candidate.strike) * r.pe.oi;
      }
    }
    if (pain < minPainValue) {
      minPainValue = pain;
      maxPain = candidate.strike;
    }
  }

  return {
    rows,
    pcr: Number((totalPutOi / Math.max(totalCallOi, 1)).toFixed(2)),
    maxPain,
    atmStrike,
    expiryLabel,
  };
}

function computeEMA(values: number[], period: number): (number | null)[] {
  const result: (number | null)[] = new Array(values.length).fill(null);
  if (values.length < period) return result;
  let sum = 0;
  for (let i = 0; i < period; i++) sum += values[i];
  let ema = sum / period;
  result[period - 1] = ema;
  const k = 2 / (period + 1);
  for (let i = period; i < values.length; i++) {
    ema = values[i] * k + ema * (1 - k);
    result[i] = ema;
  }
  return result;
}

export function computeIndicators(
  bars: OHLCBar[],
  config: StrategyConfig = DEFAULT_STRATEGY_CONFIG
): IndicatorPoint[] {
  const closes = bars.map((b) => b.close);
  const n = closes.length;

  // Wilder's RSI
  const rsiArr: (number | null)[] = new Array(n).fill(null);
  if (n > config.rsiPeriod) {
    let avgGain = 0;
    let avgLoss = 0;
    for (let i = 1; i <= config.rsiPeriod; i++) {
      const diff = closes[i] - closes[i - 1];
      if (diff >= 0) avgGain += diff;
      else avgLoss -= diff;
    }
    avgGain /= config.rsiPeriod;
    avgLoss /= config.rsiPeriod;
    rsiArr[config.rsiPeriod] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);

    for (let i = config.rsiPeriod + 1; i < n; i++) {
      const diff = closes[i] - closes[i - 1];
      const gain = diff > 0 ? diff : 0;
      const loss = diff < 0 ? -diff : 0;
      avgGain = (avgGain * (config.rsiPeriod - 1) + gain) / config.rsiPeriod;
      avgLoss = (avgLoss * (config.rsiPeriod - 1) + loss) / config.rsiPeriod;
      rsiArr[i] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);
    }
  }

  // MACD
  const fastEma = computeEMA(closes, config.macdFast);
  const slowEma = computeEMA(closes, config.macdSlow);
  const macdLine: (number | null)[] = new Array(n).fill(null);
  const validMacdValues: number[] = [];
  const validMacdIndices: number[] = [];

  for (let i = 0; i < n; i++) {
    if (fastEma[i] !== null && slowEma[i] !== null) {
      const val = (fastEma[i] as number) - (slowEma[i] as number);
      macdLine[i] = val;
      validMacdValues.push(val);
      validMacdIndices.push(i);
    }
  }

  const signalOnValid = computeEMA(validMacdValues, config.macdSignal);
  const macdSignal: (number | null)[] = new Array(n).fill(null);
  const macdHistogram: (number | null)[] = new Array(n).fill(null);

  for (let j = 0; j < validMacdIndices.length; j++) {
    const idx = validMacdIndices[j];
    const sig = signalOnValid[j];
    if (sig !== null && macdLine[idx] !== null) {
      macdSignal[idx] = sig;
      macdHistogram[idx] = (macdLine[idx] as number) - sig;
    }
  }

  // Bollinger Bands
  const bbUpper: (number | null)[] = new Array(n).fill(null);
  const bbMiddle: (number | null)[] = new Array(n).fill(null);
  const bbLower: (number | null)[] = new Array(n).fill(null);
  const bbPercentB: (number | null)[] = new Array(n).fill(null);
  const bbBandwidth: (number | null)[] = new Array(n).fill(null);

  for (let i = config.bbPeriod - 1; i < n; i++) {
    let sum = 0;
    for (let k = i - config.bbPeriod + 1; k <= i; k++) sum += closes[k];
    const sma = sum / config.bbPeriod;
    let sqSum = 0;
    for (let k = i - config.bbPeriod + 1; k <= i; k++) sqSum += Math.pow(closes[k] - sma, 2);
    const std = Math.sqrt(sqSum / config.bbPeriod);
    const upper = sma + config.bbStdDev * std;
    const lower = sma - config.bbStdDev * std;
    bbMiddle[i] = sma;
    bbUpper[i] = upper;
    bbLower[i] = lower;
    const width = upper - lower;
    bbPercentB[i] = width > 0 ? (closes[i] - lower) / width : 0.5;
    bbBandwidth[i] = sma > 0 ? (width / sma) * 100 : 0;
  }

  const ema20 = computeEMA(closes, 20);
  const ema50 = computeEMA(closes, 50);

  return bars.map((bar, i) => ({
    ...bar,
    rsi: rsiArr[i] !== null ? Number((rsiArr[i] as number).toFixed(2)) : null,
    macd: macdLine[i] !== null ? Number((macdLine[i] as number).toFixed(2)) : null,
    macdSignal: macdSignal[i] !== null ? Number((macdSignal[i] as number).toFixed(2)) : null,
    macdHistogram: macdHistogram[i] !== null ? Number((macdHistogram[i] as number).toFixed(2)) : null,
    bbUpper: bbUpper[i] !== null ? Number((bbUpper[i] as number).toFixed(2)) : null,
    bbMiddle: bbMiddle[i] !== null ? Number((bbMiddle[i] as number).toFixed(2)) : null,
    bbLower: bbLower[i] !== null ? Number((bbLower[i] as number).toFixed(2)) : null,
    bbPercentB: bbPercentB[i] !== null ? Number((bbPercentB[i] as number).toFixed(3)) : null,
    bbBandwidth: bbBandwidth[i] !== null ? Number((bbBandwidth[i] as number).toFixed(2)) : null,
    ema20: ema20[i] !== null ? Number((ema20[i] as number).toFixed(2)) : null,
    ema50: ema50[i] !== null ? Number((ema50[i] as number).toFixed(2)) : null,
  }));
}

export function evaluateOptionSignal(
  series: IndicatorPoint[],
  indiaVix: number,
  strategy: StrategyConfig,
  risk: RiskConfig
): SignalDecision {
  const latest = series[series.length - 1];
  const prev = series[Math.max(0, series.length - 2)];
  const spotPrice = latest ? latest.close : 24500;
  const atmStrike = Math.round(spotPrice / 50) * 50;
  const { label: expiryLabel, daysToExpiry } = getNextExpiryInfo(risk.expiryType);

  let score = 0; // -100 (strong put) to +100 (strong call)
  const factors: IndicatorFactor[] = [];

  // 1. RSI Factor
  const rsi = latest?.rsi ?? 50;
  const prevRsi = prev?.rsi ?? rsi;
  let rsiBias: 'BULLISH' | 'BEARISH' | 'NEUTRAL' = 'NEUTRAL';
  let rsiScore = 0;
  let rsiRationale = 'RSI is inside neutral equilibrium range.';

  if (rsi <= strategy.rsiOversold) {
    rsiBias = 'BULLISH';
    rsiScore = 34;
    rsiRationale = `Oversold mean-reversion zone (≤ ${strategy.rsiOversold}) favors Call accumulation.`;
  } else if (rsi >= strategy.rsiOverbought) {
    rsiBias = 'BEARISH';
    rsiScore = -34;
    rsiRationale = `Overbought exhaustion zone (≥ ${strategy.rsiOverbought}) favors Put hedging/entry.`;
  } else if (rsi > 54 && rsi >= prevRsi) {
    rsiBias = 'BULLISH';
    rsiScore = 20;
    rsiRationale = 'Positive momentum expansion above 54 midline.';
  } else if (rsi < 46 && rsi <= prevRsi) {
    rsiBias = 'BEARISH';
    rsiScore = -20;
    rsiRationale = 'Downward momentum pressure below 46 midline.';
  }
  score += rsiScore;
  factors.push({
    name: `RSI (${strategy.rsiPeriod})`,
    reading: rsi.toFixed(1),
    bias: rsiBias,
    weight: 34,
    rationale: rsiRationale,
  });

  // 2. MACD Factor
  const macd = latest?.macd ?? 0;
  const macdSig = latest?.macdSignal ?? 0;
  const hist = latest?.macdHistogram ?? 0;
  const prevHist = prev?.macdHistogram ?? hist;
  let macdBias: 'BULLISH' | 'BEARISH' | 'NEUTRAL' = 'NEUTRAL';
  let macdScore = 0;
  let macdRationale = 'MACD and signal lines are converged.';

  if (macd > macdSig && hist > prevHist) {
    macdBias = 'BULLISH';
    macdScore = 34;
    macdRationale = 'Bullish MACD above signal with expanding positive histogram.';
  } else if (macd < macdSig && hist < prevHist) {
    macdBias = 'BEARISH';
    macdScore = -34;
    macdRationale = 'Bearish MACD below signal with accelerating negative histogram.';
  } else if (macd > macdSig) {
    macdBias = 'BULLISH';
    macdScore = 16;
    macdRationale = 'MACD remains above signal line though momentum is moderating.';
  } else if (macd < macdSig) {
    macdBias = 'BEARISH';
    macdScore = -16;
    macdRationale = 'MACD remains below signal line with slowing downside slope.';
  }
  score += macdScore;
  factors.push({
    name: `MACD (${strategy.macdFast},${strategy.macdSlow},${strategy.macdSignal})`,
    reading: `${hist >= 0 ? '+' : ''}${hist.toFixed(1)}`,
    bias: macdBias,
    weight: 34,
    rationale: macdRationale,
  });

  // 3. Bollinger Bands Factor
  const pctB = latest?.bbPercentB ?? 0.5;
  const bw = latest?.bbBandwidth ?? 1.2;
  let bbBias: 'BULLISH' | 'BEARISH' | 'NEUTRAL' = 'NEUTRAL';
  let bbScore = 0;
  let bbRationale = 'Spot trading near 20-period Bollinger midline.';

  if (pctB <= 0.15) {
    bbBias = 'BULLISH';
    bbScore = 24;
    bbRationale = `Price touching lower ${strategy.bbStdDev}σ band (%B ${(pctB * 100).toFixed(0)}%) — reversal Call setup.`;
  } else if (pctB >= 0.85) {
    bbBias = 'BEARISH';
    bbScore = -24;
    bbRationale = `Price extended at upper ${strategy.bbStdDev}σ band (%B ${(pctB * 100).toFixed(0)}%) — fade/Put zone.`;
  } else if (pctB > 0.58 && macdBias === 'BULLISH') {
    bbBias = 'BULLISH';
    bbScore = 18;
    bbRationale = `Upper-half band walk (%B ${(pctB * 100).toFixed(0)}%, BW ${bw.toFixed(2)}%) confirming trend continuation.`;
  } else if (pctB < 0.42 && macdBias === 'BEARISH') {
    bbBias = 'BEARISH';
    bbScore = -18;
    bbRationale = `Lower-half band walk (%B ${(pctB * 100).toFixed(0)}%, BW ${bw.toFixed(2)}%) confirming downside follow-through.`;
  }
  score += bbScore;
  factors.push({
    name: `Bollinger (${strategy.bbPeriod}, ${strategy.bbStdDev}σ)`,
    reading: `%B ${(pctB * 100).toFixed(0)}%`,
    bias: bbBias,
    weight: 24,
    rationale: bbRationale,
  });

  // 4. Volatility & Trend Regime Filter
  const ema50 = latest?.ema50 ?? spotPrice;
  const trendBias: 'BULLISH' | 'BEARISH' | 'NEUTRAL' =
    spotPrice > ema50 * 1.001 ? 'BULLISH' : spotPrice < ema50 * 0.999 ? 'BEARISH' : 'NEUTRAL';
  const trendScore = trendBias === 'BULLISH' ? 8 : trendBias === 'BEARISH' ? -8 : 0;
  score += trendScore;
  factors.push({
    name: 'Trend & India VIX',
    reading: `VIX ${indiaVix.toFixed(2)}`,
    bias: trendBias,
    weight: 8,
    rationale:
      indiaVix > 18
        ? 'Elevated India VIX widens option premiums; tight position sizing enforced.'
        : `Spot is ${spotPrice >= ema50 ? 'above' : 'below'} 50-EMA in a normal volatility regime.`,
  });

  let action: SignalAction = 'NEUTRAL';
  let optionType: 'CE' | 'PE' | null = null;
  if (score >= 22) {
    action = 'BUY_CALL';
    optionType = 'CE';
  } else if (score <= -22) {
    action = 'BUY_PUT';
    optionType = 'PE';
  }

  const convictionScore = Math.min(96, Math.max(18, Math.round(Math.abs(score) * 0.92 + 12)));
  // High conviction uses ATM strike; moderate conviction uses 1-strike ITM for stronger Delta & lower Theta decay
  const suggestedStrike =
    optionType === 'CE'
      ? convictionScore >= 70
        ? atmStrike
        : atmStrike - 50
      : optionType === 'PE'
        ? convictionScore >= 70
          ? atmStrike
          : atmStrike + 50
        : atmStrike;

  const evalType: 'CE' | 'PE' = optionType ?? 'CE';
  const greeks = calculateBlackScholes(spotPrice, suggestedStrike, daysToExpiry, indiaVix, evalType);
  const entryPremium = greeks.premium;
  const slPct = risk.stopLossPct / 100;
  const stopLossPremium = Number(Math.max(1, entryPremium * (1 - slPct)).toFixed(2));
  const riskPerUnit = Math.max(1, entryPremium - stopLossPremium);
  const target1Premium = Number((entryPremium + riskPerUnit * risk.targetMultiplier).toFixed(2));
  const target2Premium = Number((entryPremium + riskPerUnit * (risk.targetMultiplier + 1.0)).toFixed(2));

  // Automated Risk Management Protocol: Position sizing
  const maxRiskBudgetInr = (risk.capitalInr * risk.riskPerTradePct) / 100;
  const riskPerLot = riskPerUnit * NIFTY_LOT_SIZE;
  const maxLotsByRisk = Math.floor(maxRiskBudgetInr / Math.max(riskPerLot, 1));
  const maxLotsByCapital = Math.floor((risk.capitalInr * 0.35) / Math.max(entryPremium * NIFTY_LOT_SIZE, 1));
  const recommendedLots = Math.max(1, Math.min(maxLotsByRisk || 1, maxLotsByCapital || 1, 20));
  const capitalRequired = Number((recommendedLots * NIFTY_LOT_SIZE * entryPremium).toFixed(0));
  const maxRiskInr = Number((recommendedLots * riskPerLot).toFixed(0));

  const summary =
    action === 'BUY_CALL'
      ? `Confluence favors NIFTY ${suggestedStrike} CE (${expiryLabel}) with ${convictionScore}% indicator alignment. Risk capped at ₹${maxRiskInr.toLocaleString('en-IN')} across ${recommendedLots} lot${recommendedLots > 1 ? 's' : ''}.`
      : action === 'BUY_PUT'
        ? `Confluence favors NIFTY ${suggestedStrike} PE (${expiryLabel}) with ${convictionScore}% indicator alignment. Risk capped at ₹${maxRiskInr.toLocaleString('en-IN')} across ${recommendedLots} lot${recommendedLots > 1 ? 's' : ''}.`
        : `Mixed RSI, MACD, and Bollinger Band readings around ${spotPrice.toFixed(1)}. Protocol advises capital preservation until alignment exceeds threshold.`;

  return {
    action,
    optionType,
    convictionScore,
    spotPrice,
    suggestedStrike,
    expiryLabel,
    entryPremium,
    stopLossPremium,
    target1Premium,
    target2Premium,
    riskRewardRatio: risk.targetMultiplier,
    lotSize: NIFTY_LOT_SIZE,
    recommendedLots,
    capitalRequired,
    maxRiskInr,
    greeks,
    factors,
    summary,
    generatedAt: new Date().toISOString(),
  };
}

export function calculateIndianFnOCharges(
  buyPrice: number,
  sellPrice: number,
  quantity: number
): {
  brokerage: number;
  stt: number;
  exchangeTxn: number;
  sebiCharges: number;
  stampDuty: number;
  gst: number;
  totalCharges: number;
} {
  const buyValue = buyPrice * quantity;
  const sellValue = sellPrice * quantity;
  const turnover = buyValue + sellValue;
  const brokerage = 40; // ₹20 buy + ₹20 sell flat discount broker
  const stt = sellValue * 0.0015; // 0.15% on sell premium (revised Union Budget options STT)
  const exchangeTxn = turnover * 0.0003503; // NSE options txn charge
  const sebiCharges = turnover * 0.000001; // ₹10 per crore
  const stampDuty = buyValue * 0.00003; // 0.003% on buy side
  const gst = (brokerage + exchangeTxn + sebiCharges) * 0.18;
  const totalCharges = brokerage + stt + exchangeTxn + sebiCharges + stampDuty + gst;

  return {
    brokerage: Number(brokerage.toFixed(2)),
    stt: Number(stt.toFixed(2)),
    exchangeTxn: Number(exchangeTxn.toFixed(2)),
    sebiCharges: Number(sebiCharges.toFixed(2)),
    stampDuty: Number(stampDuty.toFixed(2)),
    gst: Number(gst.toFixed(2)),
    totalCharges: Number(totalCharges.toFixed(2)),
  };
}

export function runHistoricalBacktest(
  bars: OHLCBar[],
  indiaVix: number,
  strategy: StrategyConfig,
  risk: RiskConfig
): BacktestResult {
  const series = computeIndicators(bars, strategy);
  const trades: BacktestTrade[] = [];
  let equity = risk.capitalInr;
  let peakEquity = equity;
  let maxDrawdownPct = 0;

  const equityCurve: { time: string; equity: number; drawdownPct: number }[] = [];

  interface OpenSimTrade {
    entryIdx: number;
    entryTime: string;
    side: 'CE' | 'PE';
    strike: number;
    spotEntry: number;
    optionEntry: number;
    stopLoss: number;
    target: number;
    lots: number;
    delta: number;
  }

  let active: OpenSimTrade | null = null;
  const startIdx = Math.max(strategy.macdSlow + strategy.macdSignal, strategy.bbPeriod, strategy.rsiPeriod) + 1;

  for (let i = startIdx; i < series.length; i++) {
    const bar = series[i];
    const prev = series[i - 1];

    // Evaluate signal score at bar i
    let score = 0;
    const rsi = bar.rsi ?? 50;
    if (rsi <= strategy.rsiOversold) score += 34;
    else if (rsi >= strategy.rsiOverbought) score -= 34;
    else if (rsi > 54) score += 18;
    else if (rsi < 46) score -= 18;

    const hist = bar.macdHistogram ?? 0;
    const prevHist = prev.macdHistogram ?? 0;
    if ((bar.macd ?? 0) > (bar.macdSignal ?? 0) && hist > prevHist) score += 34;
    else if ((bar.macd ?? 0) < (bar.macdSignal ?? 0) && hist < prevHist) score -= 34;

    const pctB = bar.bbPercentB ?? 0.5;
    if (pctB <= 0.18) score += 24;
    else if (pctB >= 0.82) score -= 24;

    if (active) {
      // Simulate option premium change via Delta + slight Gamma + Theta decay per bar
      const barsHeld = i - active.entryIdx;
      const spotMove = bar.close - active.spotEntry;
      const highMove = active.side === 'CE' ? bar.high - active.spotEntry : active.spotEntry - bar.low;
      const lowMove = active.side === 'CE' ? bar.low - active.spotEntry : active.spotEntry - bar.high;

      const signedMove = active.side === 'CE' ? spotMove : -spotMove;
      const thetaDrag = barsHeld * 1.4;
      const estHighPrem = Math.max(1, active.optionEntry + highMove * Math.abs(active.delta) - thetaDrag * 0.5);
      const estLowPrem = Math.max(1, active.optionEntry + lowMove * Math.abs(active.delta) - thetaDrag);
      const estClosePrem = Math.max(1, active.optionEntry + signedMove * Math.abs(active.delta) - thetaDrag);

      let exitPrem: number | null = null;
      let exitReason: BacktestTrade['exitReason'] | null = null;

      if (estLowPrem <= active.stopLoss) {
        exitPrem = active.stopLoss;
        exitReason = 'STOP_LOSS';
      } else if (estHighPrem >= active.target) {
        exitPrem = active.target;
        exitReason = 'TARGET';
      } else if (
        (active.side === 'CE' && score <= -28) ||
        (active.side === 'PE' && score >= 28) ||
        barsHeld >= 18
      ) {
        exitPrem = Number(estClosePrem.toFixed(2));
        exitReason = barsHeld >= 18 ? 'EOD_CLOSE' : 'SIGNAL_FLIP';
      }

      if (exitPrem !== null && exitReason !== null) {
        const qty = active.lots * NIFTY_LOT_SIZE;
        const grossPnl = (exitPrem - active.optionEntry) * qty;
        const chargesObj = calculateIndianFnOCharges(active.optionEntry, exitPrem, qty);
        const netPnl = grossPnl - chargesObj.totalCharges;
        equity += netPnl;
        peakEquity = Math.max(peakEquity, equity);
        const dd = peakEquity > 0 ? ((peakEquity - equity) / peakEquity) * 100 : 0;
        maxDrawdownPct = Math.max(maxDrawdownPct, dd);

        trades.push({
          id: `BT-${trades.length + 1}`,
          entryTime: active.entryTime,
          exitTime: bar.timeLabel,
          side: active.side,
          strike: active.strike,
          spotEntry: Number(active.spotEntry.toFixed(2)),
          spotExit: Number(bar.close.toFixed(2)),
          optionEntry: active.optionEntry,
          optionExit: exitPrem,
          lots: active.lots,
          grossPnl: Number(grossPnl.toFixed(2)),
          charges: chargesObj.totalCharges,
          netPnl: Number(netPnl.toFixed(2)),
          returnPct: Number((((exitPrem - active.optionEntry) / active.optionEntry) * 100).toFixed(1)),
          exitReason,
        });
        active = null;
      }
    } else if (score >= 30 || score <= -30) {
      const side: 'CE' | 'PE' = score >= 30 ? 'CE' : 'PE';
      const strike = Math.round(bar.close / 50) * 50;
      const bs = calculateBlackScholes(bar.close, strike, 4, indiaVix, side);
      const entryPrem = bs.premium;
      const stopLoss = Number(Math.max(1, entryPrem * (1 - risk.stopLossPct / 100)).toFixed(2));
      const riskPerUnit = Math.max(1, entryPrem - stopLoss);
      const target = Number((entryPrem + riskPerUnit * risk.targetMultiplier).toFixed(2));
      const riskBudget = (equity * risk.riskPerTradePct) / 100;
      const lots = Math.max(1, Math.min(Math.floor(riskBudget / Math.max(riskPerUnit * NIFTY_LOT_SIZE, 1)) || 1, 10));

      active = {
        entryIdx: i,
        entryTime: bar.timeLabel,
        side,
        strike,
        spotEntry: bar.close,
        optionEntry: entryPrem,
        stopLoss,
        target,
        lots,
        delta: bs.delta,
      };
    }

    const curDd = peakEquity > 0 ? ((peakEquity - equity) / peakEquity) * 100 : 0;
    equityCurve.push({
      time: bar.timeLabel,
      equity: Math.round(equity),
      drawdownPct: Number(curDd.toFixed(2)),
    });
  }

  const wins = trades.filter((t) => t.netPnl > 0);
  const losses = trades.filter((t) => t.netPnl <= 0);
  const grossWin = wins.reduce((acc, t) => acc + t.netPnl, 0);
  const grossLoss = Math.abs(losses.reduce((acc, t) => acc + t.netPnl, 0));
  const netPnlInr = Number((equity - risk.capitalInr).toFixed(2));
  const avgWinInr = wins.length ? Number((grossWin / wins.length).toFixed(0)) : 0;
  const avgLossInr = losses.length ? Number((grossLoss / losses.length).toFixed(0)) : 0;
  const winRate = trades.length ? wins.length / trades.length : 0;
  const expectancyInr = Number((winRate * avgWinInr - (1 - winRate) * avgLossInr).toFixed(0));

  // Simplified trade-level Sharpe ratio
  const returns = trades.map((t) => t.netPnl / risk.capitalInr);
  const meanRet = returns.length ? returns.reduce((a, b) => a + b, 0) / returns.length : 0;
  const variance = returns.length > 1
    ? returns.reduce((a, r) => a + Math.pow(r - meanRet, 2), 0) / (returns.length - 1)
    : 0;
  const stdRet = Math.sqrt(variance);
  const sharpeRatio = stdRet > 0 ? Number(((meanRet / stdRet) * Math.sqrt(Math.min(returns.length, 60))).toFixed(2)) : 0;

  return {
    totalTrades: trades.length,
    winningTrades: wins.length,
    losingTrades: losses.length,
    winRatePct: Number((winRate * 100).toFixed(1)),
    profitFactor: grossLoss > 0 ? Number((grossWin / grossLoss).toFixed(2)) : grossWin > 0 ? 3.5 : 0,
    netPnlInr,
    totalReturnPct: Number(((netPnlInr / risk.capitalInr) * 100).toFixed(2)),
    maxDrawdownPct: Number(maxDrawdownPct.toFixed(2)),
    sharpeRatio,
    avgWinInr,
    avgLossInr,
    expectancyInr,
    equityCurve,
    trades: trades.reverse(),
  };
}

export interface TaxSummaryReport {
  financialYear: string;
  classification: string;
  itrForm: string;
  totalTrades: number;
  grossProfitInr: number;
  grossLossInr: number;
  netRealizedPnlInr: number;
  fnoTurnoverInr: number;
  totalBrokerage: number;
  totalStt: number;
  totalExchangeTxn: number;
  totalSebi: number;
  totalStampDuty: number;
  totalGst: number;
  totalExpensesInr: number;
  netTaxableBusinessIncome: number;
  auditRequired: boolean;
  auditReason: string;
  monthlyBreakdown: { month: string; pnl: number; turnover: number; trades: number }[];
}

export function computeFnOTaxReport(
  closedTrades: PortfolioPosition[],
  financialYear: string
): TaxSummaryReport {
  let grossProfitInr = 0;
  let grossLossInr = 0;
  let fnoTurnoverInr = 0;
  let totalBrokerage = 0;
  let totalStt = 0;
  let totalExchangeTxn = 0;
  let totalSebi = 0;
  let totalStampDuty = 0;
  let totalGst = 0;

  const monthMap = new Map<string, { pnl: number; turnover: number; trades: number }>();

  for (const pos of closedTrades) {
    if (pos.status !== 'CLOSED' || pos.exitPremium === undefined) continue;
    const qty = pos.lots * pos.lotSize;
    const gross = (pos.exitPremium - pos.entryPremium) * qty;
    const charges = calculateIndianFnOCharges(pos.entryPremium, pos.exitPremium, qty);

    if (gross >= 0) grossProfitInr += gross;
    else grossLossInr += Math.abs(gross);

    // ICAI Guidance Note for F&O Turnover: Sum of absolute profits + absolute losses
    fnoTurnoverInr += Math.abs(gross);

    totalBrokerage += charges.brokerage;
    totalStt += charges.stt;
    totalExchangeTxn += charges.exchangeTxn;
    totalSebi += charges.sebiCharges;
    totalStampDuty += charges.stampDuty;
    totalGst += charges.gst;

    const dt = new Date(pos.closedAt || pos.openedAt);
    const monthKey = dt.toLocaleDateString('en-IN', { month: 'short', year: '2-digit' });
    const entry = monthMap.get(monthKey) ?? { pnl: 0, turnover: 0, trades: 0 };
    entry.pnl += gross - charges.totalCharges;
    entry.turnover += Math.abs(gross);
    entry.trades += 1;
    monthMap.set(monthKey, entry);
  }

  const totalExpensesInr = totalBrokerage + totalStt + totalExchangeTxn + totalSebi + totalStampDuty + totalGst;
  const netRealizedPnlInr = grossProfitInr - grossLossInr;
  const netTaxableBusinessIncome = netRealizedPnlInr - totalExpensesInr;

  // Section 44AB: Digital transactions (>95%) threshold is ₹10 Crore turnover
  const auditRequired = fnoTurnoverInr > 100000000;
  const auditReason = auditRequired
    ? 'F&O Turnover exceeds ₹10 Crore digital threshold under Section 44AB.'
    : 'Turnover is below ₹10 Crore digital limit under Section 44AB (assuming >95% digital transactions).';

  const monthlyBreakdown = Array.from(monthMap.entries()).map(([month, v]) => ({
    month,
    pnl: Math.round(v.pnl),
    turnover: Math.round(v.turnover),
    trades: v.trades,
  }));

  return {
    financialYear,
    classification: 'Non-Speculative Business Income (Sec 43(5))',
    itrForm: 'ITR-3',
    totalTrades: closedTrades.filter((t) => t.status === 'CLOSED').length,
    grossProfitInr: Math.round(grossProfitInr),
    grossLossInr: Math.round(grossLossInr),
    netRealizedPnlInr: Math.round(netRealizedPnlInr),
    fnoTurnoverInr: Math.round(fnoTurnoverInr),
    totalBrokerage: Number(totalBrokerage.toFixed(2)),
    totalStt: Number(totalStt.toFixed(2)),
    totalExchangeTxn: Number(totalExchangeTxn.toFixed(2)),
    totalSebi: Number(totalSebi.toFixed(2)),
    totalStampDuty: Number(totalStampDuty.toFixed(2)),
    totalGst: Number(totalGst.toFixed(2)),
    totalExpensesInr: Number(totalExpensesInr.toFixed(2)),
    netTaxableBusinessIncome: Math.round(netTaxableBusinessIncome),
    auditRequired,
    auditReason,
    monthlyBreakdown,
  };
}

export function sanitizeCsvCell(value: string | number): string {
  const str = String(value);
  const needsPrefix = /^[=+\-@\t\r]/.test(str);
  const safe = needsPrefix ? `'${str}` : str;
  if (safe.includes(',') || safe.includes('"') || safe.includes('\n')) {
    return `"${safe.replace(/"/g, '""')}"`;
  }
  return safe;
}
