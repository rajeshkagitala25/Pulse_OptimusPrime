import type {
  ExpiryType,
  HistoricalAccuracySnapshot,
  MarketConfig,
  OHLCBar,
  OptionChainStrike,
  OptionSide,
} from './types.ts';

export function round2(n: number): number {
  return Number.isFinite(n) ? Number(n.toFixed(2)) : 0;
}

export function calcEma(values: number[], period: number): number {
  if (!values.length) return 0;
  const k = 2 / (period + 1);
  let ema = values[0];
  for (let i = 1; i < values.length; i++) {
    ema = values[i] * k + ema * (1 - k);
  }
  return ema;
}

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
  const y = 1.0 - ((((a5 * t + a4) * t + a3) * t + a2) * t + a1) * t * Math.exp(-absX * absX);
  return 0.5 * (1.0 + sign * y);
}

export interface OptionGreeks {
  premium: number;
  delta: number;
  gamma: number;
  theta: number;
  vega: number;
  iv: number;
}

export function calculateBlackScholes(
  spot: number,
  strike: number,
  daysToExpiry: number,
  ivPct: number,
  type: OptionSide,
  riskFreeRate = 0.068
): OptionGreeks {
  const T = Math.max(daysToExpiry, 0.25) / 365;
  const sigma = Math.max(ivPct / 100, 0.05);
  const sqrtT = Math.sqrt(T);
  const d1 =
    (Math.log(Math.max(spot, 1) / Math.max(strike, 1)) +
      (riskFreeRate + 0.5 * sigma * sigma) * T) /
    (sigma * sqrtT);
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
    thetaAnnual =
      -(spot * pdfD1 * sigma) / (2 * sqrtT) - riskFreeRate * strike * discount * cdfD2;
  } else {
    premium = strike * discount * normCdf(-d2) - spot * normCdf(-d1);
    delta = cdfD1 - 1;
    thetaAnnual =
      -(spot * pdfD1 * sigma) / (2 * sqrtT) + riskFreeRate * strike * discount * normCdf(-d2);
  }

  const gamma = pdfD1 / (Math.max(spot, 1) * sigma * sqrtT);
  const vega = (spot * pdfD1 * sqrtT) / 100;

  return {
    premium: Math.max(1.05, Number(premium.toFixed(2))),
    delta: Number(delta.toFixed(3)),
    gamma: Number(gamma.toFixed(5)),
    theta: Number((thetaAnnual / 365).toFixed(2)),
    vega: Number(vega.toFixed(2)),
    iv: Number(ivPct.toFixed(2)),
  };
}

export function getNextExpiryInfo(
  expiryType: ExpiryType,
  weeklyExpiryWeekday = 4
): { label: string; daysToExpiry: number } {
  const now = new Date();
  const target = new Date(now);
  if (expiryType === 'WEEKLY') {
    const day = now.getDay();
    let diff = (weeklyExpiryWeekday - day + 7) % 7;
    if (diff === 0 && now.getHours() >= 15) diff = 7;
    target.setDate(now.getDate() + diff);
  } else {
    const year = now.getFullYear();
    const month = now.getMonth();
    const lastDay = new Date(year, month + 1, 0);
    while (lastDay.getDay() !== weeklyExpiryWeekday) {
      lastDay.setDate(lastDay.getDate() - 1);
    }
    if (lastDay <= now) {
      const nextLast = new Date(year, month + 2, 0);
      while (nextLast.getDay() !== weeklyExpiryWeekday) {
        nextLast.setDate(nextLast.getDate() - 1);
      }
      target.setTime(nextLast.getTime());
    } else {
      target.setTime(lastDay.getTime());
    }
  }
  const days = Math.max(
    1,
    Math.ceil((target.getTime() - now.getTime()) / (1000 * 60 * 60 * 24))
  );
  const label = target.toLocaleDateString('en-IN', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
  });
  return { label, daysToExpiry: days };
}

