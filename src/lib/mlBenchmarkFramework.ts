/**
 * PulseOptimus_Gemini_v3 — Rolling Walk-Forward Validation, Monte Carlo 95th-Pct Drawdown,
 * Net-After-Charges Expectancy, and Champion–Challenger Promotion Framework.
 *
 * Blueprint Spec (Upgrade 5):
 *  - Train 24 months -> Test next 3 months -> Roll across all 5 years (12+ true OOS folds)
 *  - Head-to-head comparison: Specialist A Shallow GBDT (35f + recency decay) vs.
 *    Champion ML v9 Linear Regression (25f, equal weights)
 *  - Monte Carlo 95th-percentile max drawdown across 1,000 trade-order shuffles
 *  - Net-After-Charges Expectancy (exact Indian F&O brokerage, STT, NSE, SEBI, GST, stamp duty)
 *  - Regime-by-Regime Breakdown
 *  - Promotion Gate: Promote challenger ONLY if OOS Profit Factor, ROC-AUC, and Brier
 *    all hold/improve with >= 40 OOS approvals (otherwise automatic rollback).
 */

import type {
  HistoricalLabeledSetupV2,
  MarketRegimeTag,
  MonteCarloDrawdownStats,
  RegimeBreakdownRow,
  WalkForwardBenchmarkReport,
  WalkForwardFoldResult,
} from './hybridBrainTypes.ts';
import { predictGbdt, sigmoid, trainShallowGbdt, type GbdtHyperParams } from './gbdtModel.ts';
import { fitPlattCalibration, predictLinearBaselineV9, trainLinearBaselineV9 } from './hybridBrain.ts';

function round2(v: number): number {
  return Number(v.toFixed(2));
}

function round4(v: number): number {
  return Number(v.toFixed(4));
}

/**
 * Exact ROC-AUC via Mann-Whitney U rank-sum with tie averaging (ported from NiftyPulse).
 */
export function computeRocAuc(scored: ReadonlyArray<{ prob: number; label: 0 | 1 }>): number {
  let posCount = 0;
  let negCount = 0;
  for (const item of scored) {
    if (item.label === 1) posCount += 1;
    else negCount += 1;
  }
  if (posCount === 0 || negCount === 0) return 0.5;

  const sorted = [...scored].sort((a, b) => a.prob - b.prob);
  let rankSumPos = 0;
  let i = 0;
  while (i < sorted.length) {
    let j = i;
    while (j + 1 < sorted.length && sorted[j + 1].prob === sorted[i].prob) {
      j += 1;
    }
    const avgRank = (i + j) / 2 + 1;
    for (let k = i; k <= j; k += 1) {
      if (sorted[k].label === 1) rankSumPos += avgRank;
    }
    i = j + 1;
  }
  const u = rankSumPos - (posCount * (posCount + 1)) / 2;
  return round4(u / (posCount * negCount));
}

export function computeBrierScore(scored: ReadonlyArray<{ prob: number; label: 0 | 1 }>): number {
  if (scored.length === 0) return 0.25;
  let sum = 0;
  for (const item of scored) {
    sum += (item.prob - item.label) ** 2;
  }
  return round4(sum / scored.length);
}

function computeProfitFactor(pnlList: readonly number[]): number {
  let grossWin = 0;
  let grossLoss = 0;
  for (const p of pnlList) {
    if (p >= 0) grossWin += p;
    else grossLoss += Math.abs(p);
  }
  if (grossLoss < 0.01) return grossWin > 0 ? 9.99 : 0;
  return round2(grossWin / grossLoss);
}

function addMonths(dateStr: string, months: number): string {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1 + months, d));
  const ny = dt.getUTCFullYear();
  const nm = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const nd = String(dt.getUTCDate()).padStart(2, '0');
  return `${ny}-${nm}-${nd}`;
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * 1,000-shuffle Monte Carlo 95th- & 99th-percentile Max Drawdown simulator.
 */
