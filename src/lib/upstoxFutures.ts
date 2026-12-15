import zlib from 'zlib';

export type FuturesVolumeRegime = 'INSTITUTIONAL_SURGE' | 'HEALTHY' | 'THIN_HOLLOW';
export type OrderbookBias = 'BUY_DOMINANT' | 'SELL_DOMINANT' | 'BALANCED';

export interface OptionOrderbookDepth {
  instrumentKey: string;
  ltp: number;
  bestBid: number;
  bestAsk: number;
  spreadPct: number;
  top5BidQty: number;
  top5AskQty: number;
  totalBuyQty: number;
  totalSellQty: number;
  top5ImbalanceRatio: number;
  liquidityOk: boolean;
  pressure: 'BUYER_SURGE' | 'SELLER_WALL' | 'BALANCED' | 'THIN_BOOK';
}

export interface NiftyFuturesSnapshot {
  available: boolean;
  instrumentKey: string;
  tradingSymbol: string;
  expiryIso: string;
  lotSize: number;
  futuresLtp: number;
  futuresVwap: number;
  futuresAboveVwap: boolean;
  futuresVsVwapPts: number;
  basisPts: number;
  basisDelta15mPts: number;
  sessionVolume: number;
  current5mVolume: number;
  avg5mVolume20: number;
  rvol5m: number;
  futuresOi: number;
  futuresOiDelta15m: number;
  buySellPressureRatio: number;
  top5BidQty: number;
  top5AskQty: number;
  top5ImbalanceRatio: number;
  orderbookBias: OrderbookBias;
  volumeRegime: FuturesVolumeRegime;
  fetchedAt: string;
  summary: string;
}

interface DiscoveredFutureContract {
  dateIst: string;
  instrumentKey: string;
  tradingSymbol: string;
  expiryIso: string;
  lotSize: number;
}

interface FuturesHistoryFrame {
  ts: number;
  dateIst: string;
  basisPts: number;
  oi: number;
}

interface RawUpstoxDepthLevel {
  quantity?: number;
  price?: number;
  orders?: number;
}

interface RawUpstoxFutQuote {
  instrument_token?: string;
  last_price?: number;
  average_price?: number;
  volume?: number;
  oi?: number;
  total_buy_quantity?: number;
  total_sell_quantity?: number;
  depth?: {
    buy?: RawUpstoxDepthLevel[];
    sell?: RawUpstoxDepthLevel[];
  };
  ohlc?: { open?: number; high?: number; low?: number; close?: number };
}

let cachedContract: DiscoveredFutureContract | null = null;
let contractDiscoveryPromise: Promise<DiscoveredFutureContract | null> | null = null;
let cachedCandleRvol: {
  ts: number;
  key: string;
  current5mVolume: number;
  avg5mVolume20: number;
  rvol5m: number;
  computedVwap: number;
} | null = null;
let cachedSnapshot: { ts: number; data: NiftyFuturesSnapshot } | null = null;
let basisHistory: FuturesHistoryFrame[] = [];

function getIstDateKey(ts = Date.now()): string {
  return new Date(ts).toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
}

function round2(n: number): number {
  return Number(n.toFixed(2));
}

async function fetchWithTimeout(url: string, options: RequestInit = {}, timeoutMs = 8000): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Discovers the active front-month NSE NIFTY Futures contract key from Upstox's
 * public NSE instrument master once per IST trading day.
 */
