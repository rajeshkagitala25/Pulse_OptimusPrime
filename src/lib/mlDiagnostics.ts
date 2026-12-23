/**
 * PulseOptimus_Gemini_v3 — Feature-Importance Correlation Matrix &
 * GBDT Hyperparameter Tuning Debugger Engine.
 *
 * Provides:
 *  1. Recency-weighted Pearson correlation matrix across Specialist A / Structural features,
 *     paired with GBDT Gain Share %, split counts, target-win correlation (r_y),
 *     depth-3 tree split co-occurrence counts, and collinearity diagnostics.
 *  2. Fast chronological Train / Calibration / Holdout OOS hyperparameter debugger with
 *     per-tree boosting LogLoss & ROC-AUC learning curves to diagnose under/overfitting,
 *     plus 1D sensitivity sweeps across any GBDT hyperparameter.
 */

import {
  BRAIN_FEATURE_NAMES_35,
  SPECIALIST_A_INDICES,
  STRUCTURAL_FEATURE_NAMES_10,
  type GbdtModelSnapshot,
  type HistoricalLabeledSetupV2,
} from './hybridBrainTypes.ts';
import {
  evaluateGbdtTree,
  extractSpecialistASlice,
  predictGbdt,
  sigmoid,
  trainShallowGbdt,
  type GbdtHyperParams,
} from './gbdtModel.ts';
import { fitPlattCalibration } from './hybridBrain.ts';
import { computeBrierScore, computeRocAuc } from './mlBenchmarkFramework.ts';

export type CorrelationFeatureGroup = 'top12' | 'structural10' | 'top16';

export interface CorrelationFeatureMeta {
  featureIndex35: number;
  specialistAIndex: number;
  name: string;
  shortName: string;
  category: 'BASE_PRICE_TIME' | 'STRUCTURAL_NEW_10';
  gainSharePct: number;
  splitCount: number;
  targetCorrelation: number;
  mean: number;
  stdDev: number;
}

export interface FeaturePairDiagnostic {
  featureA: string;
  featureB: string;
  shortA: string;
  shortB: string;
  pearsonR: number;
  treeCoSplits: number;
  combinedGainPct: number;
  classification: 'HIGH_COLLINEARITY' | 'MODERATE_LINK' | 'ORTHOGONAL_INTERACTION';
  note: string;
}

export interface FeatureCorrelationMatrixReport {
  generatedAt: string;
  group: CorrelationFeatureGroup;
  sampleCount: number;
  features: CorrelationFeatureMeta[];
  /** N x N matrix of recency-weighted Pearson correlation coefficients in [-1, 1] */
  matrix: number[][];
  /** N x N matrix of how many trees split on both feature i and feature j */
  coSplitMatrix: number[][];
  highCollinearityPairs: FeaturePairDiagnostic[];
  topOrthogonalInteractions: FeaturePairDiagnostic[];
  summary: {
    avgAbsOffDiagonalR: number;
    maxAbsOffDiagonalR: number;
    redundantPairCount: number;
    orthogonalInteractionCount: number;
  };
}

export interface TunedGbdtConfig {
  numTrees: number;
  maxDepth: number;
  learningRate: number;
  l2Lambda: number;
  minChildWeight: number;
  quantileBins: number;
  approvalThresholdPct: number;
}

export interface BoostingCurvePoint {
  tree: number;
  trainLogLoss: number;
  oosLogLoss: number;
  oosRocAuc: number;
}

