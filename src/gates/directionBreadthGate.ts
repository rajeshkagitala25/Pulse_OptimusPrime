import type { GateBias, GateContext, GateEvaluation, GateStatus, IGate } from '../core/types.ts';

export interface DirectionBreadthGateConfig {
  antiChaseRsiHigh: number;
  antiChaseRsiLow: number;
  antiChaseBbHigh: number;
  antiChaseBbLow: number;
  minAlignedHeavyweights: number;
}

const DEFAULT_CONFIG: DirectionBreadthGateConfig = {
  antiChaseRsiHigh: 68,
  antiChaseRsiLow: 32,
  antiChaseBbHigh: 0.9,
  antiChaseBbLow: 0.1,
  minAlignedHeavyweights: 3,
};

/**
 * Gate 2 (Order 20): Direction, Heavyweight Breadth & V2 Anti-Chase Exhaustion Guard.
 * Evaluates Spot vs VWAP, EMA(20)/EMA(50), DI dominance, top constituent breadth,
 * cross-index confirmation, and RSI/Bollinger %B exhaustion filters.
 */
export class DirectionBreadthGate implements IGate {
  readonly id = 'direction_breadth';
  readonly order = 20;
  readonly title = 'Direction, Breadth & Anti-Chase Guard';
  readonly description =
    'Confirms directional control across VWAP, EMAs, index heavyweights, and cross-index momentum while blocking overbought/oversold chasing.';

  private readonly config: DirectionBreadthGateConfig;

  constructor(config: Partial<DirectionBreadthGateConfig> = {}) {
    this.config = { ...DEFAULT_CONFIG, ...config };
  }

