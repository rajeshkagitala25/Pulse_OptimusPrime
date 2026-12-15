/**
 * PulseOptimus_Gemini_v3 — Pure-TypeScript Shallow Gradient Boosted Decision Tree (GBDT)
 * Specialist A Trainer & Inference Engine.
 *
 * Blueprint Spec (Upgrade 2):
 *  - 40 depth-3 trees, shrinkage (learningRate) = 0.08
 *  - L2 leaf regularization (lambda) = 2.0
 *  - minChildWeight = 25 (sum of Hessian weights g_i -> p*(1-p)*w_i)
 *  - Supports sample weights (exponential recency decay exp(-ageInYears / 1.8))
 *  - Compact flat-node JSON serialization (~24–30 KB, well under Firestore 60 KB cap)
 */

import {
  BRAIN_FEATURE_NAMES_35,
  SPECIALIST_A_INDICES,
  type GbdtFeatureImportance,
  type GbdtModelSnapshot,
  type GbdtTreeNode,
} from './hybridBrainTypes.ts';

export interface GbdtTrainSample {
  /** Full 35-feature vector (or 26-feature slice if already projected) */
  x35: readonly number[];
  /** Binary outcome label: 1 = target/profit win, 0 = SL/loss */
  y: 0 | 1;
  /** Recency decay weight (default 1.0) */
  weight: number;
}

export interface GbdtHyperParams {
  numTrees?: number;
  maxDepth?: number;
  learningRate?: number;
  l2Lambda?: number;
  minChildWeight?: number;
  minSplitGain?: number;
  quantileBins?: number;
}

const DEFAULT_GBDT_PARAMS: Required<GbdtHyperParams> = {
  numTrees: 40,
  maxDepth: 3,
  learningRate: 0.08,
  l2Lambda: 2.0,
  minChildWeight: 25,
  minSplitGain: 0.05,
  quantileBins: 12,
};

function clamp(v: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, v));
}

function round4(v: number): number {
  return Number(v.toFixed(4));
}

function round2(v: number): number {
  return Number(v.toFixed(2));
}

export function sigmoid(z: number): number {
  if (z > 20) return 0.999999;
  if (z < -20) return 0.000001;
  return 1 / (1 + Math.exp(-z));
}

export function logit(p: number): number {
  const c = clamp(p, 0.0001, 0.9999);
  return Math.log(c / (1 - c));
}

/**
 * Extracts the 26 Specialist A structural/price/time/VIX features from a 35-feature vector.
 */
export function extractSpecialistASlice(x35: readonly number[]): number[] {
  const out = new Array<number>(SPECIALIST_A_INDICES.length);
  for (let i = 0; i < SPECIALIST_A_INDICES.length; i += 1) {
    const val = x35[SPECIALIST_A_INDICES[i]];
    out[i] = Number.isFinite(val) ? val : 0;
  }
  return out;
}

/**
 * Precomputes quantile candidate thresholds per feature column for fast exact-like split search.
 */
function buildCandidateThresholds(
  matrix: readonly number[][],
  numFeatures: number,
  bins: number
): number[][] {
  const thresholds: number[][] = new Array(numFeatures);
  const n = matrix.length;
  for (let f = 0; f < numFeatures; f += 1) {
    const col = new Array<number>(n);
    for (let i = 0; i < n; i += 1) col[i] = matrix[i][f];
    col.sort((a, b) => a - b);
    const uniq: number[] = [];
    for (let b = 1; b < bins; b += 1) {
      const idx = Math.floor((b * n) / bins);
      const val = col[idx];
      if (uniq.length === 0 || val - uniq[uniq.length - 1] > 1e-5) {
        uniq.push(round4(val));
      }
    }
    thresholds[f] = uniq;
  }
  return thresholds;
}

interface BuildNodeContext {
  matrix: readonly number[][];
  gradients: Float64Array;
  hessians: Float64Array;
  thresholds: readonly number[][];
  maxDepth: number;
  l2Lambda: number;
  minChildWeight: number;
  minSplitGain: number;
  featureGainAcc: Float64Array;
  featureSplitsAcc: Int32Array;
  nodes: GbdtTreeNode[];
}

