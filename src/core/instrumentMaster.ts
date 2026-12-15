import { countTradingDaysBetween, getIstDateString } from './sessionClock.ts';
import type { OptionSide } from './types.ts';
import type {
  AssetClass,
  ExpiryCycle,
  IMarketFeedAdapter,
  InstrumentContract,
  MultiAssetSpec,
  PinnedExpiry,
  TrackedBotTrade,
} from './v2Types.ts';

export const CORE_INDEX_SPECS: readonly MultiAssetSpec[] = [
  {
    id: 'NIFTY50',
    symbol: 'NIFTY',
    name: 'NIFTY 50',
    assetClass: 'NSE_INDEX',
    underlyingSegment: 'NSE_INDEX',
    optionSegment: 'NSE_FO',
    expiryCycle: 'WEEKLY',
    sessionClock: 'NSE_BSE',
    sectorCluster: 'BROAD_INDEX',
    defaultLotSize: 65,
    strikeStep: 50,
    maxSpreadPct: 0.8,
    maxStrikeDistanceSteps: 5,
    atmSubscriptionRadiusSteps: 5,
    fallbackSpot: 24800,
    isFuturesUnderlying: false,
    underlyingInstrumentKey: 'NSE_INDEX|Nifty 50',
    expiryWeekday: 2, // Tuesday (NSE weekly expiry since Sep 2025)
    masterWeight: 0.4,
    heavyweights: [
      { symbol: 'HDFCBANK', name: 'HDFC Bank', weightPct: 12.1 },
      { symbol: 'RELIANCE', name: 'Reliance Ind.', weightPct: 9.4 },
      { symbol: 'ICICIBANK', name: 'ICICI Bank', weightPct: 8.6 },
      { symbol: 'INFY', name: 'Infosys', weightPct: 5.9 },
      { symbol: 'TCS', name: 'TCS', weightPct: 4.3 },
    ],
  },
  {
    id: 'SENSEX',
    symbol: 'SENSEX',
    name: 'BSE SENSEX',
    assetClass: 'BSE_INDEX',
    underlyingSegment: 'BSE_INDEX',
    optionSegment: 'BSE_FO',
    expiryCycle: 'WEEKLY',
    sessionClock: 'NSE_BSE',
    sectorCluster: 'BROAD_INDEX',
    defaultLotSize: 20,
    strikeStep: 100,
    maxSpreadPct: 0.8,
    maxStrikeDistanceSteps: 5,
    atmSubscriptionRadiusSteps: 5,
    fallbackSpot: 81500,
    isFuturesUnderlying: false,
    underlyingInstrumentKey: 'BSE_INDEX|SENSEX',
    expiryWeekday: 4, // Thursday (BSE weekly expiry since Sep 2025)
    masterWeight: 0.25,
    heavyweights: [
      { symbol: 'HDFCBANK', name: 'HDFC Bank', weightPct: 14.2 },
      { symbol: 'RELIANCE', name: 'Reliance Ind.', weightPct: 11.6 },
      { symbol: 'ICICIBANK', name: 'ICICI Bank', weightPct: 10.1 },
      { symbol: 'INFY', name: 'Infosys', weightPct: 7.4 },
      { symbol: 'LT', name: 'Larsen & Toubro', weightPct: 5.2 },
    ],
  },
  {
    id: 'BANKNIFTY',
    symbol: 'BANKNIFTY',
    name: 'BANK NIFTY',
    assetClass: 'NSE_INDEX',
    underlyingSegment: 'NSE_INDEX',
    optionSegment: 'NSE_FO',
    expiryCycle: 'MONTHLY', // SEBI Nov 2024 mandatory monthly-only expiry
    sessionClock: 'NSE_BSE',
    sectorCluster: 'BANKING',
    defaultLotSize: 30,
    strikeStep: 100,
    maxSpreadPct: 0.8,
    maxStrikeDistanceSteps: 5,
    atmSubscriptionRadiusSteps: 5,
    fallbackSpot: 52500,
    isFuturesUnderlying: false,
    underlyingInstrumentKey: 'NSE_INDEX|Nifty Bank',
    expiryWeekday: 2, // Last Tuesday of month (NSE monthly expiry since Sep 2025)
    masterWeight: 0.35,
    heavyweights: [
      { symbol: 'HDFCBANK', name: 'HDFC Bank', weightPct: 28.5 },
      { symbol: 'ICICIBANK', name: 'ICICI Bank', weightPct: 23.8 },
      { symbol: 'SBIN', name: 'SBI', weightPct: 11.4 },
      { symbol: 'KOTAKBANK', name: 'Kotak Bank', weightPct: 10.1 },
      { symbol: 'AXISBANK', name: 'Axis Bank', weightPct: 9.6 },
    ],
  },
];