/**
 * Wilder's ADX(14), +DI(14), -DI(14), and ATR(14) for trend vs. chop detection.
 */
export function computeAdxAndAtr(
  bars: OHLCBar[],
  period = 14
): { adx: number; plusDi: number; minusDi: number; atr: number } {
  if (bars.length < period + 2) {
    const last = bars[bars.length - 1];
    const fallbackRange = last ? Math.max(15, last.high - last.low) : 45;
    return { adx: 20, plusDi: 20, minusDi: 20, atr: round2(fallbackRange) };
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
  for (let i = period; i < dxs.length; i++) {
    adx = (adx * (period - 1) + dxs[i]) / period;
  }

  const atr = smoothTr / period;
  return {
    adx: round2(adx),
    plusDi: round2(lastPlusDi),
    minusDi: round2(lastMinusDi),
    atr: round2(atr),
  };
}

/**
 * Computes latest Wilder RSI(14) and Bollinger %B(20, 2σ) for V2 Anti-Chase Exhaustion Guard.
 */
export function computeLatestRsiAndBb(bars: OHLCBar[]): { rsi14: number; bbPercentB: number } {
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
    bbPercentB: Number(bbPercentB.toFixed(3)),
  };
}

/**
 * Computes session VWAP proxy, EMA(20), EMA(50), PDH/PDL, and ORB levels in IST.
 */
export function computeSessionStructure(
  bars: OHLCBar[],
  spotPrice: number
): {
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
  const todayBars = dayKeys.length
    ? (byDay.get(dayKeys[dayKeys.length - 1]) ?? bars.slice(-20))
    : bars.slice(-20);
  const prevBars =
    dayKeys.length >= 2
      ? (byDay.get(dayKeys[dayKeys.length - 2]) ??
        bars.slice(0, Math.max(1, bars.length - todayBars.length)))
      : bars.slice(0, Math.max(1, Math.floor(bars.length / 2)));

  let pvSum = 0;
  let wSum = 0;
  for (const b of todayBars) {
    const typical = (b.high + b.low + b.close) / 3;
    const weight = b.volume > 0 ? b.volume : Math.max(1, b.high - b.low);
    pvSum += typical * weight;
    wSum += weight;
  }
  const vwapEstimate = round2(wSum > 0 ? pvSum / wSum : spotPrice);

  const pdh = round2(
    prevBars.length ? Math.max(...prevBars.map((b) => b.high)) : spotPrice * 1.005
  );
  const pdl = round2(
    prevBars.length ? Math.min(...prevBars.map((b) => b.low)) : spotPrice * 0.995
  );

  const orbSlice = todayBars.slice(0, Math.min(3, todayBars.length));
  const orbHigh = round2(
    orbSlice.length ? Math.max(...orbSlice.map((b) => b.high)) : spotPrice * 1.002
  );
  const orbLow = round2(
    orbSlice.length ? Math.min(...orbSlice.map((b) => b.low)) : spotPrice * 0.998
  );

  return { ema20, ema50, vwapEstimate, pdh, pdl, orbHigh, orbLow };
}

export function computeMaxPain(strikes: OptionChainStrike[], fallbackStrike: number): number {
  if (!strikes.length) return fallbackStrike;
  let bestStrike = fallbackStrike;
  let minPayout = Number.POSITIVE_INFINITY;
  for (const candidate of strikes) {
    let payout = 0;
    for (const row of strikes) {
      if (candidate.strike > row.strike) {
        payout += (candidate.strike - row.strike) * Math.max(0, row.ceOi);
      } else if (candidate.strike < row.strike) {
        payout += (row.strike - candidate.strike) * Math.max(0, row.peOi);
      }
    }
    if (payout < minPayout) {
      minPayout = payout;
      bestStrike = candidate.strike;
    }
  }
  return bestStrike;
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
  const brokerage = 40;
  const stt = sellValue * 0.0015; // 0.15% on sell premium (revised Union Budget options STT)
  const exchangeTxn = turnover * 0.0003503;
  const sebiCharges = turnover * 0.000001;
  const stampDuty = buyValue * 0.00003;
  const gst = (brokerage + exchangeTxn + sebiCharges) * 0.18;
  const totalCharges = brokerage + stt + exchangeTxn + sebiCharges + stampDuty + gst;

  return {
    brokerage: round2(brokerage),
    stt: round2(stt),
    exchangeTxn: round2(exchangeTxn),
    sebiCharges: round2(sebiCharges),
    stampDuty: round2(stampDuty),
    gst: round2(gst),
    totalCharges: round2(totalCharges),
  };
}