function buildTreeNode(
  ctx: BuildNodeContext,
  indices: number[],
  depth: number
): number {
  let sumG = 0;
  let sumH = 0;
  for (let k = 0; k < indices.length; k += 1) {
    const i = indices[k];
    sumG += ctx.gradients[i];
    sumH += ctx.hessians[i];
  }

  const leafValue = round4(-sumG / (sumH + ctx.l2Lambda));
  const nodeIndex = ctx.nodes.length;
  ctx.nodes.push({ f: -1, t: 0, v: leafValue, l: -1, r: -1 });

  // Stop if maxDepth reached or insufficient Hessian weight to split cleanly
  if (depth >= ctx.maxDepth || sumH < ctx.minChildWeight * 2 || indices.length < 16) {
    return nodeIndex;
  }

  const parentScore = (sumG * sumG) / (sumH + ctx.l2Lambda);
  const numFeatures = ctx.thresholds.length;

  let bestGain = ctx.minSplitGain;
  let bestFeature = -1;
  let bestThreshold = 0;

  for (let f = 0; f < numFeatures; f += 1) {
    const cands = ctx.thresholds[f];
    if (cands.length === 0) continue;

    for (let c = 0; c < cands.length; c += 1) {
      const thr = cands[c];
      let gL = 0;
      let hL = 0;
      for (let k = 0; k < indices.length; k += 1) {
        const i = indices[k];
        if (ctx.matrix[i][f] <= thr) {
          gL += ctx.gradients[i];
          hL += ctx.hessians[i];
        }
      }
      const hR = sumH - hL;
      if (hL < ctx.minChildWeight || hR < ctx.minChildWeight) continue;

      const gR = sumG - gL;
      const gain =
        0.5 *
        ((gL * gL) / (hL + ctx.l2Lambda) +
          (gR * gR) / (hR + ctx.l2Lambda) -
          parentScore);

      if (gain > bestGain) {
        bestGain = gain;
        bestFeature = f;
        bestThreshold = thr;
      }
    }
  }

  if (bestFeature === -1) {
    return nodeIndex;
  }

  const leftIndices: number[] = [];
  const rightIndices: number[] = [];
  for (let k = 0; k < indices.length; k += 1) {
    const i = indices[k];
    if (ctx.matrix[i][bestFeature] <= bestThreshold) {
      leftIndices.push(i);
    } else {
      rightIndices.push(i);
    }
  }

  if (leftIndices.length === 0 || rightIndices.length === 0) {
    return nodeIndex;
  }

  ctx.featureGainAcc[bestFeature] += bestGain;
  ctx.featureSplitsAcc[bestFeature] += 1;

  const leftChild = buildTreeNode(ctx, leftIndices, depth + 1);
  const rightChild = buildTreeNode(ctx, rightIndices, depth + 1);

  ctx.nodes[nodeIndex] = {
    f: bestFeature,
    t: bestThreshold,
    v: 0,
    l: leftChild,
    r: rightChild,
  };
  return nodeIndex;
}

export function evaluateGbdtTree(tree: readonly GbdtTreeNode[], xSlice: readonly number[]): number {
  let idx = 0;
  let guard = 0;
  while (idx >= 0 && idx < tree.length && guard < 16) {
    const node = tree[idx];
    if (node.f < 0) return node.v;
    idx = xSlice[node.f] <= node.t ? node.l : node.r;
    guard += 1;
  }
  return 0;
}

/**
 * Trains Specialist A Shallow GBDT on the 26 price/time/structural/VIX features
 * using second-order logistic loss (XGBoost-style gradient/hessian gain).
 */
