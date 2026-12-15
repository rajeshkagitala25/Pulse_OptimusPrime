import { promisify } from 'node:util';
import { gunzip } from 'node:zlib';
import { getIstDateString } from '../core/sessionClock.ts';
import type { ExchangeSegment, InstrumentContract, MultiAssetSpec } from '../core/v2Types.ts';

const gunzipAsync = promisify(gunzip);

export const UPSTOX_MASTER_URLS: Readonly<Record<'NSE' | 'BSE' | 'MCX', string>> = {
  NSE: 'https://assets.upstox.com/market-quote/instruments/exchange/NSE.json.gz',
  BSE: 'https://assets.upstox.com/market-quote/instruments/exchange/BSE.json.gz',
  MCX: 'https://assets.upstox.com/market-quote/instruments/exchange/MCX.json.gz',
};

export const INDIA_VIX_INSTRUMENT_KEY = 'NSE_INDEX|India VIX';
export const INDIA_VIX_UNDERLYING_ID = 'INDIA_VIX';

export interface UpstoxRawInstrumentRow {
  readonly segment?: string;
  readonly name?: string;
  readonly exchange?: string;
  readonly isin?: string;
  readonly instrument_type?: string;
  readonly instrument_key?: string;
  readonly exchange_token?: string;
  readonly trading_symbol?: string;
  readonly underlying_symbol?: string;
  readonly underlying_key?: string;
  readonly asset_symbol?: string;
  readonly asset_key?: string;
  readonly expiry?: number | string | null;
  readonly strike_price?: number | null;
  readonly lot_size?: number | null;
  readonly minimum_lot?: number | null;
  readonly tick_size?: number | null;
  readonly qty_multiplier?: number | null;
  readonly weekly?: boolean;
}

export interface UpstoxMasterFetchOptions {
  readonly fetchImpl?: (input: string | URL, init?: RequestInit) => Promise<Response>;
  readonly timeoutMs?: number; // default 30_000
  readonly includeIndiaVix?: boolean; // default true for NSE
  readonly baseUrl?: string;
  readonly urlOverride?: string;
  readonly refDate?: Date;
}

function normalizeTickSize(raw: number | null | undefined): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) {
    return 0.05;
  }
  // Upstox daily JSON masters express tick_size in paise (x100): 5 -> 0.05, 10 -> 0.1, 100 -> 1
  return Math.round(raw * 100) / 10_000;
}

function parseExpiryIsoIst(expiry: number | string | null | undefined): string | null {
  if (typeof expiry === 'number' && Number.isFinite(expiry) && expiry > 0) {
    const ms = expiry < 1e11 ? expiry * 1000 : expiry;
    const dt = new Date(ms);
    return Number.isNaN(dt.getTime()) ? null : getIstDateString(dt);
  }
  if (typeof expiry === 'string') {
    const trimmed = expiry.trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return trimmed;
    if (/^\d+$/.test(trimmed)) {
      const num = Number(trimmed);
      if (Number.isFinite(num) && num > 0) {
        const ms = num < 1e11 ? num * 1000 : num;
        const dt = new Date(ms);
        return Number.isNaN(dt.getTime()) ? null : getIstDateString(dt);
      }
    }
  }
  return null;
}

function resolveDerivativeLotSize(row: UpstoxRawInstrumentRow, spec: MultiAssetSpec): number {
  const rawLot =
    typeof row.lot_size === 'number' && Number.isFinite(row.lot_size) && row.lot_size > 0
      ? row.lot_size
      : 0;
  const rawMult =
    typeof row.qty_multiplier === 'number' &&
    Number.isFinite(row.qty_multiplier) &&
    row.qty_multiplier > 1
      ? row.qty_multiplier
      : 0;
  // Live MCX_FO GOLD reports lot_size=1 with qty_multiplier=100 (1 kg quoted per 10g)
  if (row.segment?.trim() === 'MCX_FO' && rawLot <= 1 && rawMult > 1) {
    return rawMult;
  }
  return rawLot > 0 ? rawLot : spec.defaultLotSize;
}

/**
 * Inflates an Upstox daily instrument master payload (gzipped or plain UTF-8 JSON)
 * off the event loop via async `node:zlib` `gunzip` and validates it is a JSON array.
 */
