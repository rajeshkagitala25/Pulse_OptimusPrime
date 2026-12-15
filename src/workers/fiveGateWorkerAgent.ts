import {
  computeAdxAndAtr,
  computeLatestRsiAndBb,
  computeMaxPain,
  computeSessionStructure,
  round2,
  runFiveGateHistoricalAccuracy,
} from '../core/quant.ts';
import type { DataSourceRegistry, GateRegistry } from '../core/registries.ts';
import type {
  ComputedOiMetrics,
  ComputedPricingMetrics,
  ComputedTechnicalMetrics,
  GateContext,
  GateEvaluation,
  IWorkerAgent,
  MarketConfig,
  MarketDataBundle,
  TradeExecutionPlan,
  WorkerRunRequest,
  WorkerSetupReport,
} from '../core/types.ts';
import { resolveMarketDataBundle } from '../datasources/marketDataResolver.ts';

function computeTechnicalMetrics(data: MarketDataBundle): ComputedTechnicalMetrics {
  const { bars, spotPrice, heavyweights } = data;
  const { adx, plusDi, minusDi, atr } = computeAdxAndAtr(bars, 14);
  const atrPct = round2((atr / Math.max(spotPrice, 1)) * 100);
  const { rsi14, bbPercentB } = computeLatestRsiAndBb(bars);
  const structure = computeSessionStructure(bars, spotPrice);

  const bullishHeavyweightsCount = heavyweights.filter((h) => h.changePct > 0.15).length;
  const bearishHeavyweightsCount = heavyweights.filter((h) => h.changePct < -0.15).length;
  const totalWeight = heavyweights.reduce((s, h) => s + h.weightPct, 0) || 1;
  const weightedBreadthScore = round2(
    heavyweights.reduce((s, h) => s + h.changePct * h.weightPct, 0) / totalWeight
  );

  return {
    adx14: adx,
    plusDi,
    minusDi,
    atr14: atr,
    atrPct,
    rsi14,
    bbPercentB,
    ema20: structure.ema20,
    ema50: structure.ema50,
    vwapEstimate: structure.vwapEstimate,
    pdh: structure.pdh,
    pdl: structure.pdl,
    orbHigh: structure.orbHigh,
    orbLow: structure.orbLow,
    bullishHeavyweightsCount,
    bearishHeavyweightsCount,
    weightedBreadthScore,
  };
}

