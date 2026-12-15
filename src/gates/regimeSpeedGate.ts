import type { GateBias, GateContext, GateEvaluation, GateStatus, IGate } from '../core/types.ts';

export interface RegimeSpeedGateConfig {
  minTrendingAdx: number;
  strongTrendingAdx: number;
}

const DEFAULT_CONFIG: RegimeSpeedGateConfig = {
  minTrendingAdx: 18,
  strongTrendingAdx: 22,
};

/**
 * Gate 1 (Order 10): Regime & Speed — Theta-Trap Detector.
 * Adapted from NiftyPulse 5-Gate V2 and generalized using index-specific OI wall pin thresholds.
 */
export class RegimeSpeedGate implements IGate {
  readonly id = 'regime_speed';
  readonly order = 10;
  readonly title = 'Regime & Speed (Theta-Trap Filter)';
  readonly description =
    'Filters out choppy low-ADX regimes and tight Call/Put OI wall pins where option buyers suffer rapid Theta decay.';

  private readonly config: RegimeSpeedGateConfig;

  constructor(config: Partial<RegimeSpeedGateConfig> = {}) {
    this.config = { ...DEFAULT_CONFIG, ...config };
  }

  evaluate(ctx: GateContext): GateEvaluation {
    const { data, technical, oi, pricing } = ctx;
    const { adx14, plusDi, minusDi, atr14, atrPct, orbHigh, orbLow } = technical;
    const { wallSpanPts, callWallStrike, putWallStrike } = oi;
    const { market } = data;

    const isTightWallPin = wallSpanPts > 0 && wallSpanPts <= market.tightWallPinPts;

    let status: GateStatus = 'PASS';
    let bias: GateBias =
      plusDi > minusDi + 2 ? 'BULLISH' : minusDi > plusDi + 2 ? 'BEARISH' : 'NEUTRAL';
    let headline = `Trending regime (ADX ${adx14.toFixed(1)}) — momentum favors directional setups`;
    let detail = `ADX(14) at ${adx14.toFixed(1)} with ATR ${atr14.toFixed(1)} pts (${atrPct}%) and ATM Straddle ₹${pricing.atmStraddlePrice.toFixed(0)} (±${Math.round(pricing.atmStraddlePrice)} pts expected band).`;
    let hardBlock = false;

    if (adx14 < this.config.minTrendingAdx || isTightWallPin) {
      status = 'FAIL';
      bias = 'NEUTRAL';
      hardBlock = true;
      headline = isTightWallPin
        ? `Tight OI pin (${putWallStrike}–${callWallStrike}, span ${wallSpanPts} pts) — high Theta decay risk`
        : `Low trend strength (ADX ${adx14.toFixed(1)} < ${this.config.minTrendingAdx}) — choppy Theta-trap zone`;
      detail = `When ADX stays under ${this.config.minTrendingAdx} or Call/Put walls sit within ${market.tightWallPinPts} pts on ${market.shortName}, directional buyers bleed premium rapidly. Wait for range expansion above ${orbHigh} or below ${orbLow}.`;
    } else if (adx14 < this.config.strongTrendingAdx) {
      status = 'CAUTION';
      headline = `Developing trend (ADX ${adx14.toFixed(1)}) — watch for breakout expansion`;
      detail = `Trend strength is borderline (${this.config.minTrendingAdx}–${this.config.strongTrendingAdx}). Keep size modest until ADX crosses ${this.config.strongTrendingAdx} or ATR expands on a clean level break.`;
    }

    return {
      id: this.id,
      gateNumber: ctx.priorGates.length + 1,
      title: this.title,
      status,
      bias,
      headline,
      metrics: [
        { label: 'ADX (14)', value: adx14.toFixed(1) },
        { label: 'ATR (14)', value: `${atr14.toFixed(1)} pts` },
        { label: 'ATM Straddle', value: `₹${pricing.atmStraddlePrice.toFixed(0)}` },
      ],
      detail,
      hardBlock,
    };
  }
}
