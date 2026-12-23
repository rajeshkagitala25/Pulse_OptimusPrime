/**
 * PulseOptimus_Gemini_v3 — Two-Specialist Non-Linear Hybrid Brain Engine.
 *
 * Blueprint Spec (Upgrade 2):
 *  - Specialist A: Shallow GBDT (40 depth-3 trees, shrinkage 0.08, L2=2.0, minChildWeight=25)
 *    trained on the 26 price/time/structural/VIX features with exponential recency decay.
 *  - Specialist B: Live Option-Chain Microstructure model trained EXCLUSIVELY on resolved
 *    live trades + decisive shadow vetoes across the 9 live microstructure features (zero dilution).
 *  - Dynamic Meta-Blender: Smoothly ramps Specialist B weight from 0% (live+shadow < 20)
 *    up to 45% (live+shadow >= 120).
 *  - Platt Calibration: Calibrates blended log-odds so 70% predicted probability wins ~70%.
 *  - Preserved Auto-EOD Guardrails: 15:31 IST Smart Skip, Champion–Challenger Auto-Rollback
 *    on Walk-Forward OOS PF + ROC-AUC + Brier, and Cloud Vault Sync.
 *  - Optional Server-Side Gemini Hooks: gemini-decision-2 (Decisions API v1beta, shadow-log-only) &
 *    gemini-4-hydrogen (EOD reflection) — strictly server-side using process.env.GEMINI_API_KEY.
 */

import { GoogleGenAI } from '@google/genai';
import {
  BRAIN_FEATURE_NAMES_35,
  SPECIALIST_A_INDICES,
  SPECIALIST_B_INDICES,
  type AutoEodGuardrailState,
  type GbdtModelSnapshot,
  type HistoricalLabeledSetupV2,
  type LinearBaselineModelV9,
  type PlattCalibrationParams,
  type SpecialistBModelState,
  type TwoSpecialistBrainModelV2,
  type TwoSpecialistPrediction,
} from './hybridBrainTypes.ts';
import { logit, predictGbdt, sigmoid, trainShallowGbdt, type GbdtHyperParams } from './gbdtModel.ts';

export const HYBRID_DECISION_MODEL = 'gemini-decision-2';
export const HYBRID_REFLECTION_MODEL = 'gemini-4-hydrogen';

export const GEMINI_DECISION_MAX_CALLS_PER_DAY = 25;
export const GEMINI_DECISION_SYMBOL_COOLDOWN_MS = 10 * 60_000;
export const GEMINI_DECISION_TIMEOUT_MS = 4_000;
export const GEMINI_DECISION_QUOTA_BACKOFF_MS = 60 * 60_000;
export const GEMINI_DECISION_ERROR_BACKOFF_MS = 10 * 60_000;

function clamp(v: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, v));
}

function round4(v: number): number {
  return Number(v.toFixed(4));
}

function round2(v: number): number {
  return Number(v.toFixed(2));
}

/**
 * Conservative Specialist B blend weight ramp (LIVE fills only — zero shadow-veto distortion):
 *  - 0% when real resolved LIVE_TRADE fills < 60
 *  - smooth ramp from 0% to max 25% as real LIVE_TRADE fills climb from 60 -> 180+
 */
export function computeSpecialistBBlendWeight(liveTradeCount: number): number {
  if (liveTradeCount < 60) return 0;
  const frac = clamp((liveTradeCount - 60) / 120, 0, 1);
  return round4(frac * 0.25);
}

export function extractSpecialistBSlice(x35: readonly number[]): number[] {
  const out = new Array<number>(SPECIALIST_B_INDICES.length);
  for (let i = 0; i < SPECIALIST_B_INDICES.length; i += 1) {
    const val = x35[SPECIALIST_B_INDICES[i]];
    out[i] = Number.isFinite(val) ? val : 0;
  }
  return out;
}

/**
 * Trains Specialist B (Regularized Logistic Regression on the 9 live microstructure features)
 * EXCLUSIVELY on resolved live trades + decisive shadow vetoes (zero spot-only dilution).
 */
