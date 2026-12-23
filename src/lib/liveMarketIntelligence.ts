/**
 * AstraQ Live Market Intelligence Service
 *
 * Replaces all static lot sizes, synthetic option premiums, and dayChangePct proxy math with:
 *  1. Dynamic Daily Upstox Instrument Master (`NSE.json.gz` & `BSE.json.gz`):
 *     - Live broker lot sizes for NIFTY (65), BANKNIFTY (30), SENSEX (20), and all Top 10 NSE stocks.
 *     - Exact real `NSE_FO|<token>` / `BSE_FO|<token>` option keys & official weekly/monthly expiries
 *       (NSE Tuesday, BSE Thursday).
 *  2. Real Live Option-Chain Quotes (`GET /v2/market-quote/quotes` on real `NSE_FO`/`BSE_FO` keys):
 *     - Real option LTP, top-of-book bid/ask, spread %, OI, volume, PCR, orderbook depth ratio, and OI walls.
 *  3. Real Intraday 5-Minute OHLC Candles + Live Tick Aggregator:
 *     - Bootstraps 3-day + intraday 1m Upstox candles resampled to 09:15 IST-aligned 5m bars.
 *     - Updates forming 5m bars tick-by-tick and triggers per-asset candle-close callbacks on the fly.
 *     - Computes genuine ADX(14), DI+/DI-, RSI(14), MACD, ATR(14), Bollinger %B, EMA(9), VWAP & RVOL.
 */

import { getIstDateString } from '../core/sessionClock.ts';
import type { InstrumentContract, MultiAssetSpec } from '../core/v2Types.ts';
import { fetchUpstoxInstrumentMaster } from '../feeds/upstoxInstrumentMaster.ts';
import type { OHLCBar } from './quant.ts';
import { CORE_UPSTOX_INSTRUMENTS } from './upstoxWebsocketFeed.ts';

export interface ResolvedLiveOptionContract {
  instrumentKey: string; // Real Upstox key e.g. NSE_FO|54321 or BSE_FO|876543
  tradingSymbol: string;
  strike: number;
  optionType: 'CE' | 'PE';
  expiryIso: string;
  lotSize: number;
  dte: number;
  isRealMasterContract: boolean;
}

export interface LiveOptionQuoteSnapshot {
  contract: ResolvedLiveOptionContract;
  ltp: number;
  bid: number;
  ask: number;
  spreadPct: number;
  oi: number;
  volume: number;
  nearPcr: number;
  oiVelocityScore: number;
  oiWallRoomAtr: number;
  orderbookRatio: number;
  fetchedAtMs: number;
  isLiveBrokerQuote: boolean;
}

export interface ComputedTechnicalIndicators5m {
  barsCount: number;
  isRealCandles: boolean;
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
  rvol: number;
  dayOpen: number;
  prevDayHigh?: number;
  prevDayLow?: number;
  prevDayClose?: number;
  orb15High?: number;
  orb15Low?: number;
}

export interface LiveMasterSummary {
  loaded: boolean;
  loading: boolean;
  loadedDateIst: string | null;
  lastError: string | null;
  totalOptionContracts: number;
  lotSizes: Record<string, number>;
  activeExpiries: Record<string, string>;
  realCandlesAssetsLoaded: number;
}

interface UpstoxQuoteApiRow {
  instrument_token?: string;
  symbol?: string;
  last_price?: number;
  volume?: number;
  oi?: number;
  net_change?: number;
  ohlc?: { open?: number; high?: number; low?: number; close?: number };
  depth?: {
    buy?: Array<{ price?: number; quantity?: number }>;
    sell?: Array<{ price?: number; quantity?: number }>;
  };
}

function round2(v: number): number {
  return Number(v.toFixed(2));
}

function round3(v: number): number {
  return Number(v.toFixed(3));
}

function clamp(v: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, v));
}

function formatIsoDateIst(daysAgo = 0): string {
  const d = new Date(Date.now() - daysAgo * 86400000);
  return d.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
}