/**
 * Generalized index-aware Black-Scholes option chain builder (used as deterministic fallback).
 */
export function buildCalibratedOptionChain(
  market: MarketConfig,
  spot: number,
  indiaVix: number,
  expiryType: ExpiryType,
  oiSkewBias: 'BULLISH' | 'BEARISH' | 'NEUTRAL' | 'PINNED' = 'NEUTRAL',
  daysToExpiryOverride?: number
): { strikes: OptionChainStrike[]; expiryLabel: string; atmStrike: number } {
  const step = market.strikeStep;
  const atmStrike = Math.round(spot / step) * step;
  const expiryInfo = getNextExpiryInfo(expiryType, market.weeklyExpiryWeekday);
  const expiryLabel = expiryInfo.label;
  const daysToExpiry = daysToExpiryOverride ?? expiryInfo.daysToExpiry;

  const strikes: OptionChainStrike[] = [];
  const majorRound = step * 10;

  for (let offset = -6; offset <= 6; offset++) {
    const strike = atmStrike + offset * step;
    const moneyness = (strike - spot) / Math.max(spot, 1);
    const ceIv = Math.max(
      8.5,
      indiaVix * (1 + Math.abs(moneyness) * 1.4 - (moneyness > 0 ? 0.03 : 0))
    );
    const peIv = Math.max(
      9.0,
      indiaVix * (1 + Math.abs(moneyness) * 1.85 + (moneyness < 0 ? 0.05 : 0))
    );

    const ceGreeks = calculateBlackScholes(spot, strike, daysToExpiry, ceIv, 'CE');
    const peGreeks = calculateBlackScholes(spot, strike, daysToExpiry, peIv, 'PE');

    const isMajor = strike % majorRound === 0 ? 1.45 : 1.0;
    const isEvenStep = strike % (step * 2) === 0 ? 1.25 : 0.9;
    const distDecay = Math.exp(-Math.pow(offset / 3.5, 2));

    let ceMult = 1.0;
    let peMult = 1.0;
    let ceChg = 0;
    let peChg = 0;

    if (oiSkewBias === 'BULLISH') {
      // Strong Put support at -2 strikes, Call unwinding near ATM, distant Call wall at +4 strikes
      peMult = offset === -2 ? 2.4 : offset < 0 && offset >= -3 ? 1.55 : 0.95;
      ceMult = offset === 4 ? 4.8 : offset > 0 && offset <= 2 ? 0.45 : 0.65;
      ceChg = offset >= 0 && offset <= 2 ? -185000 : 45000;
      peChg = offset <= 0 && offset >= -2 ? 320000 : 65000;
    } else if (oiSkewBias === 'BEARISH') {
      // Strong Call ceiling at +2 strikes, Put unwinding near ATM, distant Put wall at -4 strikes
      ceMult = offset === 2 ? 2.4 : offset > 0 && offset <= 3 ? 1.55 : 0.95;
      peMult = offset === -4 ? 4.8 : offset < 0 && offset >= -2 ? 0.45 : 0.65;
      ceChg = offset >= 0 && offset <= 2 ? 330000 : 55000;
      peChg = offset <= 0 && offset >= -2 ? -195000 : 40000;
    } else if (oiSkewBias === 'PINNED') {
      // Tight OI pin right at +/- 1 strike from ATM
      ceMult = offset === 1 ? 3.2 : 0.5;
      peMult = offset === -1 ? 3.2 : 0.5;
      ceChg = offset === 1 ? 240000 : 15000;
      peChg = offset === -1 ? 240000 : 15000;
    }

    const baseScale = market.lotSize * 50000;
    const ceOi = Math.round(
      (baseScale + (offset > 0 ? baseScale * 0.5 : baseScale * 0.1)) *
        distDecay *
        isMajor *
        isEvenStep *
        ceMult
    );
    const peOi = Math.round(
      (baseScale + (offset < 0 ? baseScale * 0.52 : baseScale * 0.08)) *
        distDecay *
        isMajor *
        isEvenStep *
        peMult
    );

    strikes.push({
      strike,
      ceLtp: ceGreeks.premium,
      ceOi,
      ceChangeOi: ceChg,
      ceIv: ceGreeks.iv,
      ceDelta: ceGreeks.delta,
      ceGamma: ceGreeks.gamma,
      ceTheta: ceGreeks.theta,
      ceVega: ceGreeks.vega,
      ceBid: round2(ceGreeks.premium * 0.996),
      ceAsk: round2(ceGreeks.premium * 1.004),
      ceVolume: Math.round(ceOi * 2.2),
      peLtp: peGreeks.premium,
      peOi,
      peChangeOi: peChg,
      peIv: peGreeks.iv,
      peDelta: peGreeks.delta,
      peGamma: peGreeks.gamma,
      peTheta: peGreeks.theta,
      peVega: peGreeks.vega,
      peBid: round2(peGreeks.premium * 0.996),
      peAsk: round2(peGreeks.premium * 1.004),
      peVolume: Math.round(peOi * 2.1),
    });
  }

  return { strikes, expiryLabel, atmStrike };
}

