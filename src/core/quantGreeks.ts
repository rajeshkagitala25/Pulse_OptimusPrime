import {
  calculateBlackScholes,
  computeAdxAndAtr,
  computeLatestRsiAndBb as computeLatestRsiAndBbBase,
  computeSessionStructure,
  round2,
} from './quant.ts';
import type { OHLCBar, OptionSide } from './types.ts';

export { calculateBlackScholes, computeAdxAndAtr, round2 };

export function computeLatestRsiAndBb(
  bars: OHLCBar[]
): { rsi: number; rsi14: number; bbPercentB: number } {
  const res = computeLatestRsiAndBbBase(bars);
  return { rsi: res.rsi14, rsi14: res.rsi14, bbPercentB: res.bbPercentB };
}

export interface QuantSnapshot {
  readonly spotPrice: number;
  readonly adx14: number;
  readonly plusDi: number;
  readonly minusDi: number;
  readonly atr14: number;
  readonly atrPct: number;
  readonly rsi14: number;
  readonly bbPercentB: number;
  readonly ema9: number;
  readonly ema20: number;
  readonly ema50: number;
  readonly vwap: number;
  readonly superTrendValue: number;
  readonly superTrendDirection: 'BULLISH' | 'BEARISH';
  readonly macd: number;
  readonly macdSignal: number;
  readonly macdHistogram: number;
  readonly rvol: number;
  readonly relativeStrengthPct: number;
  readonly latestBarRange: number;
  readonly latestBarBody: number;
  readonly latestBarDirection: 'BULLISH' | 'BEARISH' | 'FLAT';
}

function calcEmaSeries(values: number[], period: number): number[] {
  if (values.length === 0) return [];
  const k = 2 / (period + 1);
  const out: number[] = new Array(values.length);
  let ema = values[0];
  out[0] = ema;
  for (let i = 1; i < values.length; i++) {
    ema = values[i] * k + ema * (1 - k);
    out[i] = ema;
  }
  return out;
}

export function computeMacd(
  closes: number[],
  fast = 12,
  slow = 26,
  signalPeriod = 9
): { macd: number; signal: number; histogram: number } {
  if (closes.length === 0) return { macd: 0, signal: 0, histogram: 0 };
  const emaFast = calcEmaSeries(closes, fast);
  const emaSlow = calcEmaSeries(closes, slow);
  const macdSeries = closes.map((_, i) => emaFast[i] - emaSlow[i]);
  const signalSeries = calcEmaSeries(macdSeries, signalPeriod);
  const lastIdx = closes.length - 1;
  const macd = round2(macdSeries[lastIdx]);
  const signal = round2(signalSeries[lastIdx]);
  return { macd, signal, histogram: round2(macd - signal) };
}

export function computeSuperTrend(
  bars: OHLCBar[],
  period = 10,
  multiplier = 3
): { value: number; direction: 'BULLISH' | 'BEARISH' } {
  const n = bars.length;
  if (n === 0) return { value: 0, direction: 'BULLISH' };
  if (n < 2) return { value: round2(bars[0].close), direction: 'BULLISH' };

  const trs: number[] = new Array(n).fill(0);
  trs[0] = bars[0].high - bars[0].low;
  for (let i = 1; i < n; i++) {
    trs[i] = Math.max(
      bars[i].high - bars[i].low,
      Math.abs(bars[i].high - bars[i - 1].close),
      Math.abs(bars[i].low - bars[i - 1].close)
    );
  }

  let atr = trs.slice(0, Math.min(period, n)).reduce((a, b) => a + b, 0) / Math.min(period, n);
  let finalUpper = (bars[0].high + bars[0].low) / 2 + multiplier * atr;
  let finalLower = (bars[0].high + bars[0].low) / 2 - multiplier * atr;
  let direction: 'BULLISH' | 'BEARISH' = 'BULLISH';

  for (let i = 1; i < n; i++) {
    atr = (atr * (period - 1) + trs[i]) / period;
    const hl2 = (bars[i].high + bars[i].low) / 2;
    const basicUpper = hl2 + multiplier * atr;
    const basicLower = hl2 - multiplier * atr;

    const prevClose = bars[i - 1].close;
    finalUpper = basicUpper < finalUpper || prevClose > finalUpper ? basicUpper : finalUpper;
    finalLower = basicLower > finalLower || prevClose < finalLower ? basicLower : finalLower;

    if (direction === 'BULLISH' && bars[i].close < finalLower) {
      direction = 'BEARISH';
    } else if (direction === 'BEARISH' && bars[i].close > finalUpper) {
      direction = 'BULLISH';
    }
  }

  return {
    value: round2(direction === 'BULLISH' ? finalLower : finalUpper),
    direction,
  };
}

export function computeRvol(bars: OHLCBar[], lookback = 20): number {
  if (bars.length < 2) return 1;
  const latest = bars[bars.length - 1];
  const prevSlice = bars.slice(Math.max(0, bars.length - 1 - lookback), bars.length - 1);
  if (prevSlice.length === 0) return 1;
  const avgVol = prevSlice.reduce((s, b) => s + Math.max(0, b.volume), 0) / prevSlice.length;
  if (avgVol <= 0) return 1;
  return round2(Math.max(0, latest.volume) / avgVol);
}

