import { buildCalibratedOptionChain, round2 } from '../core/quant.ts';
import type {
  DataFetchOptions,
  HeavyweightQuote,
  IOptionChainSource,
  ISpotAndBarsSource,
  MarketConfig,
  OHLCBar,
  OptionChainResult,
  ScenarioPreset,
  SpotBarsResult,
} from '../core/types.ts';
import { getIstClockMarketState } from './yahooFinanceSource.ts';

type SyntheticRegime = 'BULLISH' | 'BEARISH' | 'CHOPPY';

function resolveScenarioRegime(market: MarketConfig, scenario: ScenarioPreset): SyntheticRegime {
  switch (scenario) {
    case 'BULLISH_CONSENSUS':
      return 'BULLISH';
    case 'BEARISH_BREAKDOWN':
      return 'BEARISH';
    case 'THETA_TRAP':
      return 'CHOPPY';
    case 'BANK_DIVERGENCE':
      return market.id === 'BANKNIFTY' ? 'BEARISH' : 'BULLISH';
    case 'LIVE':
    default:
      // Deterministic slight-uptrend calibrated fallback when upstream live feeds are unreachable
      return market.id === 'BANKNIFTY' ? 'BULLISH' : 'BULLISH';
  }
}

function generateBarsForRegime(
  market: MarketConfig,
  interval: DataFetchOptions['interval'],
  regime: SyntheticRegime
): OHLCBar[] {
  const stepSecMap: Record<DataFetchOptions['interval'], number> = {
    '5m': 300,
    '15m': 900,
    '1h': 3600,
    '1d': 86400,
  };
  const count = 90;
  const step = stepSecMap[interval] ?? 900;
  const nowSec = Math.floor(Date.now() / 1000);
  const base = market.fallbackBaseSpot;
  const unitPct = base * 0.0008;

  const bars: OHLCBar[] = [];
  let price = base;

  for (let i = 0; i < count; i++) {
    const ts = nowSec - (count - i) * step;

    let stepMove = 0;
    let rangeMult = 1.0;

    if (regime === 'BULLISH') {
      // Healthy uptrend with natural 2-way pullbacks (ADX ~28-38, RSI ~57-63, BB %B ~0.68-0.78)
      const cycle = i % 5;
      const baseStep = cycle === 2 || cycle === 4 ? -unitPct * 0.45 : unitPct * 0.72;
      const lateCool = i >= 80 && i <= 85 ? -unitPct * 0.3 : 0;
      stepMove = baseStep + lateCool;
      rangeMult = 1.1;
    } else if (regime === 'BEARISH') {
      // Healthy downtrend with natural 2-way bounces (ADX ~28-38, RSI ~37-43, BB %B ~0.22-0.32)
      const cycle = i % 5;
      const baseStep = cycle === 2 || cycle === 4 ? unitPct * 0.45 : -unitPct * 0.72;
      const lateBounce = i >= 80 && i <= 85 ? unitPct * 0.3 : 0;
      stepMove = baseStep + lateBounce;
      rangeMult = 1.1;
    } else {
      // Tight sideways chop (ADX < 16)
      stepMove = (i % 2 === 0 ? 1 : -1) * unitPct * 0.42 + Math.sin(i * 0.9) * unitPct * 0.15;
      rangeMult = 0.65;
    }

    const open = price;
    const close = round2(open + stepMove);
    const wick = Math.max(market.strikeStep * 0.12, unitPct * 0.85 * rangeMult);
    const high = round2(Math.max(open, close) + wick * (0.6 + Math.abs(Math.sin(i)) * 0.45));
    const low = round2(Math.min(open, close) - wick * (0.6 + Math.abs(Math.cos(i)) * 0.45));
    const volume = Math.round(150000 + Math.abs(Math.sin(i * 0.7)) * 140000);

    bars.push({
      timestamp: ts * 1000,
      timeLabel: new Date(ts * 1000).toLocaleString('en-IN', {
        day: '2-digit',
        month: 'short',
        hour: '2-digit',
        minute: '2-digit',
        hour12: false,
      }),
      open: round2(open),
      high,
      low,
      close,
      volume,
    });
    price = close;
  }

  return bars;
}

/**
 * Priority-100 calibrated fallback & deterministic scenario simulator for Spot + Bars + Constituents.
 * Guarantees PulseOptimus always produces coherent, realistic multi-index setups even offline
 * or when testing specific market regimes (BULLISH_CONSENSUS, BEARISH_BREAKDOWN, BANK_DIVERGENCE, THETA_TRAP).
 */
export class CalibratedFallbackSpotSource implements ISpotAndBarsSource {
  readonly id = 'calibrated_fallback_spot';
  readonly name = 'Calibrated Index Fallback / Scenario Simulator';
  readonly priority = 100;

  supportsMarket(_market: MarketConfig): boolean {
    return true;
  }

