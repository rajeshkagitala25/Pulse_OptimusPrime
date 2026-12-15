import type { MasterAllocation, WorkerSetupReport } from '../../core/types.ts';

/**
 * Computes conservative option-buying lots respecting both allocated capital
 * and per-trade stop-loss risk budget.
 */
export function computeSafeLots(
  report: WorkerSetupReport,
  allocatedCapitalInr: number,
  maxRiskInr: number
): number {
  const { recommendedLtp, premiumStopLoss, lotSize, recommendedOptionType } =
    report.executionPlan;
  if (!recommendedOptionType || allocatedCapitalInr <= 0) return 0;

  const lotCost = Math.max(1, recommendedLtp * lotSize);
  const riskPerUnit = Math.max(1, recommendedLtp - premiumStopLoss);
  const riskPerLot = riskPerUnit * lotSize;

  const maxLotsByCapital = Math.floor((allocatedCapitalInr * 0.85) / lotCost);
  const maxLotsByRisk = Math.floor(maxRiskInr / Math.max(riskPerLot, 1));
  const rawLots = Math.min(maxLotsByCapital, maxLotsByRisk);
  return Math.max(allocatedCapitalInr >= lotCost ? 1 : 0, Math.min(rawLots, 25));
}

export function formatContractLabel(report: WorkerSetupReport): string {
  const ep = report.executionPlan;
  if (!ep.recommendedOptionType) return 'Stand Aside';
  return `${report.market.shortName} ${ep.recommendedStrike} ${ep.recommendedOptionType} (${report.oi.expiryLabel})`;
}

export function buildInactiveAllocation(
  report: WorkerSetupReport,
  rank: number,
  rationale: string
): MasterAllocation {
  return {
    workerId: report.workerId,
    marketName: report.market.name,
    direction: report.direction,
    actionable: false,
    rank,
    allocationPct: 0,
    allocatedCapitalInr: 0,
    recommendedLots: 0,
    contractLabel: formatContractLabel(report),
    convictionPct: report.convictionPct,
    rationale,
  };
}
