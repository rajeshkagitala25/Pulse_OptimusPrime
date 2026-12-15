/**
 * PulseOptimus_Gemini_v3 — Regime-Adaptive Multi-Strategy Playbook,
 * Dynamic Volatility & Drawdown Sizing, Defined-Risk Vertical Debit Spread Builder,
 * and Forensic-Driven SL Auto-Calibration.
 *
 * Blueprint Spec (Upgrade 4):
 *  - 6-Regime Playbook & Tiered Gate Matrix (5/5 vs 4/5 floors):
 *      OPENING_DRIVE       -> Naked ATM/ITM Buying | 5/5: 62% | 4/5: 72% | 1.0x (1.25x if A+ >= 80%)
 *      TRENDING_EXPANSION  -> Naked (Spread if VIX>18) | 5/5: 62% | 4/5: 70% | 1.25x (1.5x if A+ >= 82%)
 *      MEAN_REVERSION      -> Tight-Target Spread/Selective | 5/5: 70% | 4/5: 78% | 0.75x
 *      HIGH_VOL_SHOCK      -> Defined-Risk Debit Spread (+200/+250 OTM) | 5/5: 72% | 4/5: 80% | 0.50x
 *      LUNCH_CHOP          -> Stand Down unless RVOL>1.35x & ADX>24 | 5/5: 78% | 4/5: BLOCKED | 0.50x
 *      EXHAUSTION_REVERSAL -> BLOCKED (Anti-Chase) | 0x
 *  - Dynamic Sizing Formula:
 *      lots = floor((capital * riskPct * regimeMult * drawdownThrottle) / (stopLossPts * lotSize))
 *      Automatically cuts size 50% (drawdownThrottle = 0.5) if rolling 5-day drawdown > -3%.
 *  - Forensic-Driven SL Auto-Calibration:
 *      If rolling 20-trade SL_WICK_OUT rate > 35% in a VIX bucket (<13, 13–17, >17),
 *      automatically widens initial SL by +10% ATR and delays breakeven trigger slightly (+3%).
 */

import { NIFTY_LOT_SIZE } from './quant.ts';
import type {
  ExecutionAuditRecord,
  MarketRegimeTag,
  RegimePerformanceDoc,
  StrategyMode,
  VixBucket,
} from './hybridBrainTypes.ts';

export interface RegimePlaybookRule {
  regime: MarketRegimeTag;
  label: string;
  strategyDescription: string;
  floor5of5Pct: number | null; // null = BLOCKED
  floor4of5Pct: number | null; // null = BLOCKED
  baseSizeMult: number;
  aPlusThresholdPct: number | null;
  aPlusSizeMult: number | null;
}

export const REGIME_PLAYBOOK_TABLE: readonly RegimePlaybookRule[] = [
  {
    regime: 'OPENING_DRIVE',
    label: 'Opening Drive (09:15–10:15)',
    strategyDescription: 'Naked ATM/ITM Buying',
    floor5of5Pct: 62,
    floor4of5Pct: 72,
    baseSizeMult: 1.0,
    aPlusThresholdPct: 80,
    aPlusSizeMult: 1.25,
  },
  {
    regime: 'TRENDING_EXPANSION',
    label: 'Trending Expansion',
    strategyDescription: 'Naked Buying (Debit Spread if VIX > 18)',
    floor5of5Pct: 62,
    floor4of5Pct: 70,
    baseSizeMult: 1.25,
    aPlusThresholdPct: 82,
    aPlusSizeMult: 1.5,
  },
  {
    regime: 'MEAN_REVERSION',
    label: 'Mean Reversion',
    strategyDescription: 'Tight-Target Debit Spread / Selective Buy',
    floor5of5Pct: 70,
    floor4of5Pct: 78,
    baseSizeMult: 0.75,
    aPlusThresholdPct: null,
    aPlusSizeMult: null,
  },
  {
    regime: 'HIGH_VOL_SHOCK',
    label: 'High-Vol Shock (VIX > 19)',
    strategyDescription: 'Defined-Risk Debit Spread (Buy ATM, Sell +200/+250 OTM)',
    floor5of5Pct: 72,
    floor4of5Pct: 80,
    baseSizeMult: 0.5,
    aPlusThresholdPct: null,
    aPlusSizeMult: null,
  },
  {
    regime: 'LUNCH_CHOP',
    label: 'Lunch Chop (11:30–13:00)',
    strategyDescription: 'Stand Down unless RVOL > 1.35x & ADX > 24',
    floor5of5Pct: 78,
    floor4of5Pct: null,
    baseSizeMult: 0.5,
    aPlusThresholdPct: null,
    aPlusSizeMult: null,
  },
  {
    regime: 'EXHAUSTION_REVERSAL',
    label: 'Exhaustion Reversal (Wave ≥ 3)',
    strategyDescription: 'BLOCKED (Anti-Chase)',
    floor5of5Pct: null,
    floor4of5Pct: null,
    baseSizeMult: 0,
    aPlusThresholdPct: null,
    aPlusSizeMult: null,
  },
] as const;

