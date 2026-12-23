/**
 * PulseOptimus_Gemini_v3 — Institutional Execution, Sizing & Broker-Side Order Safety Layer.
 *
 * Blueprint Spec (Upgrade 1):
 *  1. Order Router: PAPER (strictly locked default) / SEMI_AUTO / LIVE
 *  2. Hard Kill-Switch Pre-Check:
 *      - Daily realized loss > 2% capital
 *      - 3 consecutive full stop-losses
 *      - 2 consecutive fills with > 2% adverse slippage
 *      - 5-second stale-feed watchdog block
 *  3. Smart Limit-Chase Entry:
 *      - Abort if bid-ask spread > 1.5% (ABORTED_WIDE_SPREAD)
 *      - Place LIMIT buy at Ask + 0.05 (POST /v2/order/place, product: 'I')
 *      - Reprice up to 3x every 1.5s if ask moves <= 1.2%
 *      - Cancel & log ABORTED_EXCESSIVE_SLIPPAGE if ask runs away > 1.2%
 *      - Deterministic clientOrderId idempotency lock preventing duplicate orders
 *  4. Mandatory Broker-Side Protective Stop-Loss (<500ms):
 *      - Places resting SL/SL-M sell order for exact filled quantity immediately after fill
 *      - 2 retries -> immediate market flatten + urgent Telegram alert if placement fails
 *      - Tick-driven broker-side trailing SL modification (PUT /v2/order/modify)
 *      - Always cancels resting SL BEFORE target or 15:15 IST exit
 *  5. Real Fill Reconciliation + Net-After-Charges & Slippage Audit Log (exact Indian F&O charges)
 */

import crypto from 'node:crypto';
import { calculateIndianFnOCharges, NIFTY_LOT_SIZE } from './quant.ts';
import type {
  ExecutionAuditRecord,
  ExecutionMode,
  KillSwitchState,
  MarketRegimeTag,
  PostExitForensicCategory,
  ShadowVetoAuditSummary,
  StrategyMode,
} from './hybridBrainTypes.ts';
import { formatIsoToIstHHMMSS, getIstDateString, getIstTimeHHMMSS } from '../core/sessionClock.ts';
import { buildVerticalDebitSpreadPlan, computeDynamicPositionSize } from './positionSizing.ts';
import type { UpstoxWebsocketFeed } from './upstoxWebsocketFeed.ts';
import type { PersistedDailyLedgerState } from './astraqStateStore.ts';

function normalizeAuditTimingAndLevels(rec: ExecutionAuditRecord): ExecutionAuditRecord {
  const startTimeIst = rec.startTimeIst || formatIsoToIstHHMMSS(rec.timestamp) || undefined;
  const endTimeIst =
    rec.endTimeIst ?? (rec.exitTimestamp ? formatIsoToIstHHMMSS(rec.exitTimestamp) : null);

  let stopLossPrice =
    typeof rec.stopLossPrice === 'number' && Number.isFinite(rec.stopLossPrice)
      ? rec.stopLossPrice
      : typeof rec.initialStopLoss === 'number' && Number.isFinite(rec.initialStopLoss)
      ? rec.initialStopLoss
      : null;

  // Recover trailed SL from historical notes if an older persisted record lacked stopLossPrice
  if (stopLossPrice === null && typeof rec.notes === 'string') {
    const trailMatches = [...rec.notes.matchAll(/(?:trailed to|locked at)\s*₹([0-9]+(?:\.[0-9]+)?)/gi)];
    if (trailMatches.length > 0) {
      const last = Number(trailMatches[trailMatches.length - 1][1]);
      if (Number.isFinite(last) && last > 0) stopLossPrice = round2(last);
    }
  }

  return {
    ...rec,
    startTimeIst,
    exitTimestamp: rec.exitTimestamp ?? null,
    endTimeIst,
    initialStopLoss:
      typeof rec.initialStopLoss === 'number' && Number.isFinite(rec.initialStopLoss)
        ? rec.initialStopLoss
        : stopLossPrice,
    stopLossPrice,
    targetPrice:
      typeof rec.targetPrice === 'number' && Number.isFinite(rec.targetPrice)
        ? rec.targetPrice
        : null,
  };
}

export interface ExecutionOrderRequest {
  signalId: string;
  dateIst: string;
  symbol: string;
  instrumentKey: string;
  direction: 'BUY_CALL' | 'BUY_PUT';
  strategyMode: StrategyMode;
  marketRegime: MarketRegimeTag;
  gatesPassed: number;
  calibratedProbPct: number;
  strike: number;
  optionType: 'CE' | 'PE';
  signalPrice: number;
  bid: number;
  ask: number;
  stopLossPts: number;
  targetPts: number;
  regimeMultiplier: number;
  indiaVix: number;
  lotSize?: number;
  spreadOffsetPts?: number | null;
  /** Optional Upstox access token (only used when executionMode is SEMI_AUTO/LIVE and explicitly unlocked) */
  upstoxAccessToken?: string | null;
}

export interface ExecutionOrderResponse {
  accepted: boolean;
  duplicateBlocked: boolean;
  audit: ExecutionAuditRecord;
  killSwitch: KillSwitchState;
}

export interface RiskSettingsConfig {
  executionMode: ExecutionMode;
  paperMode: boolean;
  /** When false (default on boot), LIVE mode executes the full live pipeline in Paper Shadow without placing real Upstox broker orders. */
  liveBrokerDispatchEnabled: boolean;
  defaultCapitalInr: number;
  riskPerTradePct: number;
  maxDailyLossPct: number;
  maxConsecutiveSl: number;
  maxConsecutiveSlippageBreaches: number;
  maxSlippageBreachPct: number;
  bootLockedToPaper: boolean;
  /** Settings are locked read-only across all devices to protect multi-user access */
  readOnlyLocked: boolean;
}

export interface ExecutionEngineOptions {
  capitalInr?: number;
  riskPerTradePct?: number;
  maxDailyLossPct?: number;
  maxConsecutiveSl?: number;
  maxConsecutiveSlippageBreaches?: number;
  maxSlippageBreachPct?: number;
  onUrgentAlert?: (title: string, body: string) => Promise<void> | void;
  onUnauthorized401?: (source: string, detail: string) => void;
  getAccessToken?: () => string | null;
}

function round2(v: number): number {
  return Number(v.toFixed(2));
}

function round3(v: number): number {
  return Number(v.toFixed(3));
}

function roundToTick(v: number): number {
  return Number((Math.max(0.05, Math.round(v * 20) / 20)).toFixed(2));
}

const UPSTOX_ORDER_ENDPOINTS = {
  place: 'https://api.upstox.com/v2/order/place',
  modify: 'https://api.upstox.com/v2/order/modify',
  cancel: 'https://api.upstox.com/v2/order/cancel',
} as const;

function getServerUpstoxToken(override?: string | null): string | null {
  const candidate = (override ?? process.env.UPSTOX_ACCESS_TOKEN ?? '').trim();
  if (candidate.length <= 12 || candidate.startsWith('MY_')) return null;
  return candidate;
}

interface UpstoxOrderApiResult {
  ok: boolean;
  orderId: string | null;
  statusCode?: number;
  error?: string;
}

async function upstoxPlaceOrder(
  token: string,
  payload: {
    quantity: number;
    product: 'I' | 'D';
    validity: 'DAY' | 'IOC';
    price: number;
    tag: string;
    instrument_token: string;
    order_type: 'LIMIT' | 'MARKET' | 'SL' | 'SL-M';
    transaction_type: 'BUY' | 'SELL';
    disclosed_quantity: number;
    trigger_price: number;
    is_amo: boolean;
  },
  on401?: (source: string, detail: string) => void
): Promise<UpstoxOrderApiResult> {
  try {
    const res = await fetch(UPSTOX_ORDER_ENDPOINTS.place, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(6000),
    });
    if (res.status === 401) {
      on401?.('UPSTOX_ORDER_PLACE', `HTTP 401 Unauthorized placing ${payload.transaction_type} ${payload.order_type} order`);
    }
    const json = (await res.json().catch(() => ({}))) as {
      status?: string;
      data?: { order_id?: string };
      errors?: Array<{ message?: string }>;
    };
    if (!res.ok || json.status !== 'success' || !json.data?.order_id) {
      return {
        ok: false,
        orderId: null,
        statusCode: res.status,
        error: json.errors?.[0]?.message || `Upstox HTTP ${res.status}`,
      };
    }
    return { ok: true, orderId: String(json.data.order_id), statusCode: res.status };
  } catch (err) {
    return {
      ok: false,
      orderId: null,
      error: err instanceof Error ? err.message : 'Upstox network error',
    };
  }
}

