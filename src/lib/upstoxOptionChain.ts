import type { OptionChainRow } from './quant.ts';
import type { OptionChainStrikeLive } from './optionBuyingAgent.ts';

export interface UpstoxLiveOptionChainSuccess {
  ok: true;
  strikes: OptionChainStrikeLive[];
  expiryIso: string;
  expiryLabel: string;
  underlyingSpot: number | null;
  atmStrike: number;
  pcr: number;
  maxPain: number;
  source: string;
  fetchedAt: string;
}

export interface UpstoxLiveOptionChainFailure {
  ok: false;
  statusCode: number | null;
  isAuthError: boolean;
  reason: string;
}

export type UpstoxLiveOptionChainResult =
  | UpstoxLiveOptionChainSuccess
  | UpstoxLiveOptionChainFailure;

const UPSTOX_NIFTY_KEY = 'NSE_INDEX|Nifty 50';

async function fetchWithTimeout(
  url: string,
  options: RequestInit = {},
  timeoutMs = 8500
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

function normalizeIvPercent(rawIv: unknown): number {
  const n = Number(rawIv ?? 0);
  if (!Number.isFinite(n) || n <= 0) return 0;
  // Upstox API v2 normally returns IV in % (e.g. 17.85); guard if decimal (0.1785)
  const pct = n <= 1.5 ? n * 100 : n;
  return Number(pct.toFixed(2));
}

function normalizeExpiryToIso(raw: unknown): string | null {
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return trimmed;
    if (/^\d{4}-\d{2}-\d{2}T/.test(trimmed)) return trimmed.slice(0, 10);
    const asNum = Number(trimmed);
    if (Number.isFinite(asNum) && asNum > 1e11) {
      return new Date(asNum).toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
    }
  } else if (typeof raw === 'number' && Number.isFinite(raw) && raw > 1e11) {
    return new Date(raw).toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
  }
  return null;
}