export interface HyperparameterDebugResult {
  runId: string;
  ranAt: string;
  durationMs: number;
  config: TunedGbdtConfig;
  metrics: {
    trainRocAuc: number;
    oosRocAuc: number;
    overfitGapAuc: number;
    trainLogLoss: number;
    oosLogLoss: number;
    rawBrier: number;
    calibratedBrier: number;
    oosApprovals: number;
    oosWinRatePct: number;
    oosNetProfitFactor: number;
    oosNetExpectancyInr: number;
    oosTotalNetPnlInr: number;
    serializedBytes: number;
    withinFirestoreCap: boolean;
    totalNodes: number;
    avgLeavesPerTree: number;
  };
  deltaVsChampion: {
    oosRocAucDelta: number;
    oosNetPfDelta: number;
    brierDelta: number;
    bytesDelta: number;
  };
  diagnosis: {
    fitState: 'WELL_REGULARIZED' | 'MILD_OVERFIT' | 'OVERFITTING' | 'UNDERFITTING';
    headline: string;
    recommendations: string[];
  };
  learningCurve: BoostingCurvePoint[];
  topFeatures: Array<{ featureName: string; gainSharePct: number; splitCount: number }>;
}

export type SweepParamKey =
  | 'numTrees'
  | 'maxDepth'
  | 'learningRate'
  | 'l2Lambda'
  | 'minChildWeight';

export interface HyperparameterSweepPoint {
  paramValue: number;
  oosRocAuc: number;
  trainRocAuc: number;
  overfitGapAuc: number;
  oosNetProfitFactor: number;
  oosNetExpectancyInr: number;
  calibratedBrier: number;
  serializedKb: number;
  oosApprovals: number;
}

export interface HyperparameterSweepReport {
  paramKey: SweepParamKey;
  ranAt: string;
  durationMs: number;
  baseConfig: TunedGbdtConfig;
  points: HyperparameterSweepPoint[];
  bestValue: number;
}

const STRUCTURAL_SET = new Set<string>(STRUCTURAL_FEATURE_NAMES_10);

function clamp(v: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, v));
}

function round2(v: number): number {
  return Number(v.toFixed(2));
}

function round3(v: number): number {
  return Number(v.toFixed(3));
}

function round4(v: number): number {
  return Number(v.toFixed(4));
}

function shortenFeatureName(name: string): string {
  return name
    .replace('_norm', '')
    .replace('BreakoutDir', 'Brk')
    .replace('DirectionalExt', 'DirExt')
    .replace('Directional', 'Dir')
    .replace('WidthAtr', 'Wid')
    .replace('DistAtr', 'Dist')
    .replace('EmaTrend', 'EmaTr');
}

function computeLogLoss(probs: readonly number[], labels: ReadonlyArray<0 | 1>): number {
  if (probs.length === 0) return 0.6931;
  let sum = 0;
  for (let i = 0; i < probs.length; i += 1) {
    const p = clamp(probs[i], 1e-5, 1 - 1e-5);
    const y = labels[i];
    sum += -(y * Math.log(p) + (1 - y) * Math.log(1 - p));
  }
  return round4(sum / probs.length);
}

function computeProfitFactor(pnls: readonly number[]): number {
  let win = 0;
  let loss = 0;
  for (const p of pnls) {
    if (p >= 0) win += p;
    else loss += Math.abs(p);
  }
  if (loss < 0.01) return win > 0 ? 9.99 : 0;
  return round2(win / loss);
}

/**
 * Strictly clamps and sanitizes incoming hyperparameter tuning payloads
 * to prevent invalid ranges or runaway CPU usage on server.ts.
 */
export function sanitizeTunedGbdtConfig(raw: Partial<TunedGbdtConfig> | undefined): TunedGbdtConfig {
  const numTrees = Math.round(clamp(Number(raw?.numTrees ?? 40) || 40, 10, 60));
  const maxDepth = Math.round(clamp(Number(raw?.maxDepth ?? 3) || 3, 2, 4));
  const learningRate = round3(clamp(Number(raw?.learningRate ?? 0.08) || 0.08, 0.02, 0.25));
  const l2Lambda = round2(clamp(Number(raw?.l2Lambda ?? 2.0) || 2.0, 0.2, 10.0));
  const minChildWeight = Math.round(clamp(Number(raw?.minChildWeight ?? 25) || 25, 5, 50));
  const quantileBins = Math.round(clamp(Number(raw?.quantileBins ?? 12) || 12, 6, 16));
  const approvalThresholdPct = Math.round(
    clamp(Number(raw?.approvalThresholdPct ?? 58) || 58, 50, 78)
  );
  return {
    numTrees,
    maxDepth,
    learningRate,
    l2Lambda,
    minChildWeight,
    quantileBins,
    approvalThresholdPct,
  };
}