export function trainSpecialistBMicrostructure(
  liveAndShadowSamples: ReadonlyArray<{
    x35: readonly number[];
    y: 0 | 1;
    weight?: number;
    kind: 'LIVE_TRADE' | 'SHADOW_VETO';
  }>,
  version = 1
): SpecialistBModelState {
  const liveCount = liveAndShadowSamples.filter((s) => s.kind === 'LIVE_TRADE').length;
  const shadowCount = liveAndShadowSamples.filter((s) => s.kind === 'SHADOW_VETO').length;
  const total = liveAndShadowSamples.length;
  const dim = SPECIALIST_B_INDICES.length;
  const weights = new Array<number>(dim).fill(0);
  let bias = 0;

  if (total >= 8) {
    const lr = 0.08;
    const l2 = 0.25;
    const epochs = 80;

    for (let ep = 0; ep < epochs; ep += 1) {
      const gradW = new Float64Array(dim);
      let gradB = 0;
      let totalW = 0;

      for (let i = 0; i < total; i += 1) {
        const s = liveAndShadowSamples[i];
        const x = extractSpecialistBSlice(s.x35);
        const w = s.weight ?? (s.kind === 'LIVE_TRADE' ? 1.5 : 1.0);
        let z = bias;
        for (let j = 0; j < dim; j += 1) z += weights[j] * x[j];
        const err = (sigmoid(z) - s.y) * w;
        gradB += err;
        for (let j = 0; j < dim; j += 1) gradW[j] += err * x[j];
        totalW += w;
      }

      const inv = 1 / Math.max(1e-6, totalW);
      bias -= lr * gradB * inv;
      for (let j = 0; j < dim; j += 1) {
        weights[j] -= lr * (gradW[j] * inv + l2 * weights[j]);
      }
    }
  }

  let correct = 0;
  let brierSum = 0;
  for (const s of liveAndShadowSamples) {
    const x = extractSpecialistBSlice(s.x35);
    let z = bias;
    for (let j = 0; j < dim; j += 1) z += weights[j] * x[j];
    const p = sigmoid(z);
    if ((p >= 0.5 ? 1 : 0) === s.y) correct += 1;
    brierSum += (p - s.y) ** 2;
  }

  return {
    version,
    featureIndices35: [...SPECIALIST_B_INDICES],
    weights: weights.map((w) => round4(w)),
    bias: round4(bias),
    liveSamplesCount: liveCount,
    shadowVetoSamplesCount: shadowCount,
    totalMicrostructureSamples: total,
    activeBlendWeight: computeSpecialistBBlendWeight(liveCount),
    inSampleAccuracyPct: total > 0 ? round2((correct / total) * 100) : 0,
    brierScore: total > 0 ? round4(brierSum / total) : 0.25,
    lastTrainedAt: total > 0 ? new Date().toISOString() : null,
  };
}

export function predictSpecialistB(
  model: SpecialistBModelState,
  x35: readonly number[]
): number {
  const x = extractSpecialistBSlice(x35);
  let z = model.bias;
  for (let j = 0; j < model.weights.length; j += 1) {
    z += model.weights[j] * x[j];
  }
  return clamp(sigmoid(z), 0.01, 0.99);
}

/**
 * Trains the legacy NiftyPulse Champion ML v9 25-feature Logistic Regression baseline
 * with equal weights so every walk-forward benchmark compares GBDT head-to-head against v9.
 */
export function trainLinearBaselineV9(
  samples: ReadonlyArray<{ x35: readonly number[]; y: 0 | 1 }>,
  version = 9
): LinearBaselineModelV9 {
  const dim = 25;
  const weights = new Array<number>(dim).fill(0);
  let bias = 0;
  const n = samples.length;

  if (n > 0) {
    const lr = 0.09;
    const l2 = 0.04;
    const epochs = 65;

    for (let ep = 0; ep < epochs; ep += 1) {
      const gradW = new Float64Array(dim);
      let gradB = 0;
      for (let i = 0; i < n; i += 1) {
        const x = samples[i].x35;
        let z = bias;
        for (let j = 0; j < dim; j += 1) z += weights[j] * (x[j] ?? 0);
        const err = sigmoid(z) - samples[i].y;
        gradB += err;
        for (let j = 0; j < dim; j += 1) gradW[j] += err * (x[j] ?? 0);
      }
      const inv = 1 / n;
      bias -= lr * gradB * inv;
      for (let j = 0; j < dim; j += 1) {
        weights[j] -= lr * (gradW[j] * inv + l2 * weights[j]);
      }
    }
  }

  let correct = 0;
  let brier = 0;
  for (const s of samples) {
    let z = bias;
    for (let j = 0; j < dim; j += 1) z += weights[j] * (s.x35[j] ?? 0);
    const p = sigmoid(z);
    if ((p >= 0.5 ? 1 : 0) === s.y) correct += 1;
    brier += (p - s.y) ** 2;
  }

  return {
    version,
    weights: weights.map((w) => round4(w)),
    bias: round4(bias),
    trainedSamples: n,
    inSampleAccuracyPct: n > 0 ? round2((correct / n) * 100) : 0,
    brierScore: n > 0 ? round4(brier / n) : 0.25,
  };
}

