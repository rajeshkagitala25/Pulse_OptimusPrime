import { PluginRegistry } from './registries.ts';
import type {
  AssetClass,
  IInstrumentScanner,
  IMarketFeedAdapter,
  IMasterArbiterStrategy,
  INotifier,
  IStateRepository,
  MultiAssetSpec,
  NotificationMessage,
  StateRepositoryTier,
  V2RegistrySnapshot,
} from './v2Types.ts';

export type { V2RegistrySnapshot };

export interface RegisterPluginOptions {
  /** Explicitly make this plugin active (true) or avoid auto-activating when empty (false). */
  readonly setActive?: boolean;
  /** Default true (upsert / hot-swap semantics matching v0.1 PluginRegistry). Set false to throw on duplicate id. */
  readonly allowOverwrite?: boolean;
}

export interface NotifierDeliveryResult {
  readonly notifierId: string;
  readonly ok: boolean;
  readonly error?: string;
}

function normalizePriority(priority: number | undefined): number {
  return typeof priority === 'number' && Number.isFinite(priority) ? priority : 100;
}

function formatUnknownError(reason: unknown): string {
  try {
    if (reason instanceof Error) {
      return reason.message;
    }
    return String(reason);
  } catch {
    return 'Non-serializable error';
  }
}

/**
 * Typed v2 plugin registry extending v0.1 PluginRegistry with strict ID validation,
 * active plugin selection, hot-swap replacement, deterministic fallback on unregister,
 * and introspection helpers.
 */
export class SelectablePluginRegistry<
  T extends { readonly id: string }
> extends PluginRegistry<T> {
  protected activeId: string | null = null;
  protected readonly registryName: string;

  constructor(registryName: string) {
    super();
    this.registryName = registryName;
  }

  protected assertValidId(id: unknown, context: string): string {
    if (typeof id !== 'string' || id.trim().length === 0 || id !== id.trim()) {
      throw new Error(
        `[${this.registryName}] ${context}: plugin id must be a non-empty string without leading or trailing whitespace.`
      );
    }
    return id;
  }

  protected formatAvailableIds(): string {
    return this.items.size > 0 ? Array.from(this.items.keys()).join(', ') : '(none)';
  }

  override register(item: T, options?: RegisterPluginOptions): this {
    if (!item || typeof item !== 'object') {
      throw new Error(`[${this.registryName}] register: plugin item must be a non-null object.`);
    }
    const id = this.assertValidId(item.id, 'register');
    if (options?.allowOverwrite === false && this.has(id)) {
      throw new Error(`[${this.registryName}] Plugin "${id}" is already registered.`);
    }
    super.register(item);
    if (options?.setActive === true || (options?.setActive !== false && this.activeId === null)) {
      this.activeId = id;
    }
    return this;
  }

  registerActive(item: T): this {
    return this.register(item, { setActive: true });
  }

  /**
   * Strict hot-swap: replaces an already-registered plugin in place (preserving Map order
   * and activeId) and returns the previous instance so callers can cleanly tear it down.
   */
  replace(item: T): T {
    if (!item || typeof item !== 'object') {
      throw new Error(`[${this.registryName}] replace: plugin item must be a non-null object.`);
    }
    const id = this.assertValidId(item.id, 'replace');
    const previous = this.get(id);
    if (!previous) {
      throw new Error(
        `[${this.registryName}] Cannot replace unregistered plugin "${id}". Available: ${this.formatAvailableIds()}`
      );
    }
    super.register(item);
    return previous;
  }

  setActive(id: string): T {
    const validId = this.assertValidId(id, 'setActive');
    const found = this.get(validId);
    if (!found) {
      throw new Error(
        `[${this.registryName}] Unknown plugin "${validId}". Available: ${this.formatAvailableIds()}`
      );
    }
    this.activeId = validId;
    return found;
  }

  getActiveId(): string | null {
    return this.activeId;
  }

  getActive(): T | undefined {
    return this.activeId !== null ? this.items.get(this.activeId) : undefined;
  }

  requireActive(): T {
    const active = this.getActive();
    if (!active) {
      throw new Error(`[${this.registryName}] No active plugin registered.`);
    }
    return active;
  }

  resolve(id?: string): T {
    if (id !== undefined) {
      const validId = this.assertValidId(id, 'resolve');
      const found = this.get(validId);
      if (!found) {
        throw new Error(
          `[${this.registryName}] Unknown plugin "${validId}". Available: ${this.formatAvailableIds()}`
        );
      }
      return found;
    }
    return this.requireActive();
  }

  override unregister(id: string): boolean {
    const deleted = super.unregister(id);
    if (deleted && this.activeId === id) {
      const next = this.items.keys().next();
      this.activeId = next.done ? null : next.value;
    }
    return deleted;
  }

  clear(): void {
    this.items.clear();
    this.activeId = null;
  }

  listIds(): string[] {
    return Array.from(this.items.keys());
  }

  get size(): number {
    return this.items.size;
  }
}