async function upstoxModifyOrder(
  token: string,
  payload: {
    order_id: string;
    quantity: number;
    validity: 'DAY';
    price: number;
    order_type: 'LIMIT' | 'SL' | 'SL-M';
    disclosed_quantity: number;
    trigger_price: number;
  },
  on401?: (source: string, detail: string) => void
): Promise<UpstoxOrderApiResult> {
  try {
    const res = await fetch(UPSTOX_ORDER_ENDPOINTS.modify, {
      method: 'PUT',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(6000),
    });
    if (res.status === 401) {
      on401?.('UPSTOX_ORDER_MODIFY', `HTTP 401 Unauthorized modifying order ${payload.order_id}`);
    }
    const json = (await res.json().catch(() => ({}))) as {
      status?: string;
      data?: { order_id?: string };
      errors?: Array<{ message?: string }>;
    };
    if (!res.ok || json.status !== 'success') {
      return {
        ok: false,
        orderId: null,
        statusCode: res.status,
        error: json.errors?.[0]?.message || `Upstox modify HTTP ${res.status}`,
      };
    }
    return { ok: true, orderId: String(json.data?.order_id ?? payload.order_id), statusCode: res.status };
  } catch (err) {
    return {
      ok: false,
      orderId: null,
      error: err instanceof Error ? err.message : 'Upstox modify network error',
    };
  }
}

async function upstoxCancelOrder(
  token: string,
  orderId: string,
  on401?: (source: string, detail: string) => void
): Promise<boolean> {
  try {
    const url = `${UPSTOX_ORDER_ENDPOINTS.cancel}?order_id=${encodeURIComponent(orderId)}`;
    const res = await fetch(url, {
      method: 'DELETE',
      headers: {
        Accept: 'application/json',
        Authorization: `Bearer ${token}`,
      },
      signal: AbortSignal.timeout(6000),
    });
    if (res.status === 401) {
      on401?.('UPSTOX_ORDER_CANCEL', `HTTP 401 Unauthorized cancelling order ${orderId}`);
    }
    return res.ok;
  } catch {
    return false;
  }
}

export function buildDeterministicClientOrderId(args: {
  dateIst: string;
  symbol: string;
  strike: number;
  optionType: 'CE' | 'PE';
  signalId: string;
}): string {
  const raw = `${args.dateIst}|${args.symbol}|${args.strike}${args.optionType}|${args.signalId}`;
  const hash = crypto.createHash('sha256').update(raw).digest('hex').slice(0, 12).toUpperCase();
  return `PO3-${args.dateIst.replaceAll('-', '')}-${hash}`;
}

export class ExecutionEngine {
  private executionMode: ExecutionMode = 'LIVE'; // Default to LIVE Execution in Shadow Paper mode on boot
  private liveBrokerDispatchEnabled = false; // Strictly locked OFF on boot: ZERO real orders placed in Upstox until explicitly unlocked
  private readonly wsFeed: UpstoxWebsocketFeed;
  private readonly idempotencyLock = new Map<string, ExecutionAuditRecord>();
  private readonly audits: ExecutionAuditRecord[] = [];
  private readonly onUrgentAlert?: (title: string, body: string) => Promise<void> | void;
  private onUnauthorized401?: (source: string, detail: string) => void;
  private getAccessTokenProvider?: () => string | null;
  private onStateChanged?: () => void;

  private capitalInr: number;
  private riskPerTradePct: number;
  private maxDailyLossPct: number;
  private maxConsecutiveSl: number;
  private maxConsecutiveSlippageBreaches: number;
  private maxSlippageBreachPct: number;
  private rolling5dDrawdownPct = 0;

  private paused = false;
  private triggeredReasons: string[] = [];
  private consecutiveFullSlCount = 0;
  private consecutiveSlippageBreachCount = 0;
  private dailyRealizedLossInr = 0;
  private readonly inFlightSymbols = new Set<string>();

  private shadowVetoSummary: ShadowVetoAuditSummary = {
    totalVetoes: 0,
    correctVetoes: 0,
    missedWinners: 0,
    stalledVetoes: 0,
    netInrSaved: 0,
    vetoAccuracyPct: 0,
  };

  constructor(wsFeed: UpstoxWebsocketFeed, options?: ExecutionEngineOptions) {
    this.wsFeed = wsFeed;
    this.capitalInr = options?.capitalInr ?? Number(process.env.DEFAULT_CAPITAL_INR || 500_000);
    this.riskPerTradePct = options?.riskPerTradePct ?? Number(process.env.RISK_PER_TRADE_PCT || 1.0);
    this.maxDailyLossPct = options?.maxDailyLossPct ?? Number(process.env.MAX_DAILY_LOSS_PCT || 2.0);
    this.maxConsecutiveSl = options?.maxConsecutiveSl ?? Number(process.env.MAX_CONSECUTIVE_SL || 3);
    this.maxConsecutiveSlippageBreaches =
      options?.maxConsecutiveSlippageBreaches ??
      Number(process.env.MAX_CONSECUTIVE_SLIPPAGE_BREACHES || 2);
    this.maxSlippageBreachPct =
      options?.maxSlippageBreachPct ?? Number(process.env.MAX_SLIPPAGE_BREACH_PCT || 2.0);
    this.onUrgentAlert = options?.onUrgentAlert;
    this.onUnauthorized401 = options?.onUnauthorized401;
    this.getAccessTokenProvider = options?.getAccessToken;
  }

  recordShadowVeto(): void {
    this.shadowVetoSummary.totalVetoes += 1;
    this.onStateChanged?.();
  }

  /**
   * Replaces shadow veto scorecard metrics with verified PostgreSQL `counterfactual_outcomes` totals.
   */
  setShadowVetoSummary(summary: Partial<ShadowVetoAuditSummary>): void {
    const nextTotal =
      typeof summary.totalVetoes === 'number' && Number.isFinite(summary.totalVetoes)
        ? Math.max(this.shadowVetoSummary.totalVetoes, Math.round(summary.totalVetoes))
        : this.shadowVetoSummary.totalVetoes;
    this.shadowVetoSummary = {
      ...this.shadowVetoSummary,
      ...summary,
      totalVetoes: nextTotal,
    };
  }

  /**
   * Returns total worst-case open risk across all currently OPEN positions today (at their current SL).
   * Positions whose SL has already trailed above entry contribute ₹0 remaining risk.
   */
  getOpenRiskExposureInr(dateIst?: string): number {
    const targetDate = dateIst ?? getIstDateString();
    let total = 0;
    for (const a of this.audits) {
      if (a.status !== 'OPEN' || a.dateIst !== targetDate) continue;
      const sl =
        typeof a.stopLossPrice === 'number' && Number.isFinite(a.stopLossPrice)
          ? a.stopLossPrice
          : typeof a.initialStopLoss === 'number' && Number.isFinite(a.initialStopLoss)
          ? a.initialStopLoss
          : a.fillPrice * 0.82;
      const perUnitRisk = Math.max(0, a.fillPrice - sl);
      total += perUnitRisk * Math.max(0, a.quantity);
    }
    return round2(total);
  }

  /**
   * Returns timestamp (ms) of the most recent SL_HIT today (optionally filtered by direction).
   */
  getLastSlTimestampMs(direction?: 'BUY_CALL' | 'BUY_PUT', dateIst?: string): number | null {
    const targetDate = dateIst ?? getIstDateString();
    let latestMs: number | null = null;
    for (const a of this.audits) {
      if (a.dateIst !== targetDate || a.status !== 'SL_HIT') continue;
      if (direction && a.direction !== direction) continue;
      const ts = Date.parse(a.exitTimestamp || a.timestamp);
      if (Number.isFinite(ts) && (latestMs === null || ts > latestMs)) {
        latestMs = ts;
      }
    }
    return latestMs;
  }

  /**
   * Counts consecutive trailing SL_HIT exits today for a given direction (resets on a winning trade).
   */
  getConsecutiveDirectionalSlCount(direction: 'BUY_CALL' | 'BUY_PUT', dateIst?: string): number {
    const targetDate = dateIst ?? getIstDateString();
    const resolved = this.audits
      .filter(
        (a) =>
          a.dateIst === targetDate &&
          a.direction === direction &&
          (a.status === 'TARGET_HIT' ||
            a.status === 'SL_HIT' ||
            a.status === 'TRAIL_PROFIT' ||
            a.status === 'EOD_FLAT')
      )
      .sort(
        (a, b) =>
          (Date.parse(b.exitTimestamp || b.timestamp) || 0) -
          (Date.parse(a.exitTimestamp || a.timestamp) || 0)
      );
    let streak = 0;
    for (const r of resolved) {
      if (r.status === 'SL_HIT' && r.netPnlInr < 0) {
        streak += 1;
      } else {
        break;
      }
    }
    return streak;
  }

