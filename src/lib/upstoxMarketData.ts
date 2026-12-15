import type { OHLCBar } from './quant.ts';
import type { HeavyweightQuote } from './optionBuyingAgent.ts';

export interface UpstoxHeavyweightDef {
  symbol: string;
  name: string;
  weightPct: number;
  instrumentKey: string;
  isin: string;
}

export const UPSTOX_NIFTY_INDEX_KEY = 'NSE_INDEX|Nifty 50';
export const UPSTOX_INDIA_VIX_KEY = 'NSE_INDEX|India VIX';
export const UPSTOX_BANKNIFTY_KEY = 'NSE_INDEX|Nifty Bank';

export const UPSTOX_HEAVYWEIGHTS: UpstoxHeavyweightDef[] = [
  {
    symbol: 'HDFCBANK',
    name: 'HDFC Bank',
    weightPct: 12.1,
    instrumentKey: 'NSE_EQ|INE040A01034',
    isin: 'INE040A01034',
  },
  {
    symbol: 'RELIANCE',
    name: 'Reliance Ind.',
    weightPct: 9.4,
    instrumentKey: 'NSE_EQ|INE002A01018',
    isin: 'INE002A01018',
  },
  {
    symbol: 'ICICIBANK',
    name: 'ICICI Bank',
    weightPct: 8.6,
    instrumentKey: 'NSE_EQ|INE090A01021',
    isin: 'INE090A01021',
  },
  {
    symbol: 'INFY',
    name: 'Infosys',
    weightPct: 5.9,
    instrumentKey: 'NSE_EQ|INE009A01021',
    isin: 'INE009A01021',
  },
  {
    symbol: 'TCS',
    name: 'TCS',
    weightPct: 4.3,
    instrumentKey: 'NSE_EQ|INE467B01029',
    isin: 'INE467B01029',
  },
];

interface UpstoxQuoteEntry {
  instrument_token?: string;
  symbol?: string;
  last_price?: number;
  net_change?: number;
  ohlc?: {
    open?: number;
    high?: number;
    low?: number;
    close?: number;
  };
}

interface ParsedQuote {
  price: number;
  previousClose: number;
  change: number;
  changePct: number;
  dayHigh: number;
  dayLow: number;
}

async function fetchUpstoxJson(
  url: string,
  accessToken: string,
  timeoutMs = 7000
): Promise<{ ok: boolean; status: number; json: Record<string, unknown> | null }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const resp = await fetch(url, {
      signal: controller.signal,
      headers: {
        Accept: 'application/json',
        Authorization: `Bearer ${accessToken}`,
      },
    });
    const json = (await resp.json().catch(() => null)) as Record<string, unknown> | null;
    return { ok: resp.ok, status: resp.status, json };
  } catch {
    return { ok: false, status: 0, json: null };
  } finally {
    clearTimeout(timer);
  }
}

function parseQuoteEntry(entry?: UpstoxQuoteEntry): ParsedQuote | null {
  if (!entry || typeof entry.last_price !== 'number' || entry.last_price <= 0) {
    return null;
  }
  const price = Number(entry.last_price.toFixed(2));
  const ohlcClose = typeof entry.ohlc?.close === 'number' && entry.ohlc.close > 0 ? entry.ohlc.close : null;
  const netChange = typeof entry.net_change === 'number' && Number.isFinite(entry.net_change) ? entry.net_change : null;

  let previousClose = ohlcClose ?? (netChange !== null ? price - netChange : price);
  if (previousClose <= 0) previousClose = price;
  const change = Number((netChange !== null ? netChange : price - previousClose).toFixed(2));
  const changePct = Number(((change / Math.max(previousClose, 0.01)) * 100).toFixed(2));
  const dayHigh = Number((typeof entry.ohlc?.high === 'number' && entry.ohlc.high > 0 ? entry.ohlc.high : price).toFixed(2));
  const dayLow = Number((typeof entry.ohlc?.low === 'number' && entry.ohlc.low > 0 ? entry.ohlc.low : price).toFixed(2));

  return {
    price,
    previousClose: Number(previousClose.toFixed(2)),
    change,
    changePct,
    dayHigh,
    dayLow,
  };
}

