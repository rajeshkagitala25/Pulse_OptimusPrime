import { computeDynamicOptionExits } from './dynamicExitPlanner.ts';
import { round2 } from './quant.ts';
import { computeQuantSnapshot } from './quantGreeks.ts';
import type { OptionSide, TradeDirection } from './types.ts';
import type {
  DynamicExitPlan,
  FiveGateCandidateResult,
  FiveGateV2Evaluation,
  FiveGateV2Input,
  OptionQuoteLive,
} from './v2Types.ts';

/**
 * PulseOptimus v2.0 Multi-Asset 5-Gate Entry Filter (Spec §6.1).
 *
 * - Supports Indices (heavyweight breadth + VWAP/EMA20/SuperTrend/MACD) and
 *   Top 10 NSE Stocks (Relative Strength vs NIFTY + RVOL >= 1.5x + ATM/±1 liquidity guard).
 * - Enforces Climax/Flash-Spike Guard, Post-Reversal Ignition, Anti-Chase Guard
 *   (RSI > 74 CE / < 26 PE or |spot - EMA9| > 1.8 * ATR), Bid-Ask spread limits
 *   (<= 0.8% indices / <= 1.2% stocks), |Delta| in [0.45, 0.68], Dynamic Exit R:R >= 1.10,
 *   and strict Spot-to-Option + Pinned Expiry Coherence.
 * - Emits `ARMED_WAITING` when `gatesPassed === 3` near trigger (`<= 0.35 * ATR`),
 *   and `CANDIDATE` when `gatesPassed >= 4 && decisionScorePct >= minDecisionScore` (default 68).
 */
export interface FiveGateV2FlexibleInput
  extends Omit<FiveGateV2Input, 'asset' | 'spotPrice'> {
  readonly asset?: FiveGateV2Input['asset'];
  readonly spec?: FiveGateV2Input['asset'];
  readonly spotPrice?: number;
  readonly triggerDistancePtsOverride?: number;
  readonly rvol?: number;
  readonly relativeStrengthPct?: number;
  readonly exitPlanOverride?: DynamicExitPlan;
  readonly indicatorOverrides?: {
    readonly rsi14?: number;
    readonly ema9StretchAtr?: number;
    readonly candleRangeAtr?: number;
    readonly bbPercentB?: number;
  };
}