function computeOiAndPricingMetrics(data: MarketDataBundle): {
  oi: ComputedOiMetrics;
  pricing: ComputedPricingMetrics;
} {
  const { strikes, spotPrice, indiaVix, market } = data;
  const sortedStrikes = [...strikes].sort((a, b) => a.strike - b.strike);
  const atmStrike = sortedStrikes.length
    ? sortedStrikes.reduce((best, cur) =>
        Math.abs(cur.strike - spotPrice) < Math.abs(best.strike - spotPrice) ? cur : best
      ).strike
    : Math.round(spotPrice / market.strikeStep) * market.strikeStep;

  const atmRow =
    sortedStrikes.find((r) => r.strike === atmStrike) ??
    sortedStrikes[Math.floor(sortedStrikes.length / 2)];

  const nearAtmStrikes = sortedStrikes.filter(
    (r) => Math.abs(r.strike - atmStrike) <= market.nearAtmRadiusPts
  );
  const activeSlice = nearAtmStrikes.length >= 3 ? nearAtmStrikes : sortedStrikes;

  const otmCalls = activeSlice.filter((r) => r.strike > atmStrike);
  const otmPuts = activeSlice.filter((r) => r.strike < atmStrike);
  const callCandidates = otmCalls.length ? otmCalls : activeSlice.filter((r) => r.strike >= atmStrike);
  const putCandidates = otmPuts.length ? otmPuts : activeSlice.filter((r) => r.strike <= atmStrike);

  const callWall = (callCandidates.length ? callCandidates : activeSlice).reduce(
    (best, cur) => (cur.ceOi > best.ceOi ? cur : best),
    activeSlice[0]
  );
  const putWall = (putCandidates.length ? putCandidates : activeSlice).reduce(
    (best, cur) => (cur.peOi > best.peOi ? cur : best),
    activeSlice[0]
  );

  const nearCeOiSum = activeSlice.reduce((s, r) => s + Math.max(0, r.ceOi), 0);
  const nearPeOiSum = activeSlice.reduce((s, r) => s + Math.max(0, r.peOi), 0);
  const nearAtmPcr = round2(nearPeOiSum / Math.max(nearCeOiSum, 1));

  const nearCeChgSum = activeSlice.reduce((s, r) => s + r.ceChangeOi, 0);
  const nearPeChgSum = activeSlice.reduce((s, r) => s + r.peChangeOi, 0);
  const hasChangeOi = activeSlice.some((r) => r.ceChangeOi !== 0 || r.peChangeOi !== 0);
  const nearAtmDeltaPcr =
    hasChangeOi && Math.abs(nearCeChgSum) > 0
      ? round2(nearPeChgSum / Math.max(Math.abs(nearCeChgSum), 1))
      : null;

  const unwindSpan = market.strikeStep * 2;
  const callUnwindingDetected =
    hasChangeOi &&
    (callWall?.ceChangeOi < 0 ||
      activeSlice
        .filter((r) => r.strike >= atmStrike && r.strike <= atmStrike + unwindSpan)
        .reduce((s, r) => s + r.ceChangeOi, 0) < 0);
  const putUnwindingDetected =
    hasChangeOi &&
    (putWall?.peChangeOi < 0 ||
      activeSlice
        .filter((r) => r.strike <= atmStrike && r.strike >= atmStrike - unwindSpan)
        .reduce((s, r) => s + r.peChangeOi, 0) < 0);

  const callWallStrike = callWall?.strike ?? atmStrike + market.strikeStep * 4;
  const putWallStrike = putWall?.strike ?? atmStrike - market.strikeStep * 4;
  const roomToCallWallPts = Math.round(callWallStrike - spotPrice);
  const roomToPutWallPts = Math.round(spotPrice - putWallStrike);
  const wallSpanPts = callWallStrike - putWallStrike;
  const maxPain = computeMaxPain(sortedStrikes, atmStrike);

  const atmCeLtp = round2(atmRow?.ceLtp ?? 140);
  const atmPeLtp = round2(atmRow?.peLtp ?? 140);
  const atmStraddlePrice = round2(atmCeLtp + atmPeLtp);
  const expectedRangeLow = Math.round(spotPrice - atmStraddlePrice);
  const expectedRangeHigh = Math.round(spotPrice + atmStraddlePrice);
  const atmCallIv = round2(atmRow?.ceIv ?? indiaVix);
  const atmPutIv = round2(atmRow?.peIv ?? indiaVix);
  const ivSkewPct = round2(atmPutIv - atmCallIv);
  const avgAtmIv = (atmCallIv + atmPutIv) / 2;
  const ivRegime: ComputedPricingMetrics['ivRegime'] =
    indiaVix >= 18.5 || avgAtmIv >= 20
      ? 'HIGH_EXPENSIVE'
      : indiaVix <= 13.5 && avgAtmIv <= 14.5
        ? 'LOW_CHEAP'
        : 'NORMAL';

  return {
    oi: {
      atmStrike,
      callWallStrike,
      callWallOi: callWall?.ceOi ?? 0,
      callWallChangeOi: callWall?.ceChangeOi ?? 0,
      putWallStrike,
      putWallOi: putWall?.peOi ?? 0,
      putWallChangeOi: putWall?.peChangeOi ?? 0,
      nearAtmPcr,
      nearAtmDeltaPcr,
      maxPain,
      callUnwindingDetected,
      putUnwindingDetected,
      roomToCallWallPts,
      roomToPutWallPts,
      wallSpanPts,
    },
    pricing: {
      indiaVix,
      atmStrike,
      atmCeLtp,
      atmPeLtp,
      atmStraddlePrice,
      expectedRangeLow,
      expectedRangeHigh,
      atmCallIv,
      atmPutIv,
      ivSkewPct,
      ivRegime,
    },
  };
}

/**
 * Config-driven, extensible Worker Agent implementing the NiftyPulse 5-Gate V2 methodology
 * via a dynamic GateRegistry pipeline and priority-cascading DataSourceRegistry.
 */
export class FiveGateWorkerAgent implements IWorkerAgent {
  readonly id: string;
  readonly market: MarketConfig;
  private readonly dataSources: DataSourceRegistry;
  private readonly gates: GateRegistry;

  constructor(
    market: MarketConfig,
    dataSources: DataSourceRegistry,
    gates: GateRegistry
  ) {
    this.id = market.id;
    this.market = market;
    this.dataSources = dataSources;
    this.gates = gates;
  }