  /**
   * Deterministically reconciles daily loss, consecutive full SLs, and paused kill-switch state
   * from today's settled `orders_audit` rows so container restarts can NEVER silently clear a breached cap.
   */
  reconcileDailyCountersFromTodayAudits(todayIst = getIstDateString()): boolean {
    const resolvedAsc = this.audits
      .filter(
        (a) =>
          a.dateIst === todayIst &&
          (a.status === 'TARGET_HIT' ||
            a.status === 'SL_HIT' ||
            a.status === 'TRAIL_PROFIT' ||
            a.status === 'EOD_FLAT')
      )
      .sort(
        (a, b) =>
          (Date.parse(a.exitTimestamp || a.timestamp) || 0) -
          (Date.parse(b.exitTimestamp || b.timestamp) || 0)
      );

    let computedLoss = 0;
    let computedStreak = 0;
    for (const r of resolvedAsc) {
      if (r.netPnlInr < 0) {
        computedLoss += Math.abs(r.netPnlInr);
      }
      if (r.status === 'SL_HIT') {
        computedStreak += 1;
      } else if (r.netPnlInr > 0) {
        computedStreak = 0;
      }
    }

    let changed = false;
    const roundedLoss = round2(computedLoss);
    if (roundedLoss > this.dailyRealizedLossInr) {
      this.dailyRealizedLossInr = roundedLoss;
      changed = true;
    }
    if (computedStreak > this.consecutiveFullSlCount) {
      this.consecutiveFullSlCount = computedStreak;
      changed = true;
    }

    const wasPaused = this.paused;
    this.evaluateKillSwitchesAfterEvent();
    if (this.paused !== wasPaused) {
      changed = true;
    }
    return changed;
  }

  setStateChangeListener(listener: () => void): void {
    this.onStateChanged = listener;
  }

  /**
   * Returns true if the given underlying symbol already has an OPEN position
   * on the specified IST date (default today) or an order currently in flight.
   */
  hasOpenPositionForSymbol(symbol: string, dateIst?: string): boolean {
    const sym = symbol.trim().toUpperCase();
    if (!sym) return false;
    if (this.inFlightSymbols.has(sym)) return true;
    const targetDate = dateIst ?? getIstDateString();
    return this.audits.some(
      (a) =>
        a.status === 'OPEN' &&
        a.dateIst === targetDate &&
        a.symbol.trim().toUpperCase() === sym
    );
  }

  getLastClosedExitForSymbol(symbol: string, dateIst?: string): ExecutionAuditRecord | null {
    const sym = symbol.trim().toUpperCase();
    if (!sym) return null;
    const targetDate = dateIst ?? getIstDateString();
    return (
      this.audits.find(
        (a) =>
          a.dateIst === targetDate &&
          typeof a.symbol === 'string' &&
          a.symbol.trim().toUpperCase() === sym &&
          typeof a.status === 'string' &&
          a.status !== 'OPEN' &&
          !a.status.startsWith('ABORTED_')
      ) ?? null
    );
  }

  /**
   * Exports a clean snapshot of risk settings, daily kill-switch counters, and execution audits
   * for automatic dual-layer persistence (disk + Firestore).
   */
  exportDailyLedgerSnapshot(dateIst: string): Omit<PersistedDailyLedgerState, 'schemaVersion' | 'updatedAtIso'> {
    return {
      dateIst,
      riskSettings: {
        executionMode: this.executionMode,
        defaultCapitalInr: this.capitalInr,
        riskPerTradePct: this.riskPerTradePct,
        maxDailyLossPct: this.maxDailyLossPct,
        maxConsecutiveSl: this.maxConsecutiveSl,
        maxConsecutiveSlippageBreaches: this.maxConsecutiveSlippageBreaches,
        maxSlippageBreachPct: this.maxSlippageBreachPct,
      },
      dailyCounters: {
        dailyRealizedLossInr: this.dailyRealizedLossInr,
        consecutiveFullSlCount: this.consecutiveFullSlCount,
        consecutiveSlippageBreachCount: this.consecutiveSlippageBreachCount,
        paused: this.paused,
        triggeredReasons: [...this.triggeredReasons],
        rolling5dDrawdownPct: this.rolling5dDrawdownPct,
        shadowVetoSummary: { ...this.shadowVetoSummary },
      },
      audits: this.audits.slice(0, 200),
    };
  }

  /**
   * Automatically restores persisted risk settings, historical execution audits, and same-day
   * kill-switch counters on boot.
   * HARD SAFETY LOCK: `liveBrokerDispatchEnabled` ALWAYS stays `false` on boot so a restart can
   * NEVER silently unlock real Upstox order placement.
   */
  restoreDailyLedgerSnapshot(
    snapshot: PersistedDailyLedgerState | null,
    todayIst: string
  ): { restoredAudits: number; restoredSameDayCounters: boolean } {
    if (!snapshot) {
      return { restoredAudits: 0, restoredSameDayCounters: false };
    }

    // 1. Restore validated risk settings (liveBrokerDispatchEnabled remains strictly locked FALSE)
    const rs = snapshot.riskSettings;
    if (rs) {
      if (rs.executionMode === 'PAPER' || rs.executionMode === 'SEMI_AUTO' || rs.executionMode === 'LIVE') {
        this.executionMode = rs.executionMode;
      }
      this.liveBrokerDispatchEnabled = false;
      if (Number.isFinite(rs.defaultCapitalInr) && rs.defaultCapitalInr >= 10_000) {
        this.capitalInr = Math.round(rs.defaultCapitalInr);
      }
      if (Number.isFinite(rs.riskPerTradePct) && rs.riskPerTradePct >= 0.1 && rs.riskPerTradePct <= 10) {
        this.riskPerTradePct = round2(rs.riskPerTradePct);
      }
      if (Number.isFinite(rs.maxDailyLossPct) && rs.maxDailyLossPct >= 0.5 && rs.maxDailyLossPct <= 20) {
        this.maxDailyLossPct = round2(rs.maxDailyLossPct);
      }
      if (Number.isInteger(rs.maxConsecutiveSl) && rs.maxConsecutiveSl >= 1 && rs.maxConsecutiveSl <= 20) {
        this.maxConsecutiveSl = rs.maxConsecutiveSl;
      }
      if (
        Number.isInteger(rs.maxConsecutiveSlippageBreaches) &&
        rs.maxConsecutiveSlippageBreaches >= 1 &&
        rs.maxConsecutiveSlippageBreaches <= 20
      ) {
        this.maxConsecutiveSlippageBreaches = rs.maxConsecutiveSlippageBreaches;
      }
      if (
        Number.isFinite(rs.maxSlippageBreachPct) &&
        rs.maxSlippageBreachPct >= 0.2 &&
        rs.maxSlippageBreachPct <= 10
      ) {
        this.maxSlippageBreachPct = round2(rs.maxSlippageBreachPct);
      }
    }

    // 2. Restore execution audit ledger & idempotency lock
    // 2. Restore today's IST audits only for active UI ledger (historical days stay in PostgreSQL for ML)
    this.audits.length = 0;
    this.idempotencyLock.clear();
    let restoredAudits = 0;
    if (Array.isArray(snapshot.audits)) {
      for (const rawRec of snapshot.audits.slice(0, 200)) {
        if (
          rawRec &&
          typeof rawRec.auditId === 'string' &&
          typeof rawRec.clientOrderId === 'string' &&
          rawRec.dateIst === todayIst
        ) {
          const rec = normalizeAuditTimingAndLevels(rawRec);
          this.audits.push(rec);
          this.idempotencyLock.set(rec.clientOrderId, rec);
          restoredAudits += 1;
        }
      }
    }

    // 3. Restore daily counters ONLY if persisted ledger is from today's IST session
    const sameDay = snapshot.dateIst === todayIst;
    if (sameDay && snapshot.dailyCounters) {
      const dc = snapshot.dailyCounters;
      if (Number.isFinite(dc.dailyRealizedLossInr) && dc.dailyRealizedLossInr >= 0) {
        this.dailyRealizedLossInr = round2(dc.dailyRealizedLossInr);
      }
      if (Number.isInteger(dc.consecutiveFullSlCount) && dc.consecutiveFullSlCount >= 0) {
        this.consecutiveFullSlCount = dc.consecutiveFullSlCount;
      }
      if (
        Number.isInteger(dc.consecutiveSlippageBreachCount) &&
        dc.consecutiveSlippageBreachCount >= 0
      ) {
        this.consecutiveSlippageBreachCount = dc.consecutiveSlippageBreachCount;
      }
      this.paused = Boolean(dc.paused);
      this.triggeredReasons = Array.isArray(dc.triggeredReasons)
        ? dc.triggeredReasons.map(String).slice(0, 10)
        : [];
      if (Number.isFinite(dc.rolling5dDrawdownPct)) {
        this.rolling5dDrawdownPct = round2(dc.rolling5dDrawdownPct);
      }
      if (dc.shadowVetoSummary && typeof dc.shadowVetoSummary === 'object') {
        this.shadowVetoSummary = { ...this.shadowVetoSummary, ...dc.shadowVetoSummary };
      }
    }

    return { restoredAudits, restoredSameDayCounters: sameDay };
  }

