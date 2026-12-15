import type {
  DataFetchOptions,
  IOptionChainSource,
  MarketConfig,
  OptionChainResult,
  OptionChainStrike,
} from '../core/types.ts';

interface RawUpstoxOptionChainItem {
  expiry?: unknown;
  strike_price?: number;
  underlying_spot_price?: number;
  call_options?: {
    market_data?: {
      ltp?: number;
      volume?: number;
      oi?: number;
      prev_oi?: number;
      bid_price?: number;
      ask_price?: number;
    };
    option_greeks?: {
      iv?: number;
      delta?: number;
      gamma?: number;
      theta?: number;
      vega?: number;
    };
  };
  put_options?: {
    market_data?: {
      ltp?: number;
      volume?: number;
      oi?: number;
      prev_oi?: number;
      bid_price?: number;
      ask_price?: number;
    };
    option_greeks?: {
      iv?: number;
      delta?: number;
      gamma?: number;
      theta?: number;
      vega?: number;
    };
  };
}

function normalizeIvPercent(rawIv: unknown): number {
  const n = Number(rawIv ?? 0);
  if (!Number.isFinite(n) || n <= 0) return 0;
  const pct = n <= 1.5 ? n * 100 : n;
  return Number(pct.toFixed(2));
}

function normalizeExpiryToIso(raw: unknown): string | null {
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return trimmed;
    if (/^\d{4}-\d{2}-\d{2}T/.test(trimmed)) return trimmed.slice(0, 10);
  }
  return null;
}

function formatExpiryDisplayLabel(isoOrRaw: string): string {
  if (/^\d{4}-\d{2}-\d{2}$/.test(isoOrRaw)) {
    const [y, m, d] = isoOrRaw.split('-').map(Number);
    const dt = new Date(Date.UTC(y, m - 1, d, 12, 0, 0));
    return dt.toLocaleDateString('en-IN', {
      day: '2-digit',
      month: 'short',
      year: 'numeric',
      timeZone: 'UTC',
    });
  }
  return isoOrRaw;
}

async function fetchWithTimeout(
  url: string,
  accessToken: string,
  timeoutMs = 7000
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, {
      signal: controller.signal,
      headers: {
        Accept: 'application/json',
        Authorization: `Bearer ${accessToken}`,
      },
    });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Priority-10 live option chain source via Upstox API v2.
 * Supports any market declaring `upstoxInstrumentKey` (e.g., NIFTY 50, BANK NIFTY, SENSEX).
 */
export class UpstoxOptionChainSource implements IOptionChainSource {
  readonly id = 'upstox_option_chain';
  readonly name = 'Upstox API v2 Live Exchange Option Chain & Greeks';
  readonly priority = 10;

  supportsMarket(market: MarketConfig): boolean {
    return Boolean(market.upstoxInstrumentKey);
  }

  async fetchOptionChain(
    market: MarketConfig,
    _spotPrice: number,
    _indiaVix: number,
    options: DataFetchOptions
  ): Promise<OptionChainResult | null> {
    if (options.scenario && options.scenario !== 'LIVE') return null;

    const token = options.upstoxAccessToken?.trim() || process.env.UPSTOX_ACCESS_TOKEN?.trim();
    if (!token || !market.upstoxInstrumentKey) return null;

    const expiryCandidates =
      options.expiryType === 'WEEKLY'
        ? ['current_week', 'next_week']
        : ['current_month', 'next_month'];

    for (const expiryParam of expiryCandidates) {
      try {
        const url = `https://api.upstox.com/v2/option/chain?instrument_key=${encodeURIComponent(
          market.upstoxInstrumentKey
        )}&expiry_date=${encodeURIComponent(expiryParam)}`;
        const resp = await fetchWithTimeout(url, token, 7000);
        if (!resp.ok) continue;

        const json = (await resp.json()) as { data?: RawUpstoxOptionChainItem[] };
        const rows = (Array.isArray(json?.data) ? json.data : [])
          .filter((r) => typeof r.strike_price === 'number' && Number.isFinite(r.strike_price))
          .sort((a, b) => Number(a.strike_price) - Number(b.strike_price));

        if (rows.length < 5) continue;

        const spotCandidate = rows.find(
          (r) => typeof r.underlying_spot_price === 'number' && r.underlying_spot_price > 100
        )?.underlying_spot_price;
        const underlyingSpot =
          typeof spotCandidate === 'number' ? Number(spotCandidate.toFixed(2)) : null;

        const strikes: OptionChainStrike[] = rows.map((r) => {
          const cm = r.call_options?.market_data ?? {};
          const cg = r.call_options?.option_greeks ?? {};
          const pm = r.put_options?.market_data ?? {};
          const pg = r.put_options?.option_greeks ?? {};
          const ceLtp = Number(cm.ltp ?? 0);
          const peLtp = Number(pm.ltp ?? 0);
          const ceOi = Number(cm.oi ?? 0);
          const cePrevOi = Number(cm.prev_oi ?? ceOi);
          const peOi = Number(pm.oi ?? 0);
          const pePrevOi = Number(pm.prev_oi ?? peOi);

          return {
            strike: Number(r.strike_price),
            ceLtp: Number(ceLtp.toFixed(2)),
            ceOi,
            ceChangeOi: ceOi - cePrevOi,
            ceIv: normalizeIvPercent(cg.iv),
            ceDelta: Number(Number(cg.delta ?? 0).toFixed(3)),
            ceGamma: Number(Number(cg.gamma ?? 0).toFixed(5)),
            ceTheta: Number(Number(cg.theta ?? 0).toFixed(2)),
            ceVega: Number(Number(cg.vega ?? 0).toFixed(2)),
            ceBid: Number(cm.bid_price ?? ceLtp),
            ceAsk: Number(cm.ask_price ?? ceLtp),
            ceVolume: Number(cm.volume ?? 0),
            peLtp: Number(peLtp.toFixed(2)),
            peOi,
            peChangeOi: peOi - pePrevOi,
            peIv: normalizeIvPercent(pg.iv),
            peDelta: Number(Number(pg.delta ?? 0).toFixed(3)),
            peGamma: Number(Number(pg.gamma ?? 0).toFixed(5)),
            peTheta: Number(Number(pg.theta ?? 0).toFixed(2)),
            peVega: Number(Number(pg.vega ?? 0).toFixed(2)),
            peBid: Number(pm.bid_price ?? peLtp),
            peAsk: Number(pm.ask_price ?? peLtp),
            peVolume: Number(pm.volume ?? 0),
          };
        });

        const resolvedIso = normalizeExpiryToIso(rows[0]?.expiry) ?? expiryParam;
        const expiryLabel = formatExpiryDisplayLabel(resolvedIso);
        return {
          strikes,
          expiryLabel,
          underlyingSpot,
          source: `Upstox API v2 Live ${market.exchange} Option Chain (${expiryLabel})`,
          isLiveOi: true,
        };
      } catch {
        continue;
      }
    }

    return null;
  }
}
