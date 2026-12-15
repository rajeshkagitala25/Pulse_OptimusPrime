import { calculateBlackScholes, round2 } from './quant.ts';
import type { OptionSide } from './types.ts';
import type {
  IMarketFeedAdapter,
  InstrumentContract,
  MultiAssetSpec,
  OptionQuoteLive,
  PinnedExpiry,
} from './v2Types.ts';

/**
 * Optional Phase 4 MCX Commodities Plugin Specs (Spec §4.1).
 * - Underlying = Active Front-Month Futures (NEVER spot)
 * - Dedicated `MCX` session clock (`09:00–23:30` / `23:55` winter; auto-flat `23:15 IST`)
 */
export const MCX_COMMODITY_SPECS: readonly MultiAssetSpec[] = [
  {
    id: 'CRUDEOIL',
    symbol: 'CRUDEOIL',
    name: 'MCX Crude Oil',
    assetClass: 'MCX_COMMODITY',
    underlyingSegment: 'MCX_FO',
    optionSegment: 'MCX_FO',
    expiryCycle: 'MONTHLY',
    sessionClock: 'MCX',
    sectorCluster: 'ENERGY_COMMODITY',
    defaultLotSize: 100,
    strikeStep: 50,
    maxSpreadPct: 1.0,
    maxStrikeDistanceSteps: 4,
    atmSubscriptionRadiusSteps: 4,
    fallbackSpot: 6050,
    isFuturesUnderlying: true,
    expiryWeekday: 4,
    masterWeight: 0.25,
  },
  {
    id: 'NATURALGAS',
    symbol: 'NATURALGAS',
    name: 'MCX Natural Gas',
    assetClass: 'MCX_COMMODITY',
    underlyingSegment: 'MCX_FO',
    optionSegment: 'MCX_FO',
    expiryCycle: 'MONTHLY',
    sessionClock: 'MCX',
    sectorCluster: 'ENERGY_COMMODITY',
    defaultLotSize: 1250,
    strikeStep: 5,
    maxSpreadPct: 1.2,
    maxStrikeDistanceSteps: 4,
    atmSubscriptionRadiusSteps: 4,
    fallbackSpot: 265,
    isFuturesUnderlying: true,
    expiryWeekday: 4,
    masterWeight: 0.2,
  },
  {
    id: 'GOLD',
    symbol: 'GOLD',
    name: 'MCX Gold',
    assetClass: 'MCX_COMMODITY',
    underlyingSegment: 'MCX_FO',
    optionSegment: 'MCX_FO',
    expiryCycle: 'BIMONTHLY',
    sessionClock: 'MCX',
    sectorCluster: 'PRECIOUS_METALS',
    defaultLotSize: 100,
    strikeStep: 100,
    maxSpreadPct: 1.0,
    maxStrikeDistanceSteps: 4,
    atmSubscriptionRadiusSteps: 4,
    fallbackSpot: 76500,
    isFuturesUnderlying: true,
    expiryWeekday: 4,
    masterWeight: 0.3,
  },
  {
    id: 'SILVER',
    symbol: 'SILVER',
    name: 'MCX Silver',
    assetClass: 'MCX_COMMODITY',
    underlyingSegment: 'MCX_FO',
    optionSegment: 'MCX_FO',
    expiryCycle: 'BIMONTHLY',
    sessionClock: 'MCX',
    sectorCluster: 'PRECIOUS_METALS',
    defaultLotSize: 30,
    strikeStep: 250,
    maxSpreadPct: 1.0,
    maxStrikeDistanceSteps: 4,
    atmSubscriptionRadiusSteps: 4,
    fallbackSpot: 91500,
    isFuturesUnderlying: true,
    expiryWeekday: 4,
    masterWeight: 0.25,
  },
];

function toCompactToken(iso: string): string {
  const months = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
  const [y, m, d] = iso.split('-').map(Number);
  return `${String(d).padStart(2, '0')}${months[(m - 1) % 12]}${String(y).slice(-2)}`;
}

