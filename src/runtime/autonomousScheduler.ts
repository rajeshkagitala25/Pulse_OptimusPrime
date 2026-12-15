import {
  getIstDateString,
  getIstParts,
  getIstTimeHHMM,
  getSessionStatus,
  isTradingDay,
  parseHHMMToMinutes,
} from '../core/sessionClock.ts';
import type {
  AutonomousSchedulerStatus,
  RiskBudgetConfig,
  SchedulerMilestoneId,
  SchedulerMilestoneRecord,
} from '../core/v2Types.ts';

export const SCHEDULER_MILESTONE_ORDER: readonly SchedulerMilestoneId[] = [
  'MASTER_LOAD_0845',
  'EXPIRY_PIN_0900',
  'PRE_MARKET_0908',
  'MARKET_OPEN_0915',
  'ORB_ENTRY_OPEN_0930',
  'INTRADAY_SCAN_5M',
  'AUTO_FLAT_WARNING_1510',
  'AUTO_FLAT_1518',
  'EOD_SELF_TRAIN_1531',
  'MCX_AUTO_FLAT_2315',
] as const;

export const VALID_SCHEDULER_MILESTONES: ReadonlySet<SchedulerMilestoneId> = new Set(
  SCHEDULER_MILESTONE_ORDER
);

/**
 * Milestones that initiate new market scans / entry windows and are suppressed
 * while the scheduler is paused.
 *
 * Safety & EOD milestones (`AUTO_FLAT_WARNING_1510`, `AUTO_FLAT_1518`,
 * `EOD_SELF_TRAIN_1531`, `MCX_AUTO_FLAT_2315`) are NEVER paused.
 */
const PAUSABLE_MILESTONES: ReadonlySet<SchedulerMilestoneId> = new Set<SchedulerMilestoneId>([
  'PRE_MARKET_0908',
  'ORB_ENTRY_OPEN_0930',
  'INTRADAY_SCAN_5M',
]);

interface MilestoneDefinition {
  readonly id: SchedulerMilestoneId;
  readonly defaultTimeIst: string;
  readonly label: string;
  readonly isTelemetryOnly?: boolean;
}

const MILESTONE_DEFINITIONS: readonly MilestoneDefinition[] = [
  { id: 'MASTER_LOAD_0845', defaultTimeIst: '08:45', label: 'Master Load' },
  { id: 'EXPIRY_PIN_0900', defaultTimeIst: '09:00', label: 'Expiry Pin' },
  { id: 'PRE_MARKET_0908', defaultTimeIst: '09:08', label: 'Pre-Market Scan' },
  { id: 'MARKET_OPEN_0915', defaultTimeIst: '09:15', label: 'Market Open & Warm-Up' },
  { id: 'ORB_ENTRY_OPEN_0930', defaultTimeIst: '09:30', label: 'ORB Entry Window Open' },
  {
    id: 'INTRADAY_SCAN_5M',
    defaultTimeIst: '09:30-14:45',
    label: 'Intraday 5m Auto-Scan',
    isTelemetryOnly: true,
  },
  { id: 'AUTO_FLAT_WARNING_1510', defaultTimeIst: '15:10', label: 'Auto-Flat Warning' },
  { id: 'AUTO_FLAT_1518', defaultTimeIst: '15:18', label: 'NSE/BSE Auto-Flat' },
  { id: 'EOD_SELF_TRAIN_1531', defaultTimeIst: '15:31', label: 'EOD Self-Train & Report' },
  { id: 'MCX_AUTO_FLAT_2315', defaultTimeIst: '23:15', label: 'MCX Auto-Flat' },
];

export type MilestoneHandler = (now: Date) => Promise<string | void> | string | void;

export type AutonomousSchedulerHandlers = Partial<Record<SchedulerMilestoneId, MilestoneHandler>>;

export interface AutonomousSchedulerOptions {
  readonly enabled?: boolean;
  readonly tickIntervalMs?: number;
  readonly nowProvider?: () => Date;
  readonly holidays?: ReadonlySet<string> | Iterable<string>;
  readonly getRiskConfig?: () => Partial<RiskBudgetConfig>;
  readonly handlers?: AutonomousSchedulerHandlers;
  readonly onStatusChange?: (status: AutonomousSchedulerStatus) => void;
}

export interface TriggerMilestoneOptions {
  readonly force?: boolean;
  readonly now?: Date;
}

export interface TriggerMilestoneResult {
  readonly executed: boolean;
  readonly skippedReason?: string;
  readonly status: AutonomousSchedulerStatus;
}

const MAX_AUTO_RETRIES = 3;
const RETRY_BACKOFF_MS: readonly number[] = [60_000, 120_000, 240_000];

interface MutableMilestoneState {
  status: 'PENDING' | 'COMPLETED' | 'SKIPPED' | 'ERROR';
  completedAtIso: string | null;
  detail?: string;
  errorCount: number;
  nextRetryAtMs: number;
}