function formatExpiryLabel(iso: string): string {
  const [y, m, d] = iso.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d, 12, 0, 0));
  return dt.toLocaleDateString('en-IN', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    timeZone: 'UTC',
  });
}

function toCompactExpiryToken(iso: string): string {
  const months = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
  const [y, m, d] = iso.split('-').map(Number);
  return `${String(d).padStart(2, '0')}${months[(m - 1) % 12]}${String(y).slice(-2)}`;
}

function computeFallbackExpiryIso(istDate: string, cycle: ExpiryCycle, weekday = 2): string {
  const [y, m, d] = istDate.split('-').map(Number);
  const base = new Date(Date.UTC(y, m - 1, d, 12, 0, 0));

  if (cycle === 'WEEKLY') {
    const curDow = base.getUTCDay();
    const diff = (weekday - curDow + 7) % 7;
    base.setUTCDate(base.getUTCDate() + diff);
    return base.toISOString().slice(0, 10);
  }

  // Monthly / Bi-Monthly: last target weekday of the month (or next month if already past)
  const findLastWeekday = (yr: number, mo: number): Date => {
    const last = new Date(Date.UTC(yr, mo + 1, 0, 12, 0, 0));
    while (last.getUTCDay() !== weekday) {
      last.setUTCDate(last.getUTCDate() - 1);
    }
    return last;
  };

  let target = findLastWeekday(y, m - 1);
  if (target.toISOString().slice(0, 10) < istDate) {
    target = findLastWeekday(y, m);
  }
  return target.toISOString().slice(0, 10);
}

/**
 * Loads daily NSE/BSE/MCX instrument masters at 08:45 IST, pins one immutable expiry
 * per instrument at 09:00 IST (preventing mid-day expiry switches), and computes
 * WebSocket subscription budgets (`ATM ± 5` indices, `ATM ± 2` stocks + active trades).
 */
export class InstrumentMasterService {
  private readonly assets = new Map<string, MultiAssetSpec>();
  private readonly contractsByUnderlying = new Map<string, InstrumentContract[]>();
  private readonly pinnedByDate = new Map<string, Map<string, PinnedExpiry>>();
  private readonly underlyingIdByKey = new Map<string, string>();
  private readonly contractByKey = new Map<string, InstrumentContract>();
  private readonly latestSpotKeyByUnderlying = new Map<string, string>();
  private readonly optionKeyLookup = new Map<string, string>();
  private readonly contractArrayIdxByUnderlying = new Map<string, Map<string, number>>();

  constructor(initialAssets: readonly MultiAssetSpec[] = CORE_INDEX_SPECS) {
    for (const spec of initialAssets) {
      this.registerAsset(spec);
    }
  }

  registerAsset(spec: MultiAssetSpec): this {
    // Enforce SEBI Nov 2024 monthly-only rule for BANKNIFTY and NSE Stock Options
    if (
      (spec.id === 'BANKNIFTY' || spec.assetClass === 'NSE_STOCK') &&
      spec.expiryCycle === 'WEEKLY'
    ) {
      throw new Error(
        `[InstrumentMaster] ${spec.id} must use MONTHLY expiryCycle (SEBI monthly-only rule).`
      );
    }
    this.assets.set(spec.id, spec);
    const staticKey = spec.underlyingInstrumentKey ?? `${spec.underlyingSegment}|${spec.symbol}`;
    this.underlyingIdByKey.set(staticKey, spec.id);
    return this;
  }

  getAsset(id: string): MultiAssetSpec | undefined {
    return this.assets.get(id);
  }

  listAssets(filter?: { assetClass?: AssetClass; sessionClock?: 'NSE_BSE' | 'MCX' }): MultiAssetSpec[] {
    const all = Array.from(this.assets.values());
    if (!filter) return all;
    return all.filter((a) => {
      if (filter.assetClass && a.assetClass !== filter.assetClass) return false;
      if (filter.sessionClock && a.sessionClock !== filter.sessionClock) return false;
      return true;
    });
  }