/**
 * Enforces Spec §4.1 MCX invariant: underlying MUST be active Front-Month Futures (never spot).
 */
export function validateMcxUnderlying(
  contract: { exchangeSegment?: string; optionType?: string; isFuturesUnderlying?: boolean; expiryIso?: string | null; instrumentKey?: string }
): boolean;
export function validateMcxUnderlying(
  spec: MultiAssetSpec,
  underlyingContractOrKey: InstrumentContract | string
): { valid: boolean; reason: string | null };
export function validateMcxUnderlying(
  specOrContract: MultiAssetSpec | { exchangeSegment?: string; optionType?: string; isFuturesUnderlying?: boolean; expiryIso?: string | null; instrumentKey?: string },
  underlyingContractOrKey?: InstrumentContract | string
): boolean | { valid: boolean; reason: string | null } {
  if (underlyingContractOrKey === undefined) {
    const c = specOrContract as {
      exchangeSegment?: string;
      optionType?: string;
      isFuturesUnderlying?: boolean;
      expiryIso?: string | null;
      instrumentKey?: string;
    };
    const keyUpper = (c.instrumentKey ?? '').toUpperCase();
    const isSpot = c.optionType === 'SPOT' || keyUpper.includes('SPOT') || c.isFuturesUnderlying === false;
    if (isSpot) return false;
    return c.optionType === 'FUT' || c.isFuturesUnderlying === true || keyUpper.includes('FUT');
  }
  const spec = specOrContract as MultiAssetSpec;
  if (spec.assetClass !== 'MCX_COMMODITY') {
    return { valid: true, reason: null };
  }
  if (!spec.isFuturesUnderlying) {
    return {
      valid: false,
      reason: `MCX commodity ${spec.id} must have isFuturesUnderlying=true (never spot).`,
    };
  }
  if (typeof underlyingContractOrKey === 'string') {
    const key = underlyingContractOrKey.toUpperCase();
    if (!key.startsWith('MCX_FO|') || !key.includes('FUT') || key.includes('SPOT')) {
      return {
        valid: false,
        reason: `Invalid MCX underlying key "${underlyingContractOrKey}": must be MCX_FO front-month FUT (never spot).`,
      };
    }
    return { valid: true, reason: null };
  }

  if (
    underlyingContractOrKey.exchangeSegment !== 'MCX_FO' ||
    underlyingContractOrKey.optionType !== 'FUT'
  ) {
    return {
      valid: false,
      reason: `Invalid MCX underlying contract "${underlyingContractOrKey.instrumentKey}": optionType must be FUT in MCX_FO (never SPOT).`,
    };
  }
  return { valid: true, reason: null };
}

/**
 * Synthesizes an MCX option chain + local Black-Scholes Greeks from front-month futures price
 * (required when using Upstox V3, whose `/v2/option/chain` does NOT support `MCX_FO`).
 */