/**
 * Autonomous IST Intraday Scheduler (`08:45 -> 15:31 IST` + `23:15 MCX`).
 *
 * - Idempotent per IST trading date; auto-resets on IST day rollover.
 * - Skips weekends and configured NSE holidays via `sessionClock.isTradingDay`.
 * - `.unref()`'d interval timer unconditionally cleared in `stop()` (zero leaked handles).
 * - Does NOT execute synchronous `poll()` inside `start()` (preserves fast boot & test determinism).
 * - `pause()` suppresses new entry scans while ALWAYS preserving mandatory `15:10`, `15:18`,
 *   `15:31`, and `23:15` safety/EOD sweeps.
 */
export class AutonomousScheduler {
  private readonly enabled: boolean;
  private readonly tickIntervalMs: number;
  private readonly nowProvider: () => Date;
  private readonly holidays?: ReadonlySet<string> | Iterable<string>;
  private readonly getRiskConfig?: () => Partial<RiskBudgetConfig>;
  private readonly handlers: AutonomousSchedulerHandlers;
  private readonly onStatusChange?: (status: AutonomousSchedulerStatus) => void;

  private running = false;
  private paused = false;
  private timer: NodeJS.Timeout | null = null;
  private currentIstDate: string;
  private lastScanIso: string | null = null;
  private scanCountToday = 0;
  private lastError: string | null = null;
  private readonly inFlight = new Set<SchedulerMilestoneId>();
  private readonly milestoneStates = new Map<SchedulerMilestoneId, MutableMilestoneState>();
  private completedOrder: SchedulerMilestoneId[] = [];