/**
 * Computes recency-weighted Pearson correlation matrix + GBDT tree split co-occurrence
 * across selected Specialist A features.
 */
export function computeFeatureCorrelationMatrix(args: {
  corpus: readonly HistoricalLabeledSetupV2[];
  specialistA: GbdtModelSnapshot;
  group?: CorrelationFeatureGroup;
}): FeatureCorrelationMatrixReport {
  const group: CorrelationFeatureGroup = args.group ?? 'top12';
  const n = args.corpus.length;

  const impByIdx35 = new Map<number, { gainSharePct: number; splitCount: number }>();
  for (const item of args.specialistA.featureImportance) {
    impByIdx35.set(item.featureIndex35, {
      gainSharePct: item.gainSharePct,
      splitCount: item.splitCount,
    });
  }

  let selectedIndices35: number[];
  if (group === 'structural10') {
    selectedIndices35 = SPECIALIST_A_INDICES.filter((idx35) =>
      STRUCTURAL_SET.has(BRAIN_FEATURE_NAMES_35[idx35])
    );
  } else {
    const limitCount = group === 'top16' ? 16 : 12;
    selectedIndices35 = [...args.specialistA.featureImportance]
      .sort((a, b) => b.gainSharePct - a.gainSharePct)
      .slice(0, limitCount)
      .map((f) => f.featureIndex35);
  }

  const m = selectedIndices35.length;
  const specAIdxMap = new Map<number, number>();
  SPECIALIST_A_INDICES.forEach((idx35, pos) => specAIdxMap.set(idx35, pos));

  // Extract weighted means and variances
  let totalW = 0;
  let meanY = 0;
  for (let i = 0; i < n; i += 1) {
    const w = args.corpus[i].recencyWeight || 1;
    totalW += w;
    meanY += w * args.corpus[i].label;
  }
  meanY /= Math.max(totalW, 1e-6);

  let varY = 0;
  for (let i = 0; i < n; i += 1) {
    const w = args.corpus[i].recencyWeight || 1;
    const dy = args.corpus[i].label - meanY;
    varY += w * dy * dy;
  }
  const stdY = Math.sqrt(Math.max(varY / Math.max(totalW, 1e-6), 1e-12));

  const cols: Float64Array[] = selectedIndices35.map(() => new Float64Array(n));
  const means = new Float64Array(m);
  const stds = new Float64Array(m);
  const targetCorrs = new Float64Array(m);

  for (let c = 0; c < m; c += 1) {
    const idx35 = selectedIndices35[c];
    let mean = 0;
    for (let i = 0; i < n; i += 1) {
      const val = args.corpus[i].featureVector35[idx35] ?? 0;
      cols[c][i] = val;
      mean += (args.corpus[i].recencyWeight || 1) * val;
    }
    mean /= Math.max(totalW, 1e-6);
    means[c] = mean;

    let v = 0;
    let covY = 0;
    for (let i = 0; i < n; i += 1) {
      const w = args.corpus[i].recencyWeight || 1;
      const dx = cols[c][i] - mean;
      v += w * dx * dx;
      covY += w * dx * (args.corpus[i].label - meanY);
    }
    const sd = Math.sqrt(Math.max(v / Math.max(totalW, 1e-6), 1e-12));
    stds[c] = sd;
    targetCorrs[c] =
      sd > 1e-6 && stdY > 1e-6 ? round3(clamp(covY / (totalW * sd * stdY), -1, 1)) : 0;
  }

  // Weighted Pearson N x N matrix
  const matrix: number[][] = Array.from({ length: m }, () => new Array<number>(m).fill(0));
  for (let a = 0; a < m; a += 1) {
    matrix[a][a] = 1;
    for (let b = a + 1; b < m; b += 1) {
      let cov = 0;
      for (let i = 0; i < n; i += 1) {
        const w = args.corpus[i].recencyWeight || 1;
        cov += w * (cols[a][i] - means[a]) * (cols[b][i] - means[b]);
      }
      const denom = totalW * stds[a] * stds[b];
      const r = denom > 1e-9 ? round3(clamp(cov / denom, -1, 1)) : 0;
      matrix[a][b] = r;
      matrix[b][a] = r;
    }
  }

  // Tree split co-occurrence matrix across Specialist A's 40 depth-3 trees
  const coSplitMatrix: number[][] = Array.from({ length: m }, () => new Array<number>(m).fill(0));
  const localPosBySpecAIdx = new Map<number, number>();
  selectedIndices35.forEach((idx35, localIdx) => {
    const specA = specAIdxMap.get(idx35);
    if (specA !== undefined) localPosBySpecAIdx.set(specA, localIdx);
  });

  for (const tree of args.specialistA.trees) {
    const present = new Set<number>();
    for (const node of tree) {
      if (node.f >= 0) {
        const localIdx = localPosBySpecAIdx.get(node.f);
        if (localIdx !== undefined) present.add(localIdx);
      }
    }
    const list = Array.from(present);
    for (let i = 0; i < list.length; i += 1) {
      coSplitMatrix[list[i]][list[i]] += 1;
      for (let j = i + 1; j < list.length; j += 1) {
        coSplitMatrix[list[i]][list[j]] += 1;
        coSplitMatrix[list[j]][list[i]] += 1;
      }
    }
  }

  const features: CorrelationFeatureMeta[] = selectedIndices35.map((idx35, c) => {
    const name = BRAIN_FEATURE_NAMES_35[idx35];
    const imp = impByIdx35.get(idx35) ?? { gainSharePct: 0, splitCount: 0 };
    return {
      featureIndex35: idx35,
      specialistAIndex: specAIdxMap.get(idx35) ?? -1,
      name,
      shortName: shortenFeatureName(name),
      category: STRUCTURAL_SET.has(name) ? 'STRUCTURAL_NEW_10' : 'BASE_PRICE_TIME',
      gainSharePct: imp.gainSharePct,
      splitCount: imp.splitCount,
      targetCorrelation: targetCorrs[c],
      mean: round3(means[c]),
      stdDev: round3(stds[c]),
    };
  });

  // Collect off-diagonal diagnostics
  const allPairs: FeaturePairDiagnostic[] = [];
  let absSum = 0;
  let pairCount = 0;
  let maxAbsR = 0;

  for (let a = 0; a < m; a += 1) {
    for (let b = a + 1; b < m; b += 1) {
      const r = matrix[a][b];
      const absR = Math.abs(r);
      absSum += absR;
      pairCount += 1;
      if (absR > maxAbsR) maxAbsR = absR;

      const coSplits = coSplitMatrix[a][b];
      const combinedGainPct = round2(features[a].gainSharePct + features[b].gainSharePct);
      const classification: FeaturePairDiagnostic['classification'] =
        absR >= 0.65
          ? 'HIGH_COLLINEARITY'
          : absR >= 0.35
          ? 'MODERATE_LINK'
          : 'ORTHOGONAL_INTERACTION';

      const note =
        classification === 'HIGH_COLLINEARITY'
          ? `Strong collinearity (r = ${r >= 0 ? '+' : ''}${r.toFixed(2)}). Increase L2 lambda or prune lower-gain feature if OOS variance rises.`
          : classification === 'ORTHOGONAL_INTERACTION' && coSplits >= 3
          ? `High-value non-linear tree interaction (${coSplits} shared depth-3 trees, r = ${r >= 0 ? '+' : ''}${r.toFixed(2)}).`
          : `Low-to-moderate coupling (r = ${r >= 0 ? '+' : ''}${r.toFixed(2)}), ${coSplits} co-splits.`;

      allPairs.push({
        featureA: features[a].name,
        featureB: features[b].name,
        shortA: features[a].shortName,
        shortB: features[b].shortName,
        pearsonR: r,
        treeCoSplits: coSplits,
        combinedGainPct,
        classification,
        note,
      });
    }
  }

  const highCollinearityPairs = [...allPairs]
    .filter((p) => Math.abs(p.pearsonR) >= 0.45)
    .sort((a, b) => Math.abs(b.pearsonR) - Math.abs(a.pearsonR))
    .slice(0, 8);

  const topOrthogonalInteractions = [...allPairs]
    .filter((p) => Math.abs(p.pearsonR) < 0.35 && p.treeCoSplits > 0)
    .sort((a, b) => b.treeCoSplits - a.treeCoSplits || b.combinedGainPct - a.combinedGainPct)
    .slice(0, 8);

  return {
    generatedAt: new Date().toISOString(),
    group,
    sampleCount: n,
    features,
    matrix,
    coSplitMatrix,
    highCollinearityPairs,
    topOrthogonalInteractions,
    summary: {
      avgAbsOffDiagonalR: pairCount > 0 ? round3(absSum / pairCount) : 0,
      maxAbsOffDiagonalR: round3(maxAbsR),
      redundantPairCount: allPairs.filter((p) => Math.abs(p.pearsonR) >= 0.65).length,
      orthogonalInteractionCount: allPairs.filter(
        (p) => Math.abs(p.pearsonR) < 0.35 && p.treeCoSplits >= 2
      ).length,
    },
  };
}