function findQuoteByKey(
  dataMap: Record<string, UpstoxQuoteEntry>,
  instrumentKey: string,
  symbolHint?: string
): UpstoxQuoteEntry | undefined {
  const colonVariant = instrumentKey.replace('|', ':');
  if (dataMap[colonVariant]) return dataMap[colonVariant];
  if (dataMap[instrumentKey]) return dataMap[instrumentKey];

  const entries = Object.values(dataMap);
  const exactToken = entries.find((e) => e?.instrument_token === instrumentKey);
  if (exactToken) return exactToken;

  if (symbolHint) {
    const upper = symbolHint.toUpperCase();
    const bySym = entries.find(
      (e) =>
        (e?.symbol ?? '').toUpperCase() === upper ||
        (e?.instrument_token ?? '').toUpperCase().includes(upper)
    );
    if (bySym) return bySym;
  }
  return undefined;
}

export async function fetchUpstoxLiveQuotesBatch(
  accessToken: string,
  instrumentKeys: string[]
): Promise<{
  ok: boolean;
  isAuthError: boolean;
  dataMap: Record<string, UpstoxQuoteEntry>;
}> {
  const joined = instrumentKeys.map((k) => encodeURIComponent(k)).join(',');
  const url = `https://api.upstox.com/v2/market-quote/quotes?instrument_key=${joined}`;
  const res = await fetchUpstoxJson(url, accessToken, 6500);
  if (!res.ok) {
    return {
      ok: false,
      isAuthError: res.status === 401 || res.status === 403,
      dataMap: {},
    };
  }
  const dataMap = (res.json?.data as Record<string, UpstoxQuoteEntry> | undefined) ?? {};
  return { ok: Object.keys(dataMap).length > 0, isAuthError: false, dataMap };
}

export async function fetchUpstoxHeavyweightsAndBankNifty(accessToken: string): Promise<{
  ok: boolean;
  isAuthError: boolean;
  heavyweights: HeavyweightQuote[];
  bankNiftyPrice: number | null;
  bankNiftyChangePct: number | null;
  source: string;
}> {
  const keys = [UPSTOX_BANKNIFTY_KEY, ...UPSTOX_HEAVYWEIGHTS.map((h) => h.instrumentKey)];
  const batch = await fetchUpstoxLiveQuotesBatch(accessToken, keys);
  if (!batch.ok) {
    return {
      ok: false,
      isAuthError: batch.isAuthError,
      heavyweights: [],
      bankNiftyPrice: null,
      bankNiftyChangePct: null,
      source: 'Upstox heavyweight quotes unavailable',
    };
  }

  const bankEntry = findQuoteByKey(batch.dataMap, UPSTOX_BANKNIFTY_KEY, 'Nifty Bank');
  const bankParsed = parseQuoteEntry(bankEntry);

  const heavyweights: HeavyweightQuote[] = [];
  for (const def of UPSTOX_HEAVYWEIGHTS) {
    const entry = findQuoteByKey(batch.dataMap, def.instrumentKey, def.symbol);
    const parsed = parseQuoteEntry(entry);
    if (parsed) {
      heavyweights.push({
        symbol: def.symbol,
        name: def.name,
        weightPct: def.weightPct,
        price: parsed.price,
        changePct: parsed.changePct,
        status: parsed.changePct > 0.15 ? 'UP' : parsed.changePct < -0.15 ? 'DOWN' : 'FLAT',
      });
    }
  }

  return {
    ok: heavyweights.length >= 3,
    isAuthError: false,
    heavyweights,
    bankNiftyPrice: bankParsed?.price ?? null,
    bankNiftyChangePct: bankParsed?.changePct ?? null,
    source: `Upstox API v2 Live NSE Quotes (${heavyweights.length}/5 heavyweights${bankParsed ? ' + BankNifty' : ''})`,
  };
}

function formatIstBarLabel(tsMs: number, interval: string): string {
  const d = new Date(tsMs);
  if (interval === '1d') {
    return d.toLocaleDateString('en-IN', {
      timeZone: 'Asia/Kolkata',
      day: '2-digit',
      month: 'short',
    });
  }
  return d.toLocaleString('en-IN', {
    timeZone: 'Asia/Kolkata',
    day: '2-digit',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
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
        open: Number(open.toFixed(2)),
        high: Number(high.toFixed(2)),
        low: Number(low.toFixed(2)),
        close: Number(close.toFixed(2)),
        volume: Number.isFinite(volume) ? Math.round(volume) : 0,
      });
    }
  }
  return out;
}