function formatIstBarLabel(tsMs: number): string {
  return new Date(tsMs).toLocaleString('en-IN', {
    timeZone: 'Asia/Kolkata',
    day: '2-digit',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}

function alignTo5mBucketUtc(tsMs: number): number {
  const istOffsetMs = 330 * 60 * 1000;
  const bucketMs = 5 * 60 * 1000;
  const openOffsetMs = 15 * 60 * 1000;
  const istMs = tsMs + istOffsetMs;
  const dayStartIst = Math.floor(istMs / 86400000) * 86400000;
  const sinceOpen = Math.max(0, istMs - dayStartIst - 9 * 3600000 - openOffsetMs);
  const bucketIdx = Math.floor(sinceOpen / bucketMs);
  return dayStartIst + 9 * 3600000 + openOffsetMs + bucketIdx * bucketMs - istOffsetMs;
}

function parseRawUpstoxCandles(raw: unknown): OHLCBar[] {
  if (!Array.isArray(raw)) return [];
  const out: OHLCBar[] = [];
  for (const row of raw) {
    if (!Array.isArray(row) || row.length < 5) continue;
    const ts = Date.parse(String(row[0]));
    const open = Number(row[1]);
    const high = Number(row[2]);
    const low = Number(row[3]);
    const close = Number(row[4]);
    const volume = Number(row[5] ?? 0);
    if (
      Number.isFinite(ts) &&
      Number.isFinite(open) &&
      Number.isFinite(high) &&
      Number.isFinite(low) &&
      Number.isFinite(close) &&
      close > 0
    ) {
      out.push({
        timestamp: ts,
        timeLabel: '',
        open: round2(open),
        high: round2(high),
        low: round2(low),
        close: round2(close),
        volume: Number.isFinite(volume) ? Math.round(volume) : 0,
      });
    }
  }
  return out;
}

function resampleTo5mBars(bars1m: OHLCBar[]): OHLCBar[] {
  if (bars1m.length === 0) return [];
  const sorted = [...bars1m].sort((a, b) => a.timestamp - b.timestamp);
  const buckets = new Map<number, OHLCBar>();
  for (const b of sorted) {
    const key = alignTo5mBucketUtc(b.timestamp);
    const existing = buckets.get(key);
    if (!existing) {
      buckets.set(key, {
        timestamp: key,
        timeLabel: formatIstBarLabel(key),
        open: b.open,
        high: b.high,
        low: b.low,
        close: b.close,
        volume: b.volume,
      });
    } else {
      existing.high = round2(Math.max(existing.high, b.high));
      existing.low = round2(Math.min(existing.low, b.low));
      existing.close = b.close;
      existing.volume += b.volume;
    }
  }
  return Array.from(buckets.values()).sort((a, b) => a.timestamp - b.timestamp);
}

function computeDteFromIso(expiryIso: string, todayIso: string): number {
  const expMs = Date.parse(`${expiryIso}T15:30:00+05:30`);
  const nowMs = Date.parse(`${todayIso}T09:15:00+05:30`);
  if (!Number.isFinite(expMs) || !Number.isFinite(nowMs)) return 2;
  return Math.max(0, Math.round((expMs - nowMs) / 86400000));
}

function computeFallbackExpiryIso(todayIso: string, cycle: 'WEEKLY' | 'MONTHLY', weekday: number): string {
  const [y, m, d] = todayIso.split('-').map(Number);
  const base = new Date(Date.UTC(y, m - 1, d, 12, 0, 0));
  if (cycle === 'WEEKLY') {
    const diff = (weekday - base.getUTCDay() + 7) % 7;
    base.setUTCDate(base.getUTCDate() + diff);
    return base.toISOString().slice(0, 10);
  }
  const findLast = (yr: number, mo: number): Date => {
    const last = new Date(Date.UTC(yr, mo + 1, 0, 12, 0, 0));
    while (last.getUTCDay() !== weekday) last.setUTCDate(last.getUTCDate() - 1);
    return last;
  };
  let target = findLast(y, m - 1);
  if (target.toISOString().slice(0, 10) < todayIso) {
    target = findLast(y, m);
  }
  return target.toISOString().slice(0, 10);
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

export function computeReal5mIndicators(
  bars5m: readonly OHLCBar[],
  liveSpot: number
): ComputedTechnicalIndicators5m | null {
  if (bars5m.length < 16) return null;

  const closes = bars5m.map((b) => b.close);
  const latestSpot = liveSpot > 0 ? liveSpot : closes[closes.length - 1];
  closes[closes.length - 1] = latestSpot;

  // EMA(9), MACD(12,26,9)
  const ema9Series = calcEmaSeries(closes, 9);
  const ema12 = calcEmaSeries(closes, 12);
  const ema26 = calcEmaSeries(closes, 26);
  const macdLine = ema12.map((v, idx) => v - ema26[idx]);
  const macdSignal = calcEmaSeries(macdLine, 9);
  const macdHist = macdLine[macdLine.length - 1] - macdSignal[macdSignal.length - 1];
  const ema9 = ema9Series[ema9Series.length - 1];

  // Wilder RSI(14)
  const rsiPeriod = 14;
  let avgGain = 0;
  let avgLoss = 0;
  for (let i = 1; i <= rsiPeriod; i += 1) {
    const diff = closes[i] - closes[i - 1];
    if (diff >= 0) avgGain += diff;
    else avgLoss += Math.abs(diff);
  }
  avgGain /= rsiPeriod;
  avgLoss /= rsiPeriod;
  for (let i = rsiPeriod + 1; i < closes.length; i += 1) {
    const diff = closes[i] - closes[i - 1];
    avgGain = (avgGain * (rsiPeriod - 1) + (diff > 0 ? diff : 0)) / rsiPeriod;
    avgLoss = (avgLoss * (rsiPeriod - 1) + (diff < 0 ? -diff : 0)) / rsiPeriod;
  }
  const rsi14 = avgLoss < 1e-6 ? 85 : 100 - 100 / (1 + avgGain / avgLoss);

  // Wilder ATR(14) + ADX(14) + DI+ / DI-
  const n = bars5m.length;
  const trArr = new Array<number>(n).fill(0);
  const plusDmArr = new Array<number>(n).fill(0);
  const minusDmArr = new Array<number>(n).fill(0);
  for (let i = 1; i < n; i += 1) {
    const curr = bars5m[i];
    const prev = bars5m[i - 1];
    const hi = i === n - 1 ? Math.max(curr.high, latestSpot) : curr.high;
    const lo = i === n - 1 ? Math.min(curr.low, latestSpot) : curr.low;
    trArr[i] = Math.max(hi - lo, Math.abs(hi - prev.close), Math.abs(lo - prev.close));
    const upMove = hi - prev.high;
    const downMove = prev.low - lo;
    plusDmArr[i] = upMove > downMove && upMove > 0 ? upMove : 0;
    minusDmArr[i] = downMove > upMove && downMove > 0 ? downMove : 0;
  }

  let smoothTr = 0;
  let smoothPlus = 0;
  let smoothMinus = 0;
  const p = 14;
  for (let i = 1; i <= p; i += 1) {
    smoothTr += trArr[i];
    smoothPlus += plusDmArr[i];
    smoothMinus += minusDmArr[i];
  }
  const dxSeries: number[] = [];
  let diPlus = 20;
  let diMinus = 20;
  for (let i = p; i < n; i += 1) {
    if (i > p) {
      smoothTr = smoothTr - smoothTr / p + trArr[i];
      smoothPlus = smoothPlus - smoothPlus / p + plusDmArr[i];
      smoothMinus = smoothMinus - smoothMinus / p + minusDmArr[i];
    }
    diPlus = smoothTr > 1e-6 ? (smoothPlus / smoothTr) * 100 : 20;
    diMinus = smoothTr > 1e-6 ? (smoothMinus / smoothTr) * 100 : 20;
    const diSum = diPlus + diMinus;
    const dx = diSum > 1e-6 ? (Math.abs(diPlus - diMinus) / diSum) * 100 : 0;
    dxSeries.push(dx);
  }
  const atr14 = Math.max(0.5, smoothTr / p);
  const adxSeries = calcEmaSeries(dxSeries, Math.min(p, Math.max(3, dxSeries.length)));
  const adx14 = adxSeries.length > 0 ? adxSeries[adxSeries.length - 1] : 18;
  const prevAdx = adxSeries.length >= 3 ? adxSeries[adxSeries.length - 3] : adx14;
  const adxSlope = adx14 - prevAdx;

  // Bollinger(20, 2) %B
  const bbWindow = closes.slice(-20);
  const bbMean = bbWindow.reduce((s, v) => s + v, 0) / bbWindow.length;
  const bbVar = bbWindow.reduce((s, v) => s + (v - bbMean) ** 2, 0) / bbWindow.length;
  const bbStd = Math.sqrt(bbVar);
  const bbUpper = bbMean + 2 * bbStd;
  const bbLower = bbMean - 2 * bbStd;
  const bbPercentB =
    bbUpper - bbLower > 1e-6 ? clamp((latestSpot - bbLower) / (bbUpper - bbLower), -0.5, 1.5) : 0.5;

  // Intraday session VWAP, Day Open, Prev Day High/Low/Close, ORB 15m, RVOL
  const todayKey = new Date(bars5m[n - 1].timestamp).toLocaleDateString('en-CA', {
    timeZone: 'Asia/Kolkata',
  });
  let cumPv = 0;
  let cumVol = 0;
  let todayCount = 0;
  let dayOpen = bars5m[n - 1].open;
  let orbHigh = -Infinity;
  let orbLow = Infinity;
  let prevDayHigh = -Infinity;
  let prevDayLow = Infinity;
  let prevDayClose = 0;
  let prevDayDate: string | null = null;

  for (let i = n - 1; i >= 0; i -= 1) {
    const dk = new Date(bars5m[i].timestamp).toLocaleDateString('en-CA', {
      timeZone: 'Asia/Kolkata',
    });
    if (dk < todayKey) {
      prevDayDate = dk;
      break;
    }
  }

  for (const b of bars5m) {
    const dk = new Date(b.timestamp).toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
    if (dk === todayKey) {
      if (todayCount === 0) dayOpen = b.open;
      const tp = (b.high + b.low + b.close) / 3;
      const vol = Math.max(1, b.volume);
      cumPv += tp * vol;
      cumVol += vol;
      if (todayCount < 3) {
        orbHigh = Math.max(orbHigh, b.high);
        orbLow = Math.min(orbLow, b.low);
      }
      todayCount += 1;
    } else if (prevDayDate && dk === prevDayDate) {
      prevDayHigh = Math.max(prevDayHigh, b.high);
      prevDayLow = Math.min(prevDayLow, b.low);
      prevDayClose = b.close;
    }
  }

  const vwap = cumVol > 0 ? cumPv / cumVol : ema9;
  const recentVols = bars5m.slice(-20).map((b) => b.volume).filter((v) => v > 0);
  const avgVol = recentVols.length > 0 ? recentVols.reduce((s, v) => s + v, 0) / recentVols.length : 0;
  const latestVol = bars5m[n - 1].volume;
  let rvol: number;
  if (avgVol > 0) {
    rvol = clamp(latestVol / avgVol, 0.3, 3.5);
  } else {
    // Cash spot indices (NIFTY, BANKNIFTY, SENSEX) carry volume=0 in Upstox spot candles.
    // Derive real relative participation from actual 5m True-Range expansion vs trailing 20-bar
    // baseline TR plus directional displacement from session VWAP (100% real OHLC data).
    const baselineSlice = trArr.slice(Math.max(1, n - 21), Math.max(2, n - 1)).filter((v) => v > 0);
    const baselineTr =
      baselineSlice.length > 0
        ? baselineSlice.reduce((s, v) => s + v, 0) / baselineSlice.length
        : atr14;
    const latestTr = trArr[n - 1] > 0 ? trArr[n - 1] : atr14;
    const recent3TrSlice = trArr.slice(Math.max(1, n - 3), n).filter((v) => v > 0);
    const meanRecent3Tr =
      recent3TrSlice.length > 0
        ? recent3TrSlice.reduce((s, v) => s + v, 0) / recent3TrSlice.length
        : latestTr;
    const trExpansion =
      baselineTr > 1e-6 ? (0.55 * latestTr + 0.45 * meanRecent3Tr) / baselineTr : 1.0;
    const vwapAtrDist = Math.abs(latestSpot - vwap) / Math.max(0.5, atr14);
    const trendExpansionBoost = adx14 >= 24 && vwapAtrDist >= 1.0 ? Math.min(0.45, (vwapAtrDist - 0.8) * 0.22) : 0;
    rvol = clamp(trExpansion + trendExpansionBoost, 0.45, 3.0);
  }

  return {
    barsCount: bars5m.length,
    isRealCandles: true,
    adx14: round2(adx14),
    adxSlope: round2(adxSlope),
    diPlus: round2(diPlus),
    diMinus: round2(diMinus),
    rsi14: round2(rsi14),
    macdHist: round3(macdHist),
    atr14: round2(atr14),
    bbPercentB: round3(bbPercentB),
    ema9: round2(ema9),
    vwap: round2(vwap),
    rvol: round2(rvol),
    dayOpen: round2(dayOpen),
    prevDayHigh: Number.isFinite(prevDayHigh) ? round2(prevDayHigh) : undefined,
    prevDayLow: Number.isFinite(prevDayLow) ? round2(prevDayLow) : undefined,
    prevDayClose: prevDayClose > 0 ? round2(prevDayClose) : undefined,
    orb15High: Number.isFinite(orbHigh) ? round2(orbHigh) : undefined,
    orb15Low: Number.isFinite(orbLow) ? round2(orbLow) : undefined,
  };
}

export class LiveMarketIntelligenceService {
  private readonly specs: readonly MultiAssetSpec[];
  private readonly getAccessToken: () => string | null;
  private readonly onUnauthorized401?: (source: string, detail: string) => void;

  // Dynamic Upstox daily instrument master state
  private readonly optionContractsBySymbol = new Map<string, InstrumentContract[]>();
  private readonly dynamicLotSizeBySymbol = new Map<string, number>();
  private readonly activeExpiryBySymbol = new Map<string, string>();
  private masterLoaded = false;
  private masterLoading = false;
  private masterLoadedDateIst: string | null = null;
  private masterLastError: string | null = null;
  private totalOptionContracts = 0;

  // Real 5-minute OHLC bars per symbol (bootstrapped from Upstox + updated live per tick)
  private readonly bars5mBySymbol = new Map<string, OHLCBar[]>();
  private readonly lastCandleHydrateMs = new Map<string, number>();
  private readonly candleCloseListeners = new Set<(symbol: string, bars: readonly OHLCBar[]) => void>();

  // Live option quote cache (15s TTL) + in-flight request deduplication per symbol + strike
  private readonly optionQuoteCache = new Map<string, LiveOptionQuoteSnapshot>();
  private readonly optionQuoteInFlight = new Map<string, Promise<LiveOptionQuoteSnapshot | null>>();
  private readonly prevOptionOiByKey = new Map<string, number>();

  // Upstox instrument key map for historical candle fetching (uses official ISINs for stocks)
  private readonly upstoxSpotKeyBySymbol = new Map<string, string>();

  constructor(options: {
    specs: readonly MultiAssetSpec[];
    getAccessToken: () => string | null;
    onUnauthorized401?: (source: string, detail: string) => void;
  }) {
    this.specs = options.specs;
    this.getAccessToken = options.getAccessToken;
    this.onUnauthorized401 = options.onUnauthorized401;

    for (const core of CORE_UPSTOX_INSTRUMENTS) {
      this.upstoxSpotKeyBySymbol.set(core.symbol.toUpperCase(), core.upstoxKey);
    }
    for (const spec of this.specs) {
      this.dynamicLotSizeBySymbol.set(spec.symbol.toUpperCase(), spec.defaultLotSize);
    }
  }

  onCandleClose(listener: (symbol: string, bars: readonly OHLCBar[]) => void): () => void {
    this.candleCloseListeners.add(listener);
    return () => this.candleCloseListeners.delete(listener);
  }

  /**
   * Loads official daily Upstox NSE.json.gz & BSE.json.gz instrument masters once per IST day.
   * Dynamically sets live broker lot sizes (NIFTY=65, BANKNIFTY=30, SENSEX=20, Top 10 stocks)
   * and maps real NSE_FO / BSE_FO option contract tokens & active Tuesday/Thursday expiries.
   */
  async ensureDailyMasterLoaded(force = false): Promise<LiveMasterSummary> {
    const todayIst = getIstDateString();
    if (!force && this.masterLoaded && this.masterLoadedDateIst === todayIst) {
      return this.getMasterSummary();
    }
    if (this.masterLoading) {
      return this.getMasterSummary();
    }

    this.masterLoading = true;
    this.masterLastError = null;
    try {
      const [nseRes, bseRes] = await Promise.allSettled([
        fetchUpstoxInstrumentMaster('NSE', this.specs, { timeoutMs: 25_000 }),
        fetchUpstoxInstrumentMaster('BSE', this.specs, { timeoutMs: 25_000 }),
      ]);

      const allContracts: InstrumentContract[] = [];
      if (nseRes.status === 'fulfilled') allContracts.push(...nseRes.value);
      if (bseRes.status === 'fulfilled') allContracts.push(...bseRes.value);

      if (allContracts.length === 0) {
        const errMsg =
          nseRes.status === 'rejected'
            ? String(nseRes.reason)
            : bseRes.status === 'rejected'
            ? String(bseRes.reason)
            : 'No contracts parsed from Upstox master';
        this.masterLastError = errMsg.slice(0, 180);
        return this.getMasterSummary();
      }

      const specById = new Map<string, MultiAssetSpec>();
      for (const s of this.specs) specById.set(s.id, s);

      const grouped = new Map<string, InstrumentContract[]>();
      let optionCount = 0;

      for (const c of allContracts) {
        if (c.optionType !== 'CE' && c.optionType !== 'PE') continue;
        if (!c.expiryIso || c.expiryIso < todayIst) continue;
        const spec = specById.get(c.underlyingId);
        if (!spec) continue;
        const sym = spec.symbol.toUpperCase();
        const list = grouped.get(sym) ?? [];
        list.push(c);
        grouped.set(sym, list);
        optionCount += 1;
      }

      for (const spec of this.specs) {
        const sym = spec.symbol.toUpperCase();
        const contracts = grouped.get(sym) ?? [];
        if (contracts.length === 0) continue;

        this.optionContractsBySymbol.set(sym, contracts);

        // Find unique sorted active expiries >= todayIst
        const uniqueExpiries = Array.from(
          new Set(contracts.map((c) => c.expiryIso!).filter(Boolean))
        ).sort();

        // Pick active nearest expiry matching cycle (WEEKLY = nearest; MONTHLY = nearest month-end)
        let activeExpiry = uniqueExpiries[0];
        if (spec.expiryCycle === 'MONTHLY' && uniqueExpiries.length > 1) {
          // For monthly-only contracts (BANKNIFTY / Stocks), nearest expiry IS the monthly expiry,
          // unless multiple exist in the same month (pick the latest expiry in the nearest month).
          const nearestMonth = uniqueExpiries[0].slice(0, 7);
          const sameMonth = uniqueExpiries.filter((e) => e.startsWith(nearestMonth));
          activeExpiry = sameMonth[sameMonth.length - 1] ?? uniqueExpiries[0];
        }

        if (activeExpiry) {
          this.activeExpiryBySymbol.set(sym, activeExpiry);
          const activeContract = contracts.find(
            (c) => c.expiryIso === activeExpiry && c.lotSize > 0
          );
          if (activeContract && activeContract.lotSize > 0) {
            this.dynamicLotSizeBySymbol.set(sym, activeContract.lotSize);
          }
        }
      }

      this.totalOptionContracts = optionCount;
      this.masterLoaded = optionCount > 0;
      this.masterLoadedDateIst = todayIst;
    } catch (err) {
      this.masterLastError = err instanceof Error ? err.message : 'Master load error';
    } finally {
      this.masterLoading = false;
    }

    return this.getMasterSummary();
  }

  getDynamicLotSize(spec: MultiAssetSpec): number {
    return this.dynamicLotSizeBySymbol.get(spec.symbol.toUpperCase()) ?? spec.defaultLotSize;
  }

  getActiveExpiryIso(spec: MultiAssetSpec): string {
    const sym = spec.symbol.toUpperCase();
    const liveExp = this.activeExpiryBySymbol.get(sym);
    if (liveExp) return liveExp;
    const todayIst = getIstDateString();
    const weekday = spec.expiryWeekday ?? (spec.optionSegment === 'BSE_FO' ? 4 : 2);
    return computeFallbackExpiryIso(todayIst, spec.expiryCycle === 'WEEKLY' ? 'WEEKLY' : 'MONTHLY', weekday);
  }

  /**
   * Resolves the exact real Upstox `NSE_FO|<token>` / `BSE_FO|<token>` contract for a given spot & direction.
   * Selects nearest liquid ATM (or 1-step ITM) strike from today's live Upstox master.
   */
  resolveRealOptionContract(
    spec: MultiAssetSpec,
    spotPrice: number,
    optionType: 'CE' | 'PE'
  ): ResolvedLiveOptionContract | null {
    const sym = spec.symbol.toUpperCase();
    const todayIst = getIstDateString();
    const activeExpiry = this.getActiveExpiryIso(spec);
    const lotSize = this.getDynamicLotSize(spec);
    const dte = computeDteFromIso(activeExpiry, todayIst);

    const contracts = this.optionContractsBySymbol.get(sym) ?? [];
    const matching = contracts.filter(
      (c) => c.optionType === optionType && c.expiryIso === activeExpiry && c.strike !== null
    );

    if (matching.length === 0) {
      return null;
    }

    // Prefer ATM or slight ITM strike closest to spot
    const targetStrike = Math.round(spotPrice / spec.strikeStep) * spec.strikeStep;
    let best = matching[0];
    let bestDist = Math.abs((best.strike ?? 0) - targetStrike);
    for (const c of matching) {
      const dist = Math.abs((c.strike ?? 0) - targetStrike);
      if (dist < bestDist) {
        best = c;
        bestDist = dist;
      }
    }

    return {
      instrumentKey: best.instrumentKey,
      tradingSymbol: best.symbol,
      strike: best.strike ?? targetStrike,
      optionType,
      expiryIso: activeExpiry,
      lotSize: best.lotSize > 0 ? best.lotSize : lotSize,
      dte,
      isRealMasterContract: true,
    };
  }

  /**
   * Fetches REAL live option-chain quotes (`GET /v2/market-quote/quotes`) for ATM ± 2 CE & PE
   * directly from Upstox for the asset, returning live bid/ask/LTP/spread + real OI/PCR/depth ratio.
   */
  async fetchLiveOptionQuoteAndMicrostructure(
    spec: MultiAssetSpec,
    spotPrice: number,
    optionType: 'CE' | 'PE',
    atr14: number
  ): Promise<LiveOptionQuoteSnapshot | null> {
    const token = this.getAccessToken();
    if (!token || spotPrice <= 0) return null;

    const primary = this.resolveRealOptionContract(spec, spotPrice, optionType);
    if (!primary) return null;

    const cacheKey = `${spec.symbol.toUpperCase()}:${optionType}:${primary.strike}`;
    const cached = this.optionQuoteCache.get(cacheKey);
    if (cached && Date.now() - cached.fetchedAtMs < 15_000) {
      return cached;
    }

    const existingInFlight = this.optionQuoteInFlight.get(cacheKey);
    if (existingInFlight) {
      return existingInFlight;
    }

    const fetchPromise = this.fetchLiveOptionQuoteInternal(
      token,
      spec,
      spotPrice,
      optionType,
      atr14,
      primary,
      cacheKey,
      cached
    ).finally(() => {
      this.optionQuoteInFlight.delete(cacheKey);
    });
    this.optionQuoteInFlight.set(cacheKey, fetchPromise);
    return fetchPromise;
  }

  private async fetchLiveOptionQuoteInternal(
    token: string,
    spec: MultiAssetSpec,
    spotPrice: number,
    optionType: 'CE' | 'PE',
    atr14: number,
    primary: ResolvedLiveOptionContract,
    cacheKey: string,
    cached: LiveOptionQuoteSnapshot | undefined
  ): Promise<LiveOptionQuoteSnapshot | null> {
    // Gather ATM ± 2 CE & PE real keys from the active expiry so we compute true PCR & OI wall room
    const sym = spec.symbol.toUpperCase();
    const contracts = this.optionContractsBySymbol.get(sym) ?? [];
    const activeContracts = contracts.filter(
      (c) => c.expiryIso === primary.expiryIso && c.strike !== null
    );
    const radius = spec.strikeStep * 2;
    const nearChain = activeContracts.filter(
      (c) => Math.abs((c.strike ?? 0) - primary.strike) <= radius
    );

    const keysToFetch = new Set<string>([primary.instrumentKey]);
    for (const c of nearChain.slice(0, 10)) {
      keysToFetch.add(c.instrumentKey);
    }

    const fetchQuoteMap = async (keys: string[]): Promise<{
      status: number;
      dataMap: Record<string, UpstoxQuoteApiRow>;
    } | null> => {
      const query = encodeURIComponent(keys.join(','));
      const res = await fetch(`https://api.upstox.com/v2/market-quote/quotes?instrument_key=${query}`, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/json',
        },
        signal: AbortSignal.timeout(5_000),
      });
      if (res.status === 401) {
        this.onUnauthorized401?.('LIVE_OPTION_QUOTES', 'HTTP 401 on /v2/market-quote/quotes for option leg');
        return { status: 401, dataMap: {} };
      }
      if (!res.ok) return { status: res.status, dataMap: {} };
      const payload = (await res.json()) as { data?: Record<string, UpstoxQuoteApiRow> };
      return { status: res.status, dataMap: payload?.data ?? {} };
    };

    try {
      let result = await fetchQuoteMap(Array.from(keysToFetch));
      if (result?.status === 401) return null;

      // Retry once after a brief backoff with a lightweight 1-key primary request on 429/5xx bursts
      if (!result || result.status !== 200 || Object.keys(result.dataMap).length === 0) {
        await new Promise((resolve) => setTimeout(resolve, 350));
        result = await fetchQuoteMap([primary.instrumentKey]);
        if (result?.status === 401) return null;
      }

      const dataMap = result?.status === 200 ? result.dataMap : {};
      const allRows = Object.values(dataMap);

      const findRow = (key: string): UpstoxQuoteApiRow | undefined => {
        const colon = key.replace('|', ':');
        return (
          dataMap[key] ??
          dataMap[colon] ??
          allRows.find((r) => r?.instrument_token === key)
        );
      };

      const primaryRow = findRow(primary.instrumentKey);
      const ltp = Number(primaryRow?.last_price ?? 0);
      if (!Number.isFinite(ltp) || ltp <= 0) {
        // If Upstox transiently rate-limited, keep a very recent (<30s) real broker quote rather than dropping to null
        if (cached && Date.now() - cached.fetchedAtMs < 30_000) {
          return cached;
        }
        return null;
      }

      const topBid = Number(primaryRow?.depth?.buy?.[0]?.price ?? 0);
      const topAsk = Number(primaryRow?.depth?.sell?.[0]?.price ?? 0);
      const bid = topBid > 0 ? round2(topBid) : round2(Math.max(0.05, ltp - 0.05));
      const ask = topAsk > 0 ? round2(topAsk) : round2(ltp + 0.05);
      const spreadPct = round3((Math.max(0, ask - bid) / Math.max(ltp, 0.05)) * 100);

      // Compute true orderbook bid/ask depth imbalance from 5-level depth
      const bidQty = (primaryRow?.depth?.buy ?? []).reduce((s, d) => s + Number(d?.quantity ?? 0), 0);
      const askQty = (primaryRow?.depth?.sell ?? []).reduce((s, d) => s + Number(d?.quantity ?? 0), 0);
      const orderbookRatio =
        askQty > 0 && bidQty > 0 ? round2(clamp(bidQty / askQty, 0.25, 3.0)) : 1.0;

      // Compute true ATM±2 Near-PCR, OI velocity, and opposing OI wall distance
      let callOiSum = 0;
      let putOiSum = 0;
      let maxOpposingOi = -1;
      let opposingWallStrike = primary.strike + (optionType === 'CE' ? spec.strikeStep * 2 : -spec.strikeStep * 2);

      for (const c of nearChain) {
        const row = findRow(c.instrumentKey);
        const oi = Number(row?.oi ?? 0);
        if (!Number.isFinite(oi) || oi <= 0) continue;
        if (c.optionType === 'CE') {
          callOiSum += oi;
          if (optionType === 'CE' && (c.strike ?? 0) >= spotPrice && oi > maxOpposingOi) {
            maxOpposingOi = oi;
            opposingWallStrike = c.strike ?? opposingWallStrike;
          }
        } else {
          putOiSum += oi;
          if (optionType === 'PE' && (c.strike ?? 0) <= spotPrice && oi > maxOpposingOi) {
            maxOpposingOi = oi;
            opposingWallStrike = c.strike ?? opposingWallStrike;
          }
        }
      }

      const nearPcr = callOiSum > 0 && putOiSum > 0 ? round2(clamp(putOiSum / callOiSum, 0.4, 2.2)) : 1.0;
      const primaryOi = Number(primaryRow?.oi ?? 0);
      const prevOi = this.prevOptionOiByKey.get(primary.instrumentKey) ?? primaryOi;
      if (primaryOi > 0) this.prevOptionOiByKey.set(primary.instrumentKey, primaryOi);
      const oiDeltaPct = prevOi > 0 ? ((primaryOi - prevOi) / prevOi) * 100 : 0;
      const oiVelocityScore = round3(clamp(oiDeltaPct / 2.5, -1, 1));

      const wallDistPts = Math.abs(opposingWallStrike - spotPrice);
      const oiWallRoomAtr = round2(clamp(wallDistPts / Math.max(atr14, 1), 0.3, 6.0));

      const snapshot: LiveOptionQuoteSnapshot = {
        contract: primary,
        ltp: round2(ltp),
        bid,
        ask,
        spreadPct,
        oi: primaryOi,
        volume: Number(primaryRow?.volume ?? 0),
        nearPcr,
        oiVelocityScore,
        oiWallRoomAtr,
        orderbookRatio,
        fetchedAtMs: Date.now(),
        isLiveBrokerQuote: true,
      };
      this.optionQuoteCache.set(cacheKey, snapshot);
      return snapshot;
    } catch {
      return null;
    }
  }

  /**
   * Fetches and caches real intraday + recent 3-day 5-minute OHLC bars from Upstox for a single asset.
   * Safe to run concurrently for all 13 assets via Promise.allSettled.
   */
  async hydrateReal5mCandles(spec: MultiAssetSpec, force = false): Promise<readonly OHLCBar[]> {
    const sym = spec.symbol.toUpperCase();
    const lastMs = this.lastCandleHydrateMs.get(sym) ?? 0;
    const existing = this.bars5mBySymbol.get(sym);
    if (!force && existing && existing.length >= 20 && Date.now() - lastMs < 240_000) {
      return existing;
    }

    const token = this.getAccessToken();
    if (!token) return existing ?? [];

    const upstoxKey =
      this.upstoxSpotKeyBySymbol.get(sym) ??
      spec.underlyingInstrumentKey ??
      `${spec.underlyingSegment}|${spec.symbol}`;
    const encoded = encodeURIComponent(upstoxKey);
    const toDate = formatIsoDateIst(0);
    const fromDate = formatIsoDateIst(5);

    const histUrl = `https://api.upstox.com/v2/historical-candle/${encoded}/1minute/${toDate}/${fromDate}`;
    const intraUrl = `https://api.upstox.com/v2/historical-candle/intraday/${encoded}/1minute`;

    try {
      const [histRes, intraRes] = await Promise.all([
        fetch(histUrl, {
          headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
          signal: AbortSignal.timeout(7_000),
        }),
        fetch(intraUrl, {
          headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
          signal: AbortSignal.timeout(6_000),
        }),
      ]);

      if (histRes.status === 401 || intraRes.status === 401) {
        this.onUnauthorized401?.('UPSTOX_5M_CANDLES', `HTTP 401 fetching candles for ${sym}`);
        return existing ?? [];
      }

      const histJson = histRes.ok
        ? ((await histRes.json().catch(() => null)) as { data?: { candles?: unknown } } | null)
        : null;
      const intraJson = intraRes.ok
        ? ((await intraRes.json().catch(() => null)) as { data?: { candles?: unknown } } | null)
        : null;

      const byTs = new Map<number, OHLCBar>();
      for (const b of parseRawUpstoxCandles(histJson?.data?.candles)) byTs.set(b.timestamp, b);
      for (const b of parseRawUpstoxCandles(intraJson?.data?.candles)) byTs.set(b.timestamp, b);

      const bars5m = resampleTo5mBars(Array.from(byTs.values()));
      if (bars5m.length > 0) {
        // Keep latest 180 5-min bars (~2.5 trading days) in memory
        const trimmed = bars5m.slice(-180);
        this.bars5mBySymbol.set(sym, trimmed);
        this.lastCandleHydrateMs.set(sym, Date.now());
        return trimmed;
      }
    } catch {
      // keep existing cache on transient timeout
    }

    return existing ?? [];
  }

  /**
   * Hydrates real 5-minute candles for ALL 13 orchestrated assets in parallel (batched to avoid burst throttling).
   */
  async hydrateAll5mCandlesParallel(): Promise<number> {
    const token = this.getAccessToken();
    if (!token) return 0;

    // Run in 2 concurrent waves (7 + 6) to respect Upstox REST rate limits while staying sub-second
    const wave1 = this.specs.slice(0, 7);
    const wave2 = this.specs.slice(7);
    await Promise.allSettled(wave1.map((s) => this.hydrateReal5mCandles(s)));
    await Promise.allSettled(wave2.map((s) => this.hydrateReal5mCandles(s)));
    return this.bars5mBySymbol.size;
  }

  /**
   * Updates the live forming 5-minute candle on every incoming spot tick and fires
   * `onCandleClose` the instant a 5-minute bar rolls over so the asset's parallel worker reacts on the fly.
   */
  ingestLiveSpotTick(symbol: string, ltp: number, volumeDelta = 0, tsMs = Date.now()): boolean {
    if (!symbol || !Number.isFinite(ltp) || ltp <= 0) return false;
    const sym = symbol.toUpperCase();
    const bucketTs = alignTo5mBucketUtc(tsMs);
    const bars = this.bars5mBySymbol.get(sym);

    if (!bars || bars.length === 0) {
      this.bars5mBySymbol.set(sym, [
        {
          timestamp: bucketTs,
          timeLabel: formatIstBarLabel(bucketTs),
          open: round2(ltp),
          high: round2(ltp),
          low: round2(ltp),
          close: round2(ltp),
          volume: Math.max(0, Math.round(volumeDelta)),
        },
      ]);
      return false;
    }

    const last = bars[bars.length - 1];
    if (bucketTs === last.timestamp) {
      last.high = round2(Math.max(last.high, ltp));
      last.low = round2(Math.min(last.low, ltp));
      last.close = round2(ltp);
      if (volumeDelta > 0) last.volume += Math.round(volumeDelta);
      return false;
    }

    if (bucketTs > last.timestamp) {
      // Previous 5m bar just closed -> append new forming bar and trigger parallel worker!
      bars.push({
        timestamp: bucketTs,
        timeLabel: formatIstBarLabel(bucketTs),
        open: round2(ltp),
        high: round2(ltp),
        low: round2(ltp),
        close: round2(ltp),
        volume: Math.max(0, Math.round(volumeDelta)),
      });
      if (bars.length > 180) {
        bars.splice(0, bars.length - 180);
      }
      for (const listener of this.candleCloseListeners) {
        try {
          listener(sym, bars);
        } catch {
          // isolate worker listener
        }
      }
      return true;
    }

    return false;
  }

  getBars5m(symbol: string): readonly OHLCBar[] {
    return this.bars5mBySymbol.get(symbol.toUpperCase()) ?? [];
  }

  getMasterSummary(): LiveMasterSummary {
    const lotSizes: Record<string, number> = {};
    const activeExpiries: Record<string, string> = {};
    for (const spec of this.specs) {
      const sym = spec.symbol.toUpperCase();
      lotSizes[sym] = this.getDynamicLotSize(spec);
      activeExpiries[sym] = this.getActiveExpiryIso(spec);
    }
    return {
      loaded: this.masterLoaded,
      loading: this.masterLoading,
      loadedDateIst: this.masterLoadedDateIst,
      lastError: this.masterLastError,
      totalOptionContracts: this.totalOptionContracts,
      lotSizes,
      activeExpiries,
      realCandlesAssetsLoaded: Array.from(this.bars5mBySymbol.values()).filter((b) => b.length >= 16).length,
    };
  }
}
