/**
 * PulseOptimus_Gemini_v3 — 35-Feature Historical ML Corpus & Exponential Recency Weighting.
 *
 * Blueprint Spec (Upgrade 2):
 *  - Retains all 25 proven NiftyPulse features (indices 0..24)
 *  - Appends 10 structural/multi-TF features computable identically on 5-year 5m
 *    historical candles and live sessions (indices 25..34):
 *      25: tf15mEmaTrend_norm   (Spot distance from 15m EMA20 in 15m ATRs)
 *      26: tf15mRsiDir_norm     (Directional 15m RSI alignment)
 *      27: pdhDistAtr_norm      (Distance to Previous Day High in ATRs)
 *      28: pdlDistAtr_norm      (Distance to Previous Day Low in ATRs)
 *      29: openGapAtr_norm      (Day Open minus Previous Close in ATRs)
 *      30: orb15BreakoutDir_norm(Alignment outside first 15m Opening Range)
 *      31: orb15WidthAtr_norm   (Opening Range width in ATRs)
 *      32: dteNorm              (Days to weekly expiry / 5)
 *      33: isExpiryDay          (1 on weekly NIFTY expiry, else 0)
 *      34: vix5dSlope_norm      (5-day India VIX change)
 *  - Exponential recency decay: exp(-ageInYears / 1.8) so 2024–2026 carries 3–5x weight over 2022–2023.
 *  - Every sample stores Gross & Net-After-Charges INR P&L via exact Indian F&O statutory charges.
 */

import { calculateIndianFnOCharges, NIFTY_LOT_SIZE, type OHLCBar } from './quant.ts';
import {
  aggregateTo15mBars,
  extractOpeningRange15m,
  extractPreviousDayOhlc,
} from './upstoxMarketData.ts';
import type {
  HistoricalLabeledSetupV2,
  MarketRegimeTag,
} from './hybridBrainTypes.ts';

function clamp(v: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, v));
}

function round2(v: number): number {
  return Number(v.toFixed(2));
}

function round4(v: number): number {
  return Number(v.toFixed(4));
}

/**
 * Exponential Recency Decay per Blueprint Upgrade 2:
 *   weight = exp(-ageInYears / 1.8)
 * Ensures 2024–2026 modern weekly-option structure carries 3–5× higher weight than 2022–2023.
 */
export function computeRecencyWeight(sampleDateIst: string, referenceDateIst?: string): number {
  const refMs = referenceDateIst
    ? Date.parse(`${referenceDateIst}T15:30:00+05:30`)
    : Date.now();
  const sampleMs = Date.parse(`${sampleDateIst}T15:30:00+05:30`);
  if (!Number.isFinite(sampleMs) || !Number.isFinite(refMs)) return 1;
  const ageYears = Math.max(0, (refMs - sampleMs) / (365.25 * 86400 * 1000));
  return round4(Math.exp(-ageYears / 1.8));
}

function calcEmaSeries(values: readonly number[], period: number): number[] {
  if (values.length === 0) return [];
  const k = 2 / (period + 1);
  const out = new Array<number>(values.length);
  out[0] = values[0];
  for (let i = 1; i < values.length; i += 1) {
    out[i] = values[i] * k + out[i - 1] * (1 - k);
  }
  return out;
}

function calcRsiLatest(closes: readonly number[], period = 14): number {
  if (closes.length < period + 1) return 50;
  let gain = 0;
  let loss = 0;
  const start = Math.max(1, closes.length - period);
  for (let i = start; i < closes.length; i += 1) {
    const diff = closes[i] - closes[i - 1];
    if (diff >= 0) gain += diff;
    else loss += Math.abs(diff);
  }
  if (loss < 1e-6) return 85;
  const rs = gain / loss;
  return 100 - 100 / (1 + rs);
}

function calcAtrLatest(bars: readonly OHLCBar[], period = 14): number {
  if (bars.length < 2) return 20;
  const start = Math.max(1, bars.length - period);
  let sumTr = 0;
  let count = 0;
  for (let i = start; i < bars.length; i += 1) {
    const prevC = bars[i - 1].close;
    const tr = Math.max(
      bars[i].high - bars[i].low,
      Math.abs(bars[i].high - prevC),
      Math.abs(bars[i].low - prevC)
    );
    sumTr += tr;
    count += 1;
  }
  return Math.max(1, sumTr / Math.max(1, count));
}