export function predictLinearBaselineV9(
  model: LinearBaselineModelV9,
  x35: readonly number[]
): number {
  let z = model.bias;
  for (let j = 0; j < model.weights.length; j += 1) {
    z += model.weights[j] * (x35[j] ?? 0);
  }
  return clamp(sigmoid(z), 0.01, 0.99);
}

/**
 * Fits Platt Calibration sigmoid(a * rawLogit + b) on a held-out calibration slice
 * so a 70% predicted probability genuinely wins ~70% of the time.
 */
export function fitPlattCalibration(
  rawLogits: readonly number[],
  labels: ReadonlyArray<0 | 1>
): PlattCalibrationParams {
  const n = Math.min(rawLogits.length, labels.length);
  if (n < 20) {
    return {
      a: 1,
      b: 0,
      calibrationSamples: n,
      rawBrierBefore: 0.25,
      calibratedBrierAfter: 0.25,
    };
  }

  let rawBrier = 0;
  for (let i = 0; i < n; i += 1) {
    rawBrier += (sigmoid(rawLogits[i]) - labels[i]) ** 2;
  }

  let a = 1.0;
  let b = 0.0;
  const lr = 0.05;
  const l2 = 0.02;

  for (let ep = 0; ep < 100; ep += 1) {
    let gA = 0;
    let gB = 0;
    for (let i = 0; i < n; i += 1) {
      const p = sigmoid(a * rawLogits[i] + b);
      const err = p - labels[i];
      gA += err * rawLogits[i];
      gB += err;
    }
    a -= lr * (gA / n + l2 * (a - 1));
    b -= lr * (gB / n + l2 * b);
    a = clamp(a, 0.35, 2.5);
    b = clamp(b, -1.5, 1.5);
  }

  let calBrier = 0;
  for (let i = 0; i < n; i += 1) {
    calBrier += (sigmoid(a * rawLogits[i] + b) - labels[i]) ** 2;
  }

  return {
    a: round4(a),
    b: round4(b),
    calibrationSamples: n,
    rawBrierBefore: round4(rawBrier / n),
    calibratedBrierAfter: round4(calBrier / n),
  };
}

/**
 * Creates a clean neutral frozen base model (0.50 prior, zero synthetic training data)
 * for cold boots before real PostgreSQL live stream samples accumulate.
 */
export function createFrozenNeutralBaseModel(version = 10): TwoSpecialistBrainModelV2 {
  const nowIso = new Date().toISOString();
  const specialistA: GbdtModelSnapshot = {
    version,
    trainedAt: nowIso,
    numTrees: 0,
    maxDepth: 3,
    learningRate: 0.08,
    l2Lambda: 2.0,
    minChildWeight: 25,
    baseLogOdds: 0,
    trainedSamples: 0,
    effectiveRecencyWeightSum: 0,
    featureIndices35: [...SPECIALIST_A_INDICES],
    trees: [],
    featureImportance: [],
    serializedBytes: 512,
  };
  const specialistB = trainSpecialistBMicrostructure([], version);
  return {
    modelId: `astraq-gbdt-v${version}`,
    version,
    schemaVersion: 2,
    specialistA,
    specialistB,
    platt: {
      a: 1,
      b: 0,
      calibrationSamples: 0,
      rawBrierBefore: 0.25,
      calibratedBrierAfter: 0.25,
    },
    linearBaselineV9: {
      version: 9,
      weights: new Array<number>(25).fill(0),
      bias: 0,
      trainedSamples: 0,
      inSampleAccuracyPct: 0,
      brierScore: 0.25,
    },
    guardrail: {
      lastRunIstDate: null,
      smartSkipped: false,
      skipReason: 'Base model frozen awaiting real PostgreSQL stream samples (zero synthetic corpus)',
      promoted: false,
      rolledBack: false,
      rollbackReason: null,
      championVersion: version,
      challengerVersion: null,
      oosProfitFactor: 0,
      oosRocAuc: 0,
      oosBrierScore: 0.25,
      oosApprovals: 0,
    },
    updatedAt: nowIso,
  };
}