export async function discoverActiveNiftyFuture(): Promise<DiscoveredFutureContract | null> {
  const todayIst = getIstDateKey();
  if (cachedContract && cachedContract.dateIst === todayIst) {
    return cachedContract;
  }
  if (contractDiscoveryPromise) {
    return contractDiscoveryPromise;
  }

  contractDiscoveryPromise = (async () => {
    try {
      const resp = await fetchWithTimeout(
        'https://assets.upstox.com/market-quote/instruments/exchange/NSE.json.gz',
        {},
        10_000
      );
      if (!resp.ok) return null;
      const buf = Buffer.from(await resp.arrayBuffer());
      const rows = JSON.parse(zlib.gunzipSync(buf).toString('utf8')) as Array<{
        segment?: string;
        instrument_type?: string;
        name?: string;
        asset_symbol?: string;
        instrument_key?: string;
        trading_symbol?: string;
        expiry?: number;
        lot_size?: number;
      }>;

      const todayStartMs = new Date(`${todayIst}T00:00:00+05:30`).getTime();
      const candidates = rows
        .filter(
          (r) =>
            r.segment === 'NSE_FO' &&
            r.instrument_type === 'FUT' &&
            (r.name === 'NIFTY' || r.asset_symbol === 'NIFTY') &&
            typeof r.instrument_key === 'string' &&
            typeof r.expiry === 'number' &&
            r.expiry >= todayStartMs
        )
        .sort((a, b) => (a.expiry ?? 0) - (b.expiry ?? 0));

      const front = candidates[0];
      if (!front?.instrument_key) return null;

      const expiryIso = new Date(front.expiry!).toLocaleDateString('en-CA', {
        timeZone: 'Asia/Kolkata',
      });
      cachedContract = {
        dateIst: todayIst,
        instrumentKey: front.instrument_key,
        tradingSymbol: front.trading_symbol || 'NIFTY FUT',
        expiryIso,
        lotSize: typeof front.lot_size === 'number' && front.lot_size > 0 ? front.lot_size : 65,
      };
      return cachedContract;
    } catch {
      return null;
    } finally {
      contractDiscoveryPromise = null;
    }
  })();

  return contractDiscoveryPromise;
}

async function fetchFuturesIntradayVolumeStats(
  accessToken: string,
  instrumentKey: string
): Promise<{
  current5mVolume: number;
  avg5mVolume20: number;
  rvol5m: number;
  computedVwap: number;
}> {
  const now = Date.now();
  if (cachedCandleRvol && cachedCandleRvol.key === instrumentKey && now - cachedCandleRvol.ts < 15_000) {
    return {
      current5mVolume: cachedCandleRvol.current5mVolume,
      avg5mVolume20: cachedCandleRvol.avg5mVolume20,
      rvol5m: cachedCandleRvol.rvol5m,
      computedVwap: cachedCandleRvol.computedVwap,
    };
  }

  try {
    const url = `https://api.upstox.com/v2/historical-candle/intraday/${encodeURIComponent(
      instrumentKey
    )}/1minute`;
    const resp = await fetchWithTimeout(
      url,
      {
        headers: {
          Accept: 'application/json',
          Authorization: `Bearer ${accessToken}`,
        },
      },
      6000
    );
    if (!resp.ok) {
      return { current5mVolume: 0, avg5mVolume20: 0, rvol5m: 1, computedVwap: 0 };
    }
    const json = (await resp.json().catch(() => null)) as {
      data?: { candles?: Array<[string, number, number, number, number, number, number?]> };
    } | null;
    const raw = Array.isArray(json?.data?.candles) ? json!.data!.candles! : [];
    if (raw.length < 3) {
      return { current5mVolume: 0, avg5mVolume20: 0, rvol5m: 1, computedVwap: 0 };
    }

    // Upstox returns newest-first; sort oldest-first
    const sorted = [...raw].sort((a, b) => new Date(a[0]).getTime() - new Date(b[0]).getTime());

    // Compute true session VWAP from 1m futures bars & aggregate into 5m volume buckets
    let pvSum = 0;
    let volSum = 0;
    const bucketVols = new Map<number, number>();
    for (const c of sorted) {
      const tsMs = new Date(c[0]).getTime();
      const h = Number(c[2] ?? 0);
      const l = Number(c[3] ?? 0);
      const cl = Number(c[4] ?? 0);
      const v = Math.max(0, Number(c[5] ?? 0));
      if (cl > 0 && v > 0) {
        const typ = (h + l + cl) / 3;
        pvSum += typ * v;
        volSum += v;
      }
      const bucketKey = Math.floor(tsMs / (5 * 60 * 1000));
      bucketVols.set(bucketKey, (bucketVols.get(bucketKey) ?? 0) + v);
    }

    const computedVwap = volSum > 0 ? round2(pvSum / volSum) : 0;
    const fiveMinVols = Array.from(bucketVols.entries())
      .sort((a, b) => a[0] - b[0])
      .map((e) => e[1]);

    // Use latest completed/active 5m bucket (if latest bucket is < 60s old, blend with prior completed bucket)
    const latestVol = fiveMinVols[fiveMinVols.length - 1] ?? 0;
    const prevVol = fiveMinVols[fiveMinVols.length - 2] ?? latestVol;
    const current5mVolume = Math.max(latestVol, prevVol * 0.85);
    const baselineSlice = fiveMinVols.slice(Math.max(0, fiveMinVols.length - 21), Math.max(1, fiveMinVols.length - 1));
    const avg5mVolume20 =
      baselineSlice.length > 0
        ? Math.round(baselineSlice.reduce((s, v) => s + v, 0) / baselineSlice.length)
        : Math.round(current5mVolume);
    const rvol5m =
      avg5mVolume20 > 0 ? round2(current5mVolume / avg5mVolume20) : 1;

    cachedCandleRvol = {
      ts: now,
      key: instrumentKey,
      current5mVolume: Math.round(current5mVolume),
      avg5mVolume20,
      rvol5m,
      computedVwap,
    };
    return {
      current5mVolume: Math.round(current5mVolume),
      avg5mVolume20,
      rvol5m,
      computedVwap,
    };
  } catch {
    return { current5mVolume: 0, avg5mVolume20: 0, rvol5m: 1, computedVwap: 0 };
  }
}