  private indexContract(c: InstrumentContract): void {
    let list = this.contractsByUnderlying.get(c.underlyingId);
    let idxMap = this.contractArrayIdxByUnderlying.get(c.underlyingId);
    if (!list) {
      list = [];
      this.contractsByUnderlying.set(c.underlyingId, list);
    }
    if (!idxMap) {
      idxMap = new Map<string, number>();
      this.contractArrayIdxByUnderlying.set(c.underlyingId, idxMap);
    }

    const existingIdx = idxMap.get(c.instrumentKey);
    if (existingIdx !== undefined) {
      list[existingIdx] = c;
    } else {
      idxMap.set(c.instrumentKey, list.length);
      list.push(c);
    }

    this.contractByKey.set(c.instrumentKey, c);
    this.underlyingIdByKey.set(c.instrumentKey, c.underlyingId);

    if (c.optionType === 'SPOT') {
      this.latestSpotKeyByUnderlying.set(c.underlyingId, c.instrumentKey);
    } else if ((c.optionType === 'CE' || c.optionType === 'PE') && c.expiryIso && c.strike !== null) {
      this.optionKeyLookup.set(`${c.underlyingId}|${c.expiryIso}|${c.strike}|${c.optionType}`, c.instrumentKey);
    }
  }

  private evictUnderlyingContracts(underlyingId: string): void {
    const prevContracts = this.contractsByUnderlying.get(underlyingId);
    if (prevContracts) {
      for (const prev of prevContracts) {
        if (this.contractByKey.get(prev.instrumentKey)?.underlyingId === underlyingId) {
          this.contractByKey.delete(prev.instrumentKey);
        }
        if (
          prev.optionType === 'SPOT' &&
          this.latestSpotKeyByUnderlying.get(underlyingId) === prev.instrumentKey
        ) {
          this.latestSpotKeyByUnderlying.delete(underlyingId);
        } else if (
          (prev.optionType === 'CE' || prev.optionType === 'PE') &&
          prev.expiryIso &&
          prev.strike !== null
        ) {
          const optKey = `${prev.underlyingId}|${prev.expiryIso}|${prev.strike}|${prev.optionType}`;
          if (this.optionKeyLookup.get(optKey) === prev.instrumentKey) {
            this.optionKeyLookup.delete(optKey);
          }
        }
      }
    }
    this.contractsByUnderlying.set(underlyingId, []);
    this.contractArrayIdxByUnderlying.set(underlyingId, new Map<string, number>());
  }

  /**
   * Loads daily contract metadata from the broker feed adapter (08:45 IST).
   */
  async loadDailyMaster(
    adapter: IMarketFeedAdapter,
    refDate: Date = new Date()
  ): Promise<InstrumentContract[]> {
    const segments = new Set<'NSE' | 'BSE' | 'MCX'>();
    for (const asset of this.assets.values()) {
      if (asset.optionSegment.startsWith('NSE')) segments.add('NSE');
      else if (asset.optionSegment.startsWith('BSE')) segments.add('BSE');
      else if (asset.optionSegment.startsWith('MCX')) segments.add('MCX');
    }

    const loaded: InstrumentContract[] = [];
    for (const seg of segments) {
      const contracts = await adapter.fetchInstrumentMaster(seg, refDate);
      if (contracts.length === 0) continue;

      const freshByUnderlying = new Map<string, InstrumentContract[]>();
      for (const c of contracts) {
        loaded.push(c);
        let group = freshByUnderlying.get(c.underlyingId);
        if (!group) {
          group = [];
          freshByUnderlying.set(c.underlyingId, group);
        }
        group.push(c);
      }

      for (const [uid, freshContracts] of freshByUnderlying.entries()) {
        // Evict stale contracts for refreshed underlyings only; keep `underlyingIdByKey`
        // additive and `pinnedByDate` untouched.
        this.evictUnderlyingContracts(uid);
        for (const c of freshContracts) {
          this.indexContract(c);
        }
      }
    }
    return loaded;
  }

  getContractsForUnderlying(underlyingId: string): InstrumentContract[] {
    return this.contractsByUnderlying.get(underlyingId) ?? [];
  }

