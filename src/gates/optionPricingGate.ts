import { round2 } from '../core/quant.ts';
import type {
  GateContext,
  GateEvaluation,
  GateStatus,
  IGate,
  OptionSide,
} from '../core/types.ts';

export interface OptionPricingGateConfig {
  maxThetaToPremiumFailPct: number;
  maxThetaToPremiumCautionPct: number;
  maxBidAskSpreadFailPct: number;
}

const DEFAULT_CONFIG: OptionPricingGateConfig = {
  maxThetaToPremiumFailPct: 14,
  maxThetaToPremiumCautionPct: 10,
  maxBidAskSpreadFailPct: 1.8,
};

export interface PricingGateExtension {
  candidateOptionType: OptionSide | null;
  recommendedStrike: number;
  recommendedLtp: number;
  recommendedDelta: number;
  recommendedTheta: number;
  thetaToPremiumPct: number;
  bidAskSpreadPct: number;
  preferDebitSpread: boolean;
}

/**
 * Gate 4 (Order 40): Option Pricing, IV Regime & V2 ITM Strike Edge.
 * Selects index-scaled ITM strikes (e.g., 100-pt ITM for Nifty, 200-pt ITM for BankNifty/Sensex)
 * to improve Delta (0.58–0.65) and slash daily Theta decay & execution slippage.
 */
export class OptionPricingEdgeGate implements IGate {
  readonly id = 'option_pricing';
  readonly order = 40;
  readonly title = 'Option Pricing, IV & V2 ITM Strike Edge';
  readonly description =
    'Selects index-scaled ITM strikes and checks India VIX regime, daily Theta-to-LTP decay, Delta, and Bid-Ask spread slippage.';

  private readonly config: OptionPricingGateConfig;

  constructor(config: Partial<OptionPricingGateConfig> = {}) {
    this.config = { ...DEFAULT_CONFIG, ...config };
  }