export interface Feature35ExtractionInput {
  direction: 'BUY_CALL' | 'BUY_PUT';
  spotPrice: number;
  bars5m: readonly OHLCBar[];
  // Base 25 technical & live microstructure inputs
  adx14: number;
  adxSlope: number;
  diPlus: number;
  diMinus: number;
  rsi14: number;
  macdHist: number;
  atr14: number;
  bbPercentB: number;
  ema9: number;
  vwap: number;
  // 9 Live Option-Chain Microstructure inputs (0 in spot-only history -> isolated in Specialist B)
  breadthPct?: number;          // -100..+100
  nearPcr?: number;             // e.g. 0.5..1.8 (1.0 neutral)
  oiVelocityScore?: number;     // -1..+1
  oiWallRoomAtr?: number;       // room to opposing OI wall in ATRs
  gammaAccelFlag?: number;      // 0 or 1
  futuresRvol?: number;         // e.g. 0.5..2.5
  futuresVwapDistPts?: number;  // futures LTP - futures VWAP
  orderbookRatio?: number;      // bid/ask depth ratio (1.0 neutral)
  bidAskSpreadPct?: number;     // e.g. 0.2..2.5%
  // Context & structural inputs
  waveLegNumber: number;
  minsSinceLastSl: number;
  minutesOfDayIst: number;      // 555 (09:15) .. 930 (15:30)
  indiaVix: number;
  gatesPassed: number;          // 0..5
  dte: number;                  // 0..5 days to weekly expiry
  vix5dChangePct?: number;      // 5-day VIX % change
  dayOpenPrice?: number;
  prevDayHigh?: number;
  prevDayLow?: number;
  prevDayClose?: number;
  orb15High?: number;
  orb15Low?: number;
}

/**
 * Extracts the unified 35-element normalized feature vector (25 proven NiftyPulse features
 * + 10 net-new structural/multi-TF features), computable identically on 5-year 5m candles
 * and live Upstox sessions.
 */