/**
 * Evaluates a candidate GBDT hyperparameter configuration on a strict chronological
 * 70% Train / 15% Calibration / 15% Unseen OOS Holdout split and computes the full
 * tree-by-tree boosting learning curve for overfitting diagnostics.
 */
export function runHyperparameterDebugExperiment(args: {
  corpus: readonly HistoricalLabeledSetupV2[];
  config: Partial<TunedGbdtConfig>;
  championRef?: {
    oosRocAuc: number;
    oosNetProfitFactor: number;
    calibratedBrier: number;
    serializedBytes: number;
  };
}): HyperparameterDebugResult {
  const t0 = Date.now();
  const config = sanitizeTunedGbdtConfig(args.config);
  const sorted = [...args.corpus].sort((a, b) => a.timestampMs - b.timestampMs);
  const n = sorted.length;

  if (n < 20) {
    return {
      runId: `TUNE-AWAIT-${Date.now().toString(36).toUpperCase()}`,
      ranAt: new Date().toISOString(),
      durationMs: Math.max(1, Date.now() - t0),
      config,
      metrics: {
        trainRocAuc: 0,
        oosRocAuc: 0,
        overfitGapAuc: 0,
        trainLogLoss: 0,
        oosLogLoss: 0,
        rawBrier: 0,
        calibratedBrier: 0,
        oosApprovals: 0,
        oosWinRatePct: 0,
        oosNetProfitFactor: 0,
        oosNetExpectancyInr: 0,
        oosTotalNetPnlInr: 0,
        serializedBytes: 0,
        withinFirestoreCap: true,
        totalNodes: 0,
        avgLeavesPerTree: 0,
      },
      deltaVsChampion: {
        oosRocAucDelta: 0,
        oosNetPfDelta: 0,
        brierDelta: 0,
        bytesDelta: 0,
      },
      diagnosis: {
        fitState: 'WELL_REGULARIZED',
        headline: `Awaiting real PostgreSQL stream samples (${n}/20 collected) — zero synthetic tuning data.`,
        recommendations: [
          'Base model remains frozen while genuine Upstox live stream outcomes accumulate in PostgreSQL.',
        ],
      },
      learningCurve: [],
      topFeatures: [],
    };
  }

  const trainEnd = Math.floor(n * 0.7);
  const calEnd = Math.floor(n * 0.85);
  const trainSet = sorted.slice(0, trainEnd);
  const calSet = sorted.slice(trainEnd, calEnd);
  const oosSet = sorted.slice(calEnd);

  const gbdtParams: GbdtHyperParams = {
    numTrees: config.numTrees,
    maxDepth: config.maxDepth,
    learningRate: config.learningRate,
    l2Lambda: config.l2Lambda,
    minChildWeight: config.minChildWeight,
    quantileBins: config.quantileBins,
  };

  const model = trainShallowGbdt(
    trainSet.map((s) => ({ x35: s.featureVector35, y: s.label, weight: s.recencyWeight })),
    gbdtParams,
    99
  );

  // Platt calibration on unseen middle 15% calibration slice
  const calLogits = calSet.map((s) => predictGbdt(model, s.featureVector35).logOdds);
  const calLabels = calSet.map((s) => s.label);
  const platt = fitPlattCalibration(calLogits, calLabels);

  // Tree-by-tree boosting learning curve (Train vs OOS LogLoss & OOS ROC-AUC)
  const trainSlices = trainSet.map((s) => extractSpecialistASlice(s.featureVector35));
  const oosSlices = oosSet.map((s) => extractSpecialistASlice(s.featureVector35));
  const trainLabels = trainSet.map((s) => s.label);
  const oosLabels = oosSet.map((s) => s.label);

  const trainScores = new Float64Array(trainSet.length).fill(model.baseLogOdds);
  const oosScores = new Float64Array(oosSet.length).fill(model.baseLogOdds);
  const learningCurve: BoostingCurvePoint[] = [];

  const curveStride = model.trees.length > 30 ? 2 : 1;
  for (let t = 0; t < model.trees.length; t += 1) {
    const tree = model.trees[t];
    for (let i = 0; i < trainSet.length; i += 1) {
      trainScores[i] += model.learningRate * evaluateGbdtTree(tree, trainSlices[i]);
    }
    for (let i = 0; i < oosSet.length; i += 1) {
      oosScores[i] += model.learningRate * evaluateGbdtTree(tree, oosSlices[i]);
    }

    if ((t + 1) % curveStride === 0 || t === 0 || t === model.trees.length - 1) {
      const trProbs = Array.from(trainScores, (z) => sigmoid(z));
      const oosProbs = Array.from(oosScores, (z) => sigmoid(z));
      const oosAucStep = computeRocAuc(
        oosProbs.map((prob, idx) => ({ prob, label: oosLabels[idx] }))
      );
      learningCurve.push({
        tree: t + 1,
        trainLogLoss: computeLogLoss(trProbs, trainLabels),
        oosLogLoss: computeLogLoss(oosProbs, oosLabels),
        oosRocAuc: oosAucStep,
      });
    }
  }

  // Final Train & OOS metrics using calibrated probabilities
  const finalTrainProbs = Array.from(trainScores, (z) => sigmoid(z));
  const finalRawOosProbs = Array.from(oosScores, (z) => sigmoid(z));
  const finalCalOosProbs = Array.from(oosScores, (z) =>
    clamp(sigmoid(platt.a * z + platt.b), 0.02, 0.98)
  );

  const trainRocAuc = computeRocAuc(
    finalTrainProbs.map((prob, idx) => ({ prob, label: trainLabels[idx] }))
  );
  const oosRocAuc = computeRocAuc(
    finalCalOosProbs.map((prob, idx) => ({ prob, label: oosLabels[idx] }))
  );
  const overfitGapAuc = round4(trainRocAuc - oosRocAuc);

  const rawBrier = computeBrierScore(
    finalRawOosProbs.map((prob, idx) => ({ prob, label: oosLabels[idx] }))
  );
  const calibratedBrier = computeBrierScore(
    finalCalOosProbs.map((prob, idx) => ({ prob, label: oosLabels[idx] }))
  );

  const thresholdProb = config.approvalThresholdPct / 100;
  const approvedPnls: number[] = [];
  let approvedWins = 0;
  for (let i = 0; i < oosSet.length; i += 1) {
    if (finalCalOosProbs[i] >= thresholdProb) {
      approvedPnls.push(oosSet[i].netPnlInr);
      if (oosSet[i].label === 1) approvedWins += 1;
    }
  }

  const totalNet = round2(approvedPnls.reduce((a, b) => a + b, 0));
  const oosNetPf = computeProfitFactor(approvedPnls);
  const oosNetExp = approvedPnls.length > 0 ? round2(totalNet / approvedPnls.length) : 0;

  let totalNodes = 0;
  let totalLeaves = 0;
  for (const tree of model.trees) {
    totalNodes += tree.length;
    for (const node of tree) {
      if (node.f < 0) totalLeaves += 1;
    }
  }
  const avgLeavesPerTree = model.trees.length > 0 ? round2(totalLeaves / model.trees.length) : 0;
  const withinFirestoreCap = model.serializedBytes <= 61_440;

  // Automated Overfit / Underfit Diagnosis
  let fitState: HyperparameterDebugResult['diagnosis']['fitState'] = 'WELL_REGULARIZED';
  let headline = 'Balanced bias-variance tradeoff with stable OOS calibration.';
  const recommendations: string[] = [];

  if (overfitGapAuc > 0.09) {
    fitState = 'OVERFITTING';
    headline = `High train-to-OOS AUC gap (+${overfitGapAuc.toFixed(3)}) indicates tree memorization.`;
    recommendations.push('Reduce maxDepth to 2–3 or increase l2Lambda (>= 2.5) and minChildWeight (>= 25).');
    recommendations.push('Lower learningRate (0.05–0.08) so boosting steps regularize smoothly.');
  } else if (overfitGapAuc > 0.055) {
    fitState = 'MILD_OVERFIT';
    headline = `Moderate generalization gap (+${overfitGapAuc.toFixed(3)} AUC) — monitor tail trees.`;
    recommendations.push('Consider trimming numTrees or nudging l2Lambda up by +0.5 to tighten OOS Brier.');
  } else if (oosRocAuc < 0.60) {
    fitState = 'UNDERFITTING';
    headline = `OOS ROC-AUC (${oosRocAuc.toFixed(3)}) is below the 0.60 institutional floor.`;
    recommendations.push('Increase numTrees (35–48) or maxDepth (3) and lower minChildWeight slightly.');
  } else {
    recommendations.push('OOS AUC, Brier calibration, and tree complexity are within institutional bounds.');
  }

  if (!withinFirestoreCap) {
    recommendations.push(
      `Serialized GBDT (${(model.serializedBytes / 1024).toFixed(1)} KB) exceeds the 60 KB Firestore cap — lower numTrees or maxDepth.`
    );
  }
  if (approvedPnls.length < 25) {
    recommendations.push(
      `Only ${approvedPnls.length} OOS approvals at ${config.approvalThresholdPct}% floor — lower threshold slightly for statistical power.`
    );
  }

  const ref = args.championRef ?? {
    oosRocAuc,
    oosNetProfitFactor: oosNetPf,
    calibratedBrier,
    serializedBytes: model.serializedBytes,
  };

  return {
    runId: `TUNE-${Date.now().toString(36).toUpperCase()}`,
    ranAt: new Date().toISOString(),
    durationMs: Math.max(1, Date.now() - t0),
    config,
    metrics: {
      trainRocAuc,
      oosRocAuc,
      overfitGapAuc,
      trainLogLoss: computeLogLoss(finalTrainProbs, trainLabels),
      oosLogLoss: computeLogLoss(finalRawOosProbs, oosLabels),
      rawBrier,
      calibratedBrier,
      oosApprovals: approvedPnls.length,
      oosWinRatePct: approvedPnls.length > 0 ? round2((approvedWins / approvedPnls.length) * 100) : 0,
      oosNetProfitFactor: oosNetPf,
      oosNetExpectancyInr: oosNetExp,
      oosTotalNetPnlInr: totalNet,
      serializedBytes: model.serializedBytes,
      withinFirestoreCap,
      totalNodes,
      avgLeavesPerTree,
    },
    deltaVsChampion: {
      oosRocAucDelta: round4(oosRocAuc - ref.oosRocAuc),
      oosNetPfDelta: round2(oosNetPf - ref.oosNetProfitFactor),
      brierDelta: round4(ref.calibratedBrier - calibratedBrier),
      bytesDelta: model.serializedBytes - ref.serializedBytes,
    },
    diagnosis: {
      fitState,
      headline,
      recommendations,
    },
    learningCurve,
    topFeatures: model.featureImportance.slice(0, 8).map((f) => ({
      featureName: f.featureName,
      gainSharePct: f.gainSharePct,
      splitCount: f.splitCount,
    })),
  };
}

