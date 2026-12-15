import type {
  DataFetchOptions,
  HeavyweightQuote,
  ISpotAndBarsSource,
  MarketConfig,
  MarketSessionState,
  OHLCBar,
  SpotBarsResult,
} from '../core/types.ts';
import { round2 } from '../core/quant.ts';

async function fetchJsonWithTimeout(url: string, timeoutMs = 5500): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, {
      signal: controller.signal,
      headers: {
        'User-Agent': 'Mozilla/5.0 (compatible; PulseOptimusAgent/1.0)',
        Accept: 'application/json',
      },
    });
  } finally {
    clearTimeout(timer);
  }
}

function formatBarLabel(tsSeconds: number, interval: string): string {
  const d = new Date(tsSeconds * 1000);
  if (interval === '1d') {
    return d.toLocaleDateString('en-IN', { day: '2-digit', month: 'short' });
  }
  return d.toLocaleString('en-IN', {
    day: '2-digit',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}

export function getIstClockMarketState(): MarketSessionState {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Kolkata',
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(new Date());
  const weekday = parts.find((p) => p.type === 'weekday')?.value ?? '';
  if (weekday === 'Sat' || weekday === 'Sun') return 'CLOSED';
  const hour = Number(parts.find((p) => p.type === 'hour')?.value ?? '0');
  const minute = Number(parts.find((p) => p.type === 'minute')?.value ?? '0');
  const totalMinutes = hour * 60 + minute;
  if (totalMinutes >= 9 * 60 && totalMinutes < 9 * 60 + 15) return 'PRE_OPEN';
  if (totalMinutes >= 9 * 60 + 15 && totalMinutes <= 15 * 60 + 30) return 'OPEN';
  return 'CLOSED';
}

function computeMarketState(meta?: Record<string, unknown>): MarketSessionState {
  const periods = meta?.currentTradingPeriod as
    | { regular?: { start?: number; end?: number }; pre?: { start?: number; end?: number } }
    | undefined;
  const reg = periods?.regular;
  const pre = periods?.pre;
  const nowSec = Math.floor(Date.now() / 1000);

  if (reg && typeof reg.start === 'number' && typeof reg.end === 'number') {
    if (nowSec >= reg.start && nowSec <= reg.end) return 'OPEN';
    if (
      pre &&
      typeof pre.start === 'number' &&
      typeof pre.end === 'number' &&
      nowSec >= pre.start &&
      nowSec < pre.end
    ) {
      return 'PRE_OPEN';
    }
    return 'CLOSED';
  }

  if (typeof meta?.marketState === 'string') {
    const raw = meta.marketState.toUpperCase();
    if (raw === 'REGULAR') return 'OPEN';
    if (raw === 'PRE' || raw === 'PREPRE') return 'PRE_OPEN';
    if (raw === 'CLOSED' || raw === 'POST' || raw === 'POSTPOST') return 'CLOSED';
  }

  return getIstClockMarketState();
}

interface YahooChartJson {
  chart?: {
    result?: Array<{
      meta?: {
        regularMarketPrice?: number;
        chartPreviousClose?: number;
        previousClose?: number;
        marketState?: string;
        currentTradingPeriod?: unknown;
      };
      timestamp?: number[];
      indicators?: {
        quote?: Array<{
          open?: Array<number | null>;
          high?: Array<number | null>;
          low?: Array<number | null>;
          close?: Array<number | null>;
          volume?: Array<number | null>;
        }>;
      };
    }>;
  };
}

async function fetchYahooChart(
  symbol: string,
  interval: string,
  range: string
): Promise<YahooChartJson | null> {
  try {
    const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(
      symbol
    )}?interval=${encodeURIComponent(interval)}&range=${encodeURIComponent(range)}`;
    const resp = await fetchJsonWithTimeout(url, 5500);
    if (!resp.ok) return null;
    return (await resp.json()) as YahooChartJson;
  } catch {
    return null;
  }
}

async function fetchYahooQuickQuote(
  symbol: string
): Promise<{ price: number; changePct: number } | null> {
  const json = await fetchYahooChart(symbol, '5m', '1d');
  const meta = json?.chart?.result?.[0]?.meta;
  if (!meta || typeof meta.regularMarketPrice !== 'number') return null;
  const price = round2(meta.regularMarketPrice);
  const prev = meta.chartPreviousClose ?? meta.previousClose ?? price;
  const changePct = round2(((price - prev) / Math.max(prev, 0.01)) * 100);
  return { price, changePct };
}

function defaultRangeForInterval(interval: DataFetchOptions['interval']): string {
  switch (interval) {
    case '5m':
      return '5d';
    case '15m':
      return '5d';
    case '1h':
      return '1mo';
    case '1d':
      return '6mo';
  }
}

/**
 * Priority-10 live market data source powered by Yahoo Finance free NSE/BSE feeds.
 * Fetches index OHLCV bars, India VIX, heavyweight constituent quotes, and cross-index quotes in parallel.
 */
export class YahooFinanceSpotSource implements ISpotAndBarsSource {
  readonly id = 'yahoo_finance';
  readonly name = 'Yahoo Finance Live Spot, Bars & Constituents (Free)';
  readonly priority = 10;

  private readonly cache = new Map<string, { expiresAt: number; result: SpotBarsResult }>();
  private readonly cacheTtlMs: number;

  constructor(cacheTtlMs = 15_000) {
    this.cacheTtlMs = cacheTtlMs;
  }

  supportsMarket(market: MarketConfig): boolean {
    return Boolean(market.yahooSymbol);
  }

  async fetchSpotAndBars(
    market: MarketConfig,
    options: DataFetchOptions
  ): Promise<SpotBarsResult | null> {
    if (options.scenario && options.scenario !== 'LIVE') {
      return null;
    }

    const range = options.range ?? defaultRangeForInterval(options.interval);
    const cacheKey = `${market.id}:${options.interval}:${range}`;
    const cached = this.cache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.result;
    }

    const [indexJson, vixJson, crossQuote, ...hwQuotes] = await Promise.all([
      fetchYahooChart(market.yahooSymbol, options.interval, range),
      fetchYahooChart('^INDIAVIX', '1d', '5d'),
      market.crossIndexRef
        ? fetchYahooQuickQuote(market.crossIndexRef.yahooSymbol)
        : Promise.resolve(null),
      ...market.heavyweights.map((h) => fetchYahooQuickQuote(h.symbol)),
    ]);

    const result = indexJson?.chart?.result?.[0];
    const timestamps = result?.timestamp;
    const quote = result?.indicators?.quote?.[0];
    if (!result || !Array.isArray(timestamps) || !quote) {
      return null;
    }

    const bars: OHLCBar[] = [];
    for (let i = 0; i < timestamps.length; i++) {
      const o = quote.open?.[i];
      const h = quote.high?.[i];
      const l = quote.low?.[i];
      const c = quote.close?.[i];
      const v = quote.volume?.[i] ?? 0;
      if (
        typeof o === 'number' &&
        typeof h === 'number' &&
        typeof l === 'number' &&
        typeof c === 'number'
      ) {
        bars.push({
          timestamp: timestamps[i] * 1000,
          timeLabel: formatBarLabel(timestamps[i], options.interval),
          open: round2(o),
          high: round2(h),
          low: round2(l),
          close: round2(c),
          volume: Math.round(typeof v === 'number' ? v : 0),
        });
      }
    }

    if (bars.length < 25) {
      return null;
    }

    const meta = result.meta ?? {};
    const spotPrice = round2(meta.regularMarketPrice ?? bars[bars.length - 1].close);
    const previousClose = round2(
      meta.chartPreviousClose ?? meta.previousClose ?? bars[0].close
    );
    const spotChangePct = round2(
      ((spotPrice - previousClose) / Math.max(previousClose, 1)) * 100
    );

    const vixPrice = vixJson?.chart?.result?.[0]?.meta?.regularMarketPrice;
    const indiaVix = typeof vixPrice === 'number' ? round2(vixPrice) : 13.85;

    const heavyweights: HeavyweightQuote[] = [];
    market.heavyweights.forEach((spec, idx) => {
      const q = hwQuotes[idx];
      if (q) {
        heavyweights.push({
          symbol: spec.symbol.replace(/\.(NS|BO)$/i, ''),
          name: spec.name,
          weightPct: spec.weightPct,
          price: q.price,
          changePct: q.changePct,
          status: q.changePct > 0.15 ? 'UP' : q.changePct < -0.15 ? 'DOWN' : 'FLAT',
        });
      }
    });

    const output: SpotBarsResult = {
      spotPrice,
      previousClose,
      spotChangePct,
      indiaVix,
      marketState: computeMarketState(meta as Record<string, unknown>),
      bars,
      heavyweights,
      crossIndexPrice: crossQuote?.price ?? null,
      crossIndexChangePct: crossQuote?.changePct ?? null,
      crossIndexLabel: market.crossIndexRef?.label ?? null,
      spotSource: `${market.exchange} via Yahoo Finance Live (${market.yahooSymbol})`,
      heavyweightsSource:
        heavyweights.length > 0
          ? `Yahoo Finance Constituents (${heavyweights.length}/${market.heavyweights.length}${
              crossQuote && market.crossIndexRef ? ` + ${market.crossIndexRef.label}` : ''
            })`
          : 'Constituent quotes temporarily unavailable',
      isLive: true,
    };

    this.cache.set(cacheKey, { expiresAt: Date.now() + this.cacheTtlMs, result: output });
    return output;
  }
}