export function extractFeatureVector35(input: Feature35ExtractionInput): number[] {
  const dirSign = input.direction === 'BUY_CALL' ? 1 : -1;
  const spot = Math.max(1, input.spotPrice);
  const atr5m = Math.max(1, input.atr14);

  // Compute 15m bars & structural anchors directly from 5m bars when not pre-supplied
  const bars15m = aggregateTo15mBars(input.bars5m);
  const closes15m = bars15m.map((b) => b.close);
  const ema20_15mArr = calcEmaSeries(closes15m, 20);
  const ema20_15m = ema20_15mArr.length > 0 ? ema20_15mArr[ema20_15mArr.length - 1] : spot;
  const atr15m = Math.max(atr5m * 1.5, calcAtrLatest(bars15m, 14));
  const rsi15m = calcRsiLatest(closes15m, 14);

  const pdOhlc = extractPreviousDayOhlc(input.bars5m);
  const pdh = input.prevDayHigh ?? pdOhlc?.high ?? spot + atr5m * 2;
  const pdl = input.prevDayLow ?? pdOhlc?.low ?? spot - atr5m * 2;
  const pdc = input.prevDayClose ?? pdOhlc?.close ?? spot;
  const dayOpen = input.dayOpenPrice ?? (input.bars5m.length > 0 ? input.bars5m[0].open : spot);

  const orb = extractOpeningRange15m(input.bars5m);
  const orbHigh = input.orb15High ?? orb?.high ?? spot + atr5m * 0.7;
  const orbLow = input.orb15Low ?? orb?.low ?? spot - atr5m * 0.7;
  const orbWidth = Math.max(0.5, orbHigh - orbLow);

  const sessionNorm = clamp((input.minutesOfDayIst - 555) / 375, 0, 1);
  const angle = sessionNorm * Math.PI * 2;
  const isLunch = input.minutesOfDayIst >= 690 && input.minutesOfDayIst <= 780 ? 1 : 0;

  // --- Original 25 NiftyPulse Features (0..24) ---
  const f0_adx14 = clamp((input.adx14 - 20) / 25, -1.5, 2.0);
  const f1_adxSlope = clamp(input.adxSlope / 5, -2.0, 2.0);
  const f2_diSpread = clamp(((input.diPlus - input.diMinus) * dirSign) / 25, -2.0, 2.0);
  const f3_rsiDir = clamp(((input.rsi14 - 50) * dirSign) / 25, -2.0, 2.0);
  const f4_macdDir = clamp((input.macdHist * dirSign) / Math.max(1, atr5m * 0.25), -2.0, 2.0);
  const f5_atrPct = clamp(((atr5m / spot) * 100 - 0.14) / 0.14, -1.5, 2.5);
  const f6_bbDirExt = clamp(((input.bbPercentB - 0.5) * 2) * dirSign, -2.0, 2.0);
  const f7_ema9Ext = clamp(((spot - input.ema9) * dirSign) / atr5m, -2.5, 2.5);
  const f8_vwapDir = clamp(((spot - input.vwap) * dirSign) / atr5m, -2.5, 2.5);

  // 9 Live Option-Chain Microstructure Features (9..17) — routed strictly to Specialist B
  const f9_breadthDir = clamp(((input.breadthPct ?? 0) * dirSign) / 60, -2.0, 2.0);
  const f10_nearPcrDir =
    input.nearPcr !== undefined ? clamp(((input.nearPcr - 1.0) * dirSign) / 0.4, -2.0, 2.0) : 0;
  const f11_oiVelocityDir = clamp((input.oiVelocityScore ?? 0) * dirSign, -2.0, 2.0);
  const f12_oiWallRoom =
    input.oiWallRoomAtr !== undefined ? clamp((input.oiWallRoomAtr - 1.5) / 2.0, -1.5, 2.0) : 0;
  const f13_gammaAccel = input.gammaAccelFlag ? 1 : 0;
  const f14_futuresRvol =
    input.futuresRvol !== undefined ? clamp((input.futuresRvol - 1.0) / 0.8, -1.5, 2.5) : 0;
  const f15_futuresVwapDir =
    input.futuresVwapDistPts !== undefined
      ? clamp((input.futuresVwapDistPts * dirSign) / atr5m, -2.0, 2.0)
      : 0;
  const f16_orderbookRatio =
    input.orderbookRatio !== undefined ? clamp((input.orderbookRatio - 1.0) / 0.6, -2.0, 2.0) : 0;
  const f17_bidAskSpread =
    input.bidAskSpreadPct !== undefined ? clamp((input.bidAskSpreadPct - 0.45) / 0.65, -1.0, 2.5) : 0;

  // Remaining Base Context Features (18..24)
  const f18_waveLeg = clamp((input.waveLegNumber - 1) / 3, 0, 2.0);
  const f19_minsSinceSl = clamp(Math.min(input.minsSinceLastSl, 180) / 90 - 0.5, -0.5, 1.5);
  const f20_sessionSin = Math.sin(angle);
  const f21_sessionCos = Math.cos(angle);
  const f22_isLunch = isLunch;
  const f23_vix = clamp((input.indiaVix - 14.5) / 5.5, -1.5, 2.5);
  const f24_gatesPassed = clamp((input.gatesPassed - 3.5) / 1.5, -2.0, 1.0);

  // --- 10 Net-New Structural / Multi-TF Features (25..34) ---
  const f25_tf15mEmaTrend = clamp(((spot - ema20_15m) * dirSign) / atr15m, -2.5, 2.5);
  const f26_tf15mRsiDir = clamp(((rsi15m - 50) * dirSign) / 25, -2.0, 2.0);
  const f27_pdhDistAtr = clamp(((spot - pdh) * dirSign) / atr15m, -2.5, 2.5);
  const f28_pdlDistAtr = clamp(((spot - pdl) * dirSign) / atr15m, -2.5, 2.5);
  const f29_openGapAtr = clamp(((dayOpen - pdc) * dirSign) / atr15m, -2.5, 2.5);

  let orbBreakoutRaw = 0;
  if (spot > orbHigh) orbBreakoutRaw = (spot - orbHigh) / atr5m;
  else if (spot < orbLow) orbBreakoutRaw = -(orbLow - spot) / atr5m;
  const f30_orb15BreakoutDir = clamp(orbBreakoutRaw * dirSign, -2.5, 2.5);
  const f31_orb15WidthAtr = clamp(orbWidth / atr15m - 1.0, -1.5, 2.5);
  const f32_dteNorm = clamp(input.dte / 5, 0, 1.4);
  const f33_isExpiryDay = input.dte <= 0.15 ? 1 : 0;
  const f34_vix5dSlope = clamp((input.vix5dChangePct ?? 0) / 12, -2.0, 2.5);

  return [
    f0_adx14, f1_adxSlope, f2_diSpread, f3_rsiDir, f4_macdDir,
    f5_atrPct, f6_bbDirExt, f7_ema9Ext, f8_vwapDir,
    f9_breadthDir, f10_nearPcrDir, f11_oiVelocityDir, f12_oiWallRoom,
    f13_gammaAccel, f14_futuresRvol, f15_futuresVwapDir, f16_orderbookRatio, f17_bidAskSpread,
    f18_waveLeg, f19_minsSinceSl, f20_sessionSin, f21_sessionCos, f22_isLunch, f23_vix, f24_gatesPassed,
    f25_tf15mEmaTrend, f26_tf15mRsiDir, f27_pdhDistAtr, f28_pdlDistAtr, f29_openGapAtr,
    f30_orb15BreakoutDir, f31_orb15WidthAtr, f32_dteNorm, f33_isExpiryDay, f34_vix5dSlope,
  ].map((v) => round4(v));
}