const SWEEP_GRIDS: Record<SweepParamKey, readonly number[]> = {
  numTrees: [15, 25, 35, 45, 55],
  maxDepth: [2, 3, 4],
  learningRate: [0.03, 0.06, 0.08, 0.12, 0.18],
  l2Lambda: [0.5, 1.0, 2.0, 4.0, 7.0],
  minChildWeight: [10, 18, 25, 35, 45],
};

/**
 * Runs a 1D sensitivity sweep across 3–5 discrete values of a selected hyperparameter
 * while holding all other tuning parameters fixed.
 */
export function runHyperparameterSensitivitySweep(args: {
  corpus: readonly HistoricalLabeledSetupV2[];
  baseConfig: Partial<TunedGbdtConfig>;
  paramKey: SweepParamKey;
}): HyperparameterSweepReport {
  const t0 = Date.now();
  const baseConfig = sanitizeTunedGbdtConfig(args.baseConfig);
  const grid = SWEEP_GRIDS[args.paramKey] ?? SWEEP_GRIDS.learningRate;

  const points: HyperparameterSweepPoint[] = grid.map((val) => {
    const res = runHyperparameterDebugExperiment({
      corpus: args.corpus,
      config: { ...baseConfig, [args.paramKey]: val },
    });
    return {
      paramValue: val,
      oosRocAuc: res.metrics.oosRocAuc,
      trainRocAuc: res.metrics.trainRocAuc,
      overfitGapAuc: res.metrics.overfitGapAuc,
      oosNetProfitFactor: res.metrics.oosNetProfitFactor,
      oosNetExpectancyInr: res.metrics.oosNetExpectancyInr,
      calibratedBrier: res.metrics.calibratedBrier,
      serializedKb: round2(res.metrics.serializedBytes / 1024),
      oosApprovals: res.metrics.oosApprovals,
    };
  });

  // Select best value optimizing OOS ROC-AUC while penalizing high overfit gaps
  let best = points[0];
  let bestScore = -Infinity;
  for (const pt of points) {
    const composite =
      pt.oosRocAuc * 2.0 + Math.min(pt.oosNetProfitFactor, 5) * 0.12 - Math.max(0, pt.overfitGapAuc - 0.05) * 1.5 - pt.calibratedBrier;
    if (composite > bestScore) {
      bestScore = composite;
      best = pt;
    }
  }

  return {
    paramKey: args.paramKey,
    ranAt: new Date().toISOString(),
    durationMs: Math.max(1, Date.now() - t0),
    baseConfig,
    points,
    bestValue: best?.paramValue ?? baseConfig[args.paramKey],
  };
}