/**
 * Fetches live NIFTY Active Front-Month Futures LTP, Exchange VWAP, Real 5m Volume Surge (RVOL),
 * Futures Basis + 15m Basis Velocity, and Orderbook Buy/Sell Pressure.
 */
export async function fetchUpstoxNiftyFuturesSnapshot(
  accessToken: string | null | undefined,
  spotPrice: number
): Promise<NiftyFuturesSnapshot | null> {
  if (!accessToken || spotPrice <= 0) return null;

  const now = Date.now();
  if (cachedSnapshot && now - cachedSnapshot.ts < 2500) {
    return cachedSnapshot.data;
  }

  const contract = await discoverActiveNiftyFuture();
  if (!contract) return null;

  try {
    const [quoteResp, volStats] = await Promise.all([
      fetchWithTimeout(
        `https://api.upstox.com/v2/market-quote/quotes?instrument_key=${encodeURIComponent(
          contract.instrumentKey
        )}`,
        {
          headers: {
            Accept: 'application/json',
            Authorization: `Bearer ${accessToken}`,
          },
        },
        5500
      ),
      fetchFuturesIntradayVolumeStats(accessToken, contract.instrumentKey),
    ]);

    if (!quoteResp.ok) return null;
    const json = (await quoteResp.json().catch(() => null)) as {
      data?: Record<string, RawUpstoxFutQuote>;
    } | null;
    const entry = json?.data ? Object.values(json.data)[0] : undefined;
    const futuresLtp = Number(entry?.last_price ?? 0);
    if (!Number.isFinite(futuresLtp) || futuresLtp <= 0) return null;

    const exchangeAvg = Number(entry?.average_price ?? 0);
    const futuresVwap =
      exchangeAvg > 0
        ? round2(exchangeAvg)
        : volStats.computedVwap > 0
          ? volStats.computedVwap
          : round2(futuresLtp);

    const futuresVsVwapPts = round2(futuresLtp - futuresVwap);
    const futuresAboveVwap = futuresLtp >= futuresVwap;
    const basisPts = round2(futuresLtp - spotPrice);
    const sessionVolume = Math.max(0, Math.round(Number(entry?.volume ?? 0)));
    const futuresOi = Math.max(0, Math.round(Number(entry?.oi ?? 0)));

    const totalBuyQty = Math.max(0, Number(entry?.total_buy_quantity ?? 0));
    const totalSellQty = Math.max(0, Number(entry?.total_sell_quantity ?? 0));
    const buySellPressureRatio =
      totalSellQty > 0 ? round2(totalBuyQty / totalSellQty) : totalBuyQty > 0 ? 1.5 : 1;

    const buyLevels = Array.isArray(entry?.depth?.buy) ? entry.depth!.buy! : [];
    const sellLevels = Array.isArray(entry?.depth?.sell) ? entry.depth!.sell! : [];
    const top5BidQty = Math.round(
      buyLevels.slice(0, 5).reduce((s, lv) => s + Math.max(0, Number(lv?.quantity ?? 0)), 0)
    );
    const top5AskQty = Math.round(
      sellLevels.slice(0, 5).reduce((s, lv) => s + Math.max(0, Number(lv?.quantity ?? 0)), 0)
    );
    const top5ImbalanceRatio =
      top5AskQty > 0
        ? round2(top5BidQty / top5AskQty)
        : top5BidQty > 0
          ? 2
          : buySellPressureRatio;

    // Require corroboration between top-5 visible book AND full book (or strong single-side dominance)
    // to filter out spoofed far-out orders
    const orderbookBias: OrderbookBias =
      (top5ImbalanceRatio >= 1.35 && buySellPressureRatio >= 1.1) ||
      (top5BidQty === 0 && top5AskQty === 0 && buySellPressureRatio >= 1.45)
        ? 'BUY_DOMINANT'
        : (top5ImbalanceRatio <= 0.74 && buySellPressureRatio <= 0.9) ||
            (top5BidQty === 0 && top5AskQty === 0 && buySellPressureRatio <= 0.68)
          ? 'SELL_DOMINANT'
          : 'BALANCED';

    const dateIst = getIstDateKey(now);
    if (basisHistory.length > 0 && basisHistory[basisHistory.length - 1].dateIst !== dateIst) {
      basisHistory = [];
    }
    const lastHist = basisHistory[basisHistory.length - 1];
    if (!lastHist || now - lastHist.ts >= 20_000) {
      basisHistory.push({ ts: now, dateIst, basisPts, oi: futuresOi });
      if (basisHistory.length > 60) basisHistory = basisHistory.slice(-60);
    }

    const refCandidates = basisHistory.filter((f) => now - f.ts >= 3 * 60 * 1000 && now - f.ts <= 20 * 60 * 1000);
    const refFrame = refCandidates.length
      ? refCandidates.reduce((best, cur) =>
          Math.abs(now - cur.ts - 12 * 60 * 1000) < Math.abs(now - best.ts - 12 * 60 * 1000) ? cur : best
        )
      : null;

    const basisDelta15mPts = refFrame ? round2(basisPts - refFrame.basisPts) : 0;
    const futuresOiDelta15m = refFrame ? Math.round(futuresOi - refFrame.oi) : 0;

    const volumeRegime: FuturesVolumeRegime =
      volStats.rvol5m >= 1.35
        ? 'INSTITUTIONAL_SURGE'
        : volStats.rvol5m <= 0.65 && volStats.avg5mVolume20 > 0
          ? 'THIN_HOLLOW'
          : 'HEALTHY';

    const summary = `${contract.tradingSymbol} ₹${futuresLtp.toFixed(1)} (${futuresAboveVwap ? '+' : ''}${futuresVsVwapPts.toFixed(1)} vs VWAP ${futuresVwap.toFixed(1)}) · Basis ${basisPts >= 0 ? '+' : ''}${basisPts.toFixed(1)}pt · 5m RVOL ${volStats.rvol5m.toFixed(2)}× · Book ${top5ImbalanceRatio.toFixed(2)}× (${orderbookBias.replace('_', ' ')})`;

    const snapshot: NiftyFuturesSnapshot = {
      available: true,
      instrumentKey: contract.instrumentKey,
      tradingSymbol: contract.tradingSymbol,
      expiryIso: contract.expiryIso,
      lotSize: contract.lotSize,
      futuresLtp: round2(futuresLtp),
      futuresVwap,
      futuresAboveVwap,
      futuresVsVwapPts,
      basisPts,
      basisDelta15mPts,
      sessionVolume,
      current5mVolume: volStats.current5mVolume,
      avg5mVolume20: volStats.avg5mVolume20,
      rvol5m: volStats.rvol5m,
      futuresOi,
      futuresOiDelta15m,
      buySellPressureRatio,
      top5BidQty,
      top5AskQty,
      top5ImbalanceRatio,
      orderbookBias,
      volumeRegime,
      fetchedAt: new Date(now).toISOString(),
      summary,
    };

    cachedSnapshot = { ts: now, data: snapshot };
    return snapshot;
  } catch {
    return null;
  }
}