export class FeedAdapterRegistry extends SelectablePluginRegistry<IMarketFeedAdapter> {
  constructor() {
    super('FeedAdapterRegistry');
  }

  listMcxCapable(): IMarketFeedAdapter[] {
    return this.list().filter((adapter) => adapter.supportsMcxOptionChain);
  }

  findByMinKeyCapacity(requiredKeys: number): IMarketFeedAdapter[] {
    return this.list().filter((adapter) => adapter.maxKeysPerSocket >= requiredKeys);
  }
}

export class MasterArbiterRegistry extends SelectablePluginRegistry<IMasterArbiterStrategy> {
  constructor() {
    super('MasterArbiterRegistry');
  }

  registerDefault(strategy: IMasterArbiterStrategy): this {
    return this.registerActive(strategy);
  }
}

export class StateRepositoryRegistry extends SelectablePluginRegistry<IStateRepository> {
  constructor() {
    super('StateRepositoryRegistry');
  }

  listByTier(tier: StateRepositoryTier): IStateRepository[] {
    return this.list().filter((repo) => (repo.tier ?? 'HYBRID') === tier);
  }
}

export class NotifierRegistry extends SelectablePluginRegistry<INotifier> {
  constructor() {
    super('NotifierRegistry');
  }

  listEnabled(): INotifier[] {
    return this.list().filter((notifier) => notifier.enabled !== false);
  }

  listByChannel(channel: string): INotifier[] {
    return this.list().filter((notifier) => (notifier.channel ?? 'CUSTOM') === channel);
  }

  /**
   * Fault-isolated fan-out across all enabled notifiers via Promise.allSettled.
   * Both synchronous throws and asynchronous rejections inside `notifier.send(message)`
   * are isolated so a failing notifier never prevents sibling notifiers from receiving
   * the message or leaves earlier async rejections unhandled.
   */
  async broadcast(message: NotificationMessage): Promise<NotifierDeliveryResult[]> {
    const targets = this.listEnabled();
    const outcomes = await Promise.allSettled(
      targets.map(async (notifier) => {
        await notifier.send(message);
      })
    );
    return outcomes.map((outcome, index) => {
      const notifierId = targets[index].id;
      if (outcome.status === 'fulfilled') {
        return { notifierId, ok: true };
      }
      return { notifierId, ok: false, error: formatUnknownError(outcome.reason) };
    });
  }
}

export class InstrumentScannerRegistry extends SelectablePluginRegistry<IInstrumentScanner> {
  constructor() {
    super('InstrumentScannerRegistry');
  }

  ordered(): IInstrumentScanner[] {
    return this.list().sort(
      (a, b) => normalizePriority(a.priority) - normalizePriority(b.priority)
    );
  }

  listEnabled(): IInstrumentScanner[] {
    return this.ordered().filter((scanner) => scanner.enabled !== false);
  }

  getScannersForAsset(asset: MultiAssetSpec): IInstrumentScanner[] {
    return this.listEnabled().filter((scanner) => scanner.supportsAsset(asset));
  }

  resolveScannerForAsset(asset: MultiAssetSpec): IInstrumentScanner | undefined {
    return this.getScannersForAsset(asset)[0];
  }

