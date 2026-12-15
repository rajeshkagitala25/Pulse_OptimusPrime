import { round2 } from '../core/quant.ts';
import type {
  GateContext,
  GateEvaluation,
  GateStatus,
  IGate,
  OptionSide,
  TradeDirection,
  TradeExecutionPlan,
} from '../core/types.ts';
import type { PricingGateExtension } from './optionPricingGate.ts';

export interface ExecutionRiskGateConfig {
  minDirectionalScore: number;
  stopLossPct: number;
  targetPct: number;
  trailBeTriggerPct: number;
  trailBeSlPct: number;
  trailLockTriggerPct: number;
  trailLockSlPct: number;
}

const DEFAULT_CONFIG: ExecutionRiskGateConfig = {
  minDirectionalScore: 30,
  stopLossPct: 22,
  targetPct: 42,
  trailBeTriggerPct: 16,
  trailBeSlPct: 2,
  trailLockTriggerPct: 28,
  trailLockSlPct: 14,
};

/**
 * Gate 5 (Order 50): Execution Plan & V2 2-Step Trailing Risk Gate.
 * Synthesizes all prior gates (including any user-registered custom gates!) into a canonical
 * LONG / SHORT / WAIT / NO_TRADE verdict with hard SL, target, and 2-step trailing SL milestones.
 */
export class ExecutionRiskGate implements IGate {
  readonly id = 'execution_risk';
  readonly order = 50;
  readonly title = 'Execution Plan & 2-Step Trailing Risk Gate';
  readonly description =
    'Produces final LONG/SHORT/WAIT/NO_TRADE verdict with spot invalidation, hard -22% SL, +42% target, and V2 2-step trailing SL milestones.';

  private readonly config: ExecutionRiskGateConfig;

  constructor(config: Partial<ExecutionRiskGateConfig> = {}) {
    this.config = { ...DEFAULT_CONFIG, ...config };
  }