/**
 * Trains the full Two-Specialist Hybrid Brain V2 (Specialist A GBDT + Specialist B
 * Microstructure + Platt Calibration + Champion ML v9 linear comparison baseline).
 */
export function trainTwoSpecialistBrainV2(args: {
  corpus: readonly HistoricalLabeledSetupV2[];
  liveMicrostructureSamples?: ReadonlyArray<{
    x35: readonly number[];
    y: 0 | 1;
    weight?: number;
    kind: 'LIVE_TRADE' | 'SHADOW_VETO';
  }>;
  version?: number;
  guardrail?: Partial<AutoEodGuardrailState>;
  gbdtParams?: GbdtHyperParams;
}): TwoSpecialistBrainModelV2 {
  const version = args.version ?? 10;
  const sorted = [...args.corpus].sort((a, b) => a.timestampMs - b.timestampMs);
  if (sorted.length < 30) {
    const base = createFrozenNeutralBaseModel(version);
    base.specialistB = trainSpecialistBMicrostructure(args.liveMicrostructureSamples ?? [], version);
    if (args.guardrail) {
      base.guardrail = { ...base.guardrail, ...args.guardrail };
    }
    return base;
  }

  // Use chronological 85% train + 15% Platt calibration split
  const splitIdx = Math.max(20, Math.floor(sorted.length * 0.85));
  const trainSet = sorted.slice(0, splitIdx);
  const calSet = sorted.slice(splitIdx);

  const adaptiveMinChildWeight =
    args.gbdtParams?.minChildWeight ??
    Math.min(25, Math.max(3, Math.round(trainSet.length * 0.04)));

  const specialistA = trainShallowGbdt(
    trainSet.map((s) => ({ x35: s.featureVector35, y: s.label, weight: s.recencyWeight })),
    {
      numTrees: args.gbdtParams?.numTrees ?? 40,
      maxDepth: args.gbdtParams?.maxDepth ?? 3,
      learningRate: args.gbdtParams?.learningRate ?? 0.08,
      l2Lambda: args.gbdtParams?.l2Lambda ?? 2.0,
      minChildWeight: adaptiveMinChildWeight,
      quantileBins: args.gbdtParams?.quantileBins ?? 12,
    },
    version
  );

  const specialistB = trainSpecialistBMicrostructure(
    args.liveMicrostructureSamples ?? [],
    version
  );

  const calLogits = calSet.map((s) => predictGbdt(specialistA, s.featureVector35).logOdds);
  const calLabels = calSet.map((s) => s.label);
  const platt = fitPlattCalibration(calLogits, calLabels);

  const linearBaselineV9 = trainLinearBaselineV9(
    trainSet.map((s) => ({ x35: s.featureVector35, y: s.label })),
    9
  );

  const defaultGuardrail: AutoEodGuardrailState = {
    lastRunIstDate: null,
    smartSkipped: false,
    skipReason: null,
    promoted: true,
    rolledBack: false,
    rollbackReason: null,
    championVersion: version,
    challengerVersion: null,
    oosProfitFactor: 0,
    oosRocAuc: 0,
    oosBrierScore: platt.calibratedBrierAfter,
    oosApprovals: 0,
    ...(args.guardrail ?? {}),
  };

  return {
    modelId: `astraq-gbdt-v${version}`,
    version,
    schemaVersion: 2,
    specialistA,
    specialistB,
    platt,
    linearBaselineV9,
    guardrail: defaultGuardrail,
    updatedAt: new Date().toISOString(),
  };
}

/**
 * Predicts calibrated win probability using Specialist A (GBDT) + Specialist B (Live Microstructure)
 * + Conservative Meta-Blender (0% below 60 live fills -> max 25% at 180+) + Platt Calibration.
 */
