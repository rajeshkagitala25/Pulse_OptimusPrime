import type { DataSourceRegistry } from '../core/registries.ts';
import type {
  DataFetchOptions,
  FiiDiiSnapshot,
  MarketConfig,
  MarketDataBundle,
  OptionChainResult,
  SpotBarsResult,
} from '../core/types.ts';

/**
 * Walks the registered DataSourceRegistry in priority order for a given market,
 * automatically failing over from live broker/exchange APIs to free public feeds
 * and finally calibrated fallbacks.
 */
export async function resolveMarketDataBundle(
  registry: DataSourceRegistry,
  market: MarketConfig,
  options: DataFetchOptions
): Promise<MarketDataBundle> {
  // 1. Resolve Spot + OHLCV Bars + Constituents by priority
  let spotData: SpotBarsResult | null = null;
  for (const source of registry.getSpotSourcesFor(market)) {
    try {
      const candidate = await source.fetchSpotAndBars(market, options);
      if (candidate && candidate.bars.length >= 20) {
        spotData = candidate;
        break;
      }
    } catch {
      continue;
    }
  }

  if (!spotData) {
    throw new Error(`No spot/bars data source succeeded for market ${market.id}`);
  }

  // 2. Resolve Option Chain & Macro FII/DII flow concurrently
  const [chainData, fiiDii] = await Promise.all([
    (async (): Promise<OptionChainResult | null> => {
      for (const source of registry.getOptionChainSourcesFor(market)) {
        try {
          const candidate = await source.fetchOptionChain(
            market,
            spotData.spotPrice,
            spotData.indiaVix,
            options
          );
          if (candidate && candidate.strikes.length >= 5) {
            return candidate;
          }
        } catch {
          continue;
        }
      }
      return null;
    })(),
    (async (): Promise<FiiDiiSnapshot | null> => {
      for (const source of registry.getMacroFlowSources()) {
        try {
          const candidate = await source.fetchFiiDii(options);
          if (candidate) return candidate;
        } catch {
          continue;
        }
      }
      return null;
    })(),
  ]);

  if (!chainData) {
    throw new Error(`No option chain data source succeeded for market ${market.id}`);
  }

  const effectiveSpot =
    chainData.isLiveOi &&
    chainData.underlyingSpot &&
    chainData.underlyingSpot > 100 &&
    options.scenario === 'LIVE'
      ? chainData.underlyingSpot
      : spotData.spotPrice;

  return {
    market,
    spotPrice: effectiveSpot,
    previousClose: spotData.previousClose,
    spotChangePct: spotData.spotChangePct,
    indiaVix: spotData.indiaVix,
    marketState: spotData.marketState,
    bars: spotData.bars,
    strikes: chainData.strikes,
    expiryLabel: chainData.expiryLabel,
    heavyweights: spotData.heavyweights,
    crossIndexLabel: spotData.crossIndexLabel,
    crossIndexPrice: spotData.crossIndexPrice,
    crossIndexChangePct: spotData.crossIndexChangePct,
    fiiDii,
    sources: {
      spot: spotData.spotSource,
      heavyweights: spotData.heavyweightsSource,
      optionChain: chainData.source,
      fiiDii: fiiDii ? fiiDii.source : 'FII/DII institutional feed unavailable',
    },
    isLiveSpot: spotData.isLive,
    isLiveOi: chainData.isLiveOi,
  };
}
