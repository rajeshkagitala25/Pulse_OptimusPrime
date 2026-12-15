import { round2 } from './quant.ts';
import type { DynamicExitInput, DynamicExitPlan } from './v2Types.ts';

function clamp(val: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, val));
}

/**
 * Spec §6.2 Dynamic Metric-Driven Exit Planner.
 * Zero hardcoded percentage SL/Targets: scales to live ATR(14), India VIX, ADX(14),
 * OI Walls, structural VWAP/EMA20 anchor, 2nd-order Greeks (Δ, Γ, Θ), and Bid-Ask spread.
 */
export function computeDynamicOptionExits(input: DynamicExitInput): DynamicExitPlan {
  const {
    entryLtp,
    atr14,
    indiaVix,
    adx14,
    absDelta,
    absGamma,
    theta,
    bidAskSpreadPct,
    roomToOpposingWallPts,
    structuralAnchorDistPts,
    instrumentAtmLtp,
    isNifty,
  } = input;

  const trailBeFraction = clamp(input.trailBeFraction ?? 0.78, 0.72, 0.84);
  const trailLockFraction = clamp(input.trailLockFraction ?? 0.90, 0.85, 0.95);

  const safeAtr = Math.max(0.5, Number.isFinite(atr14) ? atr14 : 20);
  const safeLtp = Math.max(1, Number.isFinite(entryLtp) ? entryLtp : 100);
  const safeAtmLtp = Math.max(1, Number.isFinite(instrumentAtmLtp) ? instrumentAtmLtp : safeLtp);
  const safeDelta = clamp(Math.abs(absDelta), 0.05, 0.99);
  const safeGamma = Math.max(0, Math.abs(absGamma));
  const safeSpreadPct = Math.max(0, Number.isFinite(bidAskSpreadPct) ? bidAskSpreadPct : 0);

  // 1. Underlying short-momentum target & risk (points)
  const vixMult = clamp(indiaVix / 15, 0.85, 1.25);
  const adxLegFactor =
    adx14 >= 30 ? 0.64 : adx14 >= 24 ? 0.55 : adx14 >= 18 ? 0.47 : 0.40;
  let rawSpotTargetPts = safeAtr * adxLegFactor * vixMult;
  if (roomToOpposingWallPts !== null && roomToOpposingWallPts > 0) {
    rawSpotTargetPts = Math.min(
      rawSpotTargetPts,
      Math.max(safeAtr * 0.25, roomToOpposingWallPts * 0.85)
    );
  }

  const adxRiskFactor = adx14 >= 28 ? 0.34 : adx14 >= 20 ? 0.38 : 0.42;
  let rawSpotRiskPts = safeAtr * adxRiskFactor * vixMult;
  if (structuralAnchorDistPts !== null && structuralAnchorDistPts > 0) {
    rawSpotRiskPts = Math.min(
      rawSpotRiskPts,
      Math.max(safeAtr * 0.22, structuralAnchorDistPts)
    );
  }

  // 2. 2nd-Order Greeks Taylor Expansion -> Option Premium Points
  const shortHoldThetaDrag = Math.abs(theta) * 0.06; // ~20–30 min momentum capture window
  const spreadBufferRs = safeLtp * (safeSpreadPct / 100) * 0.6;

  const favorablePrem =
    safeDelta * rawSpotTargetPts +
    0.5 * safeGamma * rawSpotTargetPts ** 2 -
    shortHoldThetaDrag;

  const adversePrem =
    Math.max(
      safeDelta * rawSpotRiskPts * 0.78,
      safeDelta * rawSpotRiskPts - 0.5 * safeGamma * rawSpotRiskPts ** 2
    ) +
    shortHoldThetaDrag * 0.5 +
    spreadBufferRs;

  // 3. Instrument-proportional clamps (NIFTY LTP >= 45 -> [10..20] target, [10..16] SL)
  const scale = isNifty && safeLtp >= 45 ? 1.0 : Math.max(0.35, safeAtmLtp / 150);
  const minTargetPts = round2(10 * scale);
  const maxTargetPts = round2(20 * scale);
  const minRiskPts = round2(10 * scale);
  const maxRiskPts = round2(16 * scale);

  const rawPremReward = clamp(favorablePrem, minTargetPts, maxTargetPts);
  const rawPremRisk = clamp(adversePrem, minRiskPts, maxRiskPts);
  const premReward = round2(rawPremReward);
  const premRisk = round2(rawPremRisk);
  const riskRewardRatio = round2(rawPremReward / Math.max(rawPremRisk, 0.5));

  const premiumTarget = round2(safeLtp + rawPremReward);
  const premiumStopLoss = round2(Math.max(1, safeLtp - rawPremRisk));

  // 4. Late 2-Step Trailing SL (78% BE / 90% Profit Lock)
  const trailingBreakevenTrigger = round2(safeLtp + rawPremReward * trailBeFraction);
  const trailingBreakevenSl = round2(safeLtp + spreadBufferRs + 1.0);
  const trailingLockTrigger = round2(safeLtp + rawPremReward * trailLockFraction);
  const trailingLockSl = round2(safeLtp + rawPremReward * 0.60);

  return {
    rawSpotTargetPts: round2(rawSpotTargetPts),
    rawSpotRiskPts: round2(rawSpotRiskPts),
    premiumTarget,
    premiumStopLoss,
    premReward,
    premRisk,
    riskRewardRatio,
    trailingBreakevenTrigger,
    trailingBreakevenSl,
    trailingLockTrigger,
    trailingLockSl,
    spreadBufferRs: round2(spreadBufferRs),
  };
}