  /**
   * Pins one immutable expiry per registered asset for `istDate` (09:00 IST).
   * Calling again on the same `istDate` NEVER overwrites already-pinned expiries
   * (strict daily expiry pinning invariant, Spec §10.1), while still pinning any
   * newly registered assets.
   */
  pinDailyExpiries(
    istDate: string,
    refDate?: Date,
    holidays?: ReadonlySet<string>
  ): Record<string, PinnedExpiry> {
    let dayMap = this.pinnedByDate.get(istDate);
    if (!dayMap) {
      dayMap = new Map<string, PinnedExpiry>();
      this.pinnedByDate.set(istDate, dayMap);
    }

    const pinnedAtIst = refDate ? `${getIstDateString(refDate)}T09:00:00+05:30` : `${istDate}T09:00:00+05:30`;

    for (const asset of this.assets.values()) {
      // Immutable once pinned for the trading day
      if (dayMap.has(asset.id)) continue;

      const contracts = this.contractsByUnderlying.get(asset.id) ?? [];
      const optionContracts = contracts.filter(
        (c) => (c.optionType === 'CE' || c.optionType === 'PE') && c.expiryIso && c.expiryIso >= istDate
      );
      const uniqueExpiries = Array.from(
        new Set(optionContracts.map((c) => c.expiryIso as string))
      ).sort();

      let chosenExpiryIso: string;
      if (uniqueExpiries.length > 0) {
        if (asset.expiryCycle === 'WEEKLY') {
          chosenExpiryIso = uniqueExpiries[0];
        } else {
          // Monthly / Bi-Monthly: select the last expiry in the nearest active month
          const firstMonth = uniqueExpiries[0].slice(0, 7);
          const sameMonth = uniqueExpiries.filter((e) => e.startsWith(firstMonth));
          chosenExpiryIso = sameMonth[sameMonth.length - 1] ?? uniqueExpiries[0];
        }
      } else {
        chosenExpiryIso = computeFallbackExpiryIso(
          istDate,
          asset.expiryCycle,
          asset.expiryWeekday ?? 4
        );
      }

      const matchingContract = optionContracts.find((c) => c.expiryIso === chosenExpiryIso);
      const lotSize = matchingContract?.lotSize ?? asset.defaultLotSize;

      // For MCX commodities (futures underlying), also pin the active front-month futures key
      let underlyingFuturesKey: string | undefined;
      if (asset.isFuturesUnderlying) {
        const futContracts = contracts
          .filter((c) => c.optionType === 'FUT' && c.expiryIso && c.expiryIso >= istDate)
          .sort((a, b) => (a.expiryIso ?? '').localeCompare(b.expiryIso ?? ''));
        underlyingFuturesKey =
          futContracts[0]?.instrumentKey ??
          `${asset.optionSegment}|${asset.symbol}${toCompactExpiryToken(chosenExpiryIso)}FUT`;
        this.underlyingIdByKey.set(underlyingFuturesKey, asset.id);
      }

      const tradingDaysToExpiry = countTradingDaysBetween(istDate, chosenExpiryIso, holidays);

      dayMap.set(asset.id, {
        underlyingId: asset.id,
        expiryCycle: asset.expiryCycle,
        expiryIso: chosenExpiryIso,
        expiryLabel: formatExpiryLabel(chosenExpiryIso),
        tradingDaysToExpiry,
        pinnedAtIst,
        lotSize,
        ...(underlyingFuturesKey ? { underlyingFuturesKey } : {}),
      });
    }

    return Object.fromEntries(dayMap.entries());
  }

  getPinnedExpiry(underlyingId: string, istDate: string): PinnedExpiry | null {
    return this.pinnedByDate.get(istDate)?.get(underlyingId) ?? null;
  }

  restorePinnedExpiries(istDate: string, map: Record<string, PinnedExpiry>): void {
    const dayMap = new Map<string, PinnedExpiry>(Object.entries(map));
    this.pinnedByDate.set(istDate, dayMap);
    for (const [underlyingId, pinned] of dayMap.entries()) {
      if (pinned.underlyingFuturesKey) {
        this.underlyingIdByKey.set(pinned.underlyingFuturesKey, underlyingId);
      }
    }
  }

  buildOptionInstrumentKey(
    asset: MultiAssetSpec | string,
    expiryIso: string,
    strike: number,
    optionType: OptionSide
  ): string {
    const resolved = typeof asset === 'string' ? this.assets.get(asset) : asset;
    const underlyingId = resolved?.id ?? (typeof asset === 'string' ? asset : '');

    const indexed = this.optionKeyLookup.get(
      `${underlyingId}|${expiryIso}|${strike}|${optionType}`
    );
    if (indexed) return indexed;

    const contracts = this.contractsByUnderlying.get(underlyingId);
    if (contracts) {
      const exact = contracts.find(
        (c) =>
          c.expiryIso === expiryIso &&
          c.strike === strike &&
          c.optionType === optionType
      );
      if (exact) return exact.instrumentKey;
    }

    const optionSegment = resolved?.optionSegment ?? 'NSE_FO';
    const symbol = resolved?.symbol ?? underlyingId;
    return `${optionSegment}|${symbol}${toCompactExpiryToken(expiryIso)}${strike}${optionType}`;
  }

