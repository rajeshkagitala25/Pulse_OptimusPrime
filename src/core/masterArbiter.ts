import { MasterArbiterRegistry } from './v2Registries.ts';
import type {
  ArbitrationDecision,
  ArbitrationRejection,
  IMasterArbiterStrategy,
  RiskBudgetState,
  TrackedBotTrade,
  ValidatedCandidate,
} from './v2Types.ts';

const OVERLAP_GROUPS: Record<string, readonly string[]> = {
  NIFTY50: ['BANKNIFTY', 'SENSEX', 'HDFCBANK', 'ICICIBANK', 'RELIANCE', 'INFY', 'TCS'],
  BANKNIFTY: ['NIFTY50', 'HDFCBANK', 'ICICIBANK', 'SBIN', 'AXISBANK'],
  SENSEX: ['NIFTY50', 'HDFCBANK', 'ICICIBANK', 'RELIANCE', 'INFY', 'LT'],
  HDFCBANK: ['NIFTY50', 'BANKNIFTY', 'SENSEX'],
  ICICIBANK: ['NIFTY50', 'BANKNIFTY', 'SENSEX'],
  RELIANCE: ['NIFTY50', 'SENSEX'],
  INFY: ['NIFTY50', 'SENSEX'],
  TCS: ['NIFTY50'],
  SBIN: ['BANKNIFTY'],
  AXISBANK: ['BANKNIFTY'],
  LT: ['SENSEX'],
};

function hasConstituentOverlap(aId: string, bId: string): boolean {
  if (aId === bId) return true;
  return (OVERLAP_GROUPS[aId]?.includes(bId) ?? false) || (OVERLAP_GROUPS[bId]?.includes(aId) ?? false);
}

// Helper accessors supporting both canonical nested ValidatedCandidate and flat candidate shapes
function getCandId(c: any): string {
  return c.asset?.id ?? c.underlyingId ?? c.symbol ?? 'UNKNOWN';
}

function getCandSector(c: any): string {
  return c.asset?.sectorCluster ?? c.sectorCluster ?? 'GENERAL';
}

function getCandScorePct(c: any): number {
  return c.candidate?.decisionScorePct ?? c.decisionScorePct ?? 70;
}

function getCandWeight(c: any): number {
  return c.masterWeight ?? c.asset?.masterWeight ?? 0.25;
}

function getMaxPerSector(budget: any, override?: number): number {
  return override ?? budget?.config?.maxConcurrentPerSector ?? budget?.maxConcurrentPerSector ?? 2;
}

function scoreCandidate(c: any): number {
  const weight = getCandWeight(c);
  const evBonus = Math.min(20, Math.max(0, (c.timeMachine?.expectedValueInr ?? 0) / 200));
  return (
    getCandScorePct(c) * 0.65 +
    (c.timeMachine?.targetFirstPct ?? 55) * 0.25 +
    weight * 15 +
    evBonus
  );
}

export class ConsensusWeightedArbiterStrategy implements IMasterArbiterStrategy {
  readonly id = 'consensus_weighted';
  readonly name = 'Consensus Weighted Cross-Asset Arbiter';
  readonly description =
    'Ranks validated candidates by conviction + EV + index weight while enforcing Constituent Overlap & Sector Correlation caps.';

  arbitrate(
    candidates: ValidatedCandidate[],
    activeTrades: TrackedBotTrade[],
    budget: RiskBudgetState
  ): ArbitrationDecision {
    const sorted = [...candidates].sort((a, b) => scoreCandidate(b) - scoreCandidate(a));
    const approved: ValidatedCandidate[] = [];
    const rejected: ArbitrationRejection[] = [];
    const maxPerSector = getMaxPerSector(budget);

    const sectorCounts: Record<string, number> = { ...(budget?.activeCountBySector ?? {}) };
    const activeSameDirKeys = (activeTrades ?? []).map((t) => ({
      underlyingId: t.underlyingId,
      direction: t.direction,
    }));

    for (const cand of sorted) {
      const candId = getCandId(cand);
      const overlapActive = activeSameDirKeys.find(
        (x) => x.direction === cand.direction && hasConstituentOverlap(x.underlyingId, candId)
      );
      if (overlapActive) {
        rejected.push({
          candidate: cand,
          reason: `Constituent overlap guard: ${candId} (${cand.direction}) overlaps with active/approved ${overlapActive.underlyingId}`,
          conflictWithUnderlyingId: overlapActive.underlyingId,
        });
        continue;
      }

      const sector = getCandSector(cand);
      if ((sectorCounts[sector] ?? 0) >= maxPerSector) {
        rejected.push({
          candidate: cand,
          reason: `Sector correlation cap reached for ${sector} (max ${maxPerSector})`,
        });
        continue;
      }

      approved.push(cand);
      activeSameDirKeys.push({ underlyingId: candId, direction: cand.direction });
      sectorCounts[sector] = (sectorCounts[sector] ?? 0) + 1;
    }

    return {
      strategyId: this.id,
      strategyName: this.name,
      approved,
      rejected,
      summary: `Approved ${approved.length}/${candidates.length} candidates (${rejected.length} rejected by overlap/sector guards).`,
    };
  }
}

export class BestConvictionSingleArbiterStrategy implements IMasterArbiterStrategy {
  readonly id = 'best_conviction_single';
  readonly name = 'Best-Conviction Sniper Arbiter';
  readonly description =
    'Approves strictly the #1 highest-conviction validated candidate to eliminate cross-index beta overlap.';