  listByAssetClass(assetClass: AssetClass): IInstrumentScanner[] {
    return this.listEnabled().filter((scanner) =>
      scanner.supportedAssetClasses.includes(assetClass)
    );
  }

  /**
   * Collects the deduplicated asset universe across all enabled scanners in ascending
   * priority order (highest-priority / lowest-number scanner wins on duplicate asset IDs).
   */
  collectUniverse(): MultiAssetSpec[] {
    const seen = new Set<string>();
    const universe: MultiAssetSpec[] = [];
    for (const scanner of this.listEnabled()) {
      const specs = scanner.getUniverse?.();
      if (!specs) continue;
      for (const spec of specs) {
        if (!seen.has(spec.id)) {
          seen.add(spec.id);
          universe.push(spec);
        }
      }
    }
    return universe;
  }
}

export interface V2EngineRegistries {
  readonly feedAdapters: FeedAdapterRegistry;
  readonly masterArbiters: MasterArbiterRegistry;
  readonly stateRepositories: StateRepositoryRegistry;
  readonly notifiers: NotifierRegistry;
  readonly instrumentScanners: InstrumentScannerRegistry;
}

export function createV2EngineRegistries(): V2EngineRegistries {
  return {
    feedAdapters: new FeedAdapterRegistry(),
    masterArbiters: new MasterArbiterRegistry(),
    stateRepositories: new StateRepositoryRegistry(),
    notifiers: new NotifierRegistry(),
    instrumentScanners: new InstrumentScannerRegistry(),
  };
}

export function buildV2RegistrySnapshot(registries: V2EngineRegistries): V2RegistrySnapshot {
  const activeFeedId = registries.feedAdapters.getActiveId();
  const activeArbiterId = registries.masterArbiters.getActiveId();
  const activeRepoId = registries.stateRepositories.getActiveId();
  const activeNotifierId = registries.notifiers.getActiveId();
  const activeScannerId = registries.instrumentScanners.getActiveId();

  return {
    activeIds: {
      feedAdapterId: activeFeedId,
      masterArbiterId: activeArbiterId,
      stateRepositoryId: activeRepoId,
      notifierId: activeNotifierId,
      instrumentScannerId: activeScannerId,
    },
    counts: {
      feedAdapters: registries.feedAdapters.size,
      masterArbiters: registries.masterArbiters.size,
      stateRepositories: registries.stateRepositories.size,
      notifiers: registries.notifiers.size,
      instrumentScanners: registries.instrumentScanners.size,
    },
    feedAdapters: registries.feedAdapters.list().map((adapter) => ({
      id: adapter.id,
      name: adapter.name,
      supportsMcxOptionChain: adapter.supportsMcxOptionChain,
      maxKeysPerSocket: adapter.maxKeysPerSocket,
      health: (() => {
        const h = adapter.getHealth();
        return typeof h === 'string' ? h : h.status;
      })(),
      active: adapter.id === activeFeedId,
    })),
    masterArbiters: registries.masterArbiters.list().map((strategy) => ({
      id: strategy.id,
      name: strategy.name,
      description: strategy.description ?? '',
      active: strategy.id === activeArbiterId,
    })),
    stateRepositories: registries.stateRepositories.list().map((repo) => ({
      id: repo.id,
      name: repo.name ?? repo.id,
      tier: repo.tier ?? 'HYBRID',
      active: repo.id === activeRepoId,
    })),
    notifiers: registries.notifiers.list().map((notifier) => ({
      id: notifier.id,
      name: notifier.name,
      channel: notifier.channel ?? 'CUSTOM',
      enabled: notifier.enabled !== false,
      active: notifier.id === activeNotifierId,
    })),
    instrumentScanners: registries.instrumentScanners.ordered().map((scanner) => ({
      id: scanner.id,
      name: scanner.name,
      description: scanner.description ?? '',
      priority: normalizePriority(scanner.priority),
      enabled: scanner.enabled !== false,
      supportedAssetClasses: [...scanner.supportedAssetClasses],
      universeCount: scanner.getUniverse ? scanner.getUniverse().length : 0,
      active: scanner.id === activeScannerId,
    })),
  };
}