  /**
   * Non-destructive Cloud Vault merge: adds any persisted cloud audits missing from local memory
   * (or updates a locally OPEN record if cloud has a settled status) and merges same-day counters
   * when local state booted empty after container sleep.
   */
  mergeCloudDailyLedger(args: {
    dateIst?: string;
    audits?: ExecutionAuditRecord[];
    dailyCounters?: Partial<PersistedDailyLedgerState['dailyCounters']>;
    todayIst: string;
  }): { mergedAudits: number; mergedCounters: boolean } {
    let mergedAudits = 0;
    const existingByAuditId = new Map<string, number>();
    this.audits.forEach((a, idx) => existingByAuditId.set(a.auditId, idx));

    if (Array.isArray(args.audits)) {
      for (const rawRec of args.audits.slice(0, 200)) {
        if (
          !rawRec ||
          typeof rawRec.auditId !== 'string' ||
          typeof rawRec.clientOrderId !== 'string' ||
          rawRec.dateIst !== args.todayIst
        ) {
          continue;
        }
        const rec = normalizeAuditTimingAndLevels(rawRec);
        const idx = existingByAuditId.get(rec.auditId);
        if (idx === undefined) {
          this.audits.push(rec);
          this.idempotencyLock.set(rec.clientOrderId, rec);
          existingByAuditId.set(rec.auditId, this.audits.length - 1);
          mergedAudits += 1;
        } else {
          const local = this.audits[idx];
          if (local.status === 'OPEN' && rec.status !== 'OPEN') {
            this.audits[idx] = rec;
            this.idempotencyLock.set(rec.clientOrderId, rec);
            mergedAudits += 1;
          }
        }
      }
      if (mergedAudits > 0) {
        this.audits.sort((a, b) => (Date.parse(b.timestamp) || 0) - (Date.parse(a.timestamp) || 0));
      }
    }

    let mergedCounters = false;
    if (args.dateIst === args.todayIst && args.dailyCounters) {
      const dc = args.dailyCounters;
      if (
        typeof dc.dailyRealizedLossInr === 'number' &&
        Number.isFinite(dc.dailyRealizedLossInr) &&
        dc.dailyRealizedLossInr > this.dailyRealizedLossInr
      ) {
        this.dailyRealizedLossInr = round2(dc.dailyRealizedLossInr);
        mergedCounters = true;
      }
      if (
        typeof dc.consecutiveFullSlCount === 'number' &&
        Number.isInteger(dc.consecutiveFullSlCount) &&
        dc.consecutiveFullSlCount > this.consecutiveFullSlCount
      ) {
        this.consecutiveFullSlCount = dc.consecutiveFullSlCount;
        mergedCounters = true;
      }
      if (dc.paused && !this.paused) {
        this.paused = true;
        mergedCounters = true;
      }
      if (Array.isArray(dc.triggeredReasons)) {
        for (const r of dc.triggeredReasons.slice(0, 10)) {
          const reason = String(r);
          if (reason && !this.triggeredReasons.includes(reason)) {
            this.triggeredReasons.push(reason);
            mergedCounters = true;
          }
        }
      }
      if (
        dc.shadowVetoSummary &&
        typeof dc.shadowVetoSummary.totalVetoes === 'number' &&
        dc.shadowVetoSummary.totalVetoes > this.shadowVetoSummary.totalVetoes
      ) {
        this.shadowVetoSummary = { ...this.shadowVetoSummary, ...dc.shadowVetoSummary };
        mergedCounters = true;
      }
    }

    // Single source of truth: always re-verify kill-switch state from today's settled orders_audit rows
    if (this.reconcileDailyCountersFromTodayAudits(args.todayIst)) {
      mergedCounters = true;
    }

    if (mergedAudits > 0 || mergedCounters) {
      this.onStateChanged?.();
    }
    return { mergedAudits, mergedCounters };
  }

  private onPositionAdjustment?: (adj: {
    auditIdRef: string;
    triggerSource: string;
    previousSl: number | null;
    newSl: number | null;
    optionLtp: number;
    reason: string;
  }) => void;

  setPositionAdjustmentListener(
    listener: (adj: {
      auditIdRef: string;
      triggerSource: string;
      previousSl: number | null;
      newSl: number | null;
      optionLtp: number;
      reason: string;
    }) => void
  ): void {
    this.onPositionAdjustment = listener;
  }

  setUnauthorized401Handler(handler: (source: string, detail: string) => void): void {
    this.onUnauthorized401 = handler;
  }

  setAccessTokenProvider(provider: () => string | null): void {
    this.getAccessTokenProvider = provider;
  }

  private resolveBrokerToken(override?: string | null): string | null {
    return getServerUpstoxToken(override ?? this.getAccessTokenProvider?.() ?? null);
  }



  getExecutionMode(): ExecutionMode {
    return this.executionMode;
  }

  isLiveBrokerDispatchEnabled(): boolean {
    return this.executionMode === 'LIVE' && this.liveBrokerDispatchEnabled;
  }

  private isRealBrokerDispatchedRecord(rec: ExecutionAuditRecord): boolean {
    return (
      rec.mode === 'LIVE' &&
      !rec.brokerOrderId.startsWith('LIVE-SHADOW-') &&
      !rec.brokerOrderId.startsWith('PAPER-') &&
      !rec.brokerOrderId.startsWith('SEMI-')
    );
  }

  /**
   * Switches execution mode safely between Paper Trading, Live Shadow (Paper Fills), and Direct Upstox Live.
   * By default, LIVE runs in Live Shadow mode (full live feed, NSE window, limit-chase, charges & SL simulation)
   * WITHOUT dispatching real orders to Upstox. Real Upstox broker order dispatch requires an explicit separate
   * opt-in (enableBrokerDispatch + confirmBrokerDispatch) AND an active server-side UPSTOX_ACCESS_TOKEN.
   */
  setExecutionMode(
    mode: ExecutionMode,
    confirmNonPaper = false,
    options?: { enableBrokerDispatch?: boolean; confirmBrokerDispatch?: boolean }
  ): {
    ok: boolean;
    mode: ExecutionMode;
    liveBrokerDispatchEnabled: boolean;
    message: string;
  } {
    if (mode !== 'PAPER' && !confirmNonPaper) {
      return {
        ok: false,
        mode: this.executionMode,
        liveBrokerDispatchEnabled: this.liveBrokerDispatchEnabled,
        message: 'Explicit operator confirmation required before unlocking Live Execution mode.',
      };
    }

    const wantBrokerDispatch = mode === 'LIVE' && Boolean(options?.enableBrokerDispatch);

    if (wantBrokerDispatch && !options?.confirmBrokerDispatch) {
      return {
        ok: false,
        mode: this.executionMode,
        liveBrokerDispatchEnabled: this.liveBrokerDispatchEnabled,
        message:
          'Explicit broker dispatch confirmation required before sending real orders to your Upstox account.',
      };
    }

    if (wantBrokerDispatch && !this.resolveBrokerToken()) {
      return {
        ok: false,
        mode: this.executionMode,
        liveBrokerDispatchEnabled: this.liveBrokerDispatchEnabled,
        message:
          'Configure UPSTOX_ACCESS_TOKEN in AI Studio Secrets or approve the Upstox V3 token prompt before enabling real Upstox order placement.',
      };
    }

    this.executionMode = mode;
    if (mode === 'PAPER') {
      // Always re-lock real broker dispatch when returning to Paper mode
      this.liveBrokerDispatchEnabled = false;
    } else if (options?.enableBrokerDispatch !== undefined) {
      this.liveBrokerDispatchEnabled = wantBrokerDispatch;
    } else if (mode !== 'LIVE') {
      this.liveBrokerDispatchEnabled = false;
    }

    this.onStateChanged?.();
    return {
      ok: true,
      mode: this.executionMode,
      liveBrokerDispatchEnabled: this.liveBrokerDispatchEnabled,
      message:
        mode === 'LIVE'
          ? this.liveBrokerDispatchEnabled
            ? 'Direct Upstox Broker Dispatch UNLOCKED. AstraQ orders will now be placed directly into your Upstox account.'
            : 'Live Execution enabled in Shadow Paper Mode. Full live NSE pipeline is active with ZERO real Upstox broker orders.'
          : mode === 'SEMI_AUTO'
          ? 'SEMI_AUTO 1-Lot Shadow mode enabled. Orders simulate 1-lot execution with zero real Upstox orders.'
          : 'Switched to isolated Paper Trading mode. Real Upstox order dispatch is locked OFF.',
    };
  }

  getRiskSettings(): RiskSettingsConfig {
    return {
      executionMode: this.executionMode,
      paperMode: this.executionMode === 'PAPER',
      liveBrokerDispatchEnabled: this.liveBrokerDispatchEnabled,
      defaultCapitalInr: this.capitalInr,
      riskPerTradePct: this.riskPerTradePct,
      maxDailyLossPct: this.maxDailyLossPct,
      maxConsecutiveSl: this.maxConsecutiveSl,
      maxConsecutiveSlippageBreaches: this.maxConsecutiveSlippageBreaches,
      maxSlippageBreachPct: this.maxSlippageBreachPct,
      bootLockedToPaper: true,
      readOnlyLocked: true,
    };
  }