/**
 * Fast, deterministic 5-Gate V2 historical candle accuracy check generalized across any MarketConfig.
 */
export function runFiveGateHistoricalAccuracy(
  bars: OHLCBar[],
  indiaVix: number,
  market: MarketConfig
): HistoricalAccuracySnapshot {
  const n = bars.length;
  const period = 14;
  if (n < 55) {
    return {
      winRatePct: null,
      totalTrades: 0,
      winningTrades: 0,
      profitFactor: 0,
      basisNote: 'Insufficient candles for V2 5-Gate backtest',
    };
  }

  const ema20Arr: number[] = new Array(n).fill(bars[0].close);
  const ema50Arr: number[] = new Array(n).fill(bars[0].close);
  const k20 = 2 / 21;
  const k50 = 2 / 51;
  let e20 = bars[0].close;
  let e50 = bars[0].close;
  for (let i = 0; i < n; i++) {
    if (i > 0) {
      e20 = bars[i].close * k20 + e20 * (1 - k20);
      e50 = bars[i].close * k50 + e50 * (1 - k50);
    }
    ema20Arr[i] = e20;
    ema50Arr[i] = e50;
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

  interface OpenTrade {
    entryIdx: number;
    side: OptionSide;
    spotEntry: number;
    optionEntry: number;
    stopLoss: number;
    target: number;
    peakPrem: number;
    delta: number;
  }

  let active: OpenTrade | null = null;
  let totalTrades = 0;
  let winningTrades = 0;
  let grossWin = 0;
  let grossLoss = 0;

  const startIdx = Math.max(50, period * 2 + 1);
  for (let i = startIdx; i < n; i++) {
    const bar = bars[i];
    const adx = adxArr[i];
    const pDi = plusDiArr[i];
    const mDi = minusDiArr[i];
    const e20Cur = ema20Arr[i];
    const e50Cur = ema50Arr[i];
    const vwapCur = vwapArr[i];
    const rsiCur = rsiArr[i];
    const bbCur = bbPctBArr[i];

    const bullTrend =
      adx >= 18 &&
      pDi > mDi + 2 &&
      bar.close > e20Cur &&
      e20Cur >= e50Cur &&
      bar.close >= vwapCur &&
      rsiCur <= 68 &&
      bbCur <= 0.9;
    const bearTrend =
      adx >= 18 &&
      mDi > pDi + 2 &&
      bar.close < e20Cur &&
      e20Cur <= e50Cur &&
      bar.close <= vwapCur &&
      rsiCur >= 32 &&
      bbCur >= 0.1;

    if (active) {
      const barsHeld = i - active.entryIdx;
      const highMove =
        active.side === 'CE' ? bar.high - active.spotEntry : active.spotEntry - bar.low;
      const lowMove =
        active.side === 'CE' ? bar.low - active.spotEntry : active.spotEntry - bar.high;
      const closeMove =
        active.side === 'CE' ? bar.close - active.spotEntry : active.spotEntry - bar.close;

      const thetaDrag = barsHeld * (active.optionEntry * 0.005);
      const estHighPrem = Math.max(
        1,
        active.optionEntry + highMove * Math.abs(active.delta) - thetaDrag * 0.5
      );
      const estLowPrem = Math.max(
        1,
        active.optionEntry + lowMove * Math.abs(active.delta) - thetaDrag
      );
      const estClosePrem = Math.max(
        1,
        active.optionEntry + closeMove * Math.abs(active.delta) - thetaDrag
      );

      let exitPrem: number | null = null;
      if (estLowPrem <= active.stopLoss) {
        exitPrem = active.stopLoss;
      } else if (estHighPrem >= active.target) {
        exitPrem = active.target;
      } else {
        if (estHighPrem > active.peakPrem) {
          active.peakPrem = estHighPrem;
          if (active.peakPrem >= active.optionEntry * 1.28) {
            active.stopLoss = Math.max(active.stopLoss, round2(active.optionEntry * 1.14));
          } else if (active.peakPrem >= active.optionEntry * 1.16) {
            active.stopLoss = Math.max(active.stopLoss, round2(active.optionEntry * 1.02));
          }
        }
        if (
          (active.side === 'CE' && (bar.close < e20Cur || bearTrend)) ||
          (active.side === 'PE' && (bar.close > e20Cur || bullTrend)) ||
          barsHeld >= 18
        ) {
          exitPrem = round2(estClosePrem);
        }
      }

      if (exitPrem !== null) {
        const charges = calculateIndianFnOCharges(active.optionEntry, exitPrem, market.lotSize);
        const netPnl = (exitPrem - active.optionEntry) * market.lotSize - charges.totalCharges;
        totalTrades += 1;
        if (netPnl > 0) {
          winningTrades += 1;
          grossWin += netPnl;
        } else {
          grossLoss += Math.abs(netPnl);
        }
        active = null;
      }
    } else if (bullTrend || bearTrend) {
      const side: OptionSide = bullTrend ? 'CE' : 'PE';
      const atm = Math.round(bar.close / market.strikeStep) * market.strikeStep;
      const strike = side === 'CE' ? atm - market.itmOffsetPts : atm + market.itmOffsetPts;
      const bs = calculateBlackScholes(bar.close, strike, 4, Math.max(9, indiaVix), side);
      const entryPrem = bs.premium;
      active = {
        entryIdx: i,
        side,
        spotEntry: bar.close,
        optionEntry: entryPrem,
        stopLoss: round2(Math.max(1, entryPrem * 0.78)),
        target: round2(entryPrem * 1.42),
        peakPrem: entryPrem,
        delta: bs.delta,
      };
    }
  }

  const winRatePct =
    totalTrades > 0 ? Number(((winningTrades / totalTrades) * 100).toFixed(1)) : null;
  const profitFactor =
    grossLoss > 0 ? round2(grossWin / grossLoss) : grossWin > 0 ? 3.5 : 0;

  return {
    winRatePct,
    totalTrades,
    winningTrades,
    profitFactor,
    basisNote: `V2 5-Gate (ADX + EMA/VWAP + Anti-Chase + ${market.itmOffsetPts}-pt ITM + Trailing SL) on ${n} bars`,
  };
}
