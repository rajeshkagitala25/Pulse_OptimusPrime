import { buildRegistrySnapshot } from '../core/registries.ts';
import type { EngineRegistries } from '../core/registries.ts';
import type {
  CrossMarketDiagnostic,
  IGate,
  IMacroFlowSource,
  IMasterDecisionStrategy,
  IOptionChainSource,
  ISpotAndBarsSource,
  IWorkerAgent,
  MarketConfig,
  MasterDecisionReport,
  MasterRunOptions,
  RegistrySnapshot,
  WorkerRunRequest,
  WorkerSetupReport,
} from '../core/types.ts';
import { FiveGateWorkerAgent } from '../workers/fiveGateWorkerAgent.ts';

function computeCrossMarketDiagnostics(workers: WorkerSetupReport[]): CrossMarketDiagnostic {
  const bullishWorkers = workers.filter((w) => w.direction === 'LONG').map((w) => w.workerId);
  const bearishWorkers = workers.filter((w) => w.direction === 'SHORT').map((w) => w.workerId);
  const waitWorkers = workers.filter((w) => w.direction === 'WAIT').map((w) => w.workerId);
  const noTradeWorkers = workers.filter((w) => w.direction === 'NO_TRADE').map((w) => w.workerId);

  const totalWeight = workers.reduce((s, w) => s + w.market.masterWeight, 0) || 1;
  const weightedDirectionalScore = Math.round(
    workers.reduce((s, w) => s + w.directionalScore * w.market.masterWeight, 0) / totalWeight
  );

  const maxDirectionalCount = Math.max(bullishWorkers.length, bearishWorkers.length);
  const consensusRatioPct =
    workers.length > 0 ? Math.round((maxDirectionalCount / workers.length) * 100) : 0;

  const divergenceWarnings: string[] = [];
  if (bullishWorkers.length > 0 && bearishWorkers.length > 0) {
    divergenceWarnings.push(
      `Direct cross-index divergence: ${bullishWorkers.join(', ')} signal LONG while ${bearishWorkers.join(', ')} signal SHORT.`
    );
  }
  if (noTradeWorkers.length > 0 && maxDirectionalCount > 0) {
    divergenceWarnings.push(
      `Theta-trap / regime warning active on ${noTradeWorkers.join(', ')} despite directional moves elsewhere.`
    );
  }
  const antiChaseActive = workers
    .filter((w) => w.technical.antiChaseGuard !== 'CLEAR')
    .map((w) => `${w.market.shortName} (${w.technical.antiChaseGuard})`);
  if (antiChaseActive.length > 0) {
    divergenceWarnings.push(`Anti-Chase Guard triggered on: ${antiChaseActive.join(', ')}.`);
  }

  let alignmentState: CrossMarketDiagnostic['alignmentState'] = 'RANGE_BOUND_WAIT';
  if (workers.length > 0 && noTradeWorkers.length === workers.length) {
    alignmentState = 'THETA_TRAP_LOCKOUT';
  } else if (bullishWorkers.length > 0 && bearishWorkers.length > 0) {
    alignmentState = 'MIXED_DIVERGENCE';
  } else if (bullishWorkers.length >= Math.ceil(workers.length * 0.66) && bullishWorkers.length > 0) {
    alignmentState = 'SYNCHRONIZED_LONG';
  } else if (bearishWorkers.length >= Math.ceil(workers.length * 0.66) && bearishWorkers.length > 0) {
    alignmentState = 'SYNCHRONIZED_SHORT';
  } else if (bullishWorkers.length > 0 || bearishWorkers.length > 0) {
    alignmentState = 'MIXED_DIVERGENCE';
  }

  return {
    bullishWorkers,
    bearishWorkers,
    waitWorkers,
    noTradeWorkers,
    consensusRatioPct,
    weightedDirectionalScore,
    alignmentState,
    divergenceWarnings,
  };
}

/**
 * PulseOptimus Master Trading Agent.
 * Coordinates multiple pluggable Worker Agents concurrently, synthesizes cross-market diagnostics,
 * and applies any registered IMasterDecisionStrategy to emit a unified portfolio trading directive.
 */
export class MasterTradingAgent {
  readonly registries: EngineRegistries;

  constructor(registries: EngineRegistries) {
    this.registries = registries;
  }