export function trainShallowGbdt(
  samples: readonly GbdtTrainSample[],
  params?: GbdtHyperParams,
  version = 1
): GbdtModelSnapshot {
  const cfg = { ...DEFAULT_GBDT_PARAMS, ...(params ?? {}) };
  const n = samples.length;
  const numFeatures = SPECIALIST_A_INDICES.length;

  if (n === 0) {
    const emptySnapshot: GbdtModelSnapshot = {
      version,
      numTrees: 0,
      maxDepth: cfg.maxDepth,
      learningRate: cfg.learningRate,
      l2Lambda: cfg.l2Lambda,
      minChildWeight: cfg.minChildWeight,
      baseLogOdds: 0,
      featureIndices35: [...SPECIALIST_A_INDICES],
      trees: [],
      featureImportance: [],
      trainedSamples: 0,
      effectiveRecencyWeightSum: 0,
      serializedBytes: 0,
      trainedAt: new Date().toISOString(),
    };
    emptySnapshot.serializedBytes = Buffer.byteLength(JSON.stringify(emptySnapshot), 'utf8');
    return emptySnapshot;
  }

  const matrix: number[][] = new Array(n);
  const labels = new Float64Array(n);
  const weights = new Float64Array(n);
  let posW = 0;
  let totalW = 0;

  for (let i = 0; i < n; i += 1) {
    matrix[i] = extractSpecialistASlice(samples[i].x35);
    labels[i] = samples[i].y;
    const w = Number.isFinite(samples[i].weight) && samples[i].weight > 0 ? samples[i].weight : 1;
    weights[i] = w;
    totalW += w;
    if (samples[i].y === 1) posW += w;
  }

  const priorP = clamp(posW / Math.max(totalW, 1e-6), 0.05, 0.95);
  const baseLogOdds = round4(logit(priorP));

  // Scale minChildWeight smoothly for smaller validation folds while keeping 25 on full corpus
  const effectiveMinChildWeight = Math.max(
    4,
    Math.min(cfg.minChildWeight, totalW * 0.015)
  );

  const thresholds = buildCandidateThresholds(matrix, numFeatures, cfg.quantileBins);
  const rawScores = new Float64Array(n);
  rawScores.fill(baseLogOdds);

  const gradients = new Float64Array(n);
  const hessians = new Float64Array(n);
  const allIndices = Array.from({ length: n }, (_, i) => i);
  const featureGainAcc = new Float64Array(numFeatures);
  const featureSplitsAcc = new Int32Array(numFeatures);
  const trees: GbdtTreeNode[][] = [];

  for (let t = 0; t < cfg.numTrees; t += 1) {
    for (let i = 0; i < n; i += 1) {
      const p = sigmoid(rawScores[i]);
      const w = weights[i];
      gradients[i] = (p - labels[i]) * w;
      hessians[i] = Math.max(1e-4, p * (1 - p)) * w;
    }

    const nodes: GbdtTreeNode[] = [];
    buildTreeNode(
      {
        matrix,
        gradients,
        hessians,
        thresholds,
        maxDepth: cfg.maxDepth,
        l2Lambda: cfg.l2Lambda,
        minChildWeight: effectiveMinChildWeight,
        minSplitGain: cfg.minSplitGain,
        featureGainAcc,
        featureSplitsAcc,
        nodes,
      },
      allIndices,
      0
    );

    trees.push(nodes);

    // Update running log-odds predictions with shrinkage
    for (let i = 0; i < n; i += 1) {
      rawScores[i] += cfg.learningRate * evaluateGbdtTree(nodes, matrix[i]);
    }
  }

  let totalGain = 0;
  for (let f = 0; f < numFeatures; f += 1) totalGain += featureGainAcc[f];

  const featureImportance: GbdtFeatureImportance[] = [];
  for (let f = 0; f < numFeatures; f += 1) {
    const idx35 = SPECIALIST_A_INDICES[f];
    featureImportance.push({
      featureName: BRAIN_FEATURE_NAMES_35[idx35],
      featureIndex35: idx35,
      gainSharePct: totalGain > 1e-9 ? round2((featureGainAcc[f] / totalGain) * 100) : 0,
      splitCount: featureSplitsAcc[f],
    });
  }
  featureImportance.sort((a, b) => b.gainSharePct - a.gainSharePct);

  const snapshot: GbdtModelSnapshot = {
    version,
    numTrees: trees.length,
    maxDepth: cfg.maxDepth,
    learningRate: cfg.learningRate,
    l2Lambda: cfg.l2Lambda,
    minChildWeight: cfg.minChildWeight,
    baseLogOdds,
    featureIndices35: [...SPECIALIST_A_INDICES],
    trees,
    featureImportance,
    trainedSamples: n,
    effectiveRecencyWeightSum: round2(totalW),
    serializedBytes: 0,
    trainedAt: new Date().toISOString(),
  };

  snapshot.serializedBytes = Buffer.byteLength(JSON.stringify(snapshot), 'utf8');
  return snapshot;
}

/**
 * Fast O(numTrees * maxDepth) inference for Specialist A GBDT.
 * Returns both raw log-odds and probability in [0.01, 0.99].
 */
export function predictGbdt(
  model: GbdtModelSnapshot,
  x35: readonly number[]
): { logOdds: number; probability: number } {
  const slice = extractSpecialistASlice(x35);
  let score = model.baseLogOdds;
  for (let t = 0; t < model.trees.length; t += 1) {
    score += model.learningRate * evaluateGbdtTree(model.trees[t], slice);
  }
  return {
    logOdds: round4(score),
    probability: clamp(sigmoid(score), 0.01, 0.99),
  };
}