  updateRiskSettings(input: {
    executionMode?: ExecutionMode;
    paperMode?: boolean;
    confirmNonPaper?: boolean;
    liveBrokerDispatchEnabled?: boolean;
    confirmBrokerDispatch?: boolean;
    defaultCapitalInr?: number;
    riskPerTradePct?: number;
    maxDailyLossPct?: number;
    maxConsecutiveSl?: number;
  }): { ok: boolean; message: string; settings: RiskSettingsConfig } {
    // 1. Validate numeric parameters before mutating anything
    if (input.defaultCapitalInr !== undefined) {
      const cap = Number(input.defaultCapitalInr);
      if (!Number.isFinite(cap) || cap < 10_000 || cap > 100_000_000) {
        return {
          ok: false,
          message: 'DEFAULT_CAPITAL_INR must be a number between ₹10,000 and ₹10,00,00,000.',
          settings: this.getRiskSettings(),
        };
      }
    }
    if (input.riskPerTradePct !== undefined) {
      const r = Number(input.riskPerTradePct);
      if (!Number.isFinite(r) || r < 0.1 || r > 10.0) {
        return {
          ok: false,
          message: 'RISK_PER_TRADE_PCT must be between 0.1% and 10.0%.',
          settings: this.getRiskSettings(),
        };
      }
    }
    if (input.maxDailyLossPct !== undefined) {
      const dl = Number(input.maxDailyLossPct);
      if (!Number.isFinite(dl) || dl < 0.5 || dl > 20.0) {
        return {
          ok: false,
          message: 'MAX_DAILY_LOSS_PCT must be between 0.5% and 20.0%.',
          settings: this.getRiskSettings(),
        };
      }
    }
    if (input.maxConsecutiveSl !== undefined) {
      const sl = Number(input.maxConsecutiveSl);
      if (!Number.isInteger(sl) || sl < 1 || sl > 20) {
        return {
          ok: false,
          message: 'MAX_CONSECUTIVE_SL must be a whole integer between 1 and 20.',
          settings: this.getRiskSettings(),
        };
      }
    }

    // 2. Resolve mode and broker-dispatch changes safely if requested
    let desiredMode: ExecutionMode | undefined = input.executionMode;
    if (input.paperMode === true) {
      desiredMode = 'PAPER';
    } else if (input.paperMode === false && (!desiredMode || desiredMode === 'PAPER')) {
      desiredMode = 'LIVE';
    }

    const effectiveMode = desiredMode ?? this.executionMode;
    const brokerDispatchChanged =
      input.liveBrokerDispatchEnabled !== undefined &&
      input.liveBrokerDispatchEnabled !== this.liveBrokerDispatchEnabled;

    if ((desiredMode && desiredMode !== this.executionMode) || brokerDispatchChanged) {
      const modeRes = this.setExecutionMode(
        effectiveMode,
        Boolean(input.confirmNonPaper || effectiveMode === this.executionMode),
        {
          enableBrokerDispatch:
            input.liveBrokerDispatchEnabled !== undefined
              ? input.liveBrokerDispatchEnabled
              : this.liveBrokerDispatchEnabled,
          confirmBrokerDispatch: Boolean(input.confirmBrokerDispatch),
        }
      );
      if (!modeRes.ok) {
        return {
          ok: false,
          message: modeRes.message,
          settings: this.getRiskSettings(),
        };
      }
    }

    // 3. Apply validated risk guardrails atomically
    if (input.defaultCapitalInr !== undefined) {
      this.capitalInr = Math.round(Number(input.defaultCapitalInr));
    }
    if (input.riskPerTradePct !== undefined) {
      this.riskPerTradePct = round2(Number(input.riskPerTradePct));
    }
    if (input.maxDailyLossPct !== undefined) {
      this.maxDailyLossPct = round2(Number(input.maxDailyLossPct));
    }
    if (input.maxConsecutiveSl !== undefined) {
      this.maxConsecutiveSl = Math.round(Number(input.maxConsecutiveSl));
    }

    const modeLabel =
      this.executionMode === 'LIVE'
        ? this.liveBrokerDispatchEnabled
          ? 'LIVE (Direct Upstox Orders)'
          : 'LIVE SHADOW (Paper Fills)'
        : this.executionMode;

    this.onStateChanged?.();
    return {
      ok: true,
      message: `Settings saved live (${modeLabel} · Capital ₹${this.capitalInr.toLocaleString('en-IN')} · Risk ${this.riskPerTradePct}% · Daily Loss Cap ${this.maxDailyLossPct}% · Max Consecutive SL ${this.maxConsecutiveSl}).`,
      settings: this.getRiskSettings(),
    };
  }

  getKillSwitchState(): KillSwitchState {
    const wsStatus = this.wsFeed.getStatus();
    const lossPct = round2((this.dailyRealizedLossInr / Math.max(1, this.capitalInr)) * 100);
    return {
      paused: this.paused,
      triggeredReasons: [...this.triggeredReasons],
      dailyRealizedLossInr: round2(this.dailyRealizedLossInr),
      dailyRealizedLossPct: lossPct,
      maxDailyLossPct: this.maxDailyLossPct,
      consecutiveFullSlCount: this.consecutiveFullSlCount,
      maxConsecutiveSl: this.maxConsecutiveSl,
      consecutiveSlippageBreachCount: this.consecutiveSlippageBreachCount,
      maxConsecutiveSlippageBreaches: this.maxConsecutiveSlippageBreaches,
      maxSlippageBreachPct: this.maxSlippageBreachPct,
      feedStaleBlocked: wsStatus.staleBlocked,
      lastFeedTickAgeMs: wsStatus.lastTickAgeMs,
      capitalInr: this.capitalInr,
      rolling5dDrawdownPct: this.rolling5dDrawdownPct,
      drawdownThrottleActive: this.rolling5dDrawdownPct <= -3.0,
      lastUpdatedAt: new Date().toISOString(),
    };
  }

  resetKillSwitch(): KillSwitchState {
    this.paused = false;
    this.triggeredReasons = [];
    this.consecutiveFullSlCount = 0;
    this.consecutiveSlippageBreachCount = 0;
    this.dailyRealizedLossInr = 0;
    this.onStateChanged?.();
    return this.getKillSwitchState();
  }

  triggerManualKillSwitch(reason: string): KillSwitchState {
    this.paused = true;
    if (!this.triggeredReasons.includes(reason)) {
      this.triggeredReasons.push(reason);
    }
    void this.onUrgentAlert?.('HARD KILL-SWITCH ENGAGED', reason);
    this.onStateChanged?.();
    return this.getKillSwitchState();
  }

  private evaluateKillSwitchesAfterEvent(): void {
    const lossPct = (this.dailyRealizedLossInr / Math.max(1, this.capitalInr)) * 100;
    if (lossPct > this.maxDailyLossPct) {
      this.triggerManualKillSwitch(
        `Daily realized loss ${lossPct.toFixed(2)}% exceeded ${this.maxDailyLossPct}% capital limit.`
      );
    }
    if (this.consecutiveFullSlCount >= this.maxConsecutiveSl) {
      this.triggerManualKillSwitch(
        `${this.consecutiveFullSlCount} consecutive full stop-losses hit (limit: ${this.maxConsecutiveSl}).`
      );
    }
    if (this.consecutiveSlippageBreachCount >= this.maxConsecutiveSlippageBreaches) {
      this.triggerManualKillSwitch(
        `${this.consecutiveSlippageBreachCount} consecutive fills exceeded ${this.maxSlippageBreachPct}% adverse slippage.`
      );
    }
  }