export function getLatestCachedNiftyFutures(): NiftyFuturesSnapshot | null {
  return cachedSnapshot?.data ?? null;
}

/**
 * Fetches 0-lag live LTP, best bid/ask, and 5-level orderbook depth for candidate NSE option
 * contracts PLUS optional NIFTY 50 Spot in ONE single atomic Upstox /v2/market-quote/quotes call.
 */
export async function fetchOptionContractsDepthBatch(
  accessToken: string | null | undefined,
  instrumentKeys: string[],
  includeSpotKey?: string
): Promise<{
  depthMap: Map<string, OptionOrderbookDepth>;
  liveSpotPrice: number | null;
}> {
  const depthMap = new Map<string, OptionOrderbookDepth>();
  let liveSpotPrice: number | null = null;
  const uniqueOptKeys = Array.from(new Set(instrumentKeys.filter(Boolean))).slice(0, 14);
  if (!accessToken || uniqueOptKeys.length === 0) {
    return { depthMap, liveSpotPrice };
  }

  const requestKeys = includeSpotKey
    ? Array.from(new Set([includeSpotKey, ...uniqueOptKeys]))
    : uniqueOptKeys;

  try {
    const joined = requestKeys.map((k) => encodeURIComponent(k)).join(',');
    const resp = await fetchWithTimeout(
      `https://api.upstox.com/v2/market-quote/quotes?instrument_key=${joined}`,
      {
        headers: {
          Accept: 'application/json',
          Authorization: `Bearer ${accessToken}`,
        },
      },
      4500
    );
    if (!resp.ok) return { depthMap, liveSpotPrice };
    const json = (await resp.json().catch(() => null)) as {
      data?: Record<string, RawUpstoxFutQuote>;
    } | null;
    const dataMap = json?.data ?? {};
    const entries = Object.values(dataMap);

    if (includeSpotKey) {
      const spotColon = includeSpotKey.replace('|', ':');
      const spotEntry =
        dataMap[spotColon] ??
        dataMap[includeSpotKey] ??
        entries.find((e) => e?.instrument_token === includeSpotKey);
      if (spotEntry && typeof spotEntry.last_price === 'number' && spotEntry.last_price > 1000) {
        liveSpotPrice = round2(spotEntry.last_price);
      }
    }

    for (const key of uniqueOptKeys) {
      const colonVariant = key.replace('|', ':');
      const entry =
        dataMap[colonVariant] ??
        dataMap[key] ??
        entries.find((e) => e?.instrument_token === key);
      if (!entry || typeof entry.last_price !== 'number' || entry.last_price <= 0) continue;

      const ltp = round2(entry.last_price);
      const buyLevels = Array.isArray(entry.depth?.buy) ? entry.depth!.buy! : [];
      const sellLevels = Array.isArray(entry.depth?.sell) ? entry.depth!.sell! : [];

      const bestBid = round2(
        buyLevels[0]?.price && buyLevels[0].price > 0 ? buyLevels[0].price : ltp
      );
      const bestAsk = round2(
        sellLevels[0]?.price && sellLevels[0].price > 0 ? sellLevels[0].price : ltp
      );
      const spreadPct =
        bestAsk > bestBid && ltp > 0 ? round2(((bestAsk - bestBid) / ltp) * 100) : 0;

      const top5BidQty = Math.round(
        buyLevels.slice(0, 5).reduce((s, lv) => s + Math.max(0, Number(lv?.quantity ?? 0)), 0)
      );
      const top5AskQty = Math.round(
        sellLevels.slice(0, 5).reduce((s, lv) => s + Math.max(0, Number(lv?.quantity ?? 0)), 0)
      );
      const totalBuyQty = Math.max(0, Math.round(Number(entry.total_buy_quantity ?? 0)));
      const totalSellQty = Math.max(0, Math.round(Number(entry.total_sell_quantity ?? 0)));

      const hasVisibleDepth = top5BidQty > 0 || top5AskQty > 0;
      const top5ImbalanceRatio = hasVisibleDepth
        ? top5AskQty > 0
          ? round2(top5BidQty / top5AskQty)
          : 2.5
        : totalSellQty > 0
          ? round2(totalBuyQty / totalSellQty)
          : 1;

      // Minimum 3 NIFTY lots (195 qty) on top-5 ask when orderbook is populated during live session
      const thinBook = hasVisibleDepth && (top5AskQty < 195 || top5BidQty < 195);
      const liquidityOk = !thinBook && spreadPct <= 1.8;

      const pressure: OptionOrderbookDepth['pressure'] = !liquidityOk
        ? 'THIN_BOOK'
        : top5ImbalanceRatio >= 1.45
          ? 'BUYER_SURGE'
          : top5ImbalanceRatio <= 0.45
            ? 'SELLER_WALL'
            : 'BALANCED';

      depthMap.set(key, {
        instrumentKey: key,
        ltp,
        bestBid,
        bestAsk,
        spreadPct,
        top5BidQty,
        top5AskQty,
        totalBuyQty,
        totalSellQty,
        top5ImbalanceRatio,
        liquidityOk,
        pressure,
      });
    }
  } catch {
    // Non-fatal; 5-Gate continues cleanly using option chain top-of-book
  }
  return { depthMap, liveSpotPrice };
}