function resampleCandles(bars: OHLCBar[], bucketMinutes: number, intervalLabel: string): OHLCBar[] {
  if (!bars.length) return [];
  const sorted = [...bars].sort((a, b) => a.timestamp - b.timestamp);
  if (bucketMinutes <= 1) {
    return sorted.map((b) => ({
      ...b,
      timeLabel: formatIstBarLabel(b.timestamp, intervalLabel),
    }));
  }

  // Align intraday buckets to NSE 09:15 IST open (IST is UTC+5:30 = +330 mins)
  const istOffsetMs = 330 * 60 * 1000;
  const bucketMs = bucketMinutes * 60 * 1000;
  const openOffsetMs = 15 * 60 * 1000; // 09:15 alignment

  const buckets = new Map<number, OHLCBar>();
  for (const b of sorted) {
    const istMs = b.timestamp + istOffsetMs;
    const dayStartIst = Math.floor(istMs / 86400000) * 86400000;
    const sinceOpen = Math.max(0, istMs - dayStartIst - 9 * 3600000 - openOffsetMs);
    const bucketIdx = Math.floor(sinceOpen / bucketMs);
    const bucketStartUtc =
      dayStartIst + 9 * 3600000 + openOffsetMs + bucketIdx * bucketMs - istOffsetMs;

    const existing = buckets.get(bucketStartUtc);
    if (!existing) {
      buckets.set(bucketStartUtc, {
        timestamp: bucketStartUtc,
        timeLabel: formatIstBarLabel(bucketStartUtc, intervalLabel),
        open: b.open,
        high: b.high,
        low: b.low,
        close: b.close,
        volume: b.volume,
      });
    } else {
      existing.high = Number(Math.max(existing.high, b.high).toFixed(2));
      existing.low = Number(Math.min(existing.low, b.low).toFixed(2));
      existing.close = b.close;
      existing.volume += b.volume;
    }
  }

  return Array.from(buckets.values()).sort((a, b) => a.timestamp - b.timestamp);
}

function formatIsoDateIst(daysAgo = 0): string {
  const d = new Date(Date.now() - daysAgo * 86400000);
  return d.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
}

function rangeToLookbackDays(range: string, interval: string): number {
  if (range === '1d') return 3;
  if (range === '5d') return 10;
  if (range === '1mo') return 35;
  if (range === '3mo') return 95;
  if (range === '6mo') return 190;
  if (range === '1y') return 370;
  return interval === '1d' ? 190 : 10;
}

export interface UpstoxLiveMarketResult {
  ok: boolean;
  isAuthError: boolean;
  spotPrice?: number;
  previousClose?: number;
  change?: number;
  changePct?: number;
  dayHigh?: number;
  dayLow?: number;
  indiaVix?: number;
  indiaVixChangePct?: number;
  bars?: OHLCBar[];
  dataSource?: string;
  reason?: string;
}

/**
 * Fetches 0-lag real-time NIFTY 50 Spot, India VIX, and Intraday + Historical OHLC candles
 * directly from Upstox API v2 using the signed-in user's OAuth access token.
 */