  getUnderlyingInstrumentKey(asset: MultiAssetSpec | string, istDate?: string): string {
    const resolved = typeof asset === 'string' ? this.assets.get(asset) : asset;
    if (!resolved) {
      return typeof asset === 'string' ? asset : '';
    }

    // Futures underlyings (MCX commodities) MUST resolve to front-month FUT first, never SPOT
    if (resolved.isFuturesUnderlying) {
      if (istDate) {
        const pinned = this.getPinnedExpiry(resolved.id, istDate);
        if (pinned?.underlyingFuturesKey) return pinned.underlyingFuturesKey;
      }
      const contracts = this.contractsByUnderlying.get(resolved.id);
      if (contracts) {
        const futContracts = contracts
          .filter((c) => c.optionType === 'FUT' && c.expiryIso && (!istDate || c.expiryIso >= istDate))
          .sort((a, b) => (a.expiryIso ?? '').localeCompare(b.expiryIso ?? ''));
        if (futContracts[0]) return futContracts[0].instrumentKey;
      }
      return resolved.underlyingInstrumentKey ?? `${resolved.underlyingSegment}|${resolved.symbol}`;
    }

    // Non-futures underlyings (NSE/BSE indices & NSE stocks): prefer latest loaded SPOT (real Upstox ISIN)
    const loadedSpotKey = this.latestSpotKeyByUnderlying.get(resolved.id);
    if (loadedSpotKey) return loadedSpotKey;

    return resolved.underlyingInstrumentKey ?? `${resolved.underlyingSegment}|${resolved.symbol}`;
  }

  /**
   * O(1) reverse map from any broker `instrumentKey` (static underlying key, loaded
   * SPOT/ISIN key, FUT key, CE/PE option key, India VIX, or pinned futures key)
   * back to its canonical `underlyingId`, or `null` if unknown.
   */
  findUnderlyingByInstrumentKey(instrumentKey: string): string | null {
    return this.underlyingIdByKey.get(instrumentKey) ?? null;
  }

  getContractByInstrumentKey(instrumentKey: string): InstrumentContract | null {
    return this.contractByKey.get(instrumentKey) ?? null;
  }

  /**
   * Computes deduplicated WebSocket subscription keys:
   * - Underlying spot / front-month futures for each registered asset
   * - ATM ± 5 strikes (CE & PE) for indices; ATM ± 2 strikes (CE & PE) for Top 10 stocks
   * - Exact immutable `instrumentKey` for every open active trade
   */
  computeSubscriptionKeys(
    spotsByUnderlying: Record<string, number>,
    istDate: string,
    activeTrades: readonly TrackedBotTrade[] = []
  ): string[] {
    const keys = new Set<string>();
    const pinnedMap = this.pinDailyExpiries(istDate);

    for (const asset of this.assets.values()) {
      const underlyingKey = this.getUnderlyingInstrumentKey(asset, istDate);
      keys.add(underlyingKey);

      const spot = spotsByUnderlying[asset.id] ?? asset.fallbackSpot;
      const pinned = pinnedMap[asset.id];
      if (!pinned || !Number.isFinite(spot) || spot <= 0) continue;

      const atm = Math.round(spot / asset.strikeStep) * asset.strikeStep;
      const radius =
        asset.atmSubscriptionRadiusSteps ?? (asset.assetClass === 'NSE_STOCK' ? 2 : 5);

      for (let step = -radius; step <= radius; step++) {
        const strike = atm + step * asset.strikeStep;
        if (strike <= 0) continue;
        keys.add(this.buildOptionInstrumentKey(asset, pinned.expiryIso, strike, 'CE'));
        keys.add(this.buildOptionInstrumentKey(asset, pinned.expiryIso, strike, 'PE'));
      }
    }

    for (const trade of activeTrades) {
      if (
        trade.status === 'TRIGGERED' ||
        trade.status === 'TRACKING' ||
        trade.status === 'TRAIL_BE_LOCKED' ||
        trade.status === 'TRAIL_PROFIT_LOCKED'
      ) {
        keys.add(trade.instrumentKey);
      }
    }

    return Array.from(keys);
  }
}