  evaluate(ctx: GateContext): GateEvaluation {
    const { data, pricing } = ctx;
    const { strikes, market } = data;
    const primaryBias = ctx.state.primaryBias;

    const candidateOptionType: OptionSide | null =
      primaryBias === 'BULLISH' ? 'CE' : primaryBias === 'BEARISH' ? 'PE' : null;
    const preferDebitSpread = pricing.ivRegime === 'HIGH_EXPENSIVE';

    const sortedStrikes = [...strikes].sort((a, b) => a.strike - b.strike);
    const atmRow =
      sortedStrikes.find((r) => r.strike === pricing.atmStrike) ??
      sortedStrikes[Math.floor(sortedStrikes.length / 2)];

    let targetStrikeRow = atmRow;
    if (candidateOptionType === 'CE' && sortedStrikes.length) {
      const desiredStrike = pricing.atmStrike - market.itmOffsetPts;
      targetStrikeRow = sortedStrikes.reduce((best, cur) =>
        Math.abs(cur.strike - desiredStrike) < Math.abs(best.strike - desiredStrike) ? cur : best
      );
    } else if (candidateOptionType === 'PE' && sortedStrikes.length) {
      const desiredStrike = pricing.atmStrike + market.itmOffsetPts;
      targetStrikeRow = sortedStrikes.reduce((best, cur) =>
        Math.abs(cur.strike - desiredStrike) < Math.abs(best.strike - desiredStrike) ? cur : best
      );
    }

    const recommendedStrike = targetStrikeRow?.strike ?? pricing.atmStrike;
    const recIsCe = candidateOptionType !== 'PE';
    const recommendedLtp = round2(
      recIsCe ? (targetStrikeRow?.ceLtp ?? pricing.atmCeLtp) : (targetStrikeRow?.peLtp ?? pricing.atmPeLtp)
    );
    const recommendedDelta = round2(
      recIsCe ? (targetStrikeRow?.ceDelta ?? 0.62) : (targetStrikeRow?.peDelta ?? -0.62)
    );
    const recommendedTheta = round2(
      recIsCe ? (targetStrikeRow?.ceTheta ?? -10) : (targetStrikeRow?.peTheta ?? -10)
    );
    const recBid = recIsCe
      ? (targetStrikeRow?.ceBid ?? recommendedLtp * 0.995)
      : (targetStrikeRow?.peBid ?? recommendedLtp * 0.995);
    const recAsk = recIsCe
      ? (targetStrikeRow?.ceAsk ?? recommendedLtp * 1.005)
      : (targetStrikeRow?.peAsk ?? recommendedLtp * 1.005);

    const thetaToPremiumPct = round2(
      (Math.abs(recommendedTheta) / Math.max(recommendedLtp, 1)) * 100
    );
    const bidAskSpreadPct =
      recAsk > recBid && recommendedLtp > 0
        ? round2(((recAsk - recBid) / recommendedLtp) * 100)
        : 0.35;

    const ext: PricingGateExtension = {
      candidateOptionType,
      recommendedStrike,
      recommendedLtp,
      recommendedDelta,
      recommendedTheta,
      thetaToPremiumPct,
      bidAskSpreadPct,
      preferDebitSpread,
    };
    ctx.extensions['option_pricing'] = ext;

    let status: GateStatus = 'PASS';
    let hardBlock = false;
    let headline = `Fair ${market.itmOffsetPts}-pt ITM pricing (VIX ${pricing.indiaVix.toFixed(2)}, Theta ${thetaToPremiumPct.toFixed(1)}%/day)`;
    let detail = `ATM Straddle prices ±${Math.round(pricing.atmStraddlePrice)} pts (${pricing.expectedRangeLow}–${pricing.expectedRangeHigh}). ITM contract ${recommendedStrike} ${candidateOptionType ?? 'CE/PE'} (Δ ${Math.abs(recommendedDelta).toFixed(2)}, Spread ${bidAskSpreadPct.toFixed(2)}%) cuts Theta decay vs ATM.`;

    if (
      thetaToPremiumPct > this.config.maxThetaToPremiumFailPct ||
      bidAskSpreadPct > this.config.maxBidAskSpreadFailPct
    ) {
      status = 'FAIL';
      hardBlock = true;
      headline =
        thetaToPremiumPct > this.config.maxThetaToPremiumFailPct
          ? `Severe Theta decay (${thetaToPremiumPct.toFixed(1)}%/day) — roll to next expiry`
          : `Wide Bid-Ask spread (${bidAskSpreadPct.toFixed(2)}%) — excessive execution slippage`;
      detail = `Contract loses too much edge to daily time decay or spread friction on ${market.shortName}. Roll to next expiry or wait for tighter liquidity.`;
    } else if (
      pricing.ivRegime === 'HIGH_EXPENSIVE' ||
      thetaToPremiumPct > this.config.maxThetaToPremiumCautionPct
    ) {
      status = 'CAUTION';
      headline =
        pricing.ivRegime === 'HIGH_EXPENSIVE'
          ? `Elevated volatility (VIX ${pricing.indiaVix.toFixed(2)}) — ITM strike or Debit Spread advised`
          : `Moderate Theta drag (${thetaToPremiumPct.toFixed(1)}%/day) — requires fast momentum`;
      detail = `Elevated IV increases IV-crush risk. Using ${market.itmOffsetPts}-pt ITM (${recommendedStrike}) or pairing with an OTM short leg (Debit Spread) cushions Vega/Theta bleed.`;
    }

    return {
      id: this.id,
      gateNumber: ctx.priorGates.length + 1,
      title: this.title,
      status,
      bias: primaryBias,
      headline,
      metrics: [
        { label: 'India VIX', value: pricing.indiaVix.toFixed(2) },
        { label: 'Theta / LTP', value: `${thetaToPremiumPct.toFixed(1)}%/d` },
        { label: 'Delta', value: Math.abs(recommendedDelta).toFixed(2) },
      ],
      detail,
      hardBlock,
    };
  }
}
