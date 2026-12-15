import type { GateBias, GateContext, GateEvaluation, GateStatus, IGate } from '../core/types.ts';

/**
 * Gate 3 (Order 30): Open Interest Walls & Positioning.
 * Detects near-ATM Call/Put walls, PCR & ΔPCR bias, institutional short-covering unwinding,
 * and ensures sufficient runway before hitting opposing OI walls.
 */
export class OpenInterestWallsGate implements IGate {
  readonly id = 'oi_walls';
  readonly order = 30;
  readonly title = 'Open Interest Walls & Positioning';
  readonly description =
    'Validates near-ATM PCR, ΔPCR, Call/Put OI walls, Max Pain, and short-covering unwinding against index-scaled wall runway thresholds.';

  evaluate(ctx: GateContext): GateEvaluation {
    const { data, oi } = ctx;
    const { market, isLiveOi } = data;
    const {
      callWallStrike,
      callWallOi,
      putWallStrike,
      putWallOi,
      nearAtmPcr,
      nearAtmDeltaPcr,
      maxPain,
      callUnwindingDetected,
      putUnwindingDetected,
      roomToCallWallPts,
      roomToPutWallPts,
    } = oi;

    let oiBias: GateBias = 'NEUTRAL';
    if (
      nearAtmPcr >= 1.12 ||
      (nearAtmDeltaPcr !== null && nearAtmDeltaPcr >= 1.25) ||
      callUnwindingDetected
    ) {
      oiBias = 'BULLISH';
    } else if (
      nearAtmPcr <= 0.88 ||
      (nearAtmDeltaPcr !== null && nearAtmDeltaPcr <= 0.78) ||
      putUnwindingDetected
    ) {
      oiBias = 'BEARISH';
    }

    ctx.state.oiBias = oiBias;
    const primaryBias: GateBias =
      ctx.state.primaryBias !== 'NEUTRAL' ? ctx.state.primaryBias : oiBias;
    ctx.state.primaryBias = primaryBias;

    let status: GateStatus = 'PASS';
    let headline = '';
    let detail = '';

    const runwayThreshold = market.minWallRunwayPts;

    if (primaryBias === 'BULLISH') {
      if (roomToCallWallPts < runwayThreshold && !callUnwindingDetected) {
        status = 'CAUTION';
        headline = `Overhead Call wall at ${callWallStrike} (${roomToCallWallPts} pts away) caps upside`;
        detail = `Heavy Call OI (${(callWallOi / 100000).toFixed(1)}L) sits within ${runwayThreshold} pts above spot without active Call unwinding. Wait for breakout above ${callWallStrike + Math.round(market.strikeStep * 0.3)}.`;
      } else if (oiBias === 'BEARISH') {
        status = 'FAIL';
        headline = `OI positioning disagrees (PCR ${nearAtmPcr.toFixed(2)} — aggressive Call writing)`;
        detail = `Spot leans bullish, but near-ATM option writers are adding Calls faster than Puts. High bull-trap risk on ${market.shortName}.`;
      } else {
        status = 'PASS';
        headline = callUnwindingDetected
          ? `Call unwinding detected + Put floor at ${putWallStrike} (Short-covering tailwind)`
          : `Put support at ${putWallStrike} with ${roomToCallWallPts} pts runway to Call wall ${callWallStrike}`;
        detail = `Near-ATM PCR is ${nearAtmPcr.toFixed(2)}${
          nearAtmDeltaPcr !== null ? ` (ΔPCR ${nearAtmDeltaPcr.toFixed(2)})` : ''
        }, Max Pain ${maxPain.toLocaleString('en-IN')}. ${
          isLiveOi ? 'Exchange/scenario OI active.' : 'Black-Scholes calibrated OI.'
        }`;
      }
    } else if (primaryBias === 'BEARISH') {
      if (roomToPutWallPts < runwayThreshold && !putUnwindingDetected) {
        status = 'CAUTION';
        headline = `Put support wall at ${putWallStrike} (${roomToPutWallPts} pts away) may cushion drop`;
        detail = `Heavy Put OI (${(putWallOi / 100000).toFixed(1)}L) defends ${putWallStrike} within ${runwayThreshold} pts. Wait for breakdown below ${putWallStrike - Math.round(market.strikeStep * 0.3)} with Put unwinding.`;
      } else if (oiBias === 'BULLISH') {
        status = 'FAIL';
        headline = `OI positioning disagrees (PCR ${nearAtmPcr.toFixed(2)} — Put writers defending floor)`;
        detail = `Put writers are aggressively defending dips despite bearish spot action on ${market.shortName}. High bear-trap risk.`;
      } else {
        status = 'PASS';
        headline = putUnwindingDetected
          ? `Put unwinding active + Call ceiling at ${callWallStrike} (Long-unwinding tailwind)`
          : `Call resistance at ${callWallStrike} with ${roomToPutWallPts} pts runway to Put wall ${putWallStrike}`;
        detail = `Near-ATM PCR is ${nearAtmPcr.toFixed(2)}${
          nearAtmDeltaPcr !== null ? ` (ΔPCR ${nearAtmDeltaPcr.toFixed(2)})` : ''
        }, Max Pain ${maxPain.toLocaleString('en-IN')}. ${
          isLiveOi ? 'Exchange/scenario OI active.' : 'Black-Scholes calibrated OI.'
        }`;
      }
    } else {
      status = 'CAUTION';
      headline = `Balanced OI range between Put wall ${putWallStrike} & Call wall ${callWallStrike}`;
      detail = `Near-ATM PCR at ${nearAtmPcr.toFixed(2)} and Max Pain at ${maxPain.toLocaleString('en-IN')} point to range-bound equilibrium until a wall breaks.`;
    }

    const scoreContribution =
      (oiBias === 'BULLISH' ? 18 : oiBias === 'BEARISH' ? -18 : 0) +
      (callUnwindingDetected ? 12 : 0) -
      (putUnwindingDetected ? 12 : 0);

    return {
      id: this.id,
      gateNumber: ctx.priorGates.length + 1,
      title: this.title,
      status,
      bias: oiBias,
      headline,
      metrics: [
        {
          label: 'Call Wall',
          value: `${callWallStrike.toLocaleString('en-IN')} (${roomToCallWallPts >= 0 ? '+' : ''}${roomToCallWallPts})`,
        },
        {
          label: 'Put Wall',
          value: `${putWallStrike.toLocaleString('en-IN')} (-${roomToPutWallPts})`,
        },
        { label: 'Near PCR', value: nearAtmPcr.toFixed(2) },
      ],
      detail,
      scoreContribution,
    };
  }
}