  arbitrate(
    candidates: ValidatedCandidate[],
    activeTrades: TrackedBotTrade[],
    _budget: RiskBudgetState
  ): ArbitrationDecision {
    if (candidates.length === 0) {
      return {
        strategyId: this.id,
        strategyName: this.name,
        approved: [],
        rejected: [],
        summary: 'No candidates to arbitrate.',
      };
    }

    const sorted = [...candidates].sort((a, b) => scoreCandidate(b) - scoreCandidate(a));
    const approved: ValidatedCandidate[] = [];
    const rejected: ArbitrationRejection[] = [];

    for (const cand of sorted) {
      const candId = getCandId(cand);
      if (approved.length >= 1) {
        const winnerId = getCandId(approved[0]);
        rejected.push({
          candidate: cand,
          reason: `Sniper strategy allows only #1 setup (outranked by ${winnerId})`,
          conflictWithUnderlyingId: winnerId,
        });
        continue;
      }
      const overlap = (activeTrades ?? []).find(
        (t) => t.direction === cand.direction && hasConstituentOverlap(t.underlyingId, candId)
      );
      if (overlap) {
        rejected.push({
          candidate: cand,
          reason: `Constituent overlap guard: ${candId} overlaps with active ${overlap.underlyingId}`,
          conflictWithUnderlyingId: overlap.underlyingId,
        });
        continue;
      }
      approved.push(cand);
    }

    return {
      strategyId: this.id,
      strategyName: this.name,
      approved,
      rejected,
      summary: approved.length
        ? `Sniper selected ${getCandId(approved[0])} (${approved[0].direction}); rejected ${rejected.length}.`
        : `Sniper approved 0/${candidates.length} candidates.`,
    };
  }
}

export class SectorCorrelationCapArbiterStrategy implements IMasterArbiterStrategy {
  readonly id = 'sector_correlation_cap';
  readonly name = 'Sector Correlation Cap Arbiter';
  readonly description =
    'Enforces strict per-sector cluster caps (default max 2 concurrent trades per sector) without blocking orthogonal sectors.';

  private readonly maxPerSectorOverride?: number;

  constructor(maxPerSectorOverride?: number) {
    this.maxPerSectorOverride = maxPerSectorOverride;
  }

  arbitrate(
    candidates: ValidatedCandidate[],
    activeTrades: TrackedBotTrade[],
    budget: RiskBudgetState
  ): ArbitrationDecision {
    const maxPerSector = getMaxPerSector(budget, this.maxPerSectorOverride);
    const sorted = [...candidates].sort((a, b) => scoreCandidate(b) - scoreCandidate(a));
    const sectorCounts: Record<string, number> = { ...(budget?.activeCountBySector ?? {}) };
    for (const t of activeTrades ?? []) {
      if (!(t.sectorCluster in (budget?.activeCountBySector ?? {}))) {
        sectorCounts[t.sectorCluster] = (sectorCounts[t.sectorCluster] ?? 0) + 1;
      }
    }

    const approved: ValidatedCandidate[] = [];
    const rejected: ArbitrationRejection[] = [];

    for (const cand of sorted) {
      const sector = getCandSector(cand);
      if ((sectorCounts[sector] ?? 0) >= maxPerSector) {
        rejected.push({
          candidate: cand,
          reason: `SectorCorrelationCap: sector "${sector}" already at cap (${maxPerSector})`,
        });
        continue;
      }
      approved.push(cand);
      sectorCounts[sector] = (sectorCounts[sector] ?? 0) + 1;
    }

    return {
      strategyId: this.id,
      strategyName: this.name,
      approved,
      rejected,
      summary: `SectorCorrelationCap approved ${approved.length}/${candidates.length} candidates (cap=${maxPerSector}/sector).`,
    };
  }
}

export class MasterArbiter {
  readonly registry: MasterArbiterRegistry;

  constructor(options?: {
    strategyId?: string;
    defaultStrategyId?: string;
    maxConcurrentPerSector?: number;
  }) {
    this.registry = new MasterArbiterRegistry();
    this.registry.registerDefault(new ConsensusWeightedArbiterStrategy());
    this.registry.register(new BestConvictionSingleArbiterStrategy());
    this.registry.register(
      new SectorCorrelationCapArbiterStrategy(options?.maxConcurrentPerSector)
    );
    const desired = options?.strategyId ?? options?.defaultStrategyId;
    if (desired && this.registry.has(desired)) {
      this.registry.setActive(desired);
    }
  }

  registerStrategy(strategy: IMasterArbiterStrategy, setActive = false): this {
    this.registry.register(strategy, { setActive });
    return this;
  }

  setStrategy(strategyId: string): IMasterArbiterStrategy {
    return this.registry.setActive(strategyId);
  }

  getActiveStrategyId(): string {
    return this.registry.getActiveId() ?? 'consensus_weighted';
  }

  arbitrate(
    candidates: ValidatedCandidate[],
    activeTrades: TrackedBotTrade[],
    budget: RiskBudgetState,
    strategyId?: string
  ): ArbitrationDecision {
    const strategy = this.registry.resolve(strategyId);
    return strategy.arbitrate(candidates, activeTrades, budget);
  }
}