export interface PlaybookDecisionInput {
  regime: MarketRegimeTag;
  gatesPassed: number;
  calibratedProbPct: number;
  indiaVix: number;
  futuresRvol: number;
  adx14: number;
  waveLegNumber: number;
}

export interface PlaybookDecisionOutput {
  approved: boolean;
  strategyMode: StrategyMode;
  requiredFloorPct: number | null;
  effectiveSizeMultiplier: number;
  spreadShortLegOffsetPts: number | null; // +200 or +250 OTM when DEBIT_SPREAD
  reason: string;
}

export function evaluateRegimePlaybook(input: PlaybookDecisionInput): PlaybookDecisionOutput {
  if (input.regime === 'EXHAUSTION_REVERSAL' || input.waveLegNumber >= 3) {
    return {
      approved: false,
      strategyMode: 'BLOCKED',
      requiredFloorPct: null,
      effectiveSizeMultiplier: 0,
      spreadShortLegOffsetPts: null,
      reason: 'Anti-Chase Guard: Exhaustion Reversal (Wave >= 3) is strictly blocked.',
    };
  }

  const rule =
    REGIME_PLAYBOOK_TABLE.find((r) => r.regime === input.regime) ?? REGIME_PLAYBOOK_TABLE[1];

  // Lunch Chop special liquidity/trend exception
  if (input.regime === 'LUNCH_CHOP') {
    if (input.gatesPassed < 5) {
      return {
        approved: false,
        strategyMode: 'BLOCKED',
        requiredFloorPct: null,
        effectiveSizeMultiplier: 0,
        spreadShortLegOffsetPts: null,
        reason: 'Lunch Chop (11:30–13:00) blocks all 4/5 setups — requires 5/5 gates + RVOL > 1.35x & ADX > 24.',
      };
    }
    if (input.futuresRvol <= 1.35 || input.adx14 <= 24) {
      return {
        approved: false,
        strategyMode: 'STAND_DOWN',
        requiredFloorPct: rule.floor5of5Pct,
        effectiveSizeMultiplier: 0,
        spreadShortLegOffsetPts: null,
        reason: `Lunch Chop Stand-Down: RVOL ${input.futuresRvol.toFixed(2)}x / ADX ${input.adx14.toFixed(1)} below breakout threshold (>1.35x & >24).`,
      };
    }
  }

  if (input.gatesPassed < 4) {
    return {
      approved: false,
      strategyMode: 'BLOCKED',
      requiredFloorPct: null,
      effectiveSizeMultiplier: 0,
      spreadShortLegOffsetPts: null,
      reason: `Only ${input.gatesPassed}/5 gates passed — minimum 4/5 required.`,
    };
  }

  const floor = input.gatesPassed >= 5 ? rule.floor5of5Pct : rule.floor4of5Pct;
  if (floor === null) {
    return {
      approved: false,
      strategyMode: 'BLOCKED',
      requiredFloorPct: null,
      effectiveSizeMultiplier: 0,
      spreadShortLegOffsetPts: null,
      reason: `${rule.label} blocks ${input.gatesPassed}/5 gate tier.`,
    };
  }

  const approved = input.calibratedProbPct >= floor;
  let sizeMult = rule.baseSizeMult;
  if (
    approved &&
    rule.aPlusThresholdPct !== null &&
    rule.aPlusSizeMult !== null &&
    input.calibratedProbPct >= rule.aPlusThresholdPct
  ) {
    sizeMult = rule.aPlusSizeMult;
  }

  // Strategy selection: Naked Buying vs Defined-Risk Debit Spread
  let strategyMode: StrategyMode = 'NAKED_BUYING';
  let spreadOffset: number | null = null;

  if (input.regime === 'HIGH_VOL_SHOCK' || input.indiaVix > 19) {
    strategyMode = 'DEBIT_SPREAD';
    spreadOffset = input.indiaVix > 22 ? 250 : 200;
  } else if (input.regime === 'TRENDING_EXPANSION' && input.indiaVix > 18) {
    strategyMode = 'DEBIT_SPREAD';
    spreadOffset = 200;
  } else if (input.regime === 'MEAN_REVERSION') {
    strategyMode = input.indiaVix > 15.5 ? 'DEBIT_SPREAD' : 'SELECTIVE_BUY';
    spreadOffset = strategyMode === 'DEBIT_SPREAD' ? 200 : null;
  }

  return {
    approved,
    strategyMode: approved ? strategyMode : 'STAND_DOWN',
    requiredFloorPct: floor,
    effectiveSizeMultiplier: approved ? sizeMult : 0,
    spreadShortLegOffsetPts: approved ? spreadOffset : null,
    reason: approved
      ? `${rule.label} approved (${input.gatesPassed}/5 gates, ${input.calibratedProbPct.toFixed(1)}% >= ${floor}% floor) -> ${strategyMode} @ ${sizeMult}x.`
      : `Confidence ${input.calibratedProbPct.toFixed(1)}% below ${rule.label} ${input.gatesPassed}/5 floor (${floor}%).`,
  };
}