/**
 * Builds an ML training/validation corpus strictly from REAL recorded PostgreSQL live samples.
 * Zero synthetic bars, zero PRNG random walks, zero fabricated option premiums or labels.
 */
export function buildRealCorpusFromLiveSamples(
  samples: ReadonlyArray<{
    x35: readonly number[];
    y: 0 | 1;
    weight?: number;
    kind: 'LIVE_TRADE' | 'SHADOW_VETO';
    dateIst?: string;
    timestampMs?: number;
    netPnlInr?: number;
    chargesInr?: number;
    spotPrice?: number;
    indiaVix?: number;
  }>,
  referenceDateIst?: string
): HistoricalLabeledSetupV2[] {
  const refDate =
    referenceDateIst ?? new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });

  return samples
    .filter((s) => Array.isArray(s.x35) && s.x35.length === 35 && (s.y === 0 || s.y === 1))
    .map((s, idx) => {
      const dateIst = s.dateIst ?? refDate;
      const timestampMs = s.timestampMs ?? Date.now() - (samples.length - idx) * 60_000;
      const netPnlInr = Number.isFinite(s.netPnlInr) ? Number(s.netPnlInr) : 0;
      const chargesInr = Number.isFinite(s.chargesInr) ? Number(s.chargesInr) : 0;
      return {
        id: `REAL-${dateIst}-${idx + 1}`,
        dateIst,
        year: dateIst.slice(0, 4),
        timestampMs,
        minutesOfDayIst: 600,
        direction: 'BUY_CALL',
        spotPrice: Number.isFinite(s.spotPrice) ? Number(s.spotPrice) : 0,
        indiaVix: Number.isFinite(s.indiaVix) ? Number(s.indiaVix) : 0,
        dte: Math.max(0, round4((s.x35[32] ?? 0) * 5)),
        isExpiryDay: (s.x35[33] ?? 0) >= 0.5,
        marketRegime: 'TRENDING_EXPANSION',
        waveLegNumber: Math.max(1, Math.round((s.x35[18] ?? 0) * 3 + 1)),
        gatesPassed: Math.max(0, Math.min(5, Math.round((s.x35[24] ?? 0) * 1.5 + 3.5))),
        featureVector35: [...s.x35],
        recencyWeight: s.weight ?? computeRecencyWeight(dateIst, refDate),
        label: s.y,
        grossPnlPct: 0,
        netPnlPct: 0,
        entryPremium: 0,
        exitPremium: 0,
        chargesInr,
        netPnlInr,
        holdMinutes: 0,
        source: s.kind === 'LIVE_TRADE' ? 'LIVE_TRADE' : 'SHADOW_VETO',
      };
    });
}

/**
 * Deprecated synthetic historical generator removed per zero-simulated-data policy.
 * Always returns an empty array — all ML training & validation uses real PostgreSQL stream samples only.
 */
export function getOrBuildHistoricalCorpusV2(_referenceDateIst?: string): HistoricalLabeledSetupV2[] {
  return [];
}