  async fetchSpotAndBars(
    market: MarketConfig,
    options: DataFetchOptions
  ): Promise<SpotBarsResult | null> {
    const scenario = options.scenario ?? 'LIVE';
    const regime = resolveScenarioRegime(market, scenario);
    const bars = generateBarsForRegime(market, options.interval, regime);
    const latest = bars[bars.length - 1];
    const prevClose = bars[Math.max(0, bars.length - 26)].close;
    const spotChangePct = round2(((latest.close - prevClose) / Math.max(prevClose, 1)) * 100);

    const indiaVix =
      regime === 'CHOPPY' ? 12.1 : regime === 'BEARISH' ? 16.4 : 13.9;

    const heavyweights: HeavyweightQuote[] = market.heavyweights.map((h, idx) => {
      let chg = 0;
      if (regime === 'BULLISH') {
        chg = idx === 4 ? -0.12 : round2(0.55 + (4 - idx) * 0.22);
      } else if (regime === 'BEARISH') {
        chg = idx === 4 ? 0.1 : round2(-(0.58 + (4 - idx) * 0.24));
      } else {
        chg = idx % 2 === 0 ? 0.14 : -0.13;
      }
      return {
        symbol: h.symbol.replace(/\.(NS|BO)$/i, ''),
        name: h.name,
        weightPct: h.weightPct,
        price: round2(1200 + idx * 420),
        changePct: chg,
        status: chg > 0.15 ? 'UP' : chg < -0.15 ? 'DOWN' : 'FLAT',
      };
    });

    let crossIndexChangePct: number | null = null;
    let crossIndexPrice: number | null = null;
    if (market.crossIndexRef) {
      if (scenario === 'BANK_DIVERGENCE') {
        crossIndexChangePct = market.id === 'BANKNIFTY' ? 0.82 : -0.78;
      } else if (regime === 'BULLISH') {
        crossIndexChangePct = 0.85;
      } else if (regime === 'BEARISH') {
        crossIndexChangePct = -0.92;
      } else {
        crossIndexChangePct = 0.08;
      }
      crossIndexPrice = market.id === 'BANKNIFTY' ? 24850 : 52400;
    }

    const isSimulated = scenario !== 'LIVE';
    return {
      spotPrice: latest.close,
      previousClose: prevClose,
      spotChangePct,
      indiaVix,
      marketState: isSimulated ? 'OPEN' : getIstClockMarketState(),
      bars,
      heavyweights,
      crossIndexLabel: market.crossIndexRef?.label ?? null,
      crossIndexPrice,
      crossIndexChangePct,
      spotSource: isSimulated
        ? `Scenario Simulator (${scenario})`
        : `Calibrated ${market.exchange} Fallback (Live Feed Unreachable)`,
      heavyweightsSource: isSimulated
        ? `Scenario Constituents (${heavyweights.length}/${market.heavyweights.length})`
        : `Calibrated Constituents (${heavyweights.length}/${market.heavyweights.length})`,
      isLive: false,
    };
  }
}

/**
 * Priority-100 Black-Scholes calibrated option chain source (works for any MarketConfig).
 */
export class BlackScholesCalibratedChainSource implements IOptionChainSource {
  readonly id = 'black_scholes_calibrated_chain';
  readonly name = 'Black-Scholes Calibrated Option Chain (Index-Aware Fallback)';
  readonly priority = 100;

  supportsMarket(_market: MarketConfig): boolean {
    return true;
  }

  async fetchOptionChain(
    market: MarketConfig,
    spotPrice: number,
    indiaVix: number,
    options: DataFetchOptions
  ): Promise<OptionChainResult | null> {
    const scenario = options.scenario ?? 'LIVE';
    let skew: 'BULLISH' | 'BEARISH' | 'NEUTRAL' | 'PINNED' = 'NEUTRAL';
    if (scenario === 'BULLISH_CONSENSUS') skew = 'BULLISH';
    else if (scenario === 'BEARISH_BREAKDOWN') skew = 'BEARISH';
    else if (scenario === 'THETA_TRAP') skew = 'PINNED';
    else if (scenario === 'BANK_DIVERGENCE') {
      skew = market.id === 'BANKNIFTY' ? 'BEARISH' : 'BULLISH';
    }

    // Use stable 4-DTE mid-week pricing in scenario simulations so tests & demos aren't expiry-day dependent
    const daysOverride = scenario !== 'LIVE' ? 4 : undefined;
    const built = buildCalibratedOptionChain(
      market,
      spotPrice,
      indiaVix,
      options.expiryType,
      skew,
      daysOverride
    );
    return {
      strikes: built.strikes,
      expiryLabel: built.expiryLabel,
      underlyingSpot: spotPrice,
      source:
        scenario !== 'LIVE'
          ? `Scenario Option Chain (${scenario} · ${built.expiryLabel})`
          : `Black-Scholes Calibrated Chain (${built.expiryLabel})`,
      isLiveOi: scenario !== 'LIVE',
    };
  }
}