export async function gunzipUpstoxMasterBuffer(
  payload: Uint8Array | Buffer
): Promise<UpstoxRawInstrumentRow[]> {
  const buf = Buffer.isBuffer(payload)
    ? payload
    : Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength);

  let jsonText: string;
  if (buf.byteLength >= 2 && buf[0] === 0x1f && buf[1] === 0x8b) {
    const inflated = await gunzipAsync(buf);
    jsonText = inflated.toString('utf8');
  } else {
    jsonText = buf.toString('utf8');
  }

  const parsed: unknown = JSON.parse(jsonText);
  if (!Array.isArray(parsed)) {
    throw new Error('[UpstoxInstrumentMaster] Expected JSON array in master payload');
  }
  return parsed as UpstoxRawInstrumentRow[];
}

/**
 * Single-pass filter & normalization of raw Upstox master rows into compact `InstrumentContract[]`
 * scoped strictly to registered `specs` (plus `India VIX` on NSE when enabled).
 */
export function parseUpstoxMasterRows(
  rows: readonly UpstoxRawInstrumentRow[],
  segment: 'NSE' | 'BSE' | 'MCX',
  specs: readonly MultiAssetSpec[],
  options?: { readonly includeIndiaVix?: boolean }
): InstrumentContract[] {
  const includeIndiaVix = options?.includeIndiaVix ?? true;

  // Build O(1) spec lookup tables once per call
  const indexSpecByKey = new Map<string, MultiAssetSpec>();
  const indexSpecBySymbol = new Map<string, MultiAssetSpec>();
  const stockSpecBySymbol = new Map<string, MultiAssetSpec>();
  const foSpecBySymbol = new Map<string, MultiAssetSpec>();

  for (const spec of specs) {
    const symUpper = spec.symbol.trim().toUpperCase();
    if (spec.underlyingSegment === 'NSE_INDEX' || spec.underlyingSegment === 'BSE_INDEX') {
      if (spec.underlyingInstrumentKey) {
        indexSpecByKey.set(spec.underlyingInstrumentKey, spec);
      }
      indexSpecBySymbol.set(symUpper, spec);
    }
    if (spec.assetClass === 'NSE_STOCK' || spec.underlyingSegment === 'NSE_EQ') {
      stockSpecBySymbol.set(symUpper, spec);
    }
    if (spec.optionSegment.startsWith(segment)) {
      foSpecBySymbol.set(symUpper, spec);
    }
  }

  const targetFoSegment = `${segment}_FO`;
  const targetIndexSegment = segment === 'NSE' ? 'NSE_INDEX' : segment === 'BSE' ? 'BSE_INDEX' : '';
  const contracts: InstrumentContract[] = [];

  for (const row of rows) {
    const instrumentKey = row.instrument_key?.trim();
    const rowSegment = row.segment?.trim();
    if (!instrumentKey || !rowSegment) continue;

    // 1. Index SPOT (NSE_INDEX / BSE_INDEX) + India VIX
    if (targetIndexSegment && rowSegment === targetIndexSegment) {
      if (
        segment === 'NSE' &&
        includeIndiaVix &&
        instrumentKey === INDIA_VIX_INSTRUMENT_KEY
      ) {
        const vixSpec = indexSpecByKey.get(INDIA_VIX_INSTRUMENT_KEY);
        contracts.push({
          instrumentKey: INDIA_VIX_INSTRUMENT_KEY,
          underlyingId: vixSpec?.id ?? INDIA_VIX_UNDERLYING_ID,
          symbol: row.trading_symbol?.trim() || 'INDIA VIX',
          exchangeSegment: 'NSE_INDEX',
          optionType: 'SPOT',
          strike: null,
          expiryIso: null,
          lotSize: vixSpec?.defaultLotSize ?? 1,
          tickSize: normalizeTickSize(row.tick_size),
        });
        continue;
      }

      const tradingSymUpper = row.trading_symbol?.trim().toUpperCase();
      const spec =
        indexSpecByKey.get(instrumentKey) ??
        (tradingSymUpper ? indexSpecBySymbol.get(tradingSymUpper) : undefined);

      if (spec && spec.underlyingSegment === rowSegment) {
        contracts.push({
          instrumentKey,
          underlyingId: spec.id,
          symbol: row.trading_symbol?.trim() || spec.symbol,
          exchangeSegment: rowSegment as ExchangeSegment,
          optionType: 'SPOT',
          strike: null,
          expiryIso: null,
          lotSize: spec.defaultLotSize,
          tickSize: normalizeTickSize(row.tick_size),
        });
      }
      continue;
    }

    // 2. NSE Stock SPOT (NSE_EQ with real ISIN key NSE_EQ|INE...)
    // Live NSE_EQ rows omit underlying_symbol; match (underlying_symbol ?? trading_symbol), NEVER row.name
    if (
      segment === 'NSE' &&
      rowSegment === 'NSE_EQ' &&
      (!row.instrument_type || row.instrument_type === 'EQ')
    ) {
      const sym = (row.underlying_symbol?.trim() || row.trading_symbol?.trim() || '').toUpperCase();
      if (!sym) continue;
      const spec = stockSpecBySymbol.get(sym);
      if (!spec) continue;

      contracts.push({
        instrumentKey,
        underlyingId: spec.id,
        symbol: row.trading_symbol?.trim() || spec.symbol,
        exchangeSegment: 'NSE_EQ',
        optionType: 'SPOT',
        strike: null,
        expiryIso: null,
        lotSize: spec.defaultLotSize,
        tickSize: normalizeTickSize(row.tick_size),
      });
      continue;
    }

    // 3. Derivatives (NSE_FO / BSE_FO / MCX_FO): strict underlying_symbol equality excludes MCX minis (CRUDEOILM, GOLDM, etc.)
    if (rowSegment === targetFoSegment) {
      const sym = (row.underlying_symbol ?? '').trim().toUpperCase();
      if (!sym) continue;
      const spec = foSpecBySymbol.get(sym);
      if (!spec || spec.optionSegment !== rowSegment) continue;

      const expiryIso = parseExpiryIsoIst(row.expiry);
      if (!expiryIso) continue;

      const instType = row.instrument_type?.trim().toUpperCase();
      if (instType === 'FUT' && spec.isFuturesUnderlying) {
        contracts.push({
          instrumentKey,
          underlyingId: spec.id,
          symbol: row.trading_symbol?.trim() || `${spec.symbol}FUT`,
          exchangeSegment: rowSegment as ExchangeSegment,
          optionType: 'FUT',
          strike: null,
          expiryIso,
          lotSize: resolveDerivativeLotSize(row, spec),
          tickSize: normalizeTickSize(row.tick_size),
        });
      } else if (instType === 'CE' || instType === 'PE') {
        const strike = row.strike_price;
        if (typeof strike !== 'number' || !Number.isFinite(strike) || strike <= 0) {
          continue;
        }
        contracts.push({
          instrumentKey,
          underlyingId: spec.id,
          symbol: row.trading_symbol?.trim() || `${spec.symbol}${strike}${instType}`,
          exchangeSegment: rowSegment as ExchangeSegment,
          optionType: instType,
          strike,
          expiryIso,
          lotSize: resolveDerivativeLotSize(row, spec),
          tickSize: normalizeTickSize(row.tick_size),
        });
      }
    }
  }

  return contracts;
}

