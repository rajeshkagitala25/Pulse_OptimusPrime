import type {
  DataFetchOptions,
  FiiDiiSnapshot,
  IMacroFlowSource,
  IOptionChainSource,
  MarketConfig,
  OptionChainResult,
  OptionChainStrike,
} from '../core/types.ts';

const COMMON_HEADERS: Record<string, string> = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
  Accept: 'application/json, text/plain, */*',
  'Accept-Language': 'en-US,en;q=0.9',
  Referer: 'https://www.nseindia.com/option-chain',
};

async function fetchWithTimeout(
  url: string,
  headers: Record<string, string>,
  timeoutMs = 3500
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { headers, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function warmNseCookies(): Promise<Record<string, string> | null> {
  try {
    const warmResp = await fetchWithTimeout(
      'https://www.nseindia.com/option-chain',
      { ...COMMON_HEADERS, Accept: 'text/html,application/xhtml+xml' },
      3000
    );
    const getSetCookie = (warmResp.headers as unknown as { getSetCookie?: () => string[] })
      .getSetCookie;
    const rawCookies = typeof getSetCookie === 'function' ? getSetCookie.call(warmResp.headers) : [];
    const singleCookie = warmResp.headers.get('set-cookie');
    const cookieList = rawCookies.length ? rawCookies : singleCookie ? [singleCookie] : [];
    const cookieHeader = cookieList.map((c) => c.split(';')[0]).filter(Boolean).join('; ');
    return cookieHeader ? { ...COMMON_HEADERS, Cookie: cookieHeader } : COMMON_HEADERS;
  } catch {
    return null;
  }
}

/**
 * Priority-20 free public NSE India Option Chain source (supports NIFTY, BANKNIFTY, FINNIFTY, MIDCPNIFTY).
 */
export class NsePublicOptionChainSource implements IOptionChainSource {
  readonly id = 'nse_public_option_chain';
  readonly name = 'NSE India Public Live Option Chain (Free)';
  readonly priority = 20;

  supportsMarket(market: MarketConfig): boolean {
    return market.exchange === 'NSE' && Boolean(market.nseOptionSymbol);
  }

  async fetchOptionChain(
    market: MarketConfig,
    spotPrice: number,
    _indiaVix: number,
    options: DataFetchOptions
  ): Promise<OptionChainResult | null> {
    if (options.scenario && options.scenario !== 'LIVE') return null;
    if (!market.nseOptionSymbol) return null;

    const authedHeaders = await warmNseCookies();
    if (!authedHeaders) return null;

    try {
      const resp = await fetchWithTimeout(
        `https://www.nseindia.com/api/option-chain-indices?symbol=${encodeURIComponent(
          market.nseOptionSymbol
        )}`,
        authedHeaders,
        3500
      );
      if (!resp.ok) return null;

      const json = (await resp.json()) as {
        records?: {
          expiryDates?: string[];
          underlyingValue?: number;
          data?: Array<{
            strikePrice?: number;
            expiryDate?: string;
            CE?: {
              lastPrice?: number;
              openInterest?: number;
              changeinOpenInterest?: number;
              impliedVolatility?: number;
              bidprice?: number;
              askPrice?: number;
              totalTradedVolume?: number;
            };
            PE?: {
              lastPrice?: number;
              openInterest?: number;
              changeinOpenInterest?: number;
              impliedVolatility?: number;
              bidprice?: number;
              askPrice?: number;
              totalTradedVolume?: number;
            };
          }>;
        };
      };

      const nearestExpiry = json?.records?.expiryDates?.[0];
      const rawData = json?.records?.data ?? [];
      if (!nearestExpiry || rawData.length < 5) return null;

      const radius = market.nearAtmRadiusPts * 2;
      const strikes: OptionChainStrike[] = rawData
        .filter(
          (r) =>
            r.expiryDate === nearestExpiry &&
            typeof r.strikePrice === 'number' &&
            Math.abs(r.strikePrice - spotPrice) <= radius
        )
        .map((r) => {
          const strike = Number(r.strikePrice);
          const ce = r.CE ?? {};
          const pe = r.PE ?? {};
          const ceLtp = Number(ce.lastPrice ?? 0);
          const peLtp = Number(pe.lastPrice ?? 0);
          const moneyness = (spotPrice - strike) / Math.max(spotPrice, 1);
          const approxCeDelta = Math.max(0.05, Math.min(0.95, 0.5 + moneyness * 14));
          return {
            strike,
            ceLtp,
            ceOi: Number(ce.openInterest ?? 0) * market.lotSize,
            ceChangeOi: Number(ce.changeinOpenInterest ?? 0) * market.lotSize,
            ceIv: Number(ce.impliedVolatility ?? 14),
            ceDelta: Number(approxCeDelta.toFixed(2)),
            ceGamma: 0.0005,
            ceTheta: Number((-Math.max(4, ceLtp * 0.06)).toFixed(2)),
            ceVega: 12,
            ceBid: Number(ce.bidprice ?? ceLtp),
            ceAsk: Number(ce.askPrice ?? ceLtp),
            ceVolume: Number(ce.totalTradedVolume ?? 0),
            peLtp,
            peOi: Number(pe.openInterest ?? 0) * market.lotSize,
            peChangeOi: Number(pe.changeinOpenInterest ?? 0) * market.lotSize,
            peIv: Number(pe.impliedVolatility ?? 14),
            peDelta: Number((approxCeDelta - 1).toFixed(2)),
            peGamma: 0.0005,
            peTheta: Number((-Math.max(4, peLtp * 0.06)).toFixed(2)),
            peVega: 12,
            peBid: Number(pe.bidprice ?? peLtp),
            peAsk: Number(pe.askPrice ?? peLtp),
            peVolume: Number(pe.totalTradedVolume ?? 0),
          };
        });

      if (strikes.length < 5) return null;

      return {
        strikes,
        expiryLabel: nearestExpiry,
        underlyingSpot:
          typeof json?.records?.underlyingValue === 'number'
            ? Number(json.records.underlyingValue.toFixed(2))
            : null,
        source: `NSE India Public Live Option Chain (${market.nseOptionSymbol})`,
        isLiveOi: true,
      };
    } catch {
      return null;
    }
  }
}

/**
 * Priority-10 macro institutional flow source from NSE India FII/DII daily cash flow API.
 */
export class NseFiiDiiMacroSource implements IMacroFlowSource {
  readonly id = 'nse_fii_dii';
  readonly name = 'NSE India Official FII/DII Daily Flow';
  readonly priority = 10;

  async fetchFiiDii(options: DataFetchOptions): Promise<FiiDiiSnapshot | null> {
    if (options.scenario && options.scenario !== 'LIVE') {
      if (options.scenario === 'BULLISH_CONSENSUS') {
        return {
          date: 'Simulated Session',
          fiiNetCr: 2840.5,
          diiNetCr: 1920.2,
          source: 'Scenario Simulator (Institutional Buying)',
        };
      }
      if (options.scenario === 'BEARISH_BREAKDOWN') {
        return {
          date: 'Simulated Session',
          fiiNetCr: -3410.8,
          diiNetCr: 740.0,
          source: 'Scenario Simulator (FII Outflow)',
        };
      }
      return {
        date: 'Simulated Session',
        fiiNetCr: -320.4,
        diiNetCr: 410.6,
        source: 'Scenario Simulator (Balanced Flow)',
      };
    }

    const authedHeaders = await warmNseCookies();
    if (!authedHeaders) return null;

    try {
      const resp = await fetchWithTimeout(
        'https://www.nseindia.com/api/fiidiiTradeReact',
        authedHeaders,
        3000
      );
      if (!resp.ok) return null;
      const rows = (await resp.json()) as Array<{
        category?: string;
        date?: string;
        netValue?: string;
      }>;
      if (!Array.isArray(rows) || rows.length === 0) return null;
      const fii = rows.find((r) => (r.category ?? '').toUpperCase().includes('FII'));
      const dii = rows.find((r) => (r.category ?? '').toUpperCase().includes('DII'));
      if (!fii && !dii) return null;
      return {
        date: fii?.date ?? dii?.date ?? 'Latest NSE EOD',
        fiiNetCr: Number(String(fii?.netValue ?? '0').replace(/,/g, '')) || 0,
        diiNetCr: Number(String(dii?.netValue ?? '0').replace(/,/g, '')) || 0,
        source: 'NSE India Official FII/DII Daily Flow',
      };
    } catch {
      return null;
    }
  }
}