export interface DynamicPositionSizeInput {
  capitalInr: number;
  riskPctPerTrade: number; // e.g. 1.0 (%)
  regimeMultiplier: number;
  rolling5dDrawdownPct: number; // negative or positive; e.g., -3.4 triggers 0.5x throttle
  stopLossPts: number;
  lotSize?: number;
  maxLotsCap?: number;
}

export interface DynamicPositionSizeOutput {
  lots: number;
  quantity: number;
  drawdownThrottle: number;
  drawdownThrottleActive: boolean;
  effectiveRiskBudgetInr: number;
  riskPerLotInr: number;
}

/**
 * Dynamic Volatility & Drawdown Position Sizer (Blueprint Upgrade 4):
 *   lots = floor((capital * riskPct * regimeMult * drawdownThrottle) / (stopLossPts * lotSize))
 * Cuts size 50% automatically whenever rolling 5-day drawdown exceeds -3%.
 */
export function computeDynamicPositionSize(
  input: DynamicPositionSizeInput
): DynamicPositionSizeOutput {
  const lotSize = Math.max(1, input.lotSize ?? NIFTY_LOT_SIZE);
  const maxLotsCap = Math.max(1, input.maxLotsCap ?? 12);
  const drawdownThrottleActive = input.rolling5dDrawdownPct <= -3.0;
  const drawdownThrottle = drawdownThrottleActive ? 0.5 : 1.0;

  const riskFraction = Math.max(0.001, input.riskPctPerTrade / 100);
  const effectiveRiskBudgetInr =
    input.capitalInr * riskFraction * Math.max(0, input.regimeMultiplier) * drawdownThrottle;
  const riskPerLotInr = Math.max(1, input.stopLossPts * lotSize);

  const rawLots = Math.floor(effectiveRiskBudgetInr / riskPerLotInr);
  const lots = input.regimeMultiplier <= 0 ? 0 : Math.max(1, Math.min(maxLotsCap, rawLots));

  return {
    lots,
    quantity: lots * lotSize,
    drawdownThrottle,
    drawdownThrottleActive,
    effectiveRiskBudgetInr: Number(effectiveRiskBudgetInr.toFixed(2)),
    riskPerLotInr: Number(riskPerLotInr.toFixed(2)),
  };
}

export interface VerticalDebitSpreadPlan {
  longStrike: number;
  shortStrike: number;
  optionType: 'CE' | 'PE';
  longAskEstimate: number;
  shortBidEstimate: number;
  netDebitPts: number;
  maxLossPerLotInr: number;
  maxProfitPerLotInr: number;
  spreadWidthPts: number;
}

/**
 * Builds a Defined-Risk Vertical Debit Spread leg structure (Buy ATM/ITM, Sell +200/+250 OTM).
 */
export function buildVerticalDebitSpreadPlan(args: {
  longStrike: number;
  optionType: 'CE' | 'PE';
  longAskPrice: number;
  shortBidPrice?: number;
  offsetPts?: number;
  lotSize?: number;
}): VerticalDebitSpreadPlan {
  const offset = args.offsetPts ?? 200;
  const lotSize = args.lotSize ?? NIFTY_LOT_SIZE;
  const shortStrike =
    args.optionType === 'CE' ? args.longStrike + offset : args.longStrike - offset;
  const shortBid = args.shortBidPrice ?? Number(Math.max(8, args.longAskPrice * 0.42).toFixed(2));
  const netDebitPts = Number(Math.max(12, args.longAskPrice - shortBid).toFixed(2));
  const maxProfitPts = Math.max(10, offset - netDebitPts);

  return {
    longStrike: args.longStrike,
    shortStrike,
    optionType: args.optionType,
    longAskEstimate: Number(args.longAskPrice.toFixed(2)),
    shortBidEstimate: Number(shortBid.toFixed(2)),
    netDebitPts,
    maxLossPerLotInr: Number((netDebitPts * lotSize).toFixed(2)),
    maxProfitPerLotInr: Number((maxProfitPts * lotSize).toFixed(2)),
    spreadWidthPts: offset,
  };
}