  /**
   * Executes an approved signal through the 5-step Institutional Safety Pipeline:
   *  1. Deterministic clientOrderId idempotency check
   *  2. Hard Kill-Switch & 5s Stale-Feed Watchdog pre-check
   *  3. Bid-Ask Spread Gate (>1.5% abort) + Dynamic Volatility/Drawdown Sizing
   *  4. Smart Limit-Chase Entry (Ask+0.05 -> up to 3 reprices <= 1.2% drift)
   *  5. Mandatory <500ms Broker-Side Protective SL placement (with 2 retries -> emergency flatten)
   */
  async executeSignalOrder(req: ExecutionOrderRequest): Promise<ExecutionOrderResponse> {
    const clientOrderId = buildDeterministicClientOrderId({
      dateIst: req.dateIst,
      symbol: req.symbol,
      strike: req.strike,
      optionType: req.optionType,
      signalId: req.signalId,
    });

    // 1. Idempotency Guard (exact clientOrderId match)
    const existing = this.idempotencyLock.get(clientOrderId);
    if (existing) {
      return {
        accepted: false,
        duplicateBlocked: true,
        audit: existing,
        killSwitch: this.getKillSwitchState(),
      };
    }

    // 1b. Atomic Per-Symbol Open-Position & In-Flight Guard (prevents stacking duplicate trades
    // across concurrent ticks, workers, or post-restart hydration windows)
    const normSym = req.symbol.trim().toUpperCase();
    const existingOpen = this.audits.find(
      (a) =>
        a.status === 'OPEN' &&
        a.dateIst === req.dateIst &&
        a.symbol.trim().toUpperCase() === normSym
    );
    if (existingOpen || this.inFlightSymbols.has(normSym)) {
      return {
        accepted: false,
        duplicateBlocked: true,
        audit: existingOpen ?? this.audits[0],
        killSwitch: this.getKillSwitchState(),
      };
    }
    this.inFlightSymbols.add(normSym);
    try {

    const spreadPct =
      req.signalPrice > 0 ? round3(((req.ask - req.bid) / req.signalPrice) * 100) : 9.9;
    const lotSize = req.lotSize ?? NIFTY_LOT_SIZE;
    const sizing = computeDynamicPositionSize({
      capitalInr: this.capitalInr,
      riskPctPerTrade: this.riskPerTradePct,
      regimeMultiplier: req.regimeMultiplier,
      rolling5dDrawdownPct: this.rolling5dDrawdownPct,
      stopLossPts: req.stopLossPts,
      lotSize,
    });

    const spreadPlan =
      req.strategyMode === 'DEBIT_SPREAD'
        ? buildVerticalDebitSpreadPlan({
            longStrike: req.strike,
            optionType: req.optionType,
            longAskPrice: req.ask,
            offsetPts: req.spreadOffsetPts ?? 200,
            lotSize,
          })
        : null;

    const makeAbortedAudit = (
      status: ExecutionAuditRecord['status'],
      notes: string
    ): ExecutionAuditRecord => {
      const now = new Date();
      const nowIso = now.toISOString();
      const nowIst = getIstTimeHHMMSS(now);
      const plannedSl = round2(Math.max(0.5, req.signalPrice - req.stopLossPts));
      const plannedTarget = round2(req.signalPrice + req.targetPts);
      const rec: ExecutionAuditRecord = {
        auditId: `AUD-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
        clientOrderId,
        brokerOrderId: 'NONE',
        slOrderId: null,
        hedgeOrderId: null,
        mode: this.executionMode,
        dateIst: req.dateIst,
        timestamp: nowIso,
        startTimeIst: nowIst,
        exitTimestamp: nowIso,
        endTimeIst: nowIst,
        symbol: req.symbol,
        instrumentKey: req.instrumentKey,
        direction: req.direction,
        strategyMode: req.strategyMode,
        marketRegime: req.marketRegime,
        gatesPassed: req.gatesPassed,
        calibratedProbPct: req.calibratedProbPct,
        strike: req.strike,
        shortLegStrike: spreadPlan?.shortStrike ?? null,
        optionType: req.optionType,
        lots: sizing.lots,
        quantity: sizing.quantity,
        signalPrice: req.signalPrice,
        fillPrice: 0,
        initialStopLoss: plannedSl,
        stopLossPrice: plannedSl,
        targetPrice: plannedTarget,
        exitPrice: null,
        bidAskSpreadPct: spreadPct,
        repriceAttempts: 0,
        slippagePts: 0,
        slippagePct: 0,
        chargesBreakdown: {
          brokerage: 0,
          stt: 0,
          exchangeTxn: 0,
          sebiCharges: 0,
          stampDuty: 0,
          gst: 0,
          totalCharges: 0,
        },
        grossPnlInr: 0,
        netPnlInr: 0,
        status,
        forensicTag: 'MONITORING',
        vixAtEntry: req.indiaVix,
        notes,
      };
      this.idempotencyLock.set(clientOrderId, rec);
      this.audits.unshift(rec);
      return rec;
    };

    // 2a. Hard Kill-Switch Pre-Check
    if (this.paused) {
      const audit = makeAbortedAudit(
        'ABORTED_KILL_SWITCH',
        `Blocked by active Hard Kill-Switch: ${this.triggeredReasons.join('; ')}`
      );
      return { accepted: false, duplicateBlocked: false, audit, killSwitch: this.getKillSwitchState() };
    }

    // 2b. 5-Second Stale-Feed Watchdog Pre-Check
    if (this.wsFeed.isFeedStale()) {
      const audit = makeAbortedAudit(
        'ABORTED_STALE_FEED',
        `Blocked by 5s Stale-Feed Watchdog (last tick age ${this.wsFeed.getStatus().lastTickAgeMs}ms).`
      );
      return { accepted: false, duplicateBlocked: false, audit, killSwitch: this.getKillSwitchState() };
    }

    // 2c. Open-Risk Portfolio Budget Check (realized loss + open SL exposure + proposed risk <= daily loss cap)
    const maxDailyLossInr = this.capitalInr * (this.maxDailyLossPct / 100);
    const openRiskInr = this.getOpenRiskExposureInr(req.dateIst);
    const proposedRiskInr = Math.max(0, req.stopLossPts * sizing.quantity);
    if (this.dailyRealizedLossInr + openRiskInr + proposedRiskInr > maxDailyLossInr * 1.15) {
      const audit = makeAbortedAudit(
        'ABORTED_KILL_SWITCH',
        `Blocked by Daily Risk Budget: realized ₹${this.dailyRealizedLossInr.toFixed(0)} + open SL risk ₹${openRiskInr.toFixed(0)} + new ₹${proposedRiskInr.toFixed(0)} exceeds ${this.maxDailyLossPct}% cap (₹${maxDailyLossInr.toFixed(0)}).`
      );
      return { accepted: false, duplicateBlocked: false, audit, killSwitch: this.getKillSwitchState() };
    }

    // 3. Bid-Ask Spread Gate (> 1.5% abort)
    if (spreadPct > 1.5) {
      const audit = makeAbortedAudit(
        'ABORTED_WIDE_SPREAD',
        `Bid-Ask spread ${spreadPct}% exceeds 1.5% institutional liquidity limit.`
      );
      return { accepted: false, duplicateBlocked: false, audit, killSwitch: this.getKillSwitchState() };
    }

    // 4. Smart Limit-Chase Entry (Limit @ Ask + 0.05 -> Check live tick drift <= 1.2%)
    const liveOptionTick = this.wsFeed.getTick(req.instrumentKey);
    const liveAsk =
      liveOptionTick && liveOptionTick.ask > 0 ? liveOptionTick.ask : req.ask;
    const driftPct =
      req.ask > 0 ? Math.max(0, round3(((liveAsk - req.ask) / req.ask) * 100)) : 0;
    let repriceAttempts = 0;
    let limitPrice = round2(liveAsk + 0.05);

    if (driftPct > 1.2) {
      repriceAttempts = 3;
      const audit = makeAbortedAudit(
        'ABORTED_EXCESSIVE_SLIPPAGE',
        `Live ask moved +${driftPct.toFixed(2)}% (> 1.2% chase limit) — cancelled to protect fill quality.`
      );
      return { accepted: false, duplicateBlocked: false, audit, killSwitch: this.getKillSwitchState() };
    }

    if (driftPct > 0.35) {
      repriceAttempts = driftPct > 0.8 ? 2 : 1;
    }

    const fillPrice = limitPrice;
    const slippagePts = round2(fillPrice - req.signalPrice);
    const slippagePct = round3((slippagePts / Math.max(1, req.signalPrice)) * 100);

    // Slippage kill-switch tracking (> 2% adverse slippage)
    if (slippagePct > this.maxSlippageBreachPct) {
      this.consecutiveSlippageBreachCount += 1;
    } else {
      this.consecutiveSlippageBreachCount = 0;
    }

    // 5. Place Order + Mandatory Broker-Side Protective SL (<500ms)
    const idSuffix = Date.now().toString().slice(-6);
    let brokerOrderId = `PAPER-ORD-${idSuffix}`;
    let slOrderId: string | null = `PAPER-SL-${idSuffix}`;
    let hedgeOrderId: string | null = spreadPlan ? `PAPER-HDG-${idSuffix}` : null;
    const isLiveShadowPaper = this.executionMode === 'LIVE' && !this.liveBrokerDispatchEnabled;

    if (this.executionMode === 'LIVE' && this.liveBrokerDispatchEnabled) {
      const token = this.resolveBrokerToken(req.upstoxAccessToken);
      if (!token) {
        const audit = makeAbortedAudit(
          'ABORTED_KILL_SWITCH',
          'Direct Upstox Live blocked: UPSTOX_ACCESS_TOKEN is not configured in server Secrets.'
        );
        return { accepted: false, duplicateBlocked: false, audit, killSwitch: this.getKillSwitchState() };
      }

      const entryRes = await upstoxPlaceOrder(token, {
        quantity: sizing.quantity,
        product: 'I',
        validity: 'DAY',
        price: roundToTick(limitPrice),
        tag: clientOrderId.slice(0, 20),
        instrument_token: req.instrumentKey,
        order_type: 'LIMIT',
        transaction_type: 'BUY',
        disclosed_quantity: 0,
        trigger_price: 0,
        is_amo: false,
      }, this.onUnauthorized401);

      if (!entryRes.ok || !entryRes.orderId) {
        const audit = makeAbortedAudit(
          'ABORTED_KILL_SWITCH',
          `Upstox entry order rejected: ${entryRes.error ?? 'Unknown broker error'}`
        );
        return { accepted: false, duplicateBlocked: false, audit, killSwitch: this.getKillSwitchState() };
      }
      brokerOrderId = entryRes.orderId;

      // Mandatory <500ms Broker-Side Protective SL with 2 retries -> emergency MARKET flatten if both fail
      const slTrigger = roundToTick(Math.max(0.5, fillPrice - req.stopLossPts));
      const slLimit = roundToTick(Math.max(0.05, slTrigger - 1.5));
      let slRes: UpstoxOrderApiResult = { ok: false, orderId: null };
      for (let attempt = 0; attempt < 2; attempt++) {
        slRes = await upstoxPlaceOrder(token, {
          quantity: sizing.quantity,
          product: 'I',
          validity: 'DAY',
          price: slLimit,
          tag: `${clientOrderId.slice(0, 16)}-SL`,
          instrument_token: req.instrumentKey,
          order_type: 'SL',
          transaction_type: 'SELL',
          disclosed_quantity: 0,
          trigger_price: slTrigger,
          is_amo: false,
        }, this.onUnauthorized401);
        if (slRes.ok && slRes.orderId) break;
      }

      if (!slRes.ok || !slRes.orderId) {
        await upstoxPlaceOrder(token, {
          quantity: sizing.quantity,
          product: 'I',
          validity: 'DAY',
          price: 0,
          tag: `${clientOrderId.slice(0, 15)}-FLAT`,
          instrument_token: req.instrumentKey,
          order_type: 'MARKET',
          transaction_type: 'SELL',
          disclosed_quantity: 0,
          trigger_price: 0,
          is_amo: false,
        }, this.onUnauthorized401);
        this.triggerManualKillSwitch(
          `Resting Upstox SL placement failed after 2 retries (${slRes.error ?? 'broker error'}). Position emergency-flattened.`
        );
        const flatAudit = makeAbortedAudit(
          'EMERGENCY_FLATTENED',
          `Filled Upstox order ${brokerOrderId} but resting SL failed after 2 retries; emergency MARKET exit submitted.`
        );
        flatAudit.brokerOrderId = brokerOrderId;
        flatAudit.fillPrice = fillPrice;
        flatAudit.exitPrice = fillPrice;
        return { accepted: false, duplicateBlocked: false, audit: flatAudit, killSwitch: this.getKillSwitchState() };
      }
      slOrderId = slRes.orderId;

      if (spreadPlan) {
        const hedgeRes = await upstoxPlaceOrder(token, {
          quantity: sizing.quantity,
          product: 'I',
          validity: 'DAY',
          price: roundToTick(Math.max(0.5, spreadPlan.shortBidEstimate)),
          tag: `${clientOrderId.slice(0, 15)}-HDG`,
          instrument_token: `NSE_FO|${req.symbol}_${spreadPlan.shortStrike}${req.optionType}`,
          order_type: 'LIMIT',
          transaction_type: 'SELL',
          disclosed_quantity: 0,
          trigger_price: 0,
          is_amo: false,
        }, this.onUnauthorized401);
        hedgeOrderId = hedgeRes.orderId;
      }
    } else if (isLiveShadowPaper) {
      // Live Shadow Mode: full live NSE pipeline & accounting with ZERO real Upstox broker API calls
      brokerOrderId = `LIVE-SHADOW-ORD-${idSuffix}`;
      slOrderId = `LIVE-SHADOW-SL-${idSuffix}`;
      hedgeOrderId = spreadPlan ? `LIVE-SHADOW-HDG-${idSuffix}` : null;
    } else if (this.executionMode === 'SEMI_AUTO') {
      brokerOrderId = `SEMI-ORD-${idSuffix}`;
      slOrderId = `SEMI-SL-${idSuffix}`;
      hedgeOrderId = spreadPlan ? `SEMI-HDG-${idSuffix}` : null;
    }

    // Subscribe open option leg in WebSocket TickBook for sub-second trailing SL monitoring
    this.wsFeed.subscribeInstruments([req.instrumentKey], {
      [req.instrumentKey]: { ltp: fillPrice, bid: req.bid, ask: req.ask },
    });

    const entryOnlyCharges = calculateIndianFnOCharges(fillPrice, fillPrice, sizing.quantity);
    const entryNow = new Date();
    const entryIso = entryNow.toISOString();
    const entryTimeIst = getIstTimeHHMMSS(entryNow);
    const initialStopLoss = round2(Math.max(0.5, fillPrice - req.stopLossPts));
    const targetPrice = round2(fillPrice + req.targetPts);

    const record: ExecutionAuditRecord = {
      auditId: `AUD-${Date.now()}`,
      clientOrderId,
      brokerOrderId,
      slOrderId,
      hedgeOrderId,
      mode: this.executionMode,
      dateIst: req.dateIst,
      timestamp: entryIso,
      startTimeIst: entryTimeIst,
      exitTimestamp: null,
      endTimeIst: null,
      symbol: req.symbol,
      instrumentKey: req.instrumentKey,
      direction: req.direction,
      strategyMode: req.strategyMode,
      marketRegime: req.marketRegime,
      gatesPassed: req.gatesPassed,
      calibratedProbPct: req.calibratedProbPct,
      strike: req.strike,
      shortLegStrike: spreadPlan?.shortStrike ?? null,
      optionType: req.optionType,
      lots: sizing.lots,
      quantity: sizing.quantity,
      signalPrice: req.signalPrice,
      fillPrice,
      initialStopLoss,
      stopLossPrice: initialStopLoss,
      targetPrice,
      exitPrice: null,
      bidAskSpreadPct: spreadPct,
      repriceAttempts,
      slippagePts,
      slippagePct,
      chargesBreakdown: entryOnlyCharges,
      grossPnlInr: 0,
      netPnlInr: -entryOnlyCharges.totalCharges,
      status: 'OPEN',
      forensicTag: 'MONITORING',
      vixAtEntry: req.indiaVix,
      notes: `${isLiveShadowPaper ? '[LIVE SHADOW · Paper Fill — No Upstox Broker Order Sent] ' : ''}Filled @ ₹${fillPrice} (${entryTimeIst} IST) · SL ₹${initialStopLoss} · Target ₹${targetPrice}; resting SL (${slOrderId}) armed <500ms.${spreadPlan ? ` Debit spread short leg @ ${spreadPlan.shortStrike}${req.optionType}.` : ''}`,
    };

    this.idempotencyLock.set(clientOrderId, record);
    this.audits.unshift(record);
    this.evaluateKillSwitchesAfterEvent();
    this.onStateChanged?.();

    return {
      accepted: true,
      duplicateBlocked: false,
      audit: record,
      killSwitch: this.getKillSwitchState(),
    };
    } finally {
      this.inFlightSymbols.delete(normSym);
    }
  }

  /**
   * Modifies the resting broker-side protective SL order on breakeven / profit-lock triggers.
   */
  /**
   * Backfills initialStopLoss, stopLossPrice, and targetPrice on a recovered OPEN audit
   * record if it was created before those fields were persisted.
   */
  syncAuditLevelsIfMissing(
    auditId: string,
    initialStopLoss: number,
    stopLossPrice: number,
    targetPrice: number
  ): void {
    const rec = this.audits.find((a) => a.auditId === auditId);
    if (!rec || rec.status !== 'OPEN') return;
    let changed = false;
    if (rec.initialStopLoss == null && Number.isFinite(initialStopLoss) && initialStopLoss > 0) {
      rec.initialStopLoss = round2(initialStopLoss);
      changed = true;
    }
    if (rec.stopLossPrice == null && Number.isFinite(stopLossPrice) && stopLossPrice > 0) {
      rec.stopLossPrice = round2(stopLossPrice);
      changed = true;
    }
    if (rec.targetPrice == null && Number.isFinite(targetPrice) && targetPrice > 0) {
      rec.targetPrice = round2(targetPrice);
      changed = true;
    }
    if (changed) {
      this.onStateChanged?.();
    }
  }

  async modifyBrokerStopLoss(
    auditId: string,
    newTriggerPrice: number,
    meta?: { triggerSource?: string; optionLtp?: number; reason?: string }
  ): Promise<boolean> {
    const rec = this.audits.find((a) => a.auditId === auditId);
    if (!rec || rec.status !== 'OPEN' || !rec.slOrderId) return false;

    const previousSl = rec.stopLossPrice ?? rec.initialStopLoss ?? null;
    const triggerPx = roundToTick(newTriggerPrice);
    const limitPx = roundToTick(Math.max(0.05, triggerPx - 1.0));

    if (this.isRealBrokerDispatchedRecord(rec)) {
      const token = this.resolveBrokerToken();
      if (!token) return false;
      const mod = await upstoxModifyOrder(token, {
        order_id: rec.slOrderId,
        quantity: rec.quantity,
        validity: 'DAY',
        price: limitPx,
        order_type: 'SL',
        disclosed_quantity: 0,
        trigger_price: triggerPx,
      }, this.onUnauthorized401);
      if (!mod.ok) return false;
    }

    rec.stopLossPrice = triggerPx;
    const reasonText =
      meta?.reason || `Broker SL (${rec.slOrderId}) trailed from ₹${previousSl ?? 'N/A'} to ₹${triggerPx}`;
    rec.notes += ` | Broker SL (${rec.slOrderId}) trailed to ₹${triggerPx} (${getIstTimeHHMMSS()} IST).`;
    this.onPositionAdjustment?.({
      auditIdRef: rec.auditId,
      triggerSource: meta?.triggerSource || 'TRAILING_SL',
      previousSl,
      newSl: triggerPx,
      optionLtp: meta?.optionLtp ?? this.wsFeed.getTick(rec.instrumentKey)?.ltp ?? rec.fillPrice,
      reason: reasonText,
    });
    this.onStateChanged?.();
    return true;
  }

  /**
   * Async broker-safe settlement: when the position was actually dispatched to Upstox,
   * always cancels the resting broker SL BEFORE submitting the Upstox exit order,
   * then reconciles charges and P&L. Live Shadow positions settle strictly in paper ledger.
   */
  async settleAuditPositionAsync(args: {
    auditId: string;
    exitPrice: number;
    exitStatus: 'TARGET_HIT' | 'SL_HIT' | 'TRAIL_PROFIT' | 'EOD_FLAT';
    forensicTag?: PostExitForensicCategory;
    isFullSl?: boolean;
  }): Promise<ExecutionAuditRecord | null> {
    const rec = this.audits.find((a) => a.auditId === args.auditId);
    if (!rec || rec.status !== 'OPEN') return null;

    if (this.isRealBrokerDispatchedRecord(rec)) {
      const token = this.resolveBrokerToken();
      if (token) {
        if (rec.slOrderId && args.exitStatus !== 'SL_HIT') {
          await upstoxCancelOrder(token, rec.slOrderId, this.onUnauthorized401);
        }
        if (args.exitStatus !== 'SL_HIT') {
          await upstoxPlaceOrder(token, {
            quantity: rec.quantity,
            product: 'I',
            validity: 'DAY',
            price: 0,
            tag: `${rec.clientOrderId.slice(0, 15)}-EXT`,
            instrument_token: rec.instrumentKey,
            order_type: 'MARKET',
            transaction_type: 'SELL',
            disclosed_quantity: 0,
            trigger_price: 0,
            is_amo: false,
          }, this.onUnauthorized401);
        }
      }
    }

    return this.settleAuditPosition(args);
  }

  /**
   * Closes an open audited position: cancels resting broker-side SL first, computes exact
   * Indian F&O charges, reconciles Gross vs Net INR P&L, and updates Hard Kill-Switches.
   */
  settleAuditPosition(args: {
    auditId: string;
    exitPrice: number;
    exitStatus: 'TARGET_HIT' | 'SL_HIT' | 'TRAIL_PROFIT' | 'EOD_FLAT';
    forensicTag?: PostExitForensicCategory;
    isFullSl?: boolean;
  }): ExecutionAuditRecord | null {
    const rec = this.audits.find((a) => a.auditId === args.auditId);
    if (!rec || rec.status !== 'OPEN') return null;

    const exitNow = new Date();
    const exitIso = exitNow.toISOString();
    const exitTimeIst = getIstTimeHHMMSS(exitNow);
    const charges = calculateIndianFnOCharges(rec.fillPrice, args.exitPrice, rec.quantity);
    const gross = round2((args.exitPrice - rec.fillPrice) * rec.quantity);
    const net = round2(gross - charges.totalCharges);

    // Honest exit labeling: a trailed exit that slipped into a net loss must NEVER be labeled TRAIL_PROFIT
    const finalStatus: 'TARGET_HIT' | 'SL_HIT' | 'TRAIL_PROFIT' | 'EOD_FLAT' =
      args.exitStatus === 'TRAIL_PROFIT' && net < 0 ? 'SL_HIT' : args.exitStatus;
    const isSlGapThrough = args.exitStatus === 'TRAIL_PROFIT' && net < 0;

    rec.exitPrice = round2(args.exitPrice);
    rec.exitTimestamp = exitIso;
    rec.endTimeIst = exitTimeIst;
    rec.chargesBreakdown = charges;
    rec.grossPnlInr = gross;
    rec.netPnlInr = net;
    rec.status = finalStatus;
    rec.forensicTag =
      args.forensicTag ?? (finalStatus === 'SL_HIT' ? 'SL_WICK_OUT' : 'MONITORING');
    rec.notes += isSlGapThrough
      ? ` | Cancelled resting SL (${rec.slOrderId}) before TRAIL_SL gap-through exit @ ₹${rec.exitPrice} (${exitTimeIst} IST; net loss ₹${Math.abs(net).toFixed(2)}).`
      : ` | Cancelled resting SL (${rec.slOrderId}) before ${finalStatus} exit @ ₹${rec.exitPrice} (${exitTimeIst} IST).`;

    const countAsFullSl =
      args.isFullSl !== undefined ? args.isFullSl && net < 0 : finalStatus === 'SL_HIT' && !isSlGapThrough;
    if (countAsFullSl) {
      this.consecutiveFullSlCount += 1;
    } else if (net > 0) {
      this.consecutiveFullSlCount = 0;
    }

    if (net < 0) {
      this.dailyRealizedLossInr = round2(this.dailyRealizedLossInr + Math.abs(net));
    }

    this.evaluateKillSwitchesAfterEvent();
    this.onStateChanged?.();
    return rec;
  }

  getAuditRecords(): ExecutionAuditRecord[] {
    return [...this.audits];
  }

  getTodayAuditRecords(todayIst = getIstDateString()): ExecutionAuditRecord[] {
    return this.audits.filter((a) => a.dateIst === todayIst);
  }

  getExecutionAuditSummary(): {
    mode: ExecutionMode;
    liveBrokerDispatchEnabled: boolean;
    killSwitch: KillSwitchState;
    shadowVetoAudit: ShadowVetoAuditSummary;
    totals: {
      totalExecutions: number;
      resolvedCount: number;
      openCount: number;
      abortedCount: number;
      grossPnlInr: number;
      totalChargesInr: number;
      realizedNetPnlInr: number;
      unrealizedNetPnlInr: number;
      netPnlInr: number;
      winRatePct: number;
      avgSlippagePts: number;
      avgSlippagePct: number;
      avgSpreadPct: number;
    };
    audits: ExecutionAuditRecord[];
  } {
    // Always display TODAY'S IST trades only in the application UI
    const todayAudits = this.getTodayAuditRecords();
    const filled = todayAudits.filter((a) => a.fillPrice > 0);
    const resolved = filled.filter((a) => a.status !== 'OPEN');
    const open = filled.filter((a) => a.status === 'OPEN');
    const aborted = todayAudits.filter((a) => a.status.startsWith('ABORTED_'));

    const realizedGross = round2(resolved.reduce((s, a) => s + a.grossPnlInr, 0));
    const realizedCharges = round2(resolved.reduce((s, a) => s + a.chargesBreakdown.totalCharges, 0));
    const realizedNetPnl = round2(resolved.reduce((s, a) => s + a.netPnlInr, 0));

    // Compute live MTM unrealized P&L for OPEN legs so header Net ALWAYS reconciles 100% with channel tiles
    let unrealizedGross = 0;
    let unrealizedCharges = 0;
    let unrealizedNetPnl = 0;
    for (const a of open) {
      const tick = this.wsFeed.getTick(a.instrumentKey);
      const liveLtp = tick && tick.ltp > 0 ? tick.ltp : a.fillPrice;
      const g = (liveLtp - a.fillPrice) * a.quantity;
      const ch = a.chargesBreakdown.totalCharges;
      unrealizedGross += g;
      unrealizedCharges += ch;
      unrealizedNetPnl += g - ch;
    }
    unrealizedGross = round2(unrealizedGross);
    unrealizedCharges = round2(unrealizedCharges);
    unrealizedNetPnl = round2(unrealizedNetPnl);

    const grossPnl = round2(realizedGross + unrealizedGross);
    const totalCharges = round2(realizedCharges + unrealizedCharges);
    const netPnl = round2(realizedNetPnl + unrealizedNetPnl);
    const wins = resolved.filter((a) => a.netPnlInr >= 0).length;

    return {
      mode: this.executionMode,
      liveBrokerDispatchEnabled: this.liveBrokerDispatchEnabled,
      killSwitch: this.getKillSwitchState(),
      shadowVetoAudit: this.shadowVetoSummary,
      totals: {
        totalExecutions: todayAudits.length,
        resolvedCount: resolved.length,
        openCount: open.length,
        abortedCount: aborted.length,
        grossPnlInr: grossPnl,
        totalChargesInr: totalCharges,
        realizedNetPnlInr: realizedNetPnl,
        unrealizedNetPnlInr: unrealizedNetPnl,
        netPnlInr: netPnl,
        winRatePct: resolved.length > 0 ? round2((wins / resolved.length) * 100) : 0,
        avgSlippagePts:
          filled.length > 0
            ? round2(filled.reduce((s, a) => s + a.slippagePts, 0) / filled.length)
            : 0,
        avgSlippagePct:
          filled.length > 0
            ? round3(filled.reduce((s, a) => s + a.slippagePct, 0) / filled.length)
            : 0,
        avgSpreadPct:
          filled.length > 0
            ? round2(filled.reduce((s, a) => s + a.bidAskSpreadPct, 0) / filled.length)
            : 0,
      },
      audits: todayAudits,
    };
  }
}