  // --- First-class Runtime Extensibility APIs ---

  /** Register a brand-new index market using the built-in FiveGateWorkerAgent blueprint. */
  registerMarket(config: MarketConfig): this {
    const worker = new FiveGateWorkerAgent(
      config,
      this.registries.dataSources,
      this.registries.gates
    );
    this.registries.workers.register(worker);
    return this;
  }

  /** Register any custom IWorkerAgent implementation. */
  registerWorker(worker: IWorkerAgent): this {
    this.registries.workers.register(worker);
    return this;
  }

  /** Plug in a new Gate (or replace an existing one by id) across all FiveGate workers. */
  registerGate(gate: IGate): this {
    this.registries.gates.register(gate);
    return this;
  }

  /** Plug in a new Master Decision Strategy. */
  registerStrategy(strategy: IMasterDecisionStrategy, setDefault = false): this {
    if (setDefault) {
      this.registries.strategies.registerDefault(strategy);
    } else {
      this.registries.strategies.register(strategy);
    }
    return this;
  }

  /** Plug in new real-time data sources at any priority level. */
  registerSpotDataSource(source: ISpotAndBarsSource): this {
    this.registries.dataSources.spotAndBars.register(source);
    return this;
  }

  registerOptionChainDataSource(source: IOptionChainSource): this {
    this.registries.dataSources.optionChains.register(source);
    return this;
  }

  registerMacroFlowDataSource(source: IMacroFlowSource): this {
    this.registries.dataSources.macroFlows.register(source);
    return this;
  }

  inspectRegistry(): RegistrySnapshot {
    return buildRegistrySnapshot(this.registries);
  }

  // --- Execution APIs ---

  async runWorker(workerId: string, request: WorkerRunRequest): Promise<WorkerSetupReport> {
    const worker = this.registries.workers.get(workerId);
    if (!worker) {
      throw new Error(
        `Worker "${workerId}" is not registered. Available: ${this.registries.workers
          .list()
          .map((w) => w.id)
          .join(', ')}`
      );
    }
    return worker.analyze(request);
  }

  async analyze(options: MasterRunOptions = {}): Promise<MasterDecisionReport> {
    const startedAt = Date.now();
    const interval = options.interval ?? '15m';
    const expiryType = options.expiryType ?? 'WEEKLY';
    const capitalInr = options.capitalInr ?? Number(process.env.DEFAULT_CAPITAL_INR || 500000);
    const riskPerTradePct = options.riskPerTradePct ?? 1.5;
    const scenario = options.scenario ?? 'LIVE';
    const strategy = this.registries.strategies.resolve(options.strategyId);

    const targetWorkers = options.workerIds?.length
      ? options.workerIds
          .map((id) => this.registries.workers.get(id))
          .filter((w): w is IWorkerAgent => Boolean(w))
      : this.registries.workers.list();

    const workerRequest: WorkerRunRequest = {
      interval,
      expiryType,
      upstoxAccessToken: options.upstoxAccessToken,
      scenario,
    };

    // Execute all worker agents concurrently with fault isolation
    const settled = await Promise.allSettled(
      targetWorkers.map((worker) => worker.analyze(workerRequest))
    );

    const workerReports: WorkerSetupReport[] = [];
    const failedWorkers: Array<{ workerId: string; marketName: string; error: string }> = [];

    settled.forEach((outcome, idx) => {
      const worker = targetWorkers[idx];
      if (outcome.status === 'fulfilled') {
        workerReports.push(outcome.value);
      } else {
        failedWorkers.push({
          workerId: worker.id,
          marketName: worker.market.name,
          error: outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason),
        });
      }
    });

    const diagnostics = computeCrossMarketDiagnostics(workerReports);
    const decision = strategy.decide({
      workers: workerReports,
      diagnostics,
      capitalInr,
      riskPerTradePct,
    });

    return {
      id: `PO-${Date.now()}`,
      generatedAt: new Date().toISOString(),
      totalLatencyMs: Date.now() - startedAt,
      strategy: {
        id: strategy.id,
        name: strategy.name,
        description: strategy.description,
      },
      scenario,
      interval,
      expiryType,
      capitalInr,
      decision,
      diagnostics,
      workerReports,
      failedWorkers,
    };
  }
}
