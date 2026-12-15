import { round2 } from './quant.ts';
import { getIstDateString } from './sessionClock.ts';
import { computeReliabilityKpisFromTrades } from '../runtime/stateRepository.ts';
import type {
  BlockedNearMiss,
  CalibratedEngineParams,
  EodCalibrationSnapshot,
  InstitutionalFlowContext,
  TrackedBotTrade,
} from './v2Types.ts';

function clamp(v: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, v));
}

export const DEFAULT_CALIBRATED_PARAMS: CalibratedEngineParams = {
  minDecisionScore: 68,
  climaxAtrMult: 2.2,
  trailBeFraction: 0.78,
};

export interface EodSelfTrainerInput {
  readonly istDate?: string;
  readonly resolvedLiveTrades?: readonly TrackedBotTrade[];
  readonly resolvedTrades?: readonly TrackedBotTrade[];
  readonly blockedNearMisses: readonly BlockedNearMiss[];
  readonly previousCalibration?: Partial<EodCalibrationSnapshot> | null;
  readonly institutionalFlow?: InstitutionalFlowContext | null;
}

/**
 * 15:31 IST End-of-Day Self-Trainer & Bounded Parameter Calibrator (Spec §2.1 & §10.5).
 * Analyzes resolved LIVE_BOT trades, blocked near-misses, and institutional flow to adjust
 * guardrails within strict safety clamps:
 * - minDecisionScore ∈ [65..78]
 * - climaxAtrMult    ∈ [1.9..2.5]
 * - trailBeFraction  ∈ [0.72..0.84]
 */
export class EodSelfTrainer {
  calibrate(input: EodSelfTrainerInput): EodCalibrationSnapshot {
    const istDate = input.istDate ?? getIstDateString();
    const tradesInput = input.resolvedLiveTrades ?? input.resolvedTrades ?? [];
    const liveOnly = tradesInput.filter((t) => t.mode === 'LIVE_BOT');
    const kpis = computeReliabilityKpisFromTrades(liveOnly, istDate);

    const prevScore =
      input.previousCalibration?.recommendedMinDecisionScore ??
      DEFAULT_CALIBRATED_PARAMS.minDecisionScore;
    const prevClimax =
      input.previousCalibration?.recommendedClimaxAtrMult ??
      DEFAULT_CALIBRATED_PARAMS.climaxAtrMult;
    const prevTrailBe =
      input.previousCalibration?.recommendedTrailBeFraction ??
      DEFAULT_CALIBRATED_PARAMS.trailBeFraction;

    let nextScore = prevScore;
    let nextClimax = prevClimax;
    let nextTrailBe = prevTrailBe;
    const notes: string[] = [];

    if (kpis.todayResolvedTotal === 0) {
      notes.push('No resolved LIVE_BOT trades today — retaining previous bounded parameters.');
    } else {
      // Tighten selectivity when daily reliability drops below 50%; relax gently above 72%
      if (kpis.todayReliabilityPct < 50) {
        nextScore += 2;
        nextClimax -= 0.1;
        notes.push(
          `Reliability ${kpis.todayReliabilityPct}% < 50% — tightening minDecisionScore (+2) and climaxAtrMult (-0.1).`
        );
      } else if (kpis.todayReliabilityPct >= 72 && kpis.todayNetPaperPnlInr > 0) {
        nextScore -= 1;
        nextClimax += 0.05;
        notes.push(
          `Strong reliability ${kpis.todayReliabilityPct}% with positive P&L — gently relaxing minDecisionScore (-1).`
        );
      } else {
        notes.push(`Reliability ${kpis.todayReliabilityPct}% within steady-state band.`);
      }

      // Check if trades frequently peaked near target then reversed into SL (adjust late trail trigger)
      const prematureReversals = liveOnly.filter(
        (t) =>
          t.status === 'FAILED_SL' &&
          t.peakPremium >= t.entryPremium + (t.targetPremium - t.entryPremium) * 0.65
      ).length;
      if (prematureReversals >= 2) {
        nextTrailBe -= 0.02;
        notes.push(
          `${prematureReversals} trades reversed after reaching 65%+ of target — moving BE trail earlier (-0.02).`
        );
      } else if (kpis.todayClosedProfitCount > kpis.todaySuccessCount * 0.5 && kpis.todaySuccessCount >= 2) {
        nextTrailBe += 0.02;
        notes.push('High BE-trail exit ratio — widening trailBeFraction (+0.02) to capture full targets.');
      }
    }

    if (input.institutionalFlow) {
      notes.push(`Institutional bias context: ${input.institutionalFlow.directionalBias}.`);
    }

    return {
      istDate,
      generatedAt: new Date().toISOString(),
      tradesAnalyzed: liveOnly.length,
      blockedAnalyzed: input.blockedNearMisses.length,
      dailyReliabilityPct: kpis.todayReliabilityPct,
      netPnlInr: kpis.todayNetPaperPnlInr,
      recommendedMinDecisionScore: Math.round(clamp(nextScore, 65, 78)),
      recommendedClimaxAtrMult: round2(clamp(nextClimax, 1.9, 2.5)),
      recommendedTrailBeFraction: round2(clamp(nextTrailBe, 0.72, 0.84)),
      notes,
    };
  }
}