/**
 * Downloads, decompresses, and filters a single Upstox daily gzipped instrument master file
 * (`NSE.json.gz`, `BSE.json.gz`, or `MCX.json.gz`).
 */
export async function fetchUpstoxInstrumentMaster(
  segment: 'NSE' | 'BSE' | 'MCX',
  specs: readonly MultiAssetSpec[],
  options?: UpstoxMasterFetchOptions
): Promise<InstrumentContract[]> {
  const fetchFn =
    options?.fetchImpl ??
    ((input: string | URL, init?: RequestInit) => globalThis.fetch(input, init));
  const url =
    options?.urlOverride ??
    (options?.baseUrl
      ? `${options.baseUrl.replace(/\/+$/, '')}/${segment}.json.gz`
      : UPSTOX_MASTER_URLS[segment]);
  const timeoutMs = Math.max(100, options?.timeoutMs ?? 30_000);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();

  try {
    const res = await fetchFn(url, {
      method: 'GET',
      headers: { Accept: 'application/json, application/gzip, */*' },
      signal: controller.signal,
    });
    if (!res.ok) {
      throw new Error(`[UpstoxInstrumentMaster] HTTP ${res.status} fetching ${segment} master`);
    }
    const buf = new Uint8Array(await res.arrayBuffer());
    const rows = await gunzipUpstoxMasterBuffer(buf);
    return parseUpstoxMasterRows(rows, segment, specs, {
      includeIndiaVix: options?.includeIndiaVix,
    });
  } finally {
    clearTimeout(timer);
  }
}
