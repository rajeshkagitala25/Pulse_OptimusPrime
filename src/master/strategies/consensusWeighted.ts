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
 * Default Master Decision Strategy: Index-Weighted Multi-Market Consensus.
 * Weighs each worker by `market.masterWeight`, boosts conviction on cross-index alignment,
 * penalizes / scales down on inter-market divergence, and splits capital across aligned winners.
 */
export class ConsensusWeightedStrategy implements IMasterDecisionStrategy {
  readonly id = 'consensus_weighted';
  readonly name = 'Consensus Weighted Multi-Index';
  readonly description =
    'Aggregates index-weighted setups across all worker agents, rewards cross-market confirmation, penalizes divergence, and distributes capital proportionally.';

  decide(ctx: MasterStrategyContext): MasterStrategyDecision {
    const { workers, diagnostics, capitalInr, riskPerTradePct } = ctx;

    if (workers.length === 0) {
      return {
        masterDirection: 'NO_TRADE',
        masterHeadline: 'No Worker Reports Available',
        masterConvictionPct: 0,
        confidenceLabel: 'Unavailable',
        topPickWorkerId: null,
        allocations: [],
        executiveSummary: 'No worker agents returned valid market setups.',
        conflictAnalysis: 'Register or enable at least one worker agent.',
        riskDirectives: ['Verify worker registry and data source connectivity.'],
      };
    }

    const actionableLongs = workers.filter((w) => w.direction === 'LONG');
    const actionableShorts = workers.filter((w) => w.direction === 'SHORT');
    const noTradeWorkers = workers.filter((w) => w.direction === 'NO_TRADE');

    const totalWeight = workers.reduce((s, w) => s + w.market.masterWeight, 0) || 1;
    const longWeight = actionableLongs.reduce((s, w) => s + w.market.masterWeight, 0) / totalWeight;
    const shortWeight = actionableShorts.reduce((s, w) => s + w.market.masterWeight, 0) / totalWeight;

    let masterDirection: TradeDirection = 'WAIT';
    let alignedWorkers = [] as typeof workers;
    let opposingWorkers = [] as typeof workers;

    if (noTradeWorkers.length === workers.length) {
      masterDirection = 'NO_TRADE';
    } else if (longWeight >= 0.5 && longWeight > shortWeight) {
      masterDirection = 'LONG';
      alignedWorkers = actionableLongs;
      opposingWorkers = actionableShorts;
    } else if (shortWeight >= 0.5 && shortWeight > longWeight) {
      masterDirection = 'SHORT';
      alignedWorkers = actionableShorts;
      opposingWorkers = actionableLongs;
    } else if (actionableLongs.length > 0 && actionableShorts.length > 0) {
      masterDirection = 'WAIT';
    } else if (noTradeWorkers.length >= Math.ceil(workers.length * 0.66)) {
      masterDirection = 'NO_TRADE';
    } else {
      masterDirection = 'WAIT';
    }

    // Score & rank aligned workers
    const rankedAligned = [...alignedWorkers].sort(
      (a, b) =>
        b.convictionPct * 0.65 +
        b.buyabilityScore * 0.35 -
        (a.convictionPct * 0.65 + a.buyabilityScore * 0.35)
    );
    const topPick = rankedAligned[0] ?? null;

    // Apply divergence penalty if another index actively signals the opposite direction
    const hasHardDivergence = opposingWorkers.length > 0;
    const deploymentCapPct =
      masterDirection === 'LONG' || masterDirection === 'SHORT'
        ? hasHardDivergence
          ? 50 // Halve capital deployment when indices diverge!
          : alignedWorkers.length === workers.length
            ? 100
            : 75
        : 0;

    const totalRiskBudgetInr = (capitalInr * riskPerTradePct) / 100;
    const allocations: MasterAllocation[] = [];

    if (deploymentCapPct > 0 && rankedAligned.length > 0) {
      const scoreSum =
        rankedAligned.reduce((s, w) => s + w.market.masterWeight * w.convictionPct, 0) || 1;
      rankedAligned.forEach((w, idx) => {
        const share = (w.market.masterWeight * w.convictionPct) / scoreSum;
        const allocPct = Math.round(deploymentCapPct * share);
        const allocCap = Math.round((capitalInr * allocPct) / 100);
        const workerRisk = totalRiskBudgetInr * share * (hasHardDivergence ? 0.65 : 1);
        const lots = computeSafeLots(w, allocCap, workerRisk);
        allocations.push({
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
          rationale: hasHardDivergence
            ? `Aligned ${w.direction} (${w.gatesPassed}/${w.totalGates} gates) — size reduced due to divergence in ${opposingWorkers.map((o) => o.market.shortName).join(', ')}.`
            : `Aligned ${w.direction} (${w.gatesPassed}/${w.totalGates} gates, ${w.convictionPct}% conviction).`,
        });
      });
    }

    const allocatedIds = new Set(allocations.map((a) => a.workerId));
    const remaining = workers
      .filter((w) => !allocatedIds.has(w.workerId))
      .sort((a, b) => b.convictionPct - a.convictionPct);
    remaining.forEach((w) => {
      const reason =
        w.direction === 'NO_TRADE'
          ? 'Blocked by Theta-trap / regime safety gate.'
          : w.direction === 'WAIT'
            ? 'Pending breakout or Anti-Chase pullback confirmation.'
            : `Opposes Master ${masterDirection} bias — excluded to prevent hedged churn.`;
      allocations.push(buildInactiveAllocation(w, allocations.length + 1, reason));
    });

    // Compute Master Conviction
    let masterConvictionPct: number;
    if (masterDirection === 'LONG' || masterDirection === 'SHORT') {
      const avgAlignedConv =
        alignedWorkers.reduce((s, w) => s + w.convictionPct, 0) / Math.max(alignedWorkers.length, 1);
      const consensusBonus = alignedWorkers.length === workers.length ? 8 : 0;
      const divergencePenalty = hasHardDivergence ? 18 : 0;
      masterConvictionPct = Math.max(
        35,
        Math.min(96, Math.round(avgAlignedConv + consensusBonus - divergencePenalty))
      );
    } else if (masterDirection === 'NO_TRADE') {
      masterConvictionPct = Math.min(94, Math.max(60, 72 + noTradeWorkers.length * 6));
    } else {
      masterConvictionPct = Math.min(86, Math.max(50, 62 + (hasHardDivergence ? 12 : 0)));
    }

    const confidenceLabel =
      masterDirection === 'LONG' || masterDirection === 'SHORT'
        ? masterConvictionPct >= 78
          ? 'High-Conviction Synchronized'
          : masterConvictionPct >= 62
            ? 'Moderate Consensus'
            : 'Cautious / Divergent'
        : masterDirection === 'NO_TRADE'
          ? 'Capital Preservation Lockout'
          : 'Stand-Aside / Await Alignment';

    const masterHeadline =
      masterDirection === 'LONG' || masterDirection === 'SHORT'
        ? hasHardDivergence
          ? `CAUTIOUS ${masterDirection} — ${alignedWorkers.map((w) => w.market.shortName).join(' + ')} (Half Size · Divergence)`
          : `MASTER ${masterDirection} — ${alignedWorkers.length}/${workers.length} Markets Aligned${
              topPick ? ` · Lead: ${topPick.market.shortName}` : ''
            }`
        : masterDirection === 'NO_TRADE'
          ? 'NO TRADE — Multi-Index Theta-Trap / Low-ADX Regime'
          : 'WAIT — Cross-Market Signals Conflicting or Unconfirmed';

    const executiveSummary =
      masterDirection === 'LONG' || masterDirection === 'SHORT'
        ? `Master Agent approves a ${masterDirection} stance across ${alignedWorkers
            .map((w) => w.market.name)
            .join(', ')} (Weighted Score ${diagnostics.weightedDirectionalScore > 0 ? '+' : ''}${
            diagnostics.weightedDirectionalScore
          }, Deployment Cap ${deploymentCapPct}% of ₹${capitalInr.toLocaleString('en-IN')}).${
            topPick
              ? ` Top pick: ${formatContractLabel(topPick)} at ~₹${topPick.executionPlan.recommendedLtp.toFixed(1)} with ${topPick.convictionPct}% conviction.`
              : ''
          }`
        : `Master Agent recommends ${masterDirection} across ${workers.length} monitored indices (Weighted Score ${
            diagnostics.weightedDirectionalScore > 0 ? '+' : ''
          }${diagnostics.weightedDirectionalScore}). ${
            hasHardDivergence
              ? `Active divergence detected between ${actionableLongs
                  .map((w) => w.market.shortName)
                  .join('/')} (LONG) and ${actionableShorts
                  .map((w) => w.market.shortName)
                  .join('/')} (SHORT).`
              : 'Insufficient trending alignment across markets — preserving capital until breakout.'
          }`;

    const conflictAnalysis =
      diagnostics.divergenceWarnings.length > 0
        ? diagnostics.divergenceWarnings.join(' ')
        : 'All participating worker agents are aligned with no cross-index directional conflicts.';

    const riskDirectives: string[] = [
      `Portfolio risk capped at ${riskPerTradePct}% (₹${Math.round(totalRiskBudgetInr).toLocaleString('en-IN')}) across active setups.`,
    ];
    if (hasHardDivergence) {
      riskDirectives.push(
        'Inter-market divergence active — position size automatically throttled to 50% cap.'
      );
    }
    if (workers.some((w) => w.executionPlan.preferDebitSpread)) {
      riskDirectives.push(
        'Elevated India VIX detected on one or more indices — consider Debit Spreads to cap Vega/Theta drag.'
      );
    }
    if (masterDirection === 'LONG' || masterDirection === 'SHORT') {
      riskDirectives.push(
        'Enforce V2 2-Step Trailing SL (+16% -> +2% BE, +28% -> +14% Lock) and honor individual spot invalidation levels.'
      );
    } else {
      riskDirectives.push(
        'Zero capital deployed. Re-run Master Agent on 5m/15m candle close after ORB or OI wall breakout.'
      );
    }

    return {
      masterDirection,
      masterHeadline,
      masterConvictionPct,
      confidenceLabel,
      topPickWorkerId: topPick?.workerId ?? null,
      allocations,
      executiveSummary,
      conflictAnalysis,
      riskDirectives,
    };
  }
}