export function synthesizeMcxOptionChain(params: {
  spec?: MultiAssetSpec;
  underlyingId?: string;
  futuresPrice: number;
  pinnedExpiry?: PinnedExpiry;
  expiryIso?: string;
  strikeStep?: number;
  lotSize?: number;
  ivPct?: number;
  daysToExpiry?: number;
  radiusSteps?: number;
}): OptionQuoteLive[] {
  const matchedSpec =
    params.spec ??
    MCX_COMMODITY_SPECS.find(
      (s) => s.id === params.underlyingId || s.symbol === params.underlyingId
    ) ??
    MCX_COMMODITY_SPECS[0];
  const futuresPrice = params.futuresPrice;
  const expiryIso = params.pinnedExpiry?.expiryIso ?? params.expiryIso ?? '2026-12-24';
  const strikeStep = params.strikeStep ?? matchedSpec.strikeStep;
  const lotSize = params.lotSize ?? params.pinnedExpiry?.lotSize ?? matchedSpec.defaultLotSize;
  const ivPct = params.ivPct ?? 24;
  const dte = Math.max(1, params.daysToExpiry ?? params.pinnedExpiry?.tradingDaysToExpiry ?? 12);
  const radius = params.radiusSteps ?? matchedSpec.atmSubscriptionRadiusSteps ?? 4;
  const atm = Math.round(futuresPrice / strikeStep) * strikeStep;
  const quotes: OptionQuoteLive[] = [];

  for (let i = -radius; i <= radius; i++) {
    const strike = atm + i * strikeStep;
    if (strike <= 0) continue;
    for (const opt of ['CE', 'PE'] as const) {
      const bs = calculateBlackScholes(futuresPrice, strike, dte, ivPct, opt as OptionSide);
      const halfSpread = round2(bs.premium * 0.0025);
      quotes.push({
        instrumentKey: `MCX_FO|${matchedSpec.symbol}${toCompactToken(expiryIso)}${strike}${opt}`,
        strike,
        optionType: opt,
        expiryIso,
        lotSize,
        exchangeSegment: 'MCX_FO',
        ltp: bs.premium,
        bid: round2(Math.max(0.05, bs.premium - halfSpread)),
        ask: round2(bs.premium + halfSpread),
        oi: Math.round(lotSize * 8_000 * Math.exp(-Math.pow(i / 3, 2))),
        changeOi: opt === 'PE' ? 4_500 : -2_200,
        iv: bs.iv,
        delta: bs.delta,
        gamma: bs.gamma,
        theta: bs.theta,
        vega: bs.vega,
        volume: 12_000,
      });
    }
  }
  return quotes;
}

/**
 * Resolves MCX option chain automatically:
 * - If `adapter.supportsMcxOptionChain` (e.g. DhanHQ v2 / TrueData) -> uses native chain.
 * - If not (e.g. Upstox V3) -> falls back seamlessly to `synthesizeMcxOptionChain` (Black-Scholes).
 */
export async function resolveMcxOptionChain(params: {
  adapter: IMarketFeedAdapter;
  spec?: MultiAssetSpec;
  underlyingId?: string;
  futuresPrice: number;
  pinnedExpiry?: PinnedExpiry;
  expiryIso?: string;
  strikeStep?: number;
  lotSize?: number;
  ivPct?: number;
  daysToExpiry?: number;
  radiusSteps?: number;
}): Promise<{
  quotes: OptionQuoteLive[];
  chain: OptionQuoteLive[];
  source: 'NATIVE_ADAPTER' | 'SYNTHESIZED_BLACK_SCHOLES';
}> {
  const { adapter, spec, underlyingId, futuresPrice, pinnedExpiry, expiryIso, ivPct } = params;
  const resolvedUnderlyingId = spec?.id ?? underlyingId ?? MCX_COMMODITY_SPECS[0].id;
  const resolvedExpiryIso = pinnedExpiry?.expiryIso ?? expiryIso ?? '2026-12-24';

  if (adapter.supportsMcxOptionChain && typeof adapter.fetchOptionChain === 'function') {
    const nativeQuotes = await adapter.fetchOptionChain(resolvedUnderlyingId, resolvedExpiryIso);
    if (nativeQuotes.length > 0) {
      return { quotes: nativeQuotes, chain: nativeQuotes, source: 'NATIVE_ADAPTER' };
    }
  }
  const synthesized = synthesizeMcxOptionChain({
    spec,
    underlyingId: resolvedUnderlyingId,
    futuresPrice,
    pinnedExpiry,
    expiryIso: resolvedExpiryIso,
    strikeStep: params.strikeStep,
    lotSize: params.lotSize,
    ivPct,
    daysToExpiry: params.daysToExpiry,
    radiusSteps: params.radiusSteps,
  });
  return {
    quotes: synthesized,
    chain: synthesized,
    source: 'SYNTHESIZED_BLACK_SCHOLES',
  };
}
