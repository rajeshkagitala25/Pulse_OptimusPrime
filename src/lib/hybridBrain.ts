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
 *  - Optional Server-Side Gemini Hooks: gemini-decision-1 (Decisions API v1beta) &
 *    gemini-4-hydrogen (EOD reflection) — strictly server-side using process.env.GEMINI_API_KEY.
 */

import { GoogleGenAI } from '@google/genai';
import {
  BRAIN_FEATURE_NAMES_35,
  SPECIALIST_B_INDICES,
  type AutoEodGuardrailState,
  type HistoricalLabeledSetupV2,
  type LinearBaselineModelV9,
  type PlattCalibrationParams,
  type SpecialistBModelState,
  type TwoSpecialistBrainModelV2,
  type TwoSpecialistPrediction,
} from './hybridBrainTypes.ts';
import { logit, predictGbdt, sigmoid, trainShallowGbdt, type GbdtHyperParams } from './gbdtModel.ts';

export const HYBRID_DECISION_MODEL = 'gemini-decision-1';
export const HYBRID_REFLECTION_MODEL = 'gemini-4-hydrogen';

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
 * Smooth Specialist B blend weight ramp:
 *  - 0% when live+shadow < 20
 *  - linear ramp up to 45% as live+shadow reaches 120+
 */
export function computeSpecialistBBlendWeight(livePlusShadowCount: number): number {
  if (livePlusShadowCount < 20) return 0;
  const frac = clamp((livePlusShadowCount - 20) / 100, 0, 1);
  return round4(frac * 0.45);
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
    activeBlendWeight: computeSpecialistBBlendWeight(total),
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

  // Use chronological 85% train + 15% Platt calibration split
  const splitIdx = Math.max(50, Math.floor(sorted.length * 0.85));
  const trainSet = sorted.slice(0, splitIdx);
  const calSet = sorted.slice(splitIdx);

  const specialistA = trainShallowGbdt(
    trainSet.map((s) => ({ x35: s.featureVector35, y: s.label, weight: s.recencyWeight })),
    {
      numTrees: args.gbdtParams?.numTrees ?? 40,
      maxDepth: args.gbdtParams?.maxDepth ?? 3,
      learningRate: args.gbdtParams?.learningRate ?? 0.08,
      l2Lambda: args.gbdtParams?.l2Lambda ?? 2.0,
      minChildWeight: args.gbdtParams?.minChildWeight ?? 25,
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
 * + Dynamic Meta-Blender (0% -> 45%) + Platt Calibration.
 */
export function predictTwoSpecialistBrainV2(
  model: TwoSpecialistBrainModelV2,
  x35: readonly number[],
  hasLiveMicrostructure = true
): TwoSpecialistPrediction {
  const resA = predictGbdt(model.specialistA, x35);
  const weightB = hasLiveMicrostructure ? model.specialistB.activeBlendWeight : 0;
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

/**
 * Optional Server-Side Gemini Decisions API check (`gemini-decision-1` on `v1beta`)
 * for calibrated qualitative confirmation & risk classification.
 * Strictly server-side using process.env.GEMINI_API_KEY.
 */
export async function runServerGeminiDecisionCheck(summaryPayload: Record<string, unknown>): Promise<{
  ok: boolean;
  approveProbPct: number | null;
  riskTag: string | null;
  error?: string;
}> {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey || apiKey === 'MY_GEMINI_API_KEY') {
    return { ok: false, approveProbPct: null, riskTag: null, error: 'GEMINI_API_KEY not configured' };
  }
  try {
    const decisionsAi = new GoogleGenAI({
      apiKey,
      apiVersion: 'v1beta',
      httpOptions: {
        headers: { 'User-Agent': 'aistudio-build' },
      },
    });
    const result = await decisionsAi.decisions.create({
      model: HYBRID_DECISION_MODEL,
      input: JSON.stringify(summaryPayload),
      questions: {
        approve_setup: {
          type: 'noul',
          instructions:
            'Given this NSE NIFTY options setup metrics, market regime, 15m trend, and AstraQ GBDT probability, should the AstraQ Engine approve taking this trade?',
          criteria: {
            true_description: 'High-conviction aligned breakout with favorable regime and acceptable risk.',
            false_description: 'Lunch chop, counter-15m trap, late exhaustion wave, or excessive spread/risk.',
          },
        },
        risk_category: {
          type: 'choice',
          instructions: 'Classify the dominant risk category for this setup.',
          criteria: {
            clean_setup: 'Aligned multi-timeframe structure with clean runway.',
            exhaustion_chase: 'Late wave chase or overextended price.',
            lunch_chop_trap: 'Midday chop or weak ADX/RVOL.',
            oi_wall_collision: 'Blocked by nearby opposing OI wall.',
            theta_stall_risk: 'High theta decay or IV crush risk.',
          },
        },
      },
    });

    const approveAns = result.answers?.approve_setup;
    const riskAns = result.answers?.risk_category;
    return {
      ok: true,
      approveProbPct:
        approveAns?.type === 'noul' ? round2(approveAns.noul * 100) : null,
      riskTag: riskAns?.type === 'choice' ? riskAns.choice.toUpperCase() : null,
    };
  } catch (err) {
    return {
      ok: false,
      approveProbPct: null,
      riskTag: null,
      error: err instanceof Error ? err.message : String(err),
    };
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