export function computeRelativeStrengthPct(
  bars: OHLCBar[],
  benchmarkBars?: OHLCBar[],
  lookback = 12
): number {
  if (!benchmarkBars || bars.length < 2 || benchmarkBars.length < 2) return 0;
  const len = Math.min(lookback, bars.length - 1, benchmarkBars.length - 1);
  const stockStart = bars[bars.length - 1 - len].close;
  const stockEnd = bars[bars.length - 1].close;
  const benchStart = benchmarkBars[benchmarkBars.length - 1 - len].close;
  const benchEnd = benchmarkBars[benchmarkBars.length - 1].close;
  if (stockStart <= 0 || benchStart <= 0) return 0;
  const stockRet = ((stockEnd - stockStart) / stockStart) * 100;
  const benchRet = ((benchEnd - benchStart) / benchStart) * 100;
  return round2(stockRet - benchRet);
}

/**
 * Newton-Raphson + bisection fallback Implied Volatility solver (returns IV in %, e.g. 15.25).
 */
export function solveImpliedVolatility(
  marketPrice: number,
  spot: number,
  strike: number,
  daysToExpiry: number,
  optionType: OptionSide,
  riskFreeRate = 0.068
): number {
  if (
    !Number.isFinite(marketPrice) ||
    marketPrice <= 0 ||
    !Number.isFinite(spot) ||
    spot <= 0 ||
    !Number.isFinite(strike) ||
    strike <= 0
  ) {
    return 15;
  }

  let low = 1.0;
  let high = 250.0;
  let iv = 18.0;

  for (let iter = 0; iter < 40; iter++) {
    const bs = calculateBlackScholes(spot, strike, daysToExpiry, iv, optionType, riskFreeRate);
    const diff = bs.premium - marketPrice;
    if (Math.abs(diff) < 0.01) {
      return round2(iv);
    }
    if (diff > 0) {
      high = iv;
    } else {
      low = iv;
    }
    if (bs.vega > 0.05) {
      const newton = iv - diff / bs.vega;
      if (newton > low && newton < high) {
        iv = newton;
        continue;
      }
    }
    iv = (low + high) / 2;
  }

  return round2(Math.max(1, Math.min(250, iv)));
}

export function computeQuantSnapshot(
  bars: OHLCBar[],
  spotOrOptions?: number | { spotPrice?: number; benchmarkBars?: OHLCBar[] },
  benchmarkBarsArg?: OHLCBar[]
): QuantSnapshot & { readonly rsi: number } {
  const spotPriceOverride =
    typeof spotOrOptions === 'number' ? spotOrOptions : spotOrOptions?.spotPrice;
  const benchmarkBars =
    typeof spotOrOptions === 'object' && spotOrOptions?.benchmarkBars
      ? spotOrOptions.benchmarkBars
      : benchmarkBarsArg;

  const latest = bars[bars.length - 1];
  const spotPrice = round2(spotPriceOverride ?? latest?.close ?? 0);
  const closes = bars.map((b) => b.close);
  const { adx, plusDi, minusDi, atr } = computeAdxAndAtr(bars, 14);
  const { rsi14, bbPercentB } = computeLatestRsiAndBb(bars);
  const structure = computeSessionStructure(bars, spotPrice);
  const ema9Series = calcEmaSeries(closes, 9);
  const ema9 = round2(ema9Series[ema9Series.length - 1] ?? spotPrice);
  const st = computeSuperTrend(bars, 10, 3);
  const macdRes = computeMacd(closes, 12, 26, 9);
  const rvol = computeRvol(bars, 20);
  const relativeStrengthPct = computeRelativeStrengthPct(bars, benchmarkBars, 12);

  const latestBarRange = latest ? round2(Math.max(0, latest.high - latest.low)) : 0;
  const latestBarBody = latest ? round2(latest.close - latest.open) : 0;
  const latestBarDirection: 'BULLISH' | 'BEARISH' | 'FLAT' =
    latestBarBody > 0 ? 'BULLISH' : latestBarBody < 0 ? 'BEARISH' : 'FLAT';

  return {
    spotPrice,
    adx14: adx,
    plusDi,
    minusDi,
    atr14: atr,
    atrPct: round2((atr / Math.max(spotPrice, 1)) * 100),
    rsi: rsi14,
    rsi14,
    bbPercentB,
    ema9,
    ema20: structure.ema20,
    ema50: structure.ema50,
    vwap: structure.vwapEstimate,
    superTrendValue: st.value,
    superTrendDirection: st.direction,
    macd: macdRes.macd,
    macdSignal: macdRes.signal,
    macdHistogram: macdRes.histogram,
    rvol,
    relativeStrengthPct,
    latestBarRange,
    latestBarBody,
    latestBarDirection,
  };
}
