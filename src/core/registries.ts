import type {
  IGate,
  IMacroFlowSource,
  IMasterDecisionStrategy,
  IOptionChainSource,
  ISpotAndBarsSource,
  IWorkerAgent,
  MarketConfig,
  RegistrySnapshot,
} from './types.ts';

/**
 * Generic typed plugin registry supporting deterministic ordering, hot-swapping,
 * and runtime introspection.
 */
export class PluginRegistry<T extends { readonly id: string }> {
  protected readonly items = new Map<string, T>();

  register(item: T): this {
    this.items.set(item.id, item);
    return this;
  }

  unregister(id: string): boolean {
    return this.items.delete(id);
  }

  get(id: string): T | undefined {
    return this.items.get(id);
  }

  has(id: string): boolean {
    return this.items.has(id);
  }

  list(): T[] {
    return Array.from(this.items.values());
  }
}

export class DataSourceRegistry {
  readonly spotAndBars = new PluginRegistry<ISpotAndBarsSource>();
  readonly optionChains = new PluginRegistry<IOptionChainSource>();
  readonly macroFlows = new PluginRegistry<IMacroFlowSource>();

  getSpotSourcesFor(market: MarketConfig): ISpotAndBarsSource[] {
    return this.spotAndBars
      .list()
      .filter((s) => s.supportsMarket(market))
      .sort((a, b) => a.priority - b.priority);
  }

  getOptionChainSourcesFor(market: MarketConfig): IOptionChainSource[] {
    return this.optionChains
      .list()
      .filter((s) => s.supportsMarket(market))
      .sort((a, b) => a.priority - b.priority);
  }

  getMacroFlowSources(): IMacroFlowSource[] {
    return this.macroFlows.list().sort((a, b) => a.priority - b.priority);
  }
}

export class GateRegistry extends PluginRegistry<IGate> {
  /**
   * Returns all registered gates sorted by ascending `order` (Gate 1 -> Gate N).
   */
  ordered(): IGate[] {
    return this.list().sort((a, b) => a.order - b.order);
  }
}

export class WorkerRegistry extends PluginRegistry<IWorkerAgent> {}

export class MasterStrategyRegistry extends PluginRegistry<IMasterDecisionStrategy> {
  private defaultId: string | null = null;

  registerDefault(strategy: IMasterDecisionStrategy): this {
    this.register(strategy);
    this.defaultId = strategy.id;
    return this;
  }

  resolve(strategyId?: string): IMasterDecisionStrategy {
    if (strategyId) {
      const found = this.get(strategyId);
      if (!found) {
        throw new Error(
          `Unknown master decision strategy "${strategyId}". Available: ${this.list()
            .map((s) => s.id)
            .join(', ')}`
        );
      }
      return found;
    }
    if (this.defaultId) {
      const def = this.get(this.defaultId);
      if (def) return def;
    }
    const first = this.list()[0];
    if (!first) {
      throw new Error('No master decision strategies registered.');
    }
    return first;
  }
}

export interface EngineRegistries {
  dataSources: DataSourceRegistry;
  gates: GateRegistry;
  workers: WorkerRegistry;
  strategies: MasterStrategyRegistry;
}

export function buildRegistrySnapshot(registries: EngineRegistries): RegistrySnapshot {
  return {
    workers: registries.workers.list().map((w) => ({
      id: w.id,
      name: w.market.name,
      exchange: w.market.exchange,
      yahooSymbol: w.market.yahooSymbol,
      lotSize: w.market.lotSize,
      strikeStep: w.market.strikeStep,
      itmOffsetPts: w.market.itmOffsetPts,
      masterWeight: w.market.masterWeight,
      heavyweightsCount: w.market.heavyweights.length,
    })),
    gates: registries.gates.ordered().map((g) => ({
      id: g.id,
      order: g.order,
      title: g.title,
      description: g.description,
    })),
    dataSources: {
      spotAndBars: registries.dataSources.spotAndBars
        .list()
        .sort((a, b) => a.priority - b.priority)
        .map((s) => ({ id: s.id, name: s.name, priority: s.priority })),
      optionChain: registries.dataSources.optionChains
        .list()
        .sort((a, b) => a.priority - b.priority)
        .map((s) => ({ id: s.id, name: s.name, priority: s.priority })),
      macroFlow: registries.dataSources.macroFlows
        .list()
        .sort((a, b) => a.priority - b.priority)
        .map((s) => ({ id: s.id, name: s.name, priority: s.priority })),
    },
    masterStrategies: registries.strategies.list().map((s) => ({
      id: s.id,
      name: s.name,
      description: s.description,
    })),
  };
}