  evaluate(ctx: GateContext): GateEvaluation {
    const { data, technical, oi, pricing, priorGates, state } = ctx;
    const { market, spotPrice } = data;

    const regimeGate = priorGates.find((g) => g.id === 'regime_speed');
    const directionGate = priorGates.find((g) => g.id === 'direction_breadth');
    const oiGate = priorGates.find((g) => g.id === 'oi_walls');
    const pricingGate = priorGates.find((g) => g.id === 'option_pricing');

    // Sum score contributions from all prior gates (automatically picks up custom Gate 6+ contributions!)
    const summedScore = priorGates.reduce((acc, g) => acc + (g.scoreContribution ?? 0), 0);
    const directionalScore = Math.max(-100, Math.min(100, Math.round(summedScore)));
    state.directionalScore = directionalScore;

    const customHardBlocks = priorGates.filter(
      (g) =>
        g.hardBlock &&
        g.id !== 'regime_speed' &&
        g.id !== 'option_pricing'
    );

    const pricingExt = (ctx.extensions['option_pricing'] ?? {}) as Partial<PricingGateExtension>;
    const recommendedStrike = pricingExt.recommendedStrike ?? pricing.atmStrike;
    const recommendedLtp = pricingExt.recommendedLtp ?? pricing.atmCeLtp;
    const recommendedDelta = pricingExt.recommendedDelta ?? 0.62;
    const recommendedTheta = pricingExt.recommendedTheta ?? -10;
    const thetaToPremiumPct = pricingExt.thetaToPremiumPct ?? 6;
    const bidAskSpreadPct = pricingExt.bidAskSpreadPct ?? 0.35;
    const preferDebitSpread = pricingExt.preferDebitSpread ?? false;

    const gate2Bias = directionGate?.bias ?? state.primaryBias;

    let direction: TradeDirection = 'WAIT';
    let directionLabel = 'WAIT — Confirmation Pending';

    if (regimeGate?.status === 'FAIL') {
      direction = 'NO_TRADE';
      directionLabel = 'NO TRADE — Theta Trap / Sideways Regime';
    } else if (customHardBlocks.length > 0) {
      direction = 'NO_TRADE';
      directionLabel = `NO TRADE — Blocked by ${customHardBlocks[0].title}`;
    } else if (state.antiChaseGuard === 'OVERBOUGHT_WAIT') {
      direction = 'WAIT';
      directionLabel = 'WAIT — Overbought Anti-Chase Pullback Guard';
    } else if (state.antiChaseGuard === 'OVERSOLD_WAIT') {
      direction = 'WAIT';
      directionLabel = 'WAIT — Oversold Anti-Chase Bounce Guard';
    } else if (
      gate2Bias === 'BULLISH' &&
      state.breadthAligned &&
      oiGate?.status !== 'FAIL' &&
      pricingGate?.status !== 'FAIL' &&
      directionalScore >= this.config.minDirectionalScore
    ) {
      direction = 'LONG';
      directionLabel = preferDebitSpread
        ? `LONG ${market.shortName} — ${recommendedStrike} CE (or Bull Call Spread)`
        : `LONG ${market.shortName} — ${recommendedStrike} CE (${market.itmOffsetPts}-pt ITM)`;
    } else if (
      gate2Bias === 'BEARISH' &&
      state.breadthAligned &&
      oiGate?.status !== 'FAIL' &&
      pricingGate?.status !== 'FAIL' &&
      directionalScore <= -this.config.minDirectionalScore
    ) {
      direction = 'SHORT';
      directionLabel = preferDebitSpread
        ? `SHORT ${market.shortName} — ${recommendedStrike} PE (or Bear Put Spread)`
        : `SHORT ${market.shortName} — ${recommendedStrike} PE (${market.itmOffsetPts}-pt ITM)`;
    } else {
      direction = 'WAIT';
      directionLabel =
        !state.breadthAligned && gate2Bias !== 'NEUTRAL'
          ? 'WAIT — Constituent Breadth Split'
          : 'WAIT — Conflicting Gates (Stand Aside)';
    }

    const recommendedOptionType: OptionSide | null =
      direction === 'LONG' ? 'CE' : direction === 'SHORT' ? 'PE' : null;
    const strikeSelectionMode: 'ITM' | 'ATM' | 'NONE' =
      recommendedOptionType === null
        ? 'NONE'
        : recommendedStrike !== pricing.atmStrike
          ? 'ITM'
          : 'ATM';

    const minSpotBuf = Math.max(Math.round(market.strikeStep * 0.7), Math.round(technical.atr14 * 1.1));
    const minTargetDist = Math.max(
      Math.round(market.strikeStep * 1.7),
      Math.round(technical.atr14 * 2.2)
    );

    const spotInvalidation =
      recommendedOptionType === 'CE'
        ? Math.round(Math.max(oi.putWallStrike, Math.min(technical.vwapEstimate, spotPrice) - minSpotBuf))
        : recommendedOptionType === 'PE'
          ? Math.round(Math.min(oi.callWallStrike, Math.max(technical.vwapEstimate, spotPrice) + minSpotBuf))
          : Math.round(spotPrice);

    const targetSpot =
      recommendedOptionType === 'CE'
        ? Math.round(Math.min(oi.callWallStrike, spotPrice + minTargetDist))
        : recommendedOptionType === 'PE'
          ? Math.round(Math.max(oi.putWallStrike, spotPrice - minTargetDist))
          : Math.round(spotPrice);

    const premiumStopLoss = round2(Math.max(5, recommendedLtp * (1 - this.config.stopLossPct / 100)));
    const premiumTarget = round2(recommendedLtp * (1 + this.config.targetPct / 100));
    const trailingBreakevenTrigger = round2(
      recommendedLtp * (1 + this.config.trailBeTriggerPct / 100)
    );
    const trailingBreakevenSl = round2(recommendedLtp * (1 + this.config.trailBeSlPct / 100));
    const trailingLockTrigger = round2(
      recommendedLtp * (1 + this.config.trailLockTriggerPct / 100)
    );
    const trailingLockSl = round2(recommendedLtp * (1 + this.config.trailLockSlPct / 100));

    const executionPlan: TradeExecutionPlan = {
      direction,
      directionLabel,
      recommendedOptionType,
      recommendedStrike,
      strikeSelectionMode,
      recommendedLtp,
      recommendedDelta,
      recommendedTheta,
      thetaToPremiumPct,
      bidAskSpreadPct,
      preferDebitSpread,
      spotInvalidation,
      targetSpot,
      premiumStopLoss,
      premiumTarget,
      trailingBreakevenTrigger,
      trailingBreakevenSl,
      trailingLockTrigger,
      trailingLockSl,
      lotSize: market.lotSize,
      estimatedLotCostInr: Math.round(recommendedLtp * market.lotSize),
    };
    state.executionPlan = executionPlan;

    const status: GateStatus =
      direction === 'LONG' || direction === 'SHORT'
        ? oiGate?.status === 'CAUTION' || pricingGate?.status === 'CAUTION'
          ? 'CAUTION'
          : 'PASS'
        : 'FAIL';

    const headline =
      direction === 'LONG' || direction === 'SHORT'
        ? `${direction} ${recommendedStrike} ${recommendedOptionType} · Spot SL ${spotInvalidation.toLocaleString('en-IN')} · 2-Step Trailing SL`
        : direction === 'NO_TRADE'
          ? 'Capital preservation active — skip entry until regime & filters clear'
          : state.antiChaseGuard !== 'CLEAR'
            ? `Anti-Chase Guard active — wait for pullback toward EMA20 (${technical.ema20.toFixed(0)}) / VWAP (${technical.vwapEstimate.toFixed(0)})`
            : 'Stand aside until VWAP, heavyweights & OI walls align cleanly';

    const detail =
      direction === 'LONG' || direction === 'SHORT'
        ? `Entry ~₹${recommendedLtp.toFixed(1)} (1 lot = ₹${executionPlan.estimatedLotCostInr.toLocaleString('en-IN')}), hard SL ₹${premiumStopLoss.toFixed(1)} (-${this.config.stopLossPct}%), target ₹${premiumTarget.toFixed(1)} (+${this.config.targetPct}%). Trail SL to ₹${trailingBreakevenSl.toFixed(1)} (+${this.config.trailBeSlPct}% BE) at ₹${trailingBreakevenTrigger.toFixed(1)}, and lock ₹${trailingLockSl.toFixed(1)} (+${this.config.trailLockSlPct}%) at ₹${trailingLockTrigger.toFixed(1)}. Spot invalidation: ${spotInvalidation.toLocaleString('en-IN')}.`
        : `Trigger watch: breakout above ${Math.max(technical.orbHigh, oi.callWallStrike).toLocaleString('en-IN')} for LONG (CE) or breakdown below ${Math.min(technical.orbLow, oi.putWallStrike).toLocaleString('en-IN')} for SHORT (PE).`;

    return {
      id: this.id,
      gateNumber: ctx.priorGates.length + 1,
      title: this.title,
      status,
      bias: direction === 'LONG' ? 'BULLISH' : direction === 'SHORT' ? 'BEARISH' : 'NEUTRAL',
      headline,
      metrics: [
        {
          label: 'Contract',
          value: recommendedOptionType
            ? `${recommendedStrike} ${recommendedOptionType}`
            : 'Stand Aside',
        },
        {
          label: 'Spot SL',
          value: recommendedOptionType ? spotInvalidation.toLocaleString('en-IN') : '—',
        },
        {
          label: 'Trail BE',
          value: recommendedOptionType ? `₹${trailingBreakevenTrigger.toFixed(0)}` : '—',
        },
      ],
      detail,
    };
  }
}