export function formatExpiryDisplayLabel(isoOrRaw: string): string {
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

/**
 * Fetches all currently active NSE NIFTY 50 option expiry dates from Upstox API v2.
 * Note: Upstox only lists active non-expired contracts here, so we intentionally do NOT
 * filter against local machine clock (immune to timezone or container clock drift).
 */
async function fetchUpstoxActiveExpiries(
  accessToken: string
): Promise<{ expiries: string[]; statusCode: number | null; errorText: string | null }> {
  try {
    const url = `https://api.upstox.com/v2/option/contract?instrument_key=${encodeURIComponent(
      UPSTOX_NIFTY_KEY
    )}`;
    const resp = await fetchWithTimeout(
      url,
      {
        headers: {
          Accept: 'application/json',
          Authorization: `Bearer ${accessToken}`,
        },
      },
      9500
    );
    if (!resp.ok) {
      const txt = await resp.text().catch(() => '');
      return { expiries: [], statusCode: resp.status, errorText: txt.slice(0, 180) };
    }
    const json = (await resp.json()) as {
      data?: Array<{ expiry?: unknown }>;
    };
    const rows = Array.isArray(json?.data) ? json.data : [];
    const unique = new Set<string>();
    for (const row of rows) {
      const iso = normalizeExpiryToIso(row.expiry);
      if (iso) unique.add(iso);
    }
    return {
      expiries: Array.from(unique).sort(),
      statusCode: resp.status,
      errorText: null,
    };
  } catch (err) {
    return {
      expiries: [],
      statusCode: null,
      errorText: err instanceof Error ? err.message : 'Contract discovery timeout',
    };
  }
}

function computeChainPcrAndMaxPain(
  strikes: OptionChainStrikeLive[],
  spotRef: number
): { pcr: number; maxPain: number; atmStrike: number } {
  const atmStrike = Math.round(spotRef / 50) * 50;
  let totalCeOi = 0;
  let totalPeOi = 0;

  for (const s of strikes) {
    totalCeOi += Math.max(0, s.ceOi);
    totalPeOi += Math.max(0, s.peOi);
  }
  const pcr = totalCeOi > 0 ? Number((totalPeOi / totalCeOi).toFixed(2)) : 1;

  // Evaluate Max Pain over liquid strikes within ±1500 pts of spot (or full list if small)
  const nearStrikes = strikes.filter((s) => Math.abs(s.strike - spotRef) <= 1500);
  const evalSet = nearStrikes.length >= 5 ? nearStrikes : strikes;

  let maxPain = atmStrike;
  let minPayout = Number.POSITIVE_INFINITY;
  for (const candidate of evalSet) {
    let payout = 0;
    for (const s of evalSet) {
      if (candidate.strike > s.strike) {
        payout += (candidate.strike - s.strike) * Math.max(0, s.ceOi);
      } else if (candidate.strike < s.strike) {
        payout += (s.strike - candidate.strike) * Math.max(0, s.peOi);
      }
    }
    if (payout < minPayout) {
      minPayout = payout;
      maxPain = candidate.strike;
    }
  }

  return { pcr, maxPain, atmStrike };
}

interface RawUpstoxOptionChainItem {
  expiry?: unknown;
  pcr?: number;
  strike_price?: number;
  underlying_spot_price?: number;
  call_options?: {
    instrument_key?: string;
    market_data?: {
      ltp?: number;
      volume?: number;
      oi?: number;
      prev_oi?: number;
      close_price?: number;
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
    instrument_key?: string;
    market_data?: {
      ltp?: number;
      volume?: number;
      oi?: number;
      prev_oi?: number;
      close_price?: number;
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

async function queryUpstoxChainForExpiry(
  accessToken: string,
  expiryParam: string
): Promise<
  | {
      ok: true;
      rows: RawUpstoxOptionChainItem[];
      expiryIso: string;
    }
  | {
      ok: false;
      statusCode: number | null;
      isAuthError: boolean;
      errorDetail: string;
    }
> {
  const url = `https://api.upstox.com/v2/option/chain?instrument_key=${encodeURIComponent(
    UPSTOX_NIFTY_KEY
  )}&expiry_date=${encodeURIComponent(expiryParam)}`;
  try {
    const resp = await fetchWithTimeout(
      url,
      {
        headers: {
          Accept: 'application/json',
          Authorization: `Bearer ${accessToken}`,
        },
      },
      8500
    );

    if (resp.status === 401 || resp.status === 403) {
      return {
        ok: false,
        statusCode: resp.status,
        isAuthError: true,
        errorDetail: 'Upstox access token expired or unauthorized — please login again in Settings.',
      };
    }

    const json = (await resp.json().catch(() => null)) as {
      status?: string;
      data?: RawUpstoxOptionChainItem[];
      errors?: Array<{ message?: string; errorCode?: string }>;
    } | null;

    if (!resp.ok) {
      const msg =
        json?.errors?.[0]?.message ||
        json?.errors?.[0]?.errorCode ||
        `HTTP ${resp.status}`;
      return {
        ok: false,
        statusCode: resp.status,
        isAuthError: false,
        errorDetail: `Upstox ${resp.status} for expiry=${expiryParam}: ${msg}`,
      };
    }

    const rows = Array.isArray(json?.data) ? json.data : [];
    if (rows.length < 5) {
      return {
        ok: false,
        statusCode: resp.status,
        isAuthError: false,
        errorDetail: `Upstox returned ${rows.length} strikes for expiry=${expiryParam}`,
      };
    }

    const resolvedIso = normalizeExpiryToIso(rows[0]?.expiry) ?? expiryParam;
    return { ok: true, rows, expiryIso: resolvedIso };
  } catch (err) {
    return {
      ok: false,
      statusCode: null,
      isAuthError: false,
      errorDetail:
        err instanceof Error
          ? `Upstox request failed (${expiryParam}): ${err.message}`
          : `Upstox request timeout (${expiryParam})`,
    };
  }
}

const pinnedWeeklyExpiryByIstDate = new Map<string, string>();

/**
 * Parses a display expiry label like "08 Dec 2026" back into ISO "2026-12-08".
 */
export function parseExpiryLabelToIso(label: string | null | undefined): string | null {
  if (!label) return null;
  const trimmed = label.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return trimmed;
  const m = trimmed.match(/^(\d{1,2})\s+([A-Za-z]{3})\s+(\d{4})$/);
  if (!m) return null;
  const months: Record<string, string> = {
    jan: '01', feb: '02', mar: '03', apr: '04', may: '05', jun: '06',
    jul: '07', aug: '08', sep: '09', oct: '10', nov: '11', dec: '12',
  };
  const mm = months[m[2].toLowerCase()];
  if (!mm) return null;
  const dd = m[1].padStart(2, '0');
  return `${m[3]}-${mm}-${dd}`;
}

/**
 * Fetches live NSE NIFTY 50 Option Chain + Greeks directly from Upstox API v2
 * (`/v2/option/chain` with strict expiry pinning so transient API glitches NEVER jump
 * to next week's expiry and corrupt live trade tracking).
 */
export async function fetchUpstoxLiveOptionChain(
  accessToken: string,
  expiryType: 'WEEKLY' | 'MONTHLY',
  pinnedExpiryIso?: string | null
): Promise<UpstoxLiveOptionChainResult> {
  let lastStatus: number | null = null;
  let lastError = 'No active Upstox option chain returned';

  const tryCandidates = async (candidates: string[]): Promise<UpstoxLiveOptionChainResult | null> => {
    for (const candidate of candidates) {
      const res = await queryUpstoxChainForExpiry(accessToken, candidate);
      if (!res.ok) {
        lastStatus = res.statusCode;
        lastError = res.errorDetail;
        if (res.isAuthError) {
          return {
            ok: false,
            statusCode: res.statusCode,
            isAuthError: true,
            reason: res.errorDetail,
          };
        }
        continue;
      }

      const validRows = res.rows
        .filter((r) => typeof r.strike_price === 'number' && Number.isFinite(r.strike_price))
        .sort((a, b) => Number(a.strike_price) - Number(b.strike_price));

      if (validRows.length < 5) {
        lastError = `Upstox returned insufficient strikes for ${candidate}`;
        continue;
      }

      // Extract real-time underlying spot directly from Upstox chain
      const spotCandidate = validRows.find(
        (r) => typeof r.underlying_spot_price === 'number' && r.underlying_spot_price > 1000
      )?.underlying_spot_price;
      const underlyingSpot =
        typeof spotCandidate === 'number' && Number.isFinite(spotCandidate)
          ? Number(spotCandidate.toFixed(2))
          : null;

      const strikes: OptionChainStrikeLive[] = validRows.map((r) => {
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
          ceInstrumentKey: r.call_options?.instrument_key,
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
          peInstrumentKey: r.put_options?.instrument_key,
        };
      });

      const fallbackMidStrike = strikes[Math.floor(strikes.length / 2)]?.strike ?? 25000;
      const spotForMath = underlyingSpot ?? fallbackMidStrike;
      const { pcr, maxPain, atmStrike } = computeChainPcrAndMaxPain(strikes, spotForMath);
      const expiryLabel = formatExpiryDisplayLabel(res.expiryIso);

      console.log(
        `[Upstox OptionChain] OK param=${candidate} expiry=${res.expiryIso} strikes=${strikes.length} spot=${underlyingSpot ?? 'n/a'} pcr=${pcr} maxPain=${maxPain}`
      );

      return {
        ok: true,
        strikes,
        expiryIso: res.expiryIso,
        expiryLabel,
        underlyingSpot,
        atmStrike,
        pcr,
        maxPain,
        source: `Upstox API v2 Live NSE Option Chain (${expiryLabel})`,
        fetchedAt: new Date().toISOString(),
      };
    }
    return null;
  };

  // Strict pinned-expiry path (used by live trade tracker so it NEVER reads another week's prices)
  if (pinnedExpiryIso && /^\d{4}-\d{2}-\d{2}$/.test(pinnedExpiryIso)) {
    const pinnedRes = await tryCandidates([pinnedExpiryIso]);
    if (pinnedRes) {
      if (!pinnedRes.ok) return pinnedRes;
      if (pinnedRes.expiryIso === pinnedExpiryIso) {
        return pinnedRes;
      }
      return {
        ok: false,
        statusCode: 200,
        isAuthError: false,
        reason: `Upstox returned expiry ${pinnedRes.expiryIso} instead of pinned ${pinnedExpiryIso}`,
      };
    }
    return {
      ok: false,
      statusCode: lastStatus,
      isAuthError: false,
      reason: `Pinned expiry ${pinnedExpiryIso} temporarily unavailable: ${lastError}`,
    };
  }

  // Helper: IST clock check. Today's weekly expiry (0-DTE) stays active all day until 15:30 IST
  // and must NEVER silently roll to next week's expiry during live trading hours.
  const getIstNow = () => {
    const now = new Date();
    const todayIst = now.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: 'Asia/Kolkata',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).formatToParts(now);
    const hour = Number(parts.find((p) => p.type === 'hour')?.value ?? '0');
    const minute = Number(parts.find((p) => p.type === 'minute')?.value ?? '0');
    return { todayIst, minutesOfDay: hour * 60 + minute };
  };

  const { todayIst, minutesOfDay } = getIstNow();
  const isPostMarketClose = minutesOfDay >= 15 * 60 + 30;
  const isExpiryStillActive = (iso: string): boolean => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(iso)) return true;
    return isPostMarketClose ? iso > todayIst : iso >= todayIst;
  };
  const pinCacheKey = `${todayIst}:${isPostMarketClose ? 'POST' : 'LIVE'}`;

  // If we already pinned today's active WEEKLY expiry (e.g. 2026-12-08), query ONLY that pinned date first
  // so transient API blips can NEVER flip mid-day to next week (e.g. 2026-12-15).
  if (expiryType === 'WEEKLY') {
    const cachedIso = pinnedWeeklyExpiryByIstDate.get(pinCacheKey);
    if (cachedIso && isExpiryStillActive(cachedIso)) {
      const cachedRes = await tryCandidates([cachedIso]);
      if (cachedRes) {
        if (!cachedRes.ok) return cachedRes;
        if (cachedRes.expiryIso === cachedIso) {
          return cachedRes;
        }
      }
      // Retry exact pinned date once before failing cleanly — NEVER silently jump to next week!
      const retryRes = await tryCandidates([cachedIso]);
      if (retryRes && retryRes.ok && retryRes.expiryIso === cachedIso) {
        return retryRes;
      }
      return {
        ok: false,
        statusCode: lastStatus,
        isAuthError: false,
        reason: `Pinned weekly expiry ${cachedIso} temporarily unavailable (${lastError}) — refused to mix next week expiry`,
      };
    }
  }

  // Phase 1: Discover exact exchange-listed active dates from `/v2/option/contract` FIRST.
  // Upstox `/v2/option/chain` requires an exact YYYY-MM-DD expiry date; discovering active dates
  // guarantees we always match the exact current weekly expiry (including 0-DTE Tuesday until 15:30 IST).
  const discovered = await fetchUpstoxActiveExpiries(accessToken);
  if (discovered.statusCode === 401 || discovered.statusCode === 403) {
    return {
      ok: false,
      statusCode: discovered.statusCode,
      isAuthError: true,
      reason: 'Upstox access token expired or unauthorized — please login again in Settings.',
    };
  }

  const candidateExpiries: string[] = [];
  if (discovered.expiries.length > 0) {
    const activeExpiries = discovered.expiries.filter((e) => isExpiryStillActive(e));
    const pool = activeExpiries.length > 0 ? activeExpiries : discovered.expiries;
    if (expiryType === 'WEEKLY') {
      // ALWAYS pick the nearest active weekly expiry (`pool[0]`), including today's expiry before 15:30 IST.
      candidateExpiries.push(pool[0]);
    } else {
      const firstMonth = pool[0].slice(0, 7);
      const sameMonth = pool.filter((e) => e.startsWith(firstMonth));
      if (sameMonth.length > 0) {
        candidateExpiries.push(sameMonth[sameMonth.length - 1]);
      } else {
        candidateExpiries.push(pool[0]);
      }
    }
  } else {
    candidateExpiries.push(expiryType === 'WEEKLY' ? 'current_week' : 'current_month');
  }

  const chainRes = await tryCandidates(candidateExpiries);
  if (chainRes) {
    if (chainRes.ok && expiryType === 'WEEKLY' && /^\d{4}-\d{2}-\d{2}$/.test(chainRes.expiryIso) && isExpiryStillActive(chainRes.expiryIso)) {
      pinnedWeeklyExpiryByIstDate.set(pinCacheKey, chainRes.expiryIso);
    }
    return chainRes;
  }

  console.warn(`[Upstox OptionChain] FAILED expiryType=${expiryType}: ${lastError}`);
  return {
    ok: false,
    statusCode: lastStatus,
    isAuthError: false,
    reason: lastError,
  };
}

/**
 * Slices a full live Upstox option chain into ±halfWindow strikes around ATM
 * matching the Terminal OptionChainMatrix row contract.
 */
export function toTerminalOptionChainRows(
  chain: UpstoxLiveOptionChainSuccess,
  halfWindow = 8
): OptionChainRow[] {
  const { strikes, atmStrike } = chain;
  if (!strikes.length) return [];

  // Find closest strike index to ATM
  let atmIdx = 0;
  let bestDist = Number.POSITIVE_INFINITY;
  strikes.forEach((s, idx) => {
    const dist = Math.abs(s.strike - atmStrike);
    if (dist < bestDist) {
      bestDist = dist;
      atmIdx = idx;
    }
  });

  const start = Math.max(0, atmIdx - halfWindow);
  const end = Math.min(strikes.length, atmIdx + halfWindow + 1);
  const exactAtmStrike = strikes[atmIdx]?.strike ?? atmStrike;

  return strikes.slice(start, end).map((s) => {
    const cePrevOi = s.ceOi - s.ceChangeOi;
    const pePrevOi = s.peOi - s.peChangeOi;
    const ceOiChangePct =
      cePrevOi > 0 ? Number(((s.ceChangeOi / cePrevOi) * 100).toFixed(2)) : 0;
    const peOiChangePct =
      pePrevOi > 0 ? Number(((s.peChangeOi / pePrevOi) * 100).toFixed(2)) : 0;

    return {
      strike: s.strike,
      isAtm: s.strike === exactAtmStrike,
      ce: {
        premium: s.ceLtp,
        delta: s.ceDelta,
        gamma: s.ceGamma,
        theta: s.ceTheta,
        vega: s.ceVega,
        iv: s.ceIv,
        oi: s.ceOi,
        oiChangePct: ceOiChangePct,
        volume: s.ceVolume,
      },
      pe: {
        premium: s.peLtp,
        delta: s.peDelta,
        gamma: s.peGamma,
        theta: s.peTheta,
        vega: s.peVega,
        iv: s.peIv,
        oi: s.peOi,
        oiChangePct: peOiChangePct,
        volume: s.peVolume,
      },
    };
  });
}