export function predictTwoSpecialistBrainV2(
  model: TwoSpecialistBrainModelV2,
  x35: readonly number[],
  hasLiveMicrostructure = true
): TwoSpecialistPrediction {
  const resA = predictGbdt(model.specialistA, x35);
  const cappedWeightB = computeSpecialistBBlendWeight(model.specialistB.liveSamplesCount);
  const weightB = hasLiveMicrostructure
    ? Math.min(model.specialistB.activeBlendWeight, cappedWeightB)
    : 0;
  const probB = hasLiveMicrostructure && weightB > 0 ? predictSpecialistB(model.specialistB, x35) : null;

  const blendedLogit =
    probB !== null
      ? (1 - weightB) * resA.logOdds + weightB * logit(probB)
      : resA.logOdds;
  const rawBlendedProb = sigmoid(blendedLogit);
  const calibratedProb = clamp(
    sigmoid(model.platt.a * blendedLogit + model.platt.b),
    0.02,
    0.98
  );

  const linearV9Prob = predictLinearBaselineV9(model.linearBaselineV9, x35);

  const topContributors = model.specialistA.featureImportance.slice(0, 5).map((imp) => ({
    feature: imp.featureName || BRAIN_FEATURE_NAMES_35[imp.featureIndex35] || `f${imp.featureIndex35}`,
    value: round2(x35[imp.featureIndex35] ?? 0),
    importancePct: imp.gainSharePct,
  }));

  return {
    specialistAProb: round4(resA.probability),
    specialistBProb: probB !== null ? round4(probB) : null,
    blendWeightB: weightB,
    rawBlendedProb: round4(rawBlendedProb),
    calibratedProbPct: round2(calibratedProb * 100),
    linearV9ProbPct: round2(linearV9Prob * 100),
    topContributors,
    decisionMode: 'TWO_SPECIALIST_GBDT',
  };
}

export interface GeminiDecisionCheckResult {
  ok: boolean;
  model: string;
  approveProbPct: number | null;
  approveConfidence: number | null;
  riskTag: string | null;
  qualityScore: number | null;
  qualityLabel: string | null;
  qualityConfidence: number | null;
  skippedReason: string | null;
  latencyMs: number;
  error?: string;
}

export interface GeminiDecisionShadowStatus {
  model: string;
  mode: 'SHADOW_LOG_ONLY';
  affectsLiveExecution: false;
  istDate: string;
  callsToday: number;
  dailyCap: number;
  remainingToday: number;
  symbolCooldownMinutes: number;
  timeoutMs: number;
  circuitBreakerActive: boolean;
  circuitBreakerUntilIso: string | null;
  circuitBreakerReason: string | null;
  lastCallAtIso: string | null;
  lastOutcome: 'NONE' | 'OK' | 'SKIPPED' | 'ERROR';
  lastError: string | null;
  totalOk: number;
  totalSkipped: number;
  totalErrors: number;
}

interface DecisionsClientLike {
  decisions: {
    create: (params: Record<string, unknown>) => Promise<{
      answers?: Record<string, Record<string, unknown>>;
      prompt_feedback?: unknown;
    }>;
  };
}

export interface GeminiDecisionCheckOptions {
  symbol?: string;
  istDate?: string;
  timeoutMs?: number;
  bypassCooldown?: boolean;
  client?: DecisionsClientLike;
  apiKeyOverride?: string | null;
}

const SETUP_QUALITY_RUBRIC = [
  'Poor: major trap, chase, or conflicting regime/liquidity signals.',
  'Weak: fragile setup with notable chop, spread, or late-wave risk.',
  'Mixed: partial alignment with elevated reversal or theta-stall risk.',
  'Good: aligned structure, acceptable spread, and clean runway.',
  'Excellent: textbook multi-timeframe breakout with clean OI runway and disciplined risk.',
];

function currentIstDateStr(): string {
  try {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Kolkata',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(new Date());
  } catch {
    return new Date().toISOString().slice(0, 10);
  }
}

let gd2IstDate = currentIstDateStr();
let gd2CallsToday = 0;
let gd2CircuitOpenUntilMs = 0;
let gd2CircuitReason: string | null = null;
let gd2LastCallAtIso: string | null = null;
let gd2LastOutcome: 'NONE' | 'OK' | 'SKIPPED' | 'ERROR' = 'NONE';
let gd2LastError: string | null = null;
let gd2TotalOk = 0;
let gd2TotalSkipped = 0;
let gd2TotalErrors = 0;
const gd2LastSymbolCallMs = new Map<string, number>();