  async analyze(request: WorkerRunRequest): Promise<WorkerSetupReport> {
    const startedAt = Date.now();
    const data = await resolveMarketDataBundle(this.dataSources, this.market, {
      interval: request.interval,
      expiryType: request.expiryType,
      upstoxAccessToken: request.upstoxAccessToken,
      scenario: request.scenario ?? 'LIVE',
    });

    const technical = computeTechnicalMetrics(data);
    const { oi, pricing } = computeOiAndPricingMetrics(data);

    const ctx: GateContext = {
      data,
      technical,
      oi,
      pricing,
      priorGates: [],
      state: {
        dirPoints: 0,
        directionalScore: 0,
        primaryBias: 'NEUTRAL',
        breadthAligned: true,
        antiChaseGuard: 'CLEAR',
        oiBias: 'NEUTRAL',
      },
      extensions: {},
    };

    const orderedGates = this.gates.ordered();
    const evaluatedGates: GateEvaluation[] = [];
    for (const gate of orderedGates) {
      const result = gate.evaluate(ctx);
      evaluatedGates.push(result);
      ctx.priorGates.push(result);
    }

    // Fallback execution plan in case ExecutionRiskGate was removed by a custom pipeline
    let executionPlan: TradeExecutionPlan = ctx.state.executionPlan ?? {
      direction: 'WAIT',
      directionLabel: 'WAIT — No Execution Gate Registered',
      recommendedOptionType: null,
      recommendedStrike: pricing.atmStrike,
      strikeSelectionMode: 'NONE',
      recommendedLtp: pricing.atmCeLtp,
      recommendedDelta: 0.5,
      recommendedTheta: -10,
      thetaToPremiumPct: 7,
      bidAskSpreadPct: 0.35,
      preferDebitSpread: false,
      spotInvalidation: Math.round(data.spotPrice),
      targetSpot: Math.round(data.spotPrice),
      premiumStopLoss: round2(pricing.atmCeLtp * 0.78),
      premiumTarget: round2(pricing.atmCeLtp * 1.42),
      trailingBreakevenTrigger: round2(pricing.atmCeLtp * 1.16),
      trailingBreakevenSl: round2(pricing.atmCeLtp * 1.02),
      trailingLockTrigger: round2(pricing.atmCeLtp * 1.28),
      trailingLockSl: round2(pricing.atmCeLtp * 1.14),
      lotSize: this.market.lotSize,
      estimatedLotCostInr: Math.round(pricing.atmCeLtp * this.market.lotSize),
    };

    // Honor any post-execution custom gate veto (order > 50)
    const postExecVetoes = evaluatedGates.filter(
      (g, idx) => orderedGates[idx].order > 50 && g.hardBlock
    );
    if (postExecVetoes.length > 0 && executionPlan.direction !== 'NO_TRADE') {
      executionPlan = {
        ...executionPlan,
        direction: 'NO_TRADE',
        directionLabel: `NO TRADE — Vetoed by ${postExecVetoes[0].title}`,
        recommendedOptionType: null,
        strikeSelectionMode: 'NONE',
      };
    }

    const totalGates = evaluatedGates.length;
    const gatesPassed = evaluatedGates.filter((g) => g.status === 'PASS').length;
    const perGateMax = totalGates > 0 ? 100 / totalGates : 20;
    const buyabilityScore = Math.max(
      0,
      Math.min(
        100,
        Math.round(
          evaluatedGates.reduce(
            (acc, g) =>
              acc +
              (g.status === 'PASS'
                ? perGateMax
                : g.status === 'CAUTION'
                  ? perGateMax * 0.55
                  : perGateMax * 0.1),
            0
          )
        )
      )
    );

    const direction = executionPlan.direction;
    const directionalScore = ctx.state.directionalScore;

    let convictionPct: number;
    let convictionLabel: string;
    if (direction === 'LONG' || direction === 'SHORT') {
      convictionPct = Math.min(
        96,
        Math.max(30, Math.round(buyabilityScore * 0.62 + Math.abs(directionalScore) * 0.38))
      );
      convictionLabel =
        convictionPct >= 75
          ? 'High Conviction'
          : convictionPct >= 58
            ? 'Moderate Conviction'
            : 'Cautious Setup';
    } else if (direction === 'NO_TRADE') {
      convictionPct = Math.min(94, Math.max(55, Math.round(100 - buyabilityScore * 0.45)));
      convictionLabel = 'Stand-Aside Conviction';
    } else {
      convictionPct = Math.min(
        88,
        Math.max(
          45,
          Math.round(
            52 +
              Math.max(0, totalGates - gatesPassed) * 6 +
              (100 - Math.abs(directionalScore)) * 0.15
          )
        )
      );
      convictionLabel = 'Wait / No-Edge Conviction';
    }

    const cautionFlags: string[] = [];
    if (ctx.state.antiChaseGuard !== 'CLEAR') {
      cautionFlags.push(
        `Anti-Chase Guard active (RSI ${technical.rsi14.toFixed(1)}, %B ${(
          technical.bbPercentB * 100
        ).toFixed(0)}%) — wait for mean-reversion retest.`
      );
    }
    if (data.marketState === 'CLOSED' && (request.scenario ?? 'LIVE') === 'LIVE') {
      cautionFlags.push(`${this.market.exchange} session is currently closed — monitor 09:15–09:30 IST ORB.`);
    }
    if (!data.isLiveOi) {
      cautionFlags.push('Option Chain OI uses Black-Scholes calibration (set UPSTOX_ACCESS_TOKEN for live exchange ΔOI).');
    }
    if (executionPlan.preferDebitSpread) {
      cautionFlags.push(`India VIX (${pricing.indiaVix.toFixed(2)}) elevated — prefer Debit Spread over naked buying.`);
    }
    if (direction === 'LONG' && oi.roomToCallWallPts < this.market.minWallRunwayPts * 1.25) {
      cautionFlags.push(`Call wall at ${oi.callWallStrike} is ${oi.roomToCallWallPts} pts overhead — trail tightly.`);
    }
    if (direction === 'SHORT' && oi.roomToPutWallPts < this.market.minWallRunwayPts * 1.25) {
      cautionFlags.push(`Put wall at ${oi.putWallStrike} is ${oi.roomToPutWallPts} pts below — book partials near support.`);
    }

    const vwapRel = data.spotPrice >= technical.vwapEstimate ? 'above' : 'below';
    const summary =
      direction === 'LONG' || direction === 'SHORT'
        ? `${this.market.name} (${data.spotPrice.toLocaleString('en-IN')}, ${
            data.spotChangePct >= 0 ? '+' : ''
          }${data.spotChangePct.toFixed(2)}%) signals ${direction} (${gatesPassed}/${totalGates} gates passed, ${convictionPct}% conviction). Spot sits ${vwapRel} VWAP (${technical.vwapEstimate.toLocaleString('en-IN')}) with ADX ${technical.adx14.toFixed(1)}, PCR ${oi.nearAtmPcr.toFixed(2)}, targeting ${executionPlan.recommendedStrike} ${executionPlan.recommendedOptionType}.`
        : `${this.market.name} (${data.spotPrice.toLocaleString('en-IN')}) advises ${direction} (${gatesPassed}/${totalGates} gates passed). ${evaluatedGates.find((g) => g.status === 'FAIL')?.headline ?? evaluatedGates.find((g) => g.status === 'CAUTION')?.headline ?? 'Await alignment across trend, breadth, and OI walls.'}`;

    const historicalAccuracy = runFiveGateHistoricalAccuracy(
      data.bars,
      data.indiaVix,
      this.market
    );

    return {
      workerId: this.id,
      market: this.market,
      generatedAt: new Date().toISOString(),
      latencyMs: Date.now() - startedAt,
      interval: request.interval,
      expiryType: request.expiryType,
      marketState: data.marketState,
      direction,
      directionLabel: executionPlan.directionLabel,
      directionalScore,
      buyabilityScore,
      convictionPct,
      convictionLabel,
      gatesPassed,
      totalGates,
      gates: evaluatedGates,
      technical: {
        ...technical,
        spotPrice: data.spotPrice,
        spotChangePct: data.spotChangePct,
        antiChaseGuard: ctx.state.antiChaseGuard,
        heavyweights: data.heavyweights,
        crossIndexLabel: data.crossIndexLabel,
        crossIndexPrice: data.crossIndexPrice,
        crossIndexChangePct: data.crossIndexChangePct,
        fiiDii: data.fiiDii,
      },
      oi: {
        ...oi,
        chainSource: data.sources.optionChain,
        isLiveOi: data.isLiveOi,
        expiryLabel: data.expiryLabel,
      },
      pricing,
      executionPlan,
      historicalAccuracy,
      dataSources: data.sources,
      summary,
      cautionFlags: cautionFlags.slice(0, 4),
    };
  }
}