  constructor(options?: AutonomousSchedulerOptions) {
    this.enabled = options?.enabled ?? false;
    this.tickIntervalMs = Math.max(50, options?.tickIntervalMs ?? 15_000);
    this.nowProvider = options?.nowProvider ?? (() => new Date());
    this.holidays = options?.holidays;
    this.getRiskConfig = options?.getRiskConfig;
    this.handlers = options?.handlers ?? {};
    this.onStatusChange = options?.onStatusChange;

    this.currentIstDate = getIstDateString(this.nowProvider());
    this.resetDailyState(this.currentIstDate);
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  isRunning(): boolean {
    return this.running;
  }

  isPaused(): boolean {
    return this.paused;
  }

  /**
   * Starts the `.unref()`'d background tick loop.
   * Intentionally does NOT run a synchronous `poll()` inside `start()` so boot remains
   * instantaneous and short-lived E2E server processes are never raced by wall-clock milestones.
   */
  start(): void {
    if (this.running) return;
    this.running = true;
    this.timer = setInterval(() => {
      this.poll().catch((err) => {
        this.lastError = `POLL: ${err instanceof Error ? err.message : String(err)}`;
      });
    }, this.tickIntervalMs);
    this.timer.unref?.();
    this.emitStatus(this.nowProvider());
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    const wasRunning = this.running;
    this.running = false;
    if (wasRunning) {
      this.emitStatus(this.nowProvider());
    }
  }

  pause(): AutonomousSchedulerStatus {
    this.paused = true;
    const status = this.getStatus(this.nowProvider());
    this.onStatusChange?.(status);
    return status;
  }

  resume(): AutonomousSchedulerStatus {
    this.paused = false;
    const status = this.getStatus(this.nowProvider());
    this.onStatusChange?.(status);
    return status;
  }

  /**
   * Records a completed 5m intraday auto-scan cycle in scheduler telemetry.
   */
  recordIntradayScan(now: Date = this.nowProvider(), detail?: string): AutonomousSchedulerStatus {
    this.ensureIstDate(now);
    const istDate = getIstDateString(now);
    if (istDate !== this.currentIstDate) {
      return this.getStatus(now);
    }
    this.scanCountToday += 1;
    this.lastScanIso = now.toISOString();
    const state = this.milestoneStates.get('INTRADAY_SCAN_5M');
    if (state) {
      state.status = 'COMPLETED';
      state.completedAtIso = this.lastScanIso;
      state.detail = detail ?? `${this.scanCountToday} scans today`;
      state.errorCount = 0;
      state.nextRetryAtMs = 0;
    }
    if (!this.completedOrder.includes('INTRADAY_SCAN_5M')) {
      this.completedOrder.push('INTRADAY_SCAN_5M');
    }
    const status = this.getStatus(now);
    this.onStatusChange?.(status);
    return status;
  }

  /** Alias for `recordIntradayScan`. */
  recordScan(now: Date = this.nowProvider(), detail?: string): AutonomousSchedulerStatus {
    return this.recordIntradayScan(now, detail);
  }

  /**
   * Evaluates due IST milestones for the given timestamp (`now`).
   * Safe to invoke deterministically in unit tests or on interval ticks.
   */
  async poll(now: Date = this.nowProvider()): Promise<SchedulerMilestoneId[]> {
    this.ensureIstDate(now);
    const pollIstDate = getIstDateString(now);
    if (pollIstDate !== this.currentIstDate) {
      return [];
    }

    if (!isTradingDay(now, this.holidays)) {
      return [];
    }

    const currentMinutes = getIstParts(now).minutesSinceMidnight;
    const nowMs = now.getTime();
    const executed: SchedulerMilestoneId[] = [];

    for (const def of MILESTONE_DEFINITIONS) {
      if (this.currentIstDate !== pollIstDate) break;
      if (def.isTelemetryOnly) continue;

      const state = this.milestoneStates.get(def.id);
      if (!state || state.status === 'COMPLETED') continue;
      if (state.status === 'ERROR') {
        if (state.errorCount > MAX_AUTO_RETRIES) continue;
        if (nowMs < state.nextRetryAtMs) continue;
      }

      const targetTimeIst = this.resolveMilestoneTimeIst(def);
      const targetMinutes = parseHHMMToMinutes(targetTimeIst);
      if (currentMinutes < targetMinutes) continue;

      if (this.paused && PAUSABLE_MILESTONES.has(def.id)) {
        continue;
      }

      const res = await this.executeMilestone(def.id, now);
      if (res.executed) {
        executed.push(def.id);
      }
    }

    return executed;
  }

  /** Alias for `poll`. */
  async tick(now: Date = this.nowProvider()): Promise<SchedulerMilestoneId[]> {
    return this.poll(now);
  }

  /**
   * Manually triggers a specific milestone (used by `POST /api/v2/scheduler/trigger` and tests).
   */
  async triggerMilestone(
    milestoneId: SchedulerMilestoneId,
    options?: TriggerMilestoneOptions
  ): Promise<TriggerMilestoneResult> {
    this.ensureIstDate(this.nowProvider());
    const now = options?.now ?? this.nowProvider();
    const targetIstDate = getIstDateString(now);

    if (!VALID_SCHEDULER_MILESTONES.has(milestoneId)) {
      return {
        executed: false,
        skippedReason: `Invalid scheduler milestone "${String(milestoneId)}"`,
        status: this.getStatus(now),
      };
    }

    const force = Boolean(options?.force);

    if (!force && !isTradingDay(now, this.holidays)) {
      return {
        executed: false,
        skippedReason: 'Non-trading day (pass force: true to override)',
        status: this.getStatus(now),
      };
    }

    const isCurrentDay = targetIstDate === this.currentIstDate;
    const state = isCurrentDay ? this.milestoneStates.get(milestoneId) : undefined;
    if (isCurrentDay && !force && milestoneId !== 'INTRADAY_SCAN_5M' && state?.status === 'COMPLETED') {
      return {
        executed: false,
        skippedReason: `Milestone ${milestoneId} already completed on ${this.currentIstDate}`,
        status: this.getStatus(now),
      };
    }

    if (state) {
      state.errorCount = 0;
      state.nextRetryAtMs = 0;
    }

    return this.executeMilestone(milestoneId, now, isCurrentDay);
  }

  getStatus(now: Date = this.nowProvider()): AutonomousSchedulerStatus {
    const riskCfg = this.getRiskConfig?.();
    const istDate = getIstDateString(now);
    const istTimeHHMM = getIstTimeHHMM(now);
    const tradingDay = isTradingDay(now, this.holidays);
    const matchesCurrentDay = istDate === this.currentIstDate;

    const milestones: SchedulerMilestoneRecord[] = MILESTONE_DEFINITIONS.map((def) => {
      if (!matchesCurrentDay) {
        return {
          id: def.id,
          timeIst: this.resolveMilestoneTimeIst(def),
          label: def.label,
          completedAtIso: null,
          status: tradingDay ? 'PENDING' : 'SKIPPED',
        };
      }
      const state = this.milestoneStates.get(def.id)!;
      const effectiveStatus =
        !tradingDay && state.status === 'PENDING' ? 'SKIPPED' : state.status;
      return {
        id: def.id,
        timeIst: this.resolveMilestoneTimeIst(def),
        label: def.label,
        completedAtIso: state.completedAtIso,
        status: effectiveStatus,
        ...(state.detail !== undefined ? { detail: state.detail } : {}),
      };
    });

    const nextPending = tradingDay
      ? milestones.find((m) => m.status === 'PENDING' && m.id !== 'INTRADAY_SCAN_5M') ??
        milestones.find((m) => m.status === 'PENDING') ??
        null
      : null;

    return {
      enabled: this.enabled,
      running: this.running,
      paused: this.paused,
      istDate,
      istTimeHHMM,
      nseSessionStatus: getSessionStatus('NSE_BSE', now, riskCfg, this.holidays),
      mcxSessionStatus: getSessionStatus('MCX', now, riskCfg, this.holidays),
      lastScanIso: matchesCurrentDay ? this.lastScanIso : null,
      scanCountToday: matchesCurrentDay ? this.scanCountToday : 0,
      nextMilestone: nextPending
        ? {
            id: nextPending.id,
            timeIst: nextPending.timeIst,
            label: nextPending.label,
          }
        : null,
      completedMilestonesToday: matchesCurrentDay ? [...this.completedOrder] : [],
      milestones,
      lastError: matchesCurrentDay ? this.lastError : null,
    };
  }

  private async executeMilestone(
    milestoneId: SchedulerMilestoneId,
    now: Date,
    mutateCurrentDayState = true
  ): Promise<TriggerMilestoneResult> {
    if (this.inFlight.has(milestoneId)) {
      return {
        executed: false,
        skippedReason: `Milestone ${milestoneId} already in progress`,
        status: this.getStatus(now),
      };
    }

    this.inFlight.add(milestoneId);
    const startedIstDate = getIstDateString(now);
    const effectiveMutate = mutateCurrentDayState && startedIstDate === this.currentIstDate;
    const state = this.milestoneStates.get(milestoneId)!;

    try {
      const handler = this.handlers[milestoneId];
      const detail = handler ? await handler(now) : undefined;

      // Cross-midnight / non-current-day guard: never mutate a newer day's state or emit stale Day-1 status
      if (!effectiveMutate || this.currentIstDate !== startedIstDate) {
        return { executed: true, status: this.getStatus(this.nowProvider()) };
      }

      if (milestoneId === 'INTRADAY_SCAN_5M') {
        const status = this.recordIntradayScan(
          now,
          typeof detail === 'string' && detail.length > 0 ? detail : undefined
        );
        return { executed: true, status };
      }

      state.status = 'COMPLETED';
      state.completedAtIso = now.toISOString();
      state.detail = typeof detail === 'string' && detail.length > 0 ? detail : undefined;
      state.errorCount = 0;
      state.nextRetryAtMs = 0;
      if (!this.completedOrder.includes(milestoneId)) {
        this.completedOrder.push(milestoneId);
      }
      this.lastError = null;

      const status = this.getStatus(now);
      this.onStatusChange?.(status);
      return { executed: true, status };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (!effectiveMutate || this.currentIstDate !== startedIstDate) {
        return { executed: false, skippedReason: message, status: this.getStatus(this.nowProvider()) };
      }
      state.status = 'ERROR';
      state.detail = message;
      state.errorCount += 1;
      const backoffIdx = Math.min(state.errorCount - 1, RETRY_BACKOFF_MS.length - 1);
      state.nextRetryAtMs = now.getTime() + RETRY_BACKOFF_MS[backoffIdx];
      this.lastError = `${milestoneId}: ${message}`;
      const status = this.getStatus(now);
      this.onStatusChange?.(status);
      return { executed: false, skippedReason: message, status };
    } finally {
      this.inFlight.delete(milestoneId);
    }
  }

  private ensureIstDate(now: Date): void {
    const istDate = getIstDateString(now);
    if (istDate > this.currentIstDate) {
      this.resetDailyState(istDate);
    }
  }

  private resetDailyState(istDate: string): void {
    this.currentIstDate = istDate;
    this.lastScanIso = null;
    this.scanCountToday = 0;
    this.lastError = null;
    this.completedOrder = [];
    this.milestoneStates.clear();
    for (const def of MILESTONE_DEFINITIONS) {
      this.milestoneStates.set(def.id, {
        status: 'PENDING',
        completedAtIso: null,
        errorCount: 0,
        nextRetryAtMs: 0,
      });
    }
  }

  private resolveMilestoneTimeIst(def: MilestoneDefinition): string {
    const cfg = this.getRiskConfig?.();
    if (def.id === 'ORB_ENTRY_OPEN_0930' && cfg?.entryStartIst) {
      return cfg.entryStartIst;
    }
    if (def.id === 'INTRADAY_SCAN_5M' && (cfg?.entryStartIst || cfg?.entryEndIst)) {
      return `${cfg.entryStartIst ?? '09:30'}-${cfg.entryEndIst ?? '14:45'}`;
    }
    if (def.id === 'AUTO_FLAT_1518' && cfg?.autoFlatIst) {
      return cfg.autoFlatIst;
    }
    if (def.id === 'MCX_AUTO_FLAT_2315' && cfg?.mcxAutoFlatIst) {
      return cfg.mcxAutoFlatIst;
    }
    return def.defaultTimeIst;
  }

  private emitStatus(now: Date): void {
    if (!this.onStatusChange) return;
    this.onStatusChange(this.getStatus(now));
  }
}