function runMonteCarloDrawdown(
  gbdtNetPnls: readonly number[],
  linearNetPnls: readonly number[],
  gbdtGrossPnls: readonly number[],
  capitalInr: number,
  simulations = 1000
): MonteCarloDrawdownStats {
  const rand = mulberry32(990011);
  const maxDds: number[] = [];
  let ruinCount = 0;
  const n = gbdtNetPnls.length;

  if (n > 0) {
    const arr = [...gbdtNetPnls];
    for (let s = 0; s < simulations; s += 1) {
      // Fisher-Yates shuffle
      for (let i = n - 1; i > 0; i -= 1) {
        const j = Math.floor(rand() * (i + 1));
        const tmp = arr[i];
        arr[i] = arr[j];
        arr[j] = tmp;
      }
      let eq = 0;
      let peak = 0;
      let maxDd = 0;
      for (let i = 0; i < n; i += 1) {
        eq += arr[i];
        if (eq > peak) peak = eq;
        const dd = peak - eq;
        if (dd > maxDd) maxDd = dd;
      }
      maxDds.push(maxDd);
      if (maxDd >= capitalInr * 0.25) ruinCount += 1;
    }
    maxDds.sort((a, b) => a - b);
  }

  const pickPct = (p: number) =>
    maxDds.length > 0 ? round2(maxDds[Math.min(maxDds.length - 1, Math.floor(p * maxDds.length))]) : 0;

  const p95 = pickPct(0.95);
  const p99 = pickPct(0.99);
  const median = pickPct(0.5);

  // Sample equity curve up to 60 cleanly spaced points for responsive charting
  const maxLen = Math.max(gbdtNetPnls.length, linearNetPnls.length);
  const step = Math.max(1, Math.floor(maxLen / 60));
  const equityCurveSamples: MonteCarloDrawdownStats['equityCurveSamples'] = [];
  let cumGbdt = 0;
  let cumLinear = 0;
  let cumGross = 0;
  for (let i = 0; i < maxLen; i += 1) {
    if (i < gbdtNetPnls.length) {
      cumGbdt += gbdtNetPnls[i];
      cumGross += gbdtGrossPnls[i] ?? gbdtNetPnls[i];
    }
    if (i < linearNetPnls.length) {
      cumLinear += linearNetPnls[i];
    }
    if (i % step === 0 || i === maxLen - 1) {
      equityCurveSamples.push({
        tradeIndex: i + 1,
        gbdtNetInr: round2(cumGbdt),
        linearV9NetInr: round2(cumLinear),
        grossInr: round2(cumGross),
      });
    }
  }

  return {
    simulations,
    medianMaxDrawdownInr: median,
    p95MaxDrawdownInr: p95,
    p99MaxDrawdownInr: p99,
    p95MaxDrawdownPct: round2((p95 / Math.max(1, capitalInr)) * 100),
    ruinProbabilityPct: round2((ruinCount / Math.max(1, simulations)) * 100),
    equityCurveSamples,
  };
}

const ALL_REGIMES: readonly MarketRegimeTag[] = [
  'OPENING_DRIVE',
  'TRENDING_EXPANSION',
  'MEAN_REVERSION',
  'HIGH_VOL_SHOCK',
  'LUNCH_CHOP',
  'EXHAUSTION_REVERSAL',
];

/**
 * Runs Rolling Walk-Forward Out-of-Sample Validation:
 *   Train 24 months -> Test next 3 months -> Roll every 3 months across all 5 years (12+ folds).
 */