  evaluate(ctx: GateContext): GateEvaluation {
    const { data, technical } = ctx;
    const {
      spotPrice,
      heavyweights,
      crossIndexChangePct,
      crossIndexLabel,
      market,
    } = data;
    const {
      vwapEstimate,
      ema20,
      ema50,
      plusDi,
      minusDi,
      rsi14,
      bbPercentB,
      bullishHeavyweightsCount,
      bearishHeavyweightsCount,
      weightedBreadthScore,
    } = technical;

    let dirPoints = 0;
    if (spotPrice > vwapEstimate) dirPoints += 22;
    else if (spotPrice < vwapEstimate) dirPoints -= 22;

    if (spotPrice > ema20 && ema20 >= ema50) dirPoints += 18;
    else if (spotPrice < ema20 && ema20 <= ema50) dirPoints -= 18;

    if (plusDi > minusDi + 3) dirPoints += 12;
    else if (minusDi > plusDi + 3) dirPoints -= 12;

    if (heavyweights.length > 0) {
      if (bullishHeavyweightsCount >= 4 || weightedBreadthScore >= 0.45) dirPoints += 24;
      else if (bullishHeavyweightsCount >= this.config.minAlignedHeavyweights && weightedBreadthScore > 0.1)
        dirPoints += 14;
      else if (bearishHeavyweightsCount >= 4 || weightedBreadthScore <= -0.45) dirPoints -= 24;
      else if (bearishHeavyweightsCount >= this.config.minAlignedHeavyweights && weightedBreadthScore < -0.1)
        dirPoints -= 14;
    }

    if (crossIndexChangePct !== null) {
      if (crossIndexChangePct >= 0.35) dirPoints += 12;
      else if (crossIndexChangePct <= -0.35) dirPoints -= 12;
    }

    const bias: GateBias = dirPoints >= 20 ? 'BULLISH' : dirPoints <= -20 ? 'BEARISH' : 'NEUTRAL';
    const requiredAligned = Math.min(this.config.minAlignedHeavyweights, heavyweights.length);
    const breadthAligned =
      heavyweights.length === 0 ||
      (bias === 'BULLISH' && bullishHeavyweightsCount >= requiredAligned) ||
      (bias === 'BEARISH' && bearishHeavyweightsCount >= requiredAligned);

    const antiChaseGuard: 'CLEAR' | 'OVERBOUGHT_WAIT' | 'OVERSOLD_WAIT' =
      bias === 'BULLISH' &&
      (rsi14 > this.config.antiChaseRsiHigh || bbPercentB > this.config.antiChaseBbHigh)
        ? 'OVERBOUGHT_WAIT'
        : bias === 'BEARISH' &&
            (rsi14 < this.config.antiChaseRsiLow || bbPercentB < this.config.antiChaseBbLow)
          ? 'OVERSOLD_WAIT'
          : 'CLEAR';

    ctx.state.dirPoints = dirPoints;
    ctx.state.breadthAligned = breadthAligned;
    ctx.state.antiChaseGuard = antiChaseGuard;
    if (bias !== 'NEUTRAL') {
      ctx.state.primaryBias = bias;
    }

    let status: GateStatus = 'PASS';
    let headline = '';
    let detail = '';

    if (bias === 'NEUTRAL') {
      status = 'FAIL';
      headline = 'Mixed structure & constituent divergence — no clear directional control';
      detail = `${market.shortName} Spot (${spotPrice.toFixed(1)}) vs VWAP (${vwapEstimate.toFixed(1)}) and Top-${heavyweights.length} heavyweights (${bullishHeavyweightsCount}↑ / ${bearishHeavyweightsCount}↓) lack directional consensus.`;
    } else if (antiChaseGuard !== 'CLEAR') {
      status = 'CAUTION';
      headline =
        antiChaseGuard === 'OVERBOUGHT_WAIT'
          ? `Anti-Chase Guard active (RSI ${rsi14.toFixed(1)}, %B ${(bbPercentB * 100).toFixed(0)}%) — wait for pullback`
          : `Anti-Chase Guard active (RSI ${rsi14.toFixed(1)}, %B ${(bbPercentB * 100).toFixed(0)}%) — wait for bounce`;
      detail =
        antiChaseGuard === 'OVERBOUGHT_WAIT'
          ? `Trend is bullish, but ${market.shortName} is stretched into overbought exhaustion. Wait for a retest toward EMA20 (${ema20.toFixed(1)}) or VWAP (${vwapEstimate.toFixed(1)}) before going LONG.`
          : `Trend is bearish, but ${market.shortName} is stretched into oversold exhaustion. Wait for a pullback toward EMA20 (${ema20.toFixed(1)}) or VWAP (${vwapEstimate.toFixed(1)}) before going SHORT.`;
    } else if (!breadthAligned) {
      status = 'CAUTION';
      headline = `${bias === 'BULLISH' ? 'Bullish' : 'Bearish'} spot bias, but heavyweights are split (${bullishHeavyweightsCount}/${heavyweights.length} green)`;
      detail = `Index moves without constituent participation (weighted avg ${weightedBreadthScore >= 0 ? '+' : ''}${weightedBreadthScore}%) risk failing quickly. Require ≥${requiredAligned}/${heavyweights.length} aligned heavyweights.`;
    } else {
      status = 'PASS';
      headline = `${bias === 'BULLISH' ? 'LONG' : 'SHORT'} control confirmed across VWAP, EMAs & heavyweights (Anti-Chase clear)`;
      const crossNote =
        crossIndexLabel && crossIndexChangePct !== null
          ? ` and ${crossIndexLabel} at ${crossIndexChangePct >= 0 ? '+' : ''}${crossIndexChangePct.toFixed(2)}%`
          : '';
      detail = `Spot is ${spotPrice >= vwapEstimate ? 'above' : 'below'} session VWAP (${vwapEstimate.toFixed(1)}) with RSI ${rsi14.toFixed(1)} in non-stretched zone, ${bias === 'BULLISH' ? bullishHeavyweightsCount : bearishHeavyweightsCount}/${heavyweights.length} ${market.shortName} heavyweights aligned${crossNote}.`;
    }

    return {
      id: this.id,
      gateNumber: ctx.priorGates.length + 1,
      title: this.title,
      status,
      bias,
      headline,
      metrics: [
        {
          label: 'Spot vs VWAP',
          value: `${spotPrice >= vwapEstimate ? '+' : ''}${(spotPrice - vwapEstimate).toFixed(1)} pts`,
        },
        {
          label: 'Heavyweights',
          value: `${bullishHeavyweightsCount}↑ / ${bearishHeavyweightsCount}↓`,
        },
        {
          label: 'RSI / %B',
          value: `${rsi14.toFixed(0)} / ${(bbPercentB * 100).toFixed(0)}%`,
        },
      ],
      detail,
      scoreContribution: dirPoints,
    };
  }
}
