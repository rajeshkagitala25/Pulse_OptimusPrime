import type {
  IMasterDecisionStrategy,
  MasterAllocation,
  MasterStrategyContext,
  MasterStrategyDecision,
} from '../../core/types.ts';
import {
  buildInactiveAllocation,
  computeSafeLots,
  formatContractLabel,
} from './allocationHelper.ts';

/**
 * Institutional Capital-Preservation Strategy:
 * Only issues LONG or SHORT when ALL monitored workers unanimously agree on direction
 * with zero opposing or Theta-trap signals and average conviction >= 65%.
 */
export class ConservativeUnanimousStrategy implements IMasterDecisionStrategy {
  readonly id = 'conservative_unanimous';
  readonly name = 'Conservative Unanimous Institutional';
  readonly description =
    'Strict capital-preservation rule requiring 100% unanimous LONG or SHORT agreement across all active workers with zero Theta-trap flags.';

  private readonly minAvgConvictionPct: number;

  constructor(minAvgConvictionPct = 65) {
    this.minAvgConvictionPct = minAvgConvictionPct;
  }

  decide(ctx: MasterStrategyContext): MasterStrategyDecision {
    const { workers, diagnostics, capitalInr, riskPerTradePct } = ctx;
    if (workers.length === 0) {
      return {
        masterDirection: 'NO_TRADE',
        masterHeadline: 'NO TRADE — No Workers Active',
        masterConvictionPct: 0,
        confidenceLabel: 'Unavailable',
        topPickWorkerId: null,
        allocations: [],
        executiveSummary: 'No worker agents evaluated.',
        conflictAnalysis: 'Register at least one market worker.',
        riskDirectives: [],
      };
    }

    const allLong = workers.every((w) => w.direction === 'LONG');
    const allShort = workers.every((w) => w.direction === 'SHORT');
    const avgConviction = Math.round(
      workers.reduce((s, w) => s + w.convictionPct, 0) / workers.length
    );

    if ((!allLong && !allShort) || avgConviction < this.minAvgConvictionPct) {
      const anyNoTrade = workers.some((w) => w.direction === 'NO_TRADE');
      const dir = anyNoTrade ? 'NO_TRADE' : 'WAIT';
      return {
        masterDirection: dir,
        masterHeadline: anyNoTrade
          ? 'NO TRADE — Unanimity Broken by Theta-Trap / Hard Block'
          : `WAIT — Unanimous Multi-Index Confirmation Not Met (${diagnostics.consensusRatioPct}% aligned)`,
        masterConvictionPct: Math.min(92, 70 + (anyNoTrade ? 12 : 4)),
        confidenceLabel: 'Strict Preservation Active',
        topPickWorkerId: null,
        allocations: workers.map((w, idx) =>
          buildInactiveAllocation(
            w,
            idx + 1,
            `Unanimous mode requires all ${workers.length} indices to align with ≥${this.minAvgConvictionPct}% avg conviction.`
          )
        ),
        executiveSummary: `Conservative Unanimous strategy withholds execution because monitored indices are not 100% synchronized (${diagnostics.bullishWorkers.length} LONG, ${diagnostics.bearishWorkers.length} SHORT, ${diagnostics.waitWorkers.length} WAIT, ${diagnostics.noTradeWorkers.length} NO_TRADE).`,
        conflictAnalysis:
          diagnostics.divergenceWarnings.join(' ') ||
          'Not all workers cleared their 5-Gate checklists simultaneously.',
        riskDirectives: [
          'Zero capital deployed until all active index workers unanimously fire LONG or SHORT.',
        ],
      };
    }

    const masterDirection = allLong ? 'LONG' : 'SHORT';
    const sorted = [...workers].sort((a, b) => b.convictionPct - a.convictionPct);
    const totalWeight = sorted.reduce((s, w) => s + w.market.masterWeight, 0) || 1;
    const totalRiskBudgetInr = (capitalInr * riskPerTradePct) / 100;

    const allocations: MasterAllocation[] = sorted.map((w, idx) => {
      const share = w.market.masterWeight / totalWeight;
      const allocPct = Math.round(share * 100);
      const allocCap = Math.round((capitalInr * allocPct) / 100);
      const lots = computeSafeLots(w, allocCap, totalRiskBudgetInr * share);
      return {
        workerId: w.workerId,
        marketName: w.market.name,
        direction: w.direction,
        actionable: true,
        rank: idx + 1,
        allocationPct: allocPct,
        allocatedCapitalInr: allocCap,
        recommendedLots: lots,
        contractLabel: formatContractLabel(w),
        convictionPct: w.convictionPct,
        rationale: `Unanimous ${masterDirection} confirmation (${w.gatesPassed}/${w.totalGates} gates, ${w.convictionPct}% conviction).`,
      };
    });

    return {
      masterDirection,
      masterHeadline: `UNANIMOUS ${masterDirection} — All ${workers.length}/${workers.length} Markets Synchronized`,
      masterConvictionPct: Math.min(97, avgConviction + 7),
      confidenceLabel: 'Institutional Unanimous',
      topPickWorkerId: sorted[0].workerId,
      allocations,
      executiveSummary: `All ${workers.length} index workers (${workers
        .map((w) => w.market.shortName)
        .join(', ')}) unanimously passed the 5-Gate pipeline in the ${masterDirection} direction with ${avgConviction}% average conviction.`,
      conflictAnalysis: 'Zero cross-index conflicts — full multi-market trend alignment.',
      riskDirectives: [
        `Distributing ₹${capitalInr.toLocaleString('en-IN')} strictly by index weight with ${riskPerTradePct}% portfolio risk cap.`,
        'Activate V2 2-step trailing stop-losses across all legs immediately upon fill.',
      ],
    };
  }
}