export async function fetchUpstoxNiftyMarketData(
  accessToken: string,
  interval: string,
  range: string
): Promise<UpstoxLiveMarketResult> {
  const encodedNifty = encodeURIComponent(UPSTOX_NIFTY_INDEX_KEY);
  const toDate = formatIsoDateIst(0);
  const lookbackDays = rangeToLookbackDays(range, interval);
  const fromDate = formatIsoDateIst(lookbackDays);

  // Choose Upstox v2 candle granularity:
  // - 5m / 15m -> 1minute candles (intraday + historical) resampled cleanly to 5m / 15m
  // - 1h -> 30minute candles resampled to 60m
  // - 1d -> day candles + today intraday bar appended if missing
  const upstoxInterval =
    interval === '1d' ? 'day' : interval === '1h' ? '30minute' : '1minute';
  const intradayGranularity = interval === '1h' ? '30minute' : '1minute';

  const histUrl = `https://api.upstox.com/v2/historical-candle/${encodedNifty}/${upstoxInterval}/${toDate}/${fromDate}`;
  const intraUrl = `https://api.upstox.com/v2/historical-candle/intraday/${encodedNifty}/${intradayGranularity}`;

  const [quotesBatch, histRes, intraRes] = await Promise.all([
    fetchUpstoxLiveQuotesBatch(accessToken, [UPSTOX_NIFTY_INDEX_KEY, UPSTOX_INDIA_VIX_KEY]),
    fetchUpstoxJson(histUrl, accessToken, 7500),
    fetchUpstoxJson(intraUrl, accessToken, 6500),
  ]);

  if (quotesBatch.isAuthError || histRes.status === 401 || intraRes.status === 401) {
    return { ok: false, isAuthError: true, reason: 'Upstox session expired.' };
  }

  const niftyQuote = parseQuoteEntry(
    findQuoteByKey(quotesBatch.dataMap, UPSTOX_NIFTY_INDEX_KEY, 'Nifty 50')
  );
  const vixQuote = parseQuoteEntry(
    findQuoteByKey(quotesBatch.dataMap, UPSTOX_INDIA_VIX_KEY, 'India VIX')
  );

  const histData = histRes.json?.data as { candles?: unknown } | undefined;
  const intraData = intraRes.json?.data as { candles?: unknown } | undefined;

  const histBars = parseRawUpstoxCandles(histData?.candles);
  const intraBars = parseRawUpstoxCandles(intraData?.candles);

  let finalBars: OHLCBar[] = [];
  if (interval === '1d') {
    const sortedDaily = histBars
      .sort((a, b) => a.timestamp - b.timestamp)
      .map((b) => ({ ...b, timeLabel: formatIstBarLabel(b.timestamp, '1d') }));

    // Append today's live forming daily candle from intraday or live quote if not yet in EOD candles
    const todayKey = formatIsoDateIst(0);
    const lastKey = sortedDaily.length
      ? new Date(sortedDaily[sortedDaily.length - 1].timestamp).toLocaleDateString('en-CA', {
          timeZone: 'Asia/Kolkata',
        })
      : '';
    if (niftyQuote && lastKey !== todayKey && intraBars.length > 0) {
      const sortedIntra = [...intraBars].sort((a, b) => a.timestamp - b.timestamp);
      sortedDaily.push({
        timestamp: sortedIntra[sortedIntra.length - 1].timestamp,
        timeLabel: formatIstBarLabel(sortedIntra[sortedIntra.length - 1].timestamp, '1d'),
        open: sortedIntra[0].open,
        high: Math.max(...sortedIntra.map((b) => b.high), niftyQuote.dayHigh),
        low: Math.min(...sortedIntra.map((b) => b.low), niftyQuote.dayLow),
        close: niftyQuote.price,
        volume: sortedIntra.reduce((s, b) => s + b.volume, 0),
      });
    }
    finalBars = sortedDaily;
  } else {
    // Deduplicate historical + today's intraday candles by timestamp
    const byTs = new Map<number, OHLCBar>();
    for (const b of histBars) byTs.set(b.timestamp, b);
    for (const b of intraBars) byTs.set(b.timestamp, b);
    const merged = Array.from(byTs.values()).sort((a, b) => a.timestamp - b.timestamp);
    const bucketMins = interval === '5m' ? 5 : interval === '15m' ? 15 : 60;
    finalBars = resampleCandles(merged, bucketMins, interval);
  }

  if (finalBars.length < 25) {
    return {
      ok: false,
      isAuthError: false,
      reason: `Upstox returned insufficient ${interval} candles (${finalBars.length}).`,
    };
  }

  // Update the latest bar close with real-time spot price so chart & indicators stay 0-lag
  const latestBar = finalBars[finalBars.length - 1];
  const spotPrice = niftyQuote?.price ?? latestBar.close;
  if (niftyQuote) {
    latestBar.close = spotPrice;
    latestBar.high = Math.max(latestBar.high, spotPrice);
    latestBar.low = Math.min(latestBar.low, spotPrice);
  }

  const previousClose =
    niftyQuote?.previousClose ??
    (finalBars.length >= 2 ? finalBars[finalBars.length - 2].close : spotPrice);
  const change = Number((niftyQuote?.change ?? spotPrice - previousClose).toFixed(2));
  const changePct = Number(
    (niftyQuote?.changePct ?? (change / Math.max(previousClose, 1)) * 100).toFixed(2)
  );
  const dayHigh = niftyQuote?.dayHigh ?? Math.max(...finalBars.slice(-25).map((b) => b.high));
  const dayLow = niftyQuote?.dayLow ?? Math.min(...finalBars.slice(-25).map((b) => b.low));

  return {
    ok: true,
    isAuthError: false,
    spotPrice,
    previousClose,
    change,
    changePct,
    dayHigh,
    dayLow,
    indiaVix: vixQuote?.price,
    indiaVixChangePct: vixQuote?.changePct,
    bars: finalBars,
    dataSource: 'Upstox API v2 Real-Time NSE Feed (0-Lag)',
  };
}