function ensureGd2Day(istDate: string): void {
  if (gd2IstDate !== istDate) {
    gd2IstDate = istDate;
    gd2CallsToday = 0;
    gd2LastSymbolCallMs.clear();
    if (gd2CircuitOpenUntilMs <= Date.now()) {
      gd2CircuitOpenUntilMs = 0;
      gd2CircuitReason = null;
    }
  }
}

export function getGeminiDecisionShadowStatus(): GeminiDecisionShadowStatus {
  const now = Date.now();
  const today = currentIstDateStr();
  ensureGd2Day(today);
  const circuitActive = gd2CircuitOpenUntilMs > now;
  return {
    model: HYBRID_DECISION_MODEL,
    mode: 'SHADOW_LOG_ONLY',
    affectsLiveExecution: false,
    istDate: gd2IstDate,
    callsToday: gd2CallsToday,
    dailyCap: GEMINI_DECISION_MAX_CALLS_PER_DAY,
    remainingToday: Math.max(0, GEMINI_DECISION_MAX_CALLS_PER_DAY - gd2CallsToday),
    symbolCooldownMinutes: Math.round(GEMINI_DECISION_SYMBOL_COOLDOWN_MS / 60_000),
    timeoutMs: GEMINI_DECISION_TIMEOUT_MS,
    circuitBreakerActive: circuitActive,
    circuitBreakerUntilIso: circuitActive ? new Date(gd2CircuitOpenUntilMs).toISOString() : null,
    circuitBreakerReason: circuitActive ? gd2CircuitReason : null,
    lastCallAtIso: gd2LastCallAtIso,
    lastOutcome: gd2LastOutcome,
    lastError: gd2LastError,
    totalOk: gd2TotalOk,
    totalSkipped: gd2TotalSkipped,
    totalErrors: gd2TotalErrors,
  };
}

export function resetGeminiDecisionShadowStateForTests(): void {
  gd2IstDate = currentIstDateStr();
  gd2CallsToday = 0;
  gd2CircuitOpenUntilMs = 0;
  gd2CircuitReason = null;
  gd2LastCallAtIso = null;
  gd2LastOutcome = 'NONE';
  gd2LastError = null;
  gd2TotalOk = 0;
  gd2TotalSkipped = 0;
  gd2TotalErrors = 0;
  gd2LastSymbolCallMs.clear();
}

function skippedResult(reason: string, error?: string, latencyMs = 0): GeminiDecisionCheckResult {
  gd2TotalSkipped += 1;
  gd2LastOutcome = 'SKIPPED';
  if (error) gd2LastError = error;
  return {
    ok: false,
    model: HYBRID_DECISION_MODEL,
    approveProbPct: null,
    approveConfidence: null,
    riskTag: null,
    qualityScore: null,
    qualityLabel: null,
    qualityConfidence: null,
    skippedReason: reason,
    latencyMs,
    ...(error ? { error } : {}),
  };
}

function errorResult(error: string, skippedReason: string | null, latencyMs: number): GeminiDecisionCheckResult {
  gd2TotalErrors += 1;
  gd2LastOutcome = 'ERROR';
  gd2LastError = error;
  return {
    ok: false,
    model: HYBRID_DECISION_MODEL,
    approveProbPct: null,
    approveConfidence: null,
    riskTag: null,
    qualityScore: null,
    qualityLabel: null,
    qualityConfidence: null,
    skippedReason,
    latencyMs,
    error,
  };
}

function classifyDecisionApiFailure(errMsg: string): { reason: string; backoffMs: number } {
  const upper = errMsg.toUpperCase();
  if (
    upper.includes('429') ||
    upper.includes('RESOURCE_EXHAUSTED') ||
    upper.includes('RATE LIMIT') ||
    upper.includes('QUOTA')
  ) {
    return { reason: 'CIRCUIT_BREAKER_QUOTA', backoffMs: GEMINI_DECISION_QUOTA_BACKOFF_MS };
  }
  if (
    upper.includes('401') ||
    upper.includes('403') ||
    upper.includes('PERMISSION_DENIED') ||
    upper.includes('API_KEY_INVALID') ||
    upper.includes('UNAUTHENTICATED')
  ) {
    return { reason: 'CIRCUIT_BREAKER_AUTH', backoffMs: GEMINI_DECISION_QUOTA_BACKOFF_MS };
  }
  if (upper.includes('TIMEOUT')) {
    return { reason: 'CIRCUIT_BREAKER_TIMEOUT', backoffMs: GEMINI_DECISION_ERROR_BACKOFF_MS };
  }
  return { reason: 'CIRCUIT_BREAKER_ERROR', backoffMs: GEMINI_DECISION_ERROR_BACKOFF_MS };
}

