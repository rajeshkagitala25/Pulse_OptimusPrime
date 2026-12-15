import type {
  IMasterDecisionStrategy,
  MasterAllocation,
  MasterStrategyContext,
  MasterStrategyDecision,
  TradeDirection,
} from '../../core/types.ts';
import {
  buildInactiveAllocation,
  computeSafeLots,
  formatContractLabel,
} from './allocationHelper.ts';

/**
 * Sniper Master Strategy: Selects ONLY the single strongest actionable setup.
 * Prevents hidden correlation overlap across Nifty 50, Bank Nifty, and Sensex
 * (which all share major constituents like HDFC Bank & ICICI Bank).
 */
export class BestConvictionSingleStrategy implements IMasterDecisionStrategy {
  readonly id = 'best_conviction_single';
  readonly name = 'Best-Conviction Sniper (Single Index)';
  readonly description =
    'Eliminates correlated constituent overlap by concentrating capital solely into the highest-conviction index setup above threshold.';

  private readonly minConvictionPct: number;

  constructor(minConvictionPct = 62) {
    this.minConvictionPct = minConvictionPct;
  }

  decide(ctx: MasterStrategyContext): MasterStrategyDecision {
    const { workers, diagnostics, capitalInr, riskPerTradePct } = ctx;
    const actionable = workers
      .filter((w) => (w.direction === 'LONG' || w.direction === 'SHORT') && w.convictionPct >= this.minConvictionPct)
      .sort(
        (a, b) =>
          b.convictionPct * 0.6 +
          b.buyabilityScore * 0.4 -
          (a.convictionPct * 0.6 + a.buyabilityScore * 0.4)
      );

    const top = actionable[0] ?? null;
    const totalRiskBudgetInr = (capitalInr * riskPerTradePct) / 100;

    if (!top) {
      const allBlocked = workers.length > 0 && workers.every((w) => w.direction === 'NO_TRADE');
      const dir: TradeDirection = allBlocked ? 'NO_TRADE' : 'WAIT';
      return {
        masterDirection: dir,
        masterHeadline:
          dir === 'NO_TRADE'
            ? 'NO TRADE — All Indices in Theta-Trap / Blocked Regime'
            : `WAIT — No Worker Cleared ${this.minConvictionPct}% Sniper Conviction Floor`,
        masterConvictionPct: 74,
        confidenceLabel: 'Sniper Stand-Aside',
        topPickWorkerId: null,
        allocations: workers.map((w, idx) =>
          buildInactiveAllocation(
            w,
            idx + 1,
            w.direction === 'LONG' || w.direction === 'SHORT'
              ? `Conviction ${w.convictionPct}% below Sniper floor (${this.minConvictionPct}%).`
              : `Not actionable (${w.direction}).`
          )
        ),
        executiveSummary: `Sniper strategy found 0 setups clearing the ${this.minConvictionPct}% conviction threshold across ${workers.length} markets. Capital stays 100% protected in cash.`,
        conflictAnalysis:
          diagnostics.divergenceWarnings.join(' ') ||
          'No single index exhibits clean high-conviction momentum right now.',
        riskDirectives: ['Await a ≥62% conviction 5-Gate setup before committing capital.'],
      };
    }

    const opposingCount = workers.filter(
      (w) =>
        (top.direction === 'LONG' && w.direction === 'SHORT') ||
        (top.direction === 'SHORT' && w.direction === 'LONG')
    ).length;

    const allocPct = opposingCount > 0 ? 50 : 100;
    const allocCap = Math.round((capitalInr * allocPct) / 100);
    const lots = computeSafeLots(
      top,
      allocCap,
      totalRiskBudgetInr * (opposingCount > 0 ? 0.65 : 1)
    );

    const allocations: MasterAllocation[] = [
      {
        workerId: top.workerId,
        marketName: top.market.name,
        direction: top.direction,
        actionable: true,
        rank: 1,
        allocationPct: allocPct,
        allocatedCapitalInr: allocCap,
        recommendedLots: lots,
        contractLabel: formatContractLabel(top),
        convictionPct: top.convictionPct,
        rationale: `Selected #1 Sniper setup (${top.gatesPassed}/${top.totalGates} gates, ${top.convictionPct}% conviction) to avoid overlapping bank/IT exposure across indices.`,
      },
      ...workers
        .filter((w) => w.workerId !== top.workerId)
        .map((w, idx) =>
          buildInactiveAllocation(
            w,
            idx + 2,
            `Excluded by Single-Index Sniper mode (ranked behind ${top.market.shortName}).`
          )
        ),
    ];

    const conviction = Math.max(40, Math.min(96, top.convictionPct - opposingCount * 12));

    return {
      masterDirection: top.direction,
      masterHeadline: `SNIPER ${top.direction} — ${top.market.shortName} (${formatContractLabel(top)})`,
      masterConvictionPct: conviction,
      confidenceLabel: conviction >= 76 ? 'High-Conviction Sniper' : 'Selective Sniper',
      topPickWorkerId: top.workerId,
      allocations,
      executiveSummary: `Sniper strategy concentrates ${allocPct}% deployment exclusively into ${top.market.name} (${top.direction}, ${top.convictionPct}% conviction, ${top.gatesPassed}/${top.totalGates} gates) to avoid doubled constituent beta across correlated Indian indices.`,
      conflictAnalysis:
        opposingCount > 0
          ? `Caution: ${opposingCount} sibling index signals the opposite direction — Sniper cap reduced to 50%.`
          : 'No opposing sibling index signals detected.',
      riskDirectives: [
        `Single-position focus on ${formatContractLabel(top)} (${lots} lot${lots === 1 ? '' : 's'}).`,
        `Hard Premium SL ₹${top.executionPlan.premiumStopLoss.toFixed(1)}, Target ₹${top.executionPlan.premiumTarget.toFixed(1)}, Spot Invalidation ${top.executionPlan.spotInvalidation.toLocaleString('en-IN')}.`,
      ],
    };
  }
}