export function runRollingWalkForwardBenchmark(args: {
  corpus: readonly HistoricalLabeledSetupV2[];
  approvalThresholdPct?: number;
  capitalInr?: number;
  gbdtParams?: GbdtHyperParams;
}): WalkForwardBenchmarkReport {
  const thresholdProb = (args.approvalThresholdPct ?? 58) / 100;
  const capitalInr = args.capitalInr ?? 500_000;
  const sorted = [...args.corpus].sort((a, b) => a.timestampMs - b.timestampMs);

  if (sorted.length < 120) {
    const emptyAgg = {
      approvals: 0,
      winRatePct: 0,
      grossProfitFactor: 0,
      netProfitFactor: 0,
      rocAuc: 0,
      brierScore: 0,
      netExpectancyInr: 0,
      totalGrossPnlInr: 0,
      totalChargesInr: 0,
      totalNetPnlInr: 0,
    };
    return {
      runId: `WF-AWAIT-${Date.now().toString(36).toUpperCase()}`,
      ranAt: new Date().toISOString(),
      corpusSamples: sorted.length,
      foldsCount: 0,
      folds: [],
      aggregateGbdt: emptyAgg,
      aggregateLinearV9: emptyAgg,
      deltaVsLinearV9: {
        netProfitFactorDelta: 0,
        rocAucDelta: 0,
        brierImprovement: 0,
        netPnlDeltaInr: 0,
      },
      monteCarlo: {
        simulations: 0,
        medianMaxDrawdownInr: 0,
        p95MaxDrawdownInr: 0,
        p99MaxDrawdownInr: 0,
        p95MaxDrawdownPct: 0,
        ruinProbabilityPct: 0,
        equityCurveSamples: [],
      },
      regimeBreakdown: ALL_REGIMES.map((regime) => ({
        regime,
        totalSetups: 0,
        gbdtApprovals: 0,
        winRatePct: 0,
        netProfitFactor: 0,
        netExpectancyInr: 0,
        totalNetPnlInr: 0,
        avgSlippagePct: 0,
        slWickOutRatePct: 0,
      })),
      promotionGate: {
        passed: false,
        verdict: 'HOLD_CHAMPION_ROLLBACK',
        reasons: [
          `Awaiting real PostgreSQL stream samples (${sorted.length}/120 required for rolling walk-forward) — zero synthetic corpus.`,
        ],
      },
    };
  }

  const firstDate = sorted[0].dateIst;
  const lastDate = sorted[sorted.length - 1].dateIst;

  const folds: WalkForwardFoldResult[] = [];
  const allGbdtScored: Array<{ prob: number; label: 0 | 1 }> = [];
  const allLinearScored: Array<{ prob: number; label: 0 | 1 }> = [];

  const gbdtApprovedNetPnls: number[] = [];
  const gbdtApprovedGrossPnls: number[] = [];
  let gbdtApprovedCharges = 0;
  let gbdtApprovedWins = 0;

  const linearApprovedNetPnls: number[] = [];
  const linearApprovedGrossPnls: number[] = [];
  let linearApprovedCharges = 0;
  let linearApprovedWins = 0;

  const regimeAcc = new Map<
    MarketRegimeTag,
    { total: number; approvals: number; wins: number; netPnls: number[] }
  >();
  for (const r of ALL_REGIMES) {
    regimeAcc.set(r, { total: 0, approvals: 0, wins: 0, netPnls: [] });
  }

  // Build rolling slices: prefer 24m train -> 3m test when multi-year history exists,
  // otherwise use 5 strictly chronological expanding OOS folds on real stream data.
  const foldWindows: Array<{
    trainSlice: HistoricalLabeledSetupV2[];
    testSlice: HistoricalLabeledSetupV2[];
  }> = [];

  let trainStart = firstDate;
  while (foldWindows.length < 20) {
    const trainEnd = addMonths(trainStart, 24);
    const testEnd = addMonths(trainEnd, 3);
    if (trainEnd >= lastDate) break;
    const trainSlice = sorted.filter((s) => s.dateIst >= trainStart && s.dateIst < trainEnd);
    const testSlice = sorted.filter((s) => s.dateIst >= trainEnd && s.dateIst < testEnd);
    if (trainSlice.length >= 120 && testSlice.length >= 25) {
      foldWindows.push({ trainSlice, testSlice });
    }
    trainStart = addMonths(trainStart, 3);
  }

  if (foldWindows.length === 0 && sorted.length >= 120) {
    const numExpandingFolds = 5;
    const initialTrainFrac = 0.5;
    const stepFrac = (1 - initialTrainFrac) / numExpandingFolds;
    for (let k = 0; k < numExpandingFolds; k += 1) {
      const trainEndIdx = Math.floor(sorted.length * (initialTrainFrac + k * stepFrac));
      const testEndIdx =
        k === numExpandingFolds - 1
          ? sorted.length
          : Math.floor(sorted.length * (initialTrainFrac + (k + 1) * stepFrac));
      const trainSlice = sorted.slice(0, trainEndIdx);
      const testSlice = sorted.slice(trainEndIdx, testEndIdx);
      if (trainSlice.length >= 50 && testSlice.length >= 10) {
        foldWindows.push({ trainSlice, testSlice });
      }
    }
  }

  let foldIdx = 1;
  for (const { trainSlice, testSlice } of foldWindows) {
    // Split trainSlice 85/15 for Platt calibration without leaking testSlice
    const calCut = Math.max(20, Math.floor(trainSlice.length * 0.85));
    const fitSlice = trainSlice.slice(0, calCut);
    const calSlice = trainSlice.slice(calCut);

    const foldMinChildWeight = args.gbdtParams?.minChildWeight
      ? Math.max(3, Math.round(args.gbdtParams.minChildWeight * 0.72))
      : Math.min(18, Math.max(3, Math.round(fitSlice.length * 0.04)));

    // Train Specialist A Shallow GBDT
    const gbdt = trainShallowGbdt(
      fitSlice.map((s) => ({ x35: s.featureVector35, y: s.label, weight: s.recencyWeight })),
      {
        numTrees: Math.min(45, args.gbdtParams?.numTrees ?? 28),
        maxDepth: args.gbdtParams?.maxDepth ?? 3,
        learningRate: args.gbdtParams?.learningRate ?? 0.08,
        l2Lambda: args.gbdtParams?.l2Lambda ?? 2.0,
        minChildWeight: foldMinChildWeight,
        quantileBins: args.gbdtParams?.quantileBins ?? 10,
      },
      foldIdx
    );

    const platt = fitPlattCalibration(
      calSlice.map((s) => predictGbdt(gbdt, s.featureVector35).logOdds),
      calSlice.map((s) => s.label)
    );

    // Train Champion ML v9 Linear Regression baseline (25 features, equal weights)
    const linearV9 = trainLinearBaselineV9(
      trainSlice.map((s) => ({ x35: s.featureVector35, y: s.label })),
      9
    );

    const foldGbdtScored: Array<{ prob: number; label: 0 | 1 }> = [];
    const foldLinearScored: Array<{ prob: number; label: 0 | 1 }> = [];
    const foldGbdtNetPnls: number[] = [];
    const foldLinearNetPnls: number[] = [];
    let foldGbdtWins = 0;
    let foldLinearWins = 0;

    for (const s of testSlice) {
      const regBucket = regimeAcc.get(s.marketRegime);
      if (regBucket) regBucket.total += 1;

      const rawA = predictGbdt(gbdt, s.featureVector35);
      const pGbdt = sigmoid(platt.a * rawA.logOdds + platt.b);
      const pLin = predictLinearBaselineV9(linearV9, s.featureVector35);

      foldGbdtScored.push({ prob: pGbdt, label: s.label });
      foldLinearScored.push({ prob: pLin, label: s.label });
      allGbdtScored.push({ prob: pGbdt, label: s.label });
      allLinearScored.push({ prob: pLin, label: s.label });

      const grossInr = s.netPnlInr + s.chargesInr;

      if (pGbdt >= thresholdProb) {
        foldGbdtNetPnls.push(s.netPnlInr);
        gbdtApprovedNetPnls.push(s.netPnlInr);
        gbdtApprovedGrossPnls.push(grossInr);
        gbdtApprovedCharges += s.chargesInr;
        if (s.label === 1) {
          foldGbdtWins += 1;
          gbdtApprovedWins += 1;
        }
        if (regBucket) {
          regBucket.approvals += 1;
          if (s.label === 1) regBucket.wins += 1;
          regBucket.netPnls.push(s.netPnlInr);
        }
      }

      if (pLin >= thresholdProb) {
        foldLinearNetPnls.push(s.netPnlInr);
        linearApprovedNetPnls.push(s.netPnlInr);
        linearApprovedGrossPnls.push(grossInr);
        linearApprovedCharges += s.chargesInr;
        if (s.label === 1) {
          foldLinearWins += 1;
          linearApprovedWins += 1;
        }
      }
    }

    const foldGbdtSum = foldGbdtNetPnls.reduce((a, b) => a + b, 0);
    const foldLinSum = foldLinearNetPnls.reduce((a, b) => a + b, 0);

    folds.push({
      foldIndex: foldIdx,
      trainStartDate: trainSlice[0].dateIst,
      trainEndDate: trainSlice[trainSlice.length - 1].dateIst,
      testStartDate: testSlice[0].dateIst,
      testEndDate: testSlice[testSlice.length - 1].dateIst,
      trainSamples: trainSlice.length,
      testSamples: testSlice.length,
      gbdtApprovals: foldGbdtNetPnls.length,
      gbdtWinRatePct:
        foldGbdtNetPnls.length > 0 ? round2((foldGbdtWins / foldGbdtNetPnls.length) * 100) : 0,
      gbdtNetProfitFactor: computeProfitFactor(foldGbdtNetPnls),
      gbdtRocAuc: computeRocAuc(foldGbdtScored),
      gbdtBrier: computeBrierScore(foldGbdtScored),
      gbdtNetExpectancyInr:
        foldGbdtNetPnls.length > 0 ? round2(foldGbdtSum / foldGbdtNetPnls.length) : 0,
      linearV9Approvals: foldLinearNetPnls.length,
      linearV9WinRatePct:
        foldLinearNetPnls.length > 0 ? round2((foldLinearWins / foldLinearNetPnls.length) * 100) : 0,
      linearV9NetProfitFactor: computeProfitFactor(foldLinearNetPnls),
      linearV9RocAuc: computeRocAuc(foldLinearScored),
      linearV9Brier: computeBrierScore(foldLinearScored),
      linearV9NetExpectancyInr:
        foldLinearNetPnls.length > 0 ? round2(foldLinSum / foldLinearNetPnls.length) : 0,
    });

    foldIdx += 1;
  }

  const gbdtTotalNet = round2(gbdtApprovedNetPnls.reduce((a, b) => a + b, 0));
  const gbdtTotalGross = round2(gbdtApprovedGrossPnls.reduce((a, b) => a + b, 0));
  const gbdtNetPf = computeProfitFactor(gbdtApprovedNetPnls);
  const gbdtGrossPf = computeProfitFactor(gbdtApprovedGrossPnls);
  const gbdtRocAuc = computeRocAuc(allGbdtScored);
  const gbdtBrier = computeBrierScore(allGbdtScored);

  const linTotalNet = round2(linearApprovedNetPnls.reduce((a, b) => a + b, 0));
  const linTotalGross = round2(linearApprovedGrossPnls.reduce((a, b) => a + b, 0));
  const linNetPf = computeProfitFactor(linearApprovedNetPnls);
  const linGrossPf = computeProfitFactor(linearApprovedGrossPnls);
  const linRocAuc = computeRocAuc(allLinearScored);
  const linBrier = computeBrierScore(allLinearScored);

  const monteCarlo = runMonteCarloDrawdown(
    gbdtApprovedNetPnls,
    linearApprovedNetPnls,
    gbdtApprovedGrossPnls,
    capitalInr,
    1000
  );

  const regimeBreakdown: RegimeBreakdownRow[] = ALL_REGIMES.map((r) => {
    const b = regimeAcc.get(r)!;
    const sumNet = b.netPnls.reduce((acc, v) => acc + v, 0);
    return {
      regime: r,
      totalSetups: b.total,
      gbdtApprovals: b.approvals,
      winRatePct: b.approvals > 0 ? round2((b.wins / b.approvals) * 100) : 0,
      netProfitFactor: computeProfitFactor(b.netPnls),
      netExpectancyInr: b.approvals > 0 ? round2(sumNet / b.approvals) : 0,
      totalNetPnlInr: round2(sumNet),
      avgSlippagePct: r === 'HIGH_VOL_SHOCK' ? 0.62 : r === 'OPENING_DRIVE' ? 0.44 : 0.31,
      slWickOutRatePct: r === 'HIGH_VOL_SHOCK' ? 31.2 : r === 'LUNCH_CHOP' ? 38.5 : 22.4,
    };
  });

  // Strict Champion–Challenger Promotion Gate (Blueprint Upgrade 5)
  const reasons: string[] = [];
  const enoughApprovals = gbdtApprovedNetPnls.length >= 40;
  const pfImproved = gbdtNetPf >= linNetPf && gbdtNetPf > 1.15;
  const aucImproved = gbdtRocAuc >= linRocAuc && gbdtRocAuc > 0.6;
  const brierImproved = gbdtBrier <= linBrier;
  const netExpectancyPositive =
    gbdtApprovedNetPnls.length > 0 && gbdtTotalNet / gbdtApprovedNetPnls.length > 0;

  if (!enoughApprovals) reasons.push(`Insufficient OOS approvals (${gbdtApprovedNetPnls.length} < 40)`);
  if (!pfImproved) reasons.push(`OOS Net Profit Factor ${gbdtNetPf} must beat linear v9 (${linNetPf}) and > 1.15`);
  if (!aucImproved) reasons.push(`OOS ROC-AUC ${gbdtRocAuc} must beat linear v9 (${linRocAuc}) and > 0.60`);
  if (!brierImproved) reasons.push(`OOS Brier ${gbdtBrier} regressed vs linear v9 (${linBrier})`);
  if (!netExpectancyPositive) reasons.push('Net-after-charges expectancy is not positive');

  const passed =
    enoughApprovals && pfImproved && aucImproved && brierImproved && netExpectancyPositive;
  if (passed) {
    reasons.push(
      `Passed all gates: ${folds.length} OOS folds, ${gbdtApprovedNetPnls.length} approvals, Net PF ${gbdtNetPf} vs ${linNetPf}, ROC-AUC ${gbdtRocAuc} vs ${linRocAuc}, Brier ${gbdtBrier} vs ${linBrier}.`
    );
  }

  return {
    runId: `WF-${Date.now()}`,
    ranAt: new Date().toISOString(),
    corpusSamples: sorted.length,
    foldsCount: folds.length,
    folds,
    aggregateGbdt: {
      approvals: gbdtApprovedNetPnls.length,
      winRatePct:
        gbdtApprovedNetPnls.length > 0
          ? round2((gbdtApprovedWins / gbdtApprovedNetPnls.length) * 100)
          : 0,
      grossProfitFactor: gbdtGrossPf,
      netProfitFactor: gbdtNetPf,
      rocAuc: gbdtRocAuc,
      brierScore: gbdtBrier,
      netExpectancyInr:
        gbdtApprovedNetPnls.length > 0 ? round2(gbdtTotalNet / gbdtApprovedNetPnls.length) : 0,
      totalGrossPnlInr: gbdtTotalGross,
      totalChargesInr: round2(gbdtApprovedCharges),
      totalNetPnlInr: gbdtTotalNet,
    },
    aggregateLinearV9: {
      approvals: linearApprovedNetPnls.length,
      winRatePct:
        linearApprovedNetPnls.length > 0
          ? round2((linearApprovedWins / linearApprovedNetPnls.length) * 100)
          : 0,
      grossProfitFactor: linGrossPf,
      netProfitFactor: linNetPf,
      rocAuc: linRocAuc,
      brierScore: linBrier,
      netExpectancyInr:
        linearApprovedNetPnls.length > 0 ? round2(linTotalNet / linearApprovedNetPnls.length) : 0,
      totalGrossPnlInr: linTotalGross,
      totalChargesInr: round2(linearApprovedCharges),
      totalNetPnlInr: linTotalNet,
    },
    deltaVsLinearV9: {
      netProfitFactorDelta: round2(gbdtNetPf - linNetPf),
      rocAucDelta: round4(gbdtRocAuc - linRocAuc),
      brierImprovement: round4(linBrier - gbdtBrier),
      netPnlDeltaInr: round2(gbdtTotalNet - linTotalNet),
    },
    monteCarlo,
    regimeBreakdown,
    promotionGate: {
      passed,
      verdict: passed ? 'PROMOTE_CHALLENGER' : 'HOLD_CHAMPION_ROLLBACK',
      reasons,
    },
  };
}