export function classifyVixBucket(vix: number): VixBucket {
  if (vix < 13) return 'LOW_LT_13';
  if (vix <= 17) return 'MID_13_17';
  return 'HIGH_GT_17';
}

export interface ForensicSlCalibrationResult {
  bucket: VixBucket;
  sampleCount: number;
  slWickOutCount: number;
  slWickOutRatePct: number;
  slAtrWideningPct: number; // +10% ATR when wick-out rate > 35%
  breakevenDelayPct: number; // +3% delayed BE trigger when widened
  calibrated: boolean;
}

/**
 * Forensic-Driven SL Auto-Calibration (Blueprint Upgrade 4):
 * Inspects the rolling 20 resolved trades in each VIX bucket (<13, 13–17, >17).
 * If SL_WICK_OUT rate exceeds 35%, widens initial SL by +10% ATR and delays breakeven trigger.
 */
export function computeForensicSlCalibration(
  audits: readonly ExecutionAuditRecord[]
): Record<VixBucket, ForensicSlCalibrationResult> {
  const buckets: VixBucket[] = ['LOW_LT_13', 'MID_13_17', 'HIGH_GT_17'];
  const out = {} as Record<VixBucket, ForensicSlCalibrationResult>;

  for (const bucket of buckets) {
    const resolved = audits
      .filter(
        (a) =>
          classifyVixBucket(a.vixAtEntry) === bucket &&
          (a.status === 'TARGET_HIT' ||
            a.status === 'SL_HIT' ||
            a.status === 'TRAIL_PROFIT' ||
            a.status === 'EOD_FLAT')
      )
      .slice(-20);

    const wickOuts = resolved.filter((a) => a.forensicTag === 'SL_WICK_OUT').length;
    const rate = resolved.length > 0 ? Number(((wickOuts / resolved.length) * 100).toFixed(1)) : 0;
    const shouldWiden = resolved.length >= 5 && rate > 35;

    out[bucket] = {
      bucket,
      sampleCount: resolved.length,
      slWickOutCount: wickOuts,
      slWickOutRatePct: rate,
      slAtrWideningPct: shouldWiden ? 10 : 0,
      breakevenDelayPct: shouldWiden ? 3 : 0,
      calibrated: shouldWiden,
    };
  }

  return out;
}

/**
 * Aggregates RegimePerformanceDoc records for Firestore V2 persistence & Execution Audit dashboard.
 */
export function buildRegimePerformanceDocs(
  audits: readonly ExecutionAuditRecord[]
): RegimePerformanceDoc[] {
  const slCal = computeForensicSlCalibration(audits);
  const now = new Date().toISOString();

  return REGIME_PLAYBOOK_TABLE.map((rule) => {
    const rows = audits.filter(
      (a) =>
        a.marketRegime === rule.regime &&
        (a.status === 'TARGET_HIT' ||
          a.status === 'SL_HIT' ||
          a.status === 'TRAIL_PROFIT' ||
          a.status === 'EOD_FLAT')
    );
    const wins = rows.filter((r) => r.netPnlInr >= 0);
    const losses = rows.filter((r) => r.netPnlInr < 0);
    const grossWin = wins.reduce((s, r) => s + r.netPnlInr, 0);
    const grossLoss = Math.abs(losses.reduce((s, r) => s + r.netPnlInr, 0));
    const totalNet = rows.reduce((s, r) => s + r.netPnlInr, 0);
    const wickOuts = rows.filter((r) => r.forensicTag === 'SL_WICK_OUT').length;
    const wickRate = rows.length > 0 ? Number(((wickOuts / rows.length) * 100).toFixed(1)) : 0;
    const anyCal = Object.values(slCal).some((c) => c.calibrated);

    return {
      regimeId: rule.regime,
      rolling30dTrades: rows.length,
      winRatePct: rows.length > 0 ? Number(((wins.length / rows.length) * 100).toFixed(1)) : 0,
      netExpectancyInr: rows.length > 0 ? Number((totalNet / rows.length).toFixed(2)) : 0,
      netProfitFactor:
        grossLoss > 0.01 ? Number((grossWin / grossLoss).toFixed(2)) : grossWin > 0 ? 9.99 : 0,
      slWickOutRatePct: wickRate,
      activeRegimeMultiplier: rule.baseSizeMult,
      slAtrWideningPct: wickRate > 35 || anyCal ? 10 : 0,
      beDelayPct: wickRate > 35 || anyCal ? 3 : 0,
      updatedAt: now,
    };
  });
}