/**
 * Server-Side Gemini Decisions API check (`gemini-decision-2` on `v1beta`)
 * strictly scoped for calibrated zero-output-token shadow auditing:
 *  - Hard daily cap (25/day IST) so free-tier quota is never exhausted or billed unexpectedly.
 *  - Per-symbol cooldown (10 min) and 4s timeout so scanning never slows down.
 *  - Quota/auth/network circuit breaker with zero simulated/heuristic fallback values.
 */
export async function runServerGeminiDecisionCheck(
  summaryPayload: Record<string, unknown>,
  opts?: GeminiDecisionCheckOptions
): Promise<GeminiDecisionCheckResult> {
  const startedAt = Date.now();
  const istDate = opts?.istDate || currentIstDateStr();
  ensureGd2Day(istDate);

  const apiKey =
    opts && 'apiKeyOverride' in opts
      ? (opts.apiKeyOverride ?? '').trim()
      : (process.env.GEMINI_API_KEY ?? '').trim();

  if (!opts?.client && (!apiKey || apiKey === 'MY_GEMINI_API_KEY')) {
    return skippedResult('NO_API_KEY', 'GEMINI_API_KEY not configured');
  }

  if (gd2CircuitOpenUntilMs > startedAt) {
    return skippedResult(
      gd2CircuitReason || 'CIRCUIT_BREAKER_OPEN',
      `Paused until ${new Date(gd2CircuitOpenUntilMs).toISOString()}`
    );
  }

  if (gd2CallsToday >= GEMINI_DECISION_MAX_CALLS_PER_DAY) {
    return skippedResult(
      'DAILY_CAP_REACHED',
      `Daily shadow cap reached (${gd2CallsToday}/${GEMINI_DECISION_MAX_CALLS_PER_DAY})`
    );
  }

  const symKey = opts?.symbol?.trim().toUpperCase() || '';
  if (symKey && !opts?.bypassCooldown) {
    const lastSymMs = gd2LastSymbolCallMs.get(symKey) ?? 0;
    if (startedAt - lastSymMs < GEMINI_DECISION_SYMBOL_COOLDOWN_MS) {
      return skippedResult('SYMBOL_COOLDOWN');
    }
  }

  gd2CallsToday += 1;
  gd2LastCallAtIso = new Date(startedAt).toISOString();
  if (symKey) gd2LastSymbolCallMs.set(symKey, startedAt);

  const timeoutMs = Math.max(250, Math.min(10_000, opts?.timeoutMs ?? GEMINI_DECISION_TIMEOUT_MS));
  let timer: ReturnType<typeof setTimeout> | null = null;

  try {
    const decisionsAi: DecisionsClientLike =
      opts?.client ??
      (new GoogleGenAI({
        apiKey,
        apiVersion: 'v1beta',
        httpOptions: {
          headers: { 'User-Agent': 'aistudio-build' },
        },
      }) as unknown as DecisionsClientLike);

    const requestPromise = decisionsAi.decisions.create({
      model: HYBRID_DECISION_MODEL,
      input: [
        {
          type: 'text',
          text: `NSE options shadow audit payload:\n${JSON.stringify(summaryPayload)}`,
        },
      ],
      questions: {
        approve_setup: {
          type: 'noul',
          instructions:
            'Given this NSE options setup metrics, intraday VIX change, wave leg, time of day IST, spread, and GBDT probability, should an automated disciplined trader approve this entry?',
          criteria: {
            true_description:
              'High-conviction aligned breakout with favorable regime, acceptable spread, and early wave structure.',
            false_description:
              'Midday chop, mid-morning reversal trap, late exhaustion wave, IV crush, revenge re-entry after SL, or excessive spread/risk.',
          },
        },
        risk_category: {
          type: 'choice',
          instructions: 'Classify the dominant risk category for this options setup.',
          criteria: {
            clean_setup: 'Aligned multi-timeframe structure with clean runway.',
            exhaustion_chase: 'Late wave chase or overextended price from VWAP/EMA9.',
            reversal_trap: 'Counter-trend bounce or mid-morning reversal risk after consecutive moves.',
            iv_crush: 'Intraday volatility drop risking option premium compression.',
            lunch_chop_trap: 'Midday chop or weak ADX/RVOL.',
            oi_wall_collision: 'Blocked by nearby opposing OI wall.',
            theta_stall_risk: 'High theta decay or wide spread eating net expectancy.',
            other: 'Any risk outside the listed categories.',
          },
        },
        setup_quality: {
          type: 'score',
          instructions: 'Rate overall disciplined entry quality of this NSE options setup on the ordered rubric.',
          criteria: SETUP_QUALITY_RUBRIC,
        },
      },
    });

    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`TIMEOUT after ${timeoutMs}ms`)), timeoutMs);
    });

    const result = await Promise.race([requestPromise, timeoutPromise]);
    const latencyMs = Date.now() - startedAt;

    if (!result || !result.answers) {
      const fb = result?.prompt_feedback ? JSON.stringify(result.prompt_feedback) : 'empty answers';
      return errorResult(`Decisions API returned no answers (${fb})`, 'NO_ANSWERS', latencyMs);
    }

    const approveAns = result.answers.approve_setup;
    const riskAns = result.answers.risk_category;
    const qualityAns = result.answers.setup_quality;

    const approveProbPct =
      approveAns?.type === 'noul' && typeof approveAns.noul === 'number'
        ? round2(approveAns.noul * 100)
        : null;
    const approveConfidence =
      approveAns?.type === 'noul' && typeof approveAns.confidence === 'number'
        ? round4(approveAns.confidence)
        : null;
    const riskTag =
      riskAns?.type === 'choice' && typeof riskAns.choice === 'string'
        ? riskAns.choice.toUpperCase()
        : null;
    const qualityScore =
      qualityAns?.type === 'score' && typeof qualityAns.score === 'number'
        ? round2(qualityAns.score)
        : null;
    const qualityConfidence =
      qualityAns?.type === 'score' && typeof qualityAns.confidence === 'number'
        ? round4(qualityAns.confidence)
        : null;
    const legendMap =
      qualityAns?.type === 'score' && qualityAns.legend && typeof qualityAns.legend === 'object'
        ? (qualityAns.legend as Record<string, string>)
        : null;
    const roundedIdx = qualityScore !== null ? String(Math.round(clamp(qualityScore, 0, 4))) : null;
    const qualityLabel = roundedIdx && legendMap?.[roundedIdx] ? legendMap[roundedIdx].split(':')[0] : null;

    gd2TotalOk += 1;
    gd2LastOutcome = 'OK';
    gd2LastError = null;
    return {
      ok: true,
      model: HYBRID_DECISION_MODEL,
      approveProbPct,
      approveConfidence,
      riskTag,
      qualityScore,
      qualityLabel,
      qualityConfidence,
      skippedReason: null,
      latencyMs,
    };
  } catch (err) {
    const latencyMs = Date.now() - startedAt;
    const errMsg = err instanceof Error ? err.message : String(err);
    const { reason, backoffMs } = classifyDecisionApiFailure(errMsg);
    gd2CircuitOpenUntilMs = Date.now() + backoffMs;
    gd2CircuitReason = reason;
    return errorResult(errMsg, reason, latencyMs);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Optional Server-Side Gemini 4 Hydrogen EOD Reflection summarizing walk-forward
 * and execution audit findings (strictly server-side).
 */
export async function runServerGeminiEodReflection(eodContext: Record<string, unknown>): Promise<{
  ok: boolean;
  reflection: string | null;
  error?: string;
}> {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey || apiKey === 'MY_GEMINI_API_KEY') {
    return { ok: false, reflection: null, error: 'GEMINI_API_KEY not configured' };
  }
  try {
    const ai = new GoogleGenAI({
      apiKey,
      httpOptions: {
        headers: { 'User-Agent': 'aistudio-build' },
      },
    });
    const response = await ai.models.generateContent({
      model: HYBRID_REFLECTION_MODEL,
      contents: `Summarize today's PulseOptimus_Gemini_v3 EOD ML & Execution Audit metrics in 3 concise bullet points focusing on net-after-charges expectancy, slippage hygiene, and regime discipline:\n${JSON.stringify(eodContext)}`,
    });
    return {
      ok: true,
      reflection: response.text ?? null,
    };
  } catch (err) {
    return {
      ok: false,
      reflection: null,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