export function evaluateFiveGateV2(input: FiveGateV2FlexibleInput): FiveGateCandidateResult {
  const asset = input.asset ?? input.spec;
  if (!asset) {
    throw new Error('evaluateFiveGateV2 requires either input.asset or input.spec');
  }
  const {
    pinnedExpiry,
    bars5m,
    optionChain,
    indiaVix,
    heavyweights = [],
    benchmarkBars5m,
    calibratedParams,
  } = input;
  const spotPrice = input.spotPrice ?? bars5m[bars5m.length - 1]?.close ?? asset.fallbackSpot;

  const timestampMs = input.timestampMs ?? Date.now();
  const minDecisionScore = calibratedParams?.minDecisionScore ?? 68;
  const climaxAtrMult = calibratedParams?.climaxAtrMult ?? 2.2;
  const trailBeFraction = calibratedParams?.trailBeFraction ?? 0.78;
  const minGatesToQualify = input.minGatesToQualify ?? 4;
  const minRiskRewardRatio = input.minRiskRewardRatio ?? 1.1;

  const q = computeQuantSnapshot(bars5m, spotPrice, benchmarkBars5m);
  const rvol = input.rvolOverride ?? input.rvol ?? q.rvol;
  const relativeStrengthPct =
    input.relativeStrengthPctOverride ?? input.relativeStrengthPct ?? q.relativeStrengthPct;
  const isStock = asset.assetClass === 'NSE_STOCK';

  // Filter option chain strictly to the pinned daily expiry for OI/wall analysis
  const pinnedChain = optionChain.filter((o) => o.expiryIso === pinnedExpiry.expiryIso);
  const activeChain = pinnedChain.length > 0 ? pinnedChain : optionChain;

  const atmStrike = Math.round(spotPrice / asset.strikeStep) * asset.strikeStep;
  const ceQuotes = activeChain.filter((o) => o.optionType === 'CE').sort((a, b) => a.strike - b.strike);
  const peQuotes = activeChain.filter((o) => o.optionType === 'PE').sort((a, b) => a.strike - b.strike);

  const otmCe = ceQuotes.filter((o) => o.strike > atmStrike);
  const otmPe = peQuotes.filter((o) => o.strike < atmStrike);
  const callWall = (otmCe.length ? otmCe : ceQuotes).reduce<OptionQuoteLive | null>(
    (best, cur) => (!best || cur.oi > best.oi ? cur : best),
    null
  );
  const putWall = (otmPe.length ? otmPe : peQuotes).reduce<OptionQuoteLive | null>(
    (best, cur) => (!best || cur.oi > best.oi ? cur : best),
    null
  );

  const totalCeOi = ceQuotes.reduce((s, o) => s + Math.max(0, o.oi), 0);
  const totalPeOi = peQuotes.reduce((s, o) => s + Math.max(0, o.oi), 0);
  const nearAtmPcr = round2(totalPeOi / Math.max(totalCeOi, 1));
  const nearAtmDeltaPcr =
    input.priorNearAtmPcr !== undefined ? round2(nearAtmPcr - input.priorNearAtmPcr) : null;

  const callUnwinding =
    (callWall?.changeOi ?? 0) < 0 ||
    ceQuotes
      .filter((o) => o.strike >= atmStrike && o.strike <= atmStrike + asset.strikeStep * 2)
      .reduce((s, o) => s + o.changeOi, 0) < 0;
  const putUnwinding =
    (putWall?.changeOi ?? 0) < 0 ||
    peQuotes
      .filter((o) => o.strike <= atmStrike && o.strike >= atmStrike - asset.strikeStep * 2)
      .reduce((s, o) => s + o.changeOi, 0) < 0;

  const callWallStrike = callWall?.strike ?? null;
  const putWallStrike = putWall?.strike ?? null;
  const wallSpanPts =
    callWallStrike !== null && putWallStrike !== null ? callWallStrike - putWallStrike : Infinity;
  const minWallChopSpan = asset.strikeStep * 2;

  // ===================== GATE 1: REGIME, VOLATILITY & CLIMAX GUARD =====================
  const safeAtr = Math.max(1, q.atr14);
  const effectiveRsi14 = input.indicatorOverrides?.rsi14 ?? q.rsi14;
  const effectiveBbPercentB = input.indicatorOverrides?.bbPercentB ?? q.bbPercentB;
  const effectiveCandleRangeAtr =
    input.indicatorOverrides?.candleRangeAtr ?? q.latestBarRange / safeAtr;
  const effectiveEma9StretchAtr =
    input.indicatorOverrides?.ema9StretchAtr ?? Math.abs(spotPrice - q.ema9) / safeAtr;

  const isClimaxRange = effectiveCandleRangeAtr >= climaxAtrMult;
  const isBbSpike =
    (effectiveBbPercentB < 0 || effectiveBbPercentB > 1) && effectiveCandleRangeAtr >= 2.0;
  const climaxSpikeBlocked = isClimaxRange || isBbSpike;

  const diSep = Math.abs(q.plusDi - q.minusDi);
  const diBias: 'BULLISH' | 'BEARISH' | 'NEUTRAL' =
    q.plusDi > q.minusDi + 2 ? 'BULLISH' : q.minusDi > q.plusDi + 2 ? 'BEARISH' : 'NEUTRAL';

  const hasImpulseIgnition =
    Math.abs(q.latestBarBody) >= 0.5 * safeAtr && diSep >= 3;
  // Post-reversal pullback-to-VWAP/EMA9 continuation
  const nearVwapOrEma9 =
    Math.abs(spotPrice - q.vwap) <= 0.65 * safeAtr ||
    Math.abs(spotPrice - q.ema9) <= 0.65 * safeAtr;
  const isPostReversalIgnition =
    nearVwapOrEma9 && q.latestBarDirection !== 'FLAT' && diSep >= 2;
  const isOiChop = wallSpanPts > 0 && wallSpanPts <= minWallChopSpan;

  let g1Status: FiveGateV2Evaluation['status'] = 'PASS';
  let g1Headline = `Trending regime (ADX ${q.adx14.toFixed(1)}, ATR ${q.atr14.toFixed(1)})`;
  let g1Detail = `Clean directional volatility without OI chop or flash-spike exhaustion.`;
  let g1HardBlock = false;
  let g1Score = 18;

  if (climaxSpikeBlocked) {
    g1Status = 'FAIL';
    g1HardBlock = true;
    g1Score = 0;
    g1Headline = `Climax / Flash-Spike Guard triggered (bar range ${effectiveCandleRangeAtr.toFixed(2)}×ATR vs ${climaxAtrMult}×ATR)`;
    g1Detail = `Blocking entry at vertical news spike peak/trough (BB %B ${effectiveBbPercentB.toFixed(2)}).`;
  } else if (isOiChop) {
    g1Status = 'FAIL';
    g1HardBlock = true;
    g1Score = 0;
    g1Headline = `Tight OI wall chop (${putWallStrike}–${callWallStrike})`;
    g1Detail = `Call/Put OI walls are pinned within ${wallSpanPts} pts — high Theta decay risk.`;
  } else if (q.adx14 < 18 && !hasImpulseIgnition && !isPostReversalIgnition) {
    g1Status = 'FAIL';
    g1Score = 4;
    g1Headline = `Low trend strength (ADX ${q.adx14.toFixed(1)} < 18) without ignition`;
    g1Detail = `No ADX trend, impulse ignition, or VWAP/EMA9 pullback continuation detected.`;
  } else if (q.adx14 < 22 && !hasImpulseIgnition) {
    g1Status = 'CAUTION';
    g1Score = 12;
    g1Headline = isPostReversalIgnition
      ? `Post-reversal pullback ignition near VWAP/EMA9 (ADX ${q.adx14.toFixed(1)})`
      : `Developing trend (ADX ${q.adx14.toFixed(1)})`;
  }

  const gate1: FiveGateV2Evaluation = {
    gateNumber: 1,
    id: 'regime_volatility',
    title: 'Regime, Volatility & Climax Guard',
    status: g1Status,
    bias: g1HardBlock ? 'NEUTRAL' : diBias,
    headline: g1Headline,
    detail: g1Detail,
    scoreContribution: g1Score,
    hardBlock: g1HardBlock,
  };

  // ===================== GATE 2: MOMENTUM, BREADTH / STOCK RVOL & ANTI-CHASE =====================
  let dirScore = 0;
  if (spotPrice > q.vwap) dirScore += 20;
  else if (spotPrice < q.vwap) dirScore -= 20;

  if (spotPrice > q.ema20) dirScore += 14;
  else if (spotPrice < q.ema20) dirScore -= 14;

  if (q.superTrendDirection === 'BULLISH') dirScore += 12;
  else dirScore -= 12;

  if (q.macdHistogram > 0) dirScore += 10;
  else if (q.macdHistogram < 0) dirScore -= 10;

  let breadthOrRvolPass = true;
  let g2ContextDetail = '';

  if (isStock) {
    const rvolStrong = rvol >= 1.5;
    if (relativeStrengthPct > 0.15) dirScore += 18;
    else if (relativeStrengthPct < -0.15) dirScore -= 18;
    if (rvolStrong) {
      dirScore += dirScore >= 0 ? 12 : -12;
    } else {
      breadthOrRvolPass = false;
    }
    g2ContextDetail = `Stock RS ${relativeStrengthPct >= 0 ? '+' : ''}${relativeStrengthPct.toFixed(2)}% vs NIFTY, RVOL ${rvol.toFixed(2)}× (min 1.5×).`;
  } else {
    const bullHw = heavyweights.filter((h) => h.changePct > 0.15).length;
    const bearHw = heavyweights.filter((h) => h.changePct < -0.15).length;
    if (heavyweights.length > 0) {
      if (bullHw >= 3) dirScore += 20;
      else if (bearHw >= 3) dirScore -= 20;
      else breadthOrRvolPass = false;
      g2ContextDetail = `Heavyweights ${bullHw}↑ / ${bearHw}↓ of ${heavyweights.length}.`;
    } else {
      g2ContextDetail = `VWAP ${q.vwap.toFixed(1)}, EMA20 ${q.ema20.toFixed(1)}, SuperTrend ${q.superTrendDirection}.`;
    }
  }

  if (input.institutionalFlow?.isLive) {
    if (input.institutionalFlow.directionalBias === 'BULLISH') {
      dirScore += 6;
    } else if (input.institutionalFlow.directionalBias === 'BEARISH') {
      dirScore -= 6;
    }
    g2ContextDetail = `${g2ContextDetail} FII/DII flow: ${input.institutionalFlow.directionalBias}.`;
  }

  const g2Bias: 'BULLISH' | 'BEARISH' | 'NEUTRAL' =
    dirScore >= 24 ? 'BULLISH' : dirScore <= -24 ? 'BEARISH' : 'NEUTRAL';

  const oiBias: 'BULLISH' | 'BEARISH' | 'NEUTRAL' =
    nearAtmPcr >= 1.1 || callUnwinding
      ? 'BULLISH'
      : nearAtmPcr <= 0.9 || putUnwinding
        ? 'BEARISH'
        : 'NEUTRAL';

  const primaryBias = g2Bias !== 'NEUTRAL' ? g2Bias : oiBias;

  // V2 Anti-Chase Guard: RSI > 74 (CE) / < 26 (PE) OR |spot - EMA9| > 1.8 * ATR
  const antiChaseBlocked =
    (primaryBias === 'BULLISH' && (effectiveRsi14 > 74 || effectiveEma9StretchAtr > 1.8)) ||
    (primaryBias === 'BEARISH' && (effectiveRsi14 < 26 || effectiveEma9StretchAtr > 1.8));

  let g2Status: FiveGateV2Evaluation['status'] = 'PASS';
  let g2Headline = `${g2Bias} momentum confirmed`;
  let g2HardBlock = false;
  let g2Score = 22;

  if (antiChaseBlocked) {
    g2Status = 'FAIL';
    g2HardBlock = true;
    g2Score = 0;
    g2Headline = `Anti-Chase Guard triggered (RSI ${effectiveRsi14.toFixed(1)}, EMA9 stretch ${effectiveEma9StretchAtr.toFixed(2)}×ATR vs 1.80×ATR)`;
  } else if (g2Bias === 'NEUTRAL') {
    g2Status = 'FAIL';
    g2Score = 4;
    g2Headline = 'No clear directional momentum consensus';
  } else if (!breadthOrRvolPass) {
    g2Status = 'FAIL';
    g2Score = 8;
    g2Headline = isStock
      ? `Insufficient stock RVOL (${rvol.toFixed(2)}× < 1.50×)`
      : `Heavyweight breadth not aligned`;
  }

  const gate2: FiveGateV2Evaluation = {
    gateNumber: 2,
    id: 'momentum_breadth_rvol',
    title: isStock ? 'Momentum, RS & RVOL + Anti-Chase' : 'Momentum, Breadth & Anti-Chase',
    status: g2Status,
    bias: g2Bias,
    headline: g2Headline,
    detail: g2ContextDetail,
    scoreContribution: g2Score,
    hardBlock: g2HardBlock,
  };

  // ===================== GATE 3: LIVE OPTION CHAIN & OI STRUCTURE =====================
  const roomToCallWall = callWallStrike !== null ? callWallStrike - spotPrice : null;
  const roomToPutWall = putWallStrike !== null ? spotPrice - putWallStrike : null;
  const roomToOpposingWallPts =
    primaryBias === 'BULLISH'
      ? roomToCallWall
      : primaryBias === 'BEARISH'
        ? roomToPutWall
        : null;

  const minRoom = asset.strikeStep * 1.1;
  let g3Status: FiveGateV2Evaluation['status'] = 'PASS';
  let g3Headline = `OI structure supports ${primaryBias} (PCR ${nearAtmPcr.toFixed(2)})`;
  let g3Score = 20;

  if (primaryBias === 'BULLISH') {
    if (oiBias === 'BEARISH') {
      g3Status = 'FAIL';
      g3Score = 4;
      g3Headline = `OI disagrees (PCR ${nearAtmPcr.toFixed(2)} — Call writing overhead)`;
    } else if (roomToCallWall !== null && roomToCallWall < minRoom && !callUnwinding) {
      g3Status = 'CAUTION';
      g3Score = 12;
      g3Headline = `Call wall ${callWallStrike} only ${Math.round(roomToCallWall)} pts away`;
    }
  } else if (primaryBias === 'BEARISH') {
    if (oiBias === 'BULLISH') {
      g3Status = 'FAIL';
      g3Score = 4;
      g3Headline = `OI disagrees (PCR ${nearAtmPcr.toFixed(2)} — Put support defending)`;
    } else if (roomToPutWall !== null && roomToPutWall < minRoom && !putUnwinding) {
      g3Status = 'CAUTION';
      g3Score = 12;
      g3Headline = `Put wall ${putWallStrike} only ${Math.round(roomToPutWall)} pts away`;
    }
  } else {
    g3Status = 'CAUTION';
    g3Score = 10;
    g3Headline = `Neutral OI equilibrium (PCR ${nearAtmPcr.toFixed(2)})`;
  }

  const gate3: FiveGateV2Evaluation = {
    gateNumber: 3,
    id: 'oi_structure',
    title: 'Live Option Chain & OI Structure',
    status: g3Status,
    bias: oiBias,
    headline: g3Headline,
    detail: `Call Wall ${callWallStrike ?? 'n/a'}, Put Wall ${putWallStrike ?? 'n/a'}, Near PCR ${nearAtmPcr.toFixed(2)}.`,
    scoreContribution: g3Score,
  };

  // ===================== GATE 4: OPTION PRICING, GREEKS & LIQUIDITY =====================
  const desiredSide: OptionSide | null =
    primaryBias === 'BULLISH' ? 'CE' : primaryBias === 'BEARISH' ? 'PE' : null;

  const sideQuotes = desiredSide === 'CE' ? ceQuotes : desiredSide === 'PE' ? peQuotes : [];
  // Select liquid ATM / slight ITM option with |Delta| in [0.45, 0.68] and within maxStrikeDistanceSteps
  const eligibleQuotes = sideQuotes.filter((o) => {
    const stepsAway = Math.abs(o.strike - atmStrike) / asset.strikeStep;
    const absD = Math.abs(o.delta);
    return stepsAway <= asset.maxStrikeDistanceSteps && absD >= 0.45 && absD <= 0.68;
  });

  const selectedOption: OptionQuoteLive | null =
    eligibleQuotes.sort((a, b) => Math.abs(Math.abs(a.delta) - 0.56) - Math.abs(Math.abs(b.delta) - 0.56))[0] ??
    sideQuotes.sort((a, b) => Math.abs(a.strike - atmStrike) - Math.abs(b.strike - atmStrike))[0] ??
    null;

  let g4Status: FiveGateV2Evaluation['status'] = 'PASS';
  let g4Headline = 'Liquid ATM/ITM option contract verified';
  let g4Detail = '';
  let g4Score = 20;
  let g4HardBlock = false;
  let bidAskSpreadPct = 0.4;

  if (!selectedOption) {
    g4Status = 'FAIL';
    g4HardBlock = true;
    g4Score = 0;
    g4Headline = 'No eligible option contract available in chain';
    g4Detail = 'Option chain is empty or missing directional contracts.';
  } else {
    bidAskSpreadPct =
      selectedOption.ltp > 0 && selectedOption.ask >= selectedOption.bid
        ? round2(((selectedOption.ask - selectedOption.bid) / selectedOption.ltp) * 100)
        : 0.4;
    const absDelta = Math.abs(selectedOption.delta);
    const thetaPct = round2((Math.abs(selectedOption.theta) / Math.max(selectedOption.ltp, 1)) * 100);
    const strikeSteps = Math.abs(selectedOption.strike - atmStrike) / asset.strikeStep;

    if (bidAskSpreadPct > asset.maxSpreadPct) {
      g4Status = 'FAIL';
      g4HardBlock = true;
      g4Score = 0;
      g4Headline = `Bid-Ask spread ${bidAskSpreadPct.toFixed(2)}% exceeds ${asset.maxSpreadPct}% limit`;
      g4Detail = `Contract ${selectedOption.instrumentKey} rejected for wide execution slippage.`;
    } else if (isStock && strikeSteps > 1) {
      g4Status = 'FAIL';
      g4HardBlock = true;
      g4Score = 0;
      g4Headline = `Stock liquidity guard: strike ${selectedOption.strike} is > 1 step from ATM ${atmStrike}`;
      g4Detail = `Top 10 NSE stock options are restricted strictly to ATM or ±1 strike.`;
    } else if (absDelta < 0.45 || absDelta > 0.68) {
      g4Status = 'FAIL';
      g4Score = 5;
      g4Headline = `Delta ${absDelta.toFixed(2)} outside liquid [0.45, 0.68] band`;
      g4Detail = `Contract ${selectedOption.instrumentKey} lacks target ATM/slight-ITM sensitivity.`;
    } else if (thetaPct > (pinnedExpiry.expiryCycle === 'WEEKLY' ? 35 : 20) || indiaVix > 28) {
      g4Status = 'FAIL';
      g4Score = 4;
      g4Headline = `Excessive IV/Theta drag (Theta ${thetaPct.toFixed(1)}%/d, VIX ${indiaVix.toFixed(1)})`;
      g4Detail = `Premium decay or extreme volatility erodes intraday buyer edge.`;
    } else {
      g4Headline = `${selectedOption.strike} ${selectedOption.optionType} · Δ ${absDelta.toFixed(2)} · Spread ${bidAskSpreadPct.toFixed(2)}%`;
      g4Detail = `LTP ₹${selectedOption.ltp.toFixed(2)}, IV ${selectedOption.iv.toFixed(1)}%, Theta ${selectedOption.theta.toFixed(2)}.`;
    }
  }

  const gate4: FiveGateV2Evaluation = {
    gateNumber: 4,
    id: 'pricing_greeks_liquidity',
    title: 'Option Pricing, Greeks & Liquidity',
    status: g4Status,
    bias: primaryBias,
    headline: g4Headline,
    detail: g4Detail,
    scoreContribution: g4Score,
    hardBlock: g4HardBlock,
  };

  // ===================== GATE 5: DYNAMIC R:R & GEOMETRY COHERENCE =====================
  let exitPlan = null;
  let g5Status: FiveGateV2Evaluation['status'] = 'FAIL';
  let g5Headline = 'No executable contract geometry';
  let g5Detail = '';
  let g5Score = 0;
  let g5HardBlock = false;

  if (selectedOption) {
    const expiryMatches = selectedOption.expiryIso === pinnedExpiry.expiryIso;
    const strikeSteps = Math.abs(selectedOption.strike - atmStrike) / asset.strikeStep;
    const strikeCoherent = strikeSteps <= asset.maxStrikeDistanceSteps;

    const atmQuote = sideQuotes.reduce<OptionQuoteLive | null>(
      (best, cur) =>
        !best || Math.abs(cur.strike - atmStrike) < Math.abs(best.strike - atmStrike) ? cur : best,
      null
    );
    const structuralAnchorDistPts = Math.min(
      Math.abs(spotPrice - q.vwap),
      Math.abs(spotPrice - q.ema20)
    );

    exitPlan =
      input.exitPlanOverride ??
      computeDynamicOptionExits({
        entryLtp: selectedOption.ltp,
        atr14: q.atr14,
        indiaVix,
        adx14: q.adx14,
        absDelta: Math.abs(selectedOption.delta),
        absGamma: Math.abs(selectedOption.gamma),
        theta: selectedOption.theta,
        bidAskSpreadPct,
        roomToOpposingWallPts,
        structuralAnchorDistPts: structuralAnchorDistPts > 0 ? structuralAnchorDistPts : null,
        instrumentAtmLtp: atmQuote?.ltp ?? selectedOption.ltp,
        isNifty: asset.id === 'NIFTY50',
        trailBeFraction,
      });

    if (!expiryMatches) {
      g5Status = 'FAIL';
      g5HardBlock = true;
      g5Headline = `Expiry coherence failed: option expiry ${selectedOption.expiryIso} != pinned ${pinnedExpiry.expiryIso}`;
      g5Detail = `Strict daily expiry pinning invariant blocks mismatched expiry quotes.`;
    } else if (!strikeCoherent) {
      g5Status = 'FAIL';
      g5HardBlock = true;
      g5Headline = `Spot-to-Option coherence failed: strike ${selectedOption.strike} too far from spot ${spotPrice.toFixed(1)}`;
      g5Detail = `Exceeds maxStrikeDistanceSteps (${asset.maxStrikeDistanceSteps}).`;
    } else if (
      !Number.isFinite(exitPlan.riskRewardRatio) ||
      exitPlan.riskRewardRatio < minRiskRewardRatio
    ) {
      g5Status = 'FAIL';
      g5HardBlock = true;
      g5Score = 6;
      g5Headline = `Dynamic R:R ${exitPlan.riskRewardRatio.toFixed(2)} below ${minRiskRewardRatio.toFixed(2)} floor`;
      g5Detail = `Target ₹${exitPlan.premiumTarget.toFixed(2)}, SL ₹${exitPlan.premiumStopLoss.toFixed(2)}.`;
    } else {
      g5Status = 'PASS';
      g5Score = 20;
      g5Headline = `Dynamic R:R ${exitPlan.riskRewardRatio.toFixed(2)} · Target ₹${exitPlan.premiumTarget.toFixed(1)} / SL ₹${exitPlan.premiumStopLoss.toFixed(1)}`;
      g5Detail = `Late Trail BE ₹${exitPlan.trailingBreakevenTrigger.toFixed(1)} → ₹${exitPlan.trailingBreakevenSl.toFixed(1)}; Lock ₹${exitPlan.trailingLockTrigger.toFixed(1)} → ₹${exitPlan.trailingLockSl.toFixed(1)}.`;
    }
  }

  const gate5: FiveGateV2Evaluation = {
    gateNumber: 5,
    id: 'risk_reward_coherence',
    title: 'Dynamic R:R & Geometry Coherence',
    status: g5Status,
    bias: primaryBias,
    headline: g5Headline,
    detail: g5Detail,
    scoreContribution: g5Score,
    hardBlock: g5HardBlock,
  };

  const gates = [gate1, gate2, gate3, gate4, gate5];
  const gatesPassed = gates.filter((g) => g.status === 'PASS').length;
  const anyHardBlock = gates.some((g) => g.hardBlock);
  const decisionScorePct = Math.max(
    0,
    Math.min(100, Math.round(gates.reduce((s, g) => s + g.scoreContribution, 0)))
  );

  const triggerDistancePts = round2(
    input.triggerDistancePtsOverride ??
      Math.min(Math.abs(spotPrice - q.vwap), Math.abs(spotPrice - q.ema9))
  );

  let state: FiveGateCandidateResult['state'] = 'NONE';
  let direction: TradeDirection = 'NO_TRADE';
  let reason = 'Conditions not met';

  if (
    !anyHardBlock &&
    gatesPassed >= minGatesToQualify &&
    decisionScorePct >= minDecisionScore &&
    selectedOption &&
    exitPlan &&
    (primaryBias === 'BULLISH' || primaryBias === 'BEARISH')
  ) {
    state = 'CANDIDATE';
    direction = primaryBias === 'BULLISH' ? 'LONG' : 'SHORT';
    reason = `Qualified ${direction} candidate (${gatesPassed}/5 gates, score ${decisionScorePct}%)`;
  } else if (
    !anyHardBlock &&
    gatesPassed === 3 &&
    triggerDistancePts <= 0.35 * safeAtr &&
    (primaryBias === 'BULLISH' || primaryBias === 'BEARISH')
  ) {
    state = 'ARMED_WAITING';
    direction = primaryBias === 'BULLISH' ? 'LONG' : 'SHORT';
    reason = `Armed setup (3/5 gates, ${triggerDistancePts.toFixed(1)} pts from trigger)`;
  } else {
    const firstFail = gates.find((g) => g.hardBlock) ?? gates.find((g) => g.status === 'FAIL');
    reason = firstFail ? firstFail.headline : `Score ${decisionScorePct}% below ${minDecisionScore}% threshold`;
  }

  return {
    underlyingId: asset.id,
    symbol: asset.symbol,
    assetClass: asset.assetClass,
    timestampMs,
    state,
    direction,
    optionType: state !== 'NONE' ? desiredSide : null,
    gatesPassed,
    totalGates: gates.length,
    decisionScorePct,
    gates,
    spotPrice,
    indiaVix,
    adx14: q.adx14,
    atr14: q.atr14,
    rsi14: effectiveRsi14,
    rvol,
    relativeStrengthPct,
    nearAtmPcr,
    selectedOption,
    exitPlan,
    climaxSpikeBlocked,
    antiChaseBlocked,
    triggerDistancePts,
    reason,
    indicators: {
      ema9: q.ema9,
      ema20: q.ema20,
      ema50: q.ema50,
      vwap: q.vwap,
      bbPercentB: effectiveBbPercentB,
      superTrendDirection: q.superTrendDirection,
      macdHistogram: q.macdHistogram,
      plusDi: q.plusDi,
      minusDi: q.minusDi,
      callWallStrike,
      putWallStrike,
      roomToOpposingWallPts,
      nearAtmDeltaPcr,
    },
  };
}