export interface PreviousDayOhlc {
  readonly dateIst: string;
  readonly open: number;
  readonly high: number;
  readonly low: number;
  readonly close: number;
}

export interface OpeningRange15m {
  readonly dateIst: string;
  readonly high: number;
  readonly low: number;
  readonly width: number;
  readonly completed: boolean;
}

function getIstDateKeyFromTs(tsMs: number): string {
  const istMs = tsMs + 330 * 60 * 1000;
  const d = new Date(istMs);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function getIstMinuteOfDay(tsMs: number): number {
  const istMs = tsMs + 330 * 60 * 1000;
  const d = new Date(istMs);
  return d.getUTCHours() * 60 + d.getUTCMinutes();
}

/**
 * Resamples 5-minute OHLC bars into aligned 15-minute bars (identical on 5Y history & live sessions).
 */
export function aggregateTo15mBars(bars5m: readonly OHLCBar[]): OHLCBar[] {
  if (bars5m.length === 0) return [];
  const buckets = new Map<number, OHLCBar>();
  const bucketMs = 15 * 60 * 1000;
  for (const b of bars5m) {
    const key = Math.floor(b.timestamp / bucketMs) * bucketMs;
    const existing = buckets.get(key);
    if (!existing) {
      buckets.set(key, {
        timestamp: key,
        timeLabel: b.timeLabel,
        open: b.open,
        high: b.high,
        low: b.low,
        close: b.close,
        volume: b.volume,
      });
    } else {
      existing.high = Math.max(existing.high, b.high);
      existing.low = Math.min(existing.low, b.low);
      existing.close = b.close;
      existing.volume += b.volume;
    }
  }
  return Array.from(buckets.values()).sort((a, b) => a.timestamp - b.timestamp);
}

/**
 * Extracts Previous Day High/Low/Open/Close (PDH/PDL/PDC) from a chronological 5m series.
 */
export function extractPreviousDayOhlc(
  bars5m: readonly OHLCBar[],
  currentDateIst?: string
): PreviousDayOhlc | null {
  if (bars5m.length === 0) return null;
  const refDate = currentDateIst ?? getIstDateKeyFromTs(bars5m[bars5m.length - 1].timestamp);
  let prevDate: string | null = null;
  for (let i = bars5m.length - 1; i >= 0; i -= 1) {
    const d = getIstDateKeyFromTs(bars5m[i].timestamp);
    if (d < refDate) {
      prevDate = d;
      break;
    }
  }
  if (!prevDate) return null;
  let open = 0;
  let high = -Infinity;
  let low = Infinity;
  let close = 0;
  let count = 0;
  for (const b of bars5m) {
    if (getIstDateKeyFromTs(b.timestamp) !== prevDate) continue;
    if (count === 0) open = b.open;
    if (b.high > high) high = b.high;
    if (b.low < low) low = b.low;
    close = b.close;
    count += 1;
  }
  if (count === 0) return null;
  return { dateIst: prevDate, open, high, low, close };
}

/**
 * Extracts the first 15-minute Opening Range (09:15–09:30 IST, i.e. first three 5m bars) for a session.
 */
export function extractOpeningRange15m(
  bars5m: readonly OHLCBar[],
  dateIst?: string
): OpeningRange15m | null {
  if (bars5m.length === 0) return null;
  const refDate = dateIst ?? getIstDateKeyFromTs(bars5m[bars5m.length - 1].timestamp);
  const orbBars = bars5m.filter((b) => {
    if (getIstDateKeyFromTs(b.timestamp) !== refDate) return false;
    const mod = getIstMinuteOfDay(b.timestamp);
    return mod >= 9 * 60 + 15 && mod < 9 * 60 + 30;
  });
  if (orbBars.length === 0) return null;
  const high = Math.max(...orbBars.map((b) => b.high));
  const low = Math.min(...orbBars.map((b) => b.low));
  return {
    dateIst: refDate,
    high,
    low,
    width: Number((high - low).toFixed(2)),
    completed: orbBars.length >= 3,
  };
}

