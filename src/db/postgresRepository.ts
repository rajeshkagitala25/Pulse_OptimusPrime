import crypto from 'node:crypto';
import { and, count, desc, eq, lt, sql } from 'drizzle-orm';
import {
  clearTransientSqlBackoff,
  db,
  formatSqlErrorSummary,
  getPoolMetrics,
  isSqlConfigured,
  isSqlInTransientBackoff,
  isSqlSocketAvailable,
  isTransientSqlProxyError,
  markTransientSqlBackoff,
} from './index.ts';
import {
  aiDecisions,
  appSettingsSnapshots,
  brokerTokenSessions,
  counterfactualOutcomes,
  dailyLedgerSnapshots,
  decisionEvents,
  marketBars5m,
  mlLiveSamples,
  modelRegistry,
  ordersAudit,
  positionAdjustments,
  readinessTrackerState,
  regimePerformanceStats,
  ssoSessions,
  userPreferences,
  users,
  userUsageEvents,
} from './schema.ts';
import type {
  LiveMicroSampleRecord,
  PersistedAstraqModelState,
  PersistedDailyLedgerState,
  PersistedDecisionEventRecord,
} from '../lib/astraqStateStore.ts';
import type {
  ExecutionAuditRecord,
  HistoricalLabeledSetupV2,
  MarketArchiveMeta,
  MarketRegimeTag,
  RegimePerformanceDoc,
  TwoSpecialistBrainModelV2,
} from '../lib/hybridBrainTypes.ts';
import type {
  DailyMarketArchive,
  RecordedOptionChainBar,
} from '../lib/marketRecorder.ts';
import { calculateIndianFnOCharges } from '../lib/quant.ts';
import { computeRecencyWeight } from '../lib/historicalMlCorpus.ts';
import { formatIsoToIstHHMMSS, getIstDateString, getIstTimeHHMMSS } from '../core/sessionClock.ts';

export type PostgresTableName =
  | 'users'
  | 'user_preferences'
  | 'sso_sessions'
  | 'broker_token_sessions'
  | 'orders_audit'
  | 'position_adjustments'
  | 'ai_decisions'
  | 'counterfactual_outcomes'
  | 'model_registry'
  | 'market_bars_5m'
  | 'user_usage_events'
  | 'daily_ledger_snapshots'
  | 'ml_live_samples'
  | 'decision_events'
  | 'regime_performance_stats'
  | 'readiness_tracker_state'
  | 'app_settings_snapshots';

export const ALLOWED_POSTGRES_TABLES: readonly PostgresTableName[] = [
  'users',
  'user_preferences',
  'sso_sessions',
  'broker_token_sessions',
  'orders_audit',
  'position_adjustments',
  'ai_decisions',
  'counterfactual_outcomes',
  'model_registry',
  'market_bars_5m',
  'user_usage_events',
  'daily_ledger_snapshots',
  'ml_live_samples',
  'decision_events',
  'regime_performance_stats',
  'readiness_tracker_state',
  'app_settings_snapshots',
] as const;

export interface PostgresTableMetric {
  tableName: PostgresTableName;
  label: string;
  category: 'CANONICAL' | 'LIFECYCLE' | 'OPERATIONAL';
  rowCount: number;
  activeCount: number | null;
  staleCount: number | null;
  totalBytes: number;
  prettySize: string;
  lastUpdatedIso: string | null;
}

export interface PostgresConnectivityReport {
  configured: boolean;
  connected: boolean;
  status: 'CONNECTED' | 'DISCONNECTED' | 'UNCONFIGURED';
  edition: 'Cloud SQL PostgreSQL (Developer Edition)';
  databaseName: string | null;
  postgresVersion: string | null;
  latencyMs: number | null;
  totalDatabaseBytes: number;
  totalDatabasePretty: string;
  developerFreeQuotaBytes: number;
  storageUtilizationPct: number;
  totalPersistedRows: number;
  pool: {
    totalCount: number;
    idleCount: number;
    waitingCount: number;
    maxConnections: number;
  };
  tables: PostgresTableMetric[];
  lastWriteAtIso: string | null;
  lastWriteTimeIst: string | null;
  lastWriteTarget: string | null;
  lastSyncSummary: string | null;
  checkedAtIso: string;
  checkedAtIst: string;
  errorMessage: string | null;
}

export interface AiDecisionLogInput {
  decisionId: string;
  dateIst?: string;
  timeIst?: string;
  timestampIso?: string;
  symbol: string;
  assetGroup?: string;
  direction: string;
  marketRegime: string;
  modelVersion: number;
  specialistAProb: number;
  specialistBProb: number;
  calibratedProbPct: number;
  gatesPassed: number;
  geminiVerdict: string;
  geminiRationale?: string;
  approved: boolean;
  rejectionReason?: string | null;
  spotPrice: number;
  indiaVix: number;
  optionInstrumentKey?: string | null;
  optionLtp?: number | null;
  featureVectorJson?: unknown;
}

export interface PositionAdjustmentInput {
  auditIdRef: string;
  triggerSource: string;
  previousSl: number | null;
  newSl: number | null;
  previousTarget?: number | null;
  newTarget?: number | null;
  optionLtp: number;
  reason: string;
}

export interface CounterfactualOutcomeInput {
  decisionIdRef: string;
  dateIst: string;
  symbol: string;
  optionInstrumentKey: string;
  vetoEntryPrice: number;
  priceAfter5m?: number | null;
  priceAfter15m?: number | null;
  priceAfter30m?: number | null;
  simulatedNetPnlInr: number;
  verdict: 'PENDING' | 'AVOIDED_LOSS' | 'MISSED_WINNER' | 'FLAT';
}

export interface LastClosingQuoteRow {
  symbol: string;
  dateIst: string;
  timeIst: string;
  spotClose: number;
  indiaVix: number;
  futuresLtp: number;
  futuresVwap: number;
  atmStrike: number;
}

const DEVELOPER_EDITION_STORAGE_QUOTA_BYTES = 10 * 1024 * 1024 * 1024; // 10 GiB Developer Edition storage baseline

let lastWriteAtIso: string | null = null;
let lastWriteTimeIst: string | null = null;
let lastWriteTarget: string | null = null;
let lastSyncSummary: string | null = null;
let defaultsEnsured = false;

function markPgWrite(target: string, summary: string): void {
  clearTransientSqlBackoff();
  const now = new Date();
  lastWriteAtIso = now.toISOString();
  lastWriteTimeIst = getIstTimeHHMMSS(now);
  lastWriteTarget = target;
  lastSyncSummary = summary;
}

function canRunBackgroundPgWrite(): boolean {
  return isSqlConfigured() && isSqlSocketAvailable() && !isSqlInTransientBackoff();
}

function handleBackgroundPgError(opName: string, error: unknown): void {
  if (isTransientSqlProxyError(error)) {
    markTransientSqlBackoff(opName, error);
    return;
  }
  console.warn(`[CloudSQL] ${opName} failed: ${formatSqlErrorSummary(error)}`);
}

function finiteOr(val: unknown, fallback = 0): number {
  const n = Number(val);
  return Number.isFinite(n) ? n : fallback;
}

function nullableFinite(val: unknown): number | null {
  if (val === null || val === undefined) return null;
  const n = Number(val);
  return Number.isFinite(n) ? n : null;
}

function sha256Hex(raw: string): string {
  return crypto.createHash('sha256').update(raw).digest('hex');
}

function hashSample(sample: LiveMicroSampleRecord): string {
  const normalized = {
    k: sample.kind,
    y: sample.y,
    x: sample.x35.map((n) => Number(finiteOr(n, 0).toFixed(4))),
  };
  return sha256Hex(JSON.stringify(normalized)).slice(0, 32);
}

/**
 * Seed explicit default records wherever default values exist:
 * - `user_preferences`: global `'system_default'` active row
 * - `model_registry`: baseline frozen model active row (if provided & none active yet)
 */
export async function ensureDefaultRecordsPg(
  fallbackBaseChampion?: TwoSpecialistBrainModelV2
): Promise<void> {
  if (!canRunBackgroundPgWrite()) return;
  try {
    const now = new Date();
    // 1. Ensure system_default user_preferences row exists
    await db
      .insert(userPreferences)
      .values({
        userId: null,
        scopeKey: 'system_default',
        currency: 'INR',
        timezone: 'Asia/Kolkata',
        defaultTab: 'orchestrator',
        todayOnlyUi: true,
        alertsEnabled: true,
        soundEnabled: false,
        compactMode: false,
        upstoxPauseStartIst: '15:50',
        upstoxResumeStartIst: '08:30',
        firebaseFailoverEnabled: true,
        isActive: true,
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoNothing({ target: userPreferences.scopeKey });

    // 2. Ensure at least one active model_registry row exists if a base champion was supplied
    if (fallbackBaseChampion) {
      const activeModels = await db
        .select({ id: modelRegistry.id })
        .from(modelRegistry)
        .where(eq(modelRegistry.isActive, true))
        .limit(1);

      if (activeModels.length === 0) {
        await db.insert(modelRegistry).values({
          modelId: fallbackBaseChampion.modelId,
          version: fallbackBaseChampion.version,
          isActive: true,
          trainingDataSource: 'FROZEN_BASE_UNTIL_REAL_DATA',
          realSampleCount: 0,
          oosProfitFactor: finiteOr(fallbackBaseChampion.guardrail?.oosProfitFactor, 0),
          oosRocAuc: finiteOr(fallbackBaseChampion.guardrail?.oosRocAuc, 0),
          oosBrierScore: finiteOr(fallbackBaseChampion.guardrail?.oosBrierScore, 0),
          predictionFingerprint: null,
          lastAutoTrainIstDate: null,
          lastMlTrainIso: null,
          lastMlTrainOutcome: 'FROZEN_BASE_SEEDED',
          latestGeminiReflection: null,
          championJson: fallbackBaseChampion,
          promotedAt: now,
          retiredAt: null,
          deactivationReason: null,
          createdAt: now,
        });
        markPgWrite('model_registry', `Seeded active frozen base model v${fallbackBaseChampion.version}`);
      }
    }

    defaultsEnsured = true;
  } catch (error) {
    handleBackgroundPgError('ensureDefaultRecordsPg', error);
  }
}

export function isDefaultsEnsured(): boolean {
  return defaultsEnsured;
}

/**
 * 1. Atomic Google SSO User Upsert + Default `user_preferences` seeding.
 */
export async function upsertSsoUserPg(args: {
  uid: string;
  email: string;
  displayName?: string;
  photoUrl?: string;
  role: 'OWNER' | 'VIEWER';
  lastDeviceHint?: string;
  incrementLoginCount?: boolean;
}) {
  try {
    const now = new Date();
    const displayName = (args.displayName || args.email.split('@')[0] || 'Google User').slice(0, 120);
    const photoUrl = (args.photoUrl || '').slice(0, 512);
    const lastDeviceHint = (args.lastDeviceHint || 'Web Session').slice(0, 120);

    const rows = await db
      .insert(users)
      .values({
        uid: args.uid,
        email: args.email.toLowerCase(),
        displayName,
        photoUrl,
        providerId: 'google.com',
        role: args.role,
        loginCount: 1,
        lastDeviceHint,
        lastLoginAt: now,
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: users.uid,
        set: {
          email: args.email.toLowerCase(),
          displayName,
          photoUrl,
          role: args.role,
          lastDeviceHint,
          loginCount: args.incrementLoginCount
            ? sql`${users.loginCount} + 1`
            : users.loginCount,
          lastLoginAt: now,
          updatedAt: now,
        },
      })
      .returning();

    const userRow = rows[0];
    if (userRow) {
      await db
        .insert(userPreferences)
        .values({
          userId: userRow.id,
          scopeKey: `user:${args.uid}`,
          currency: 'INR',
          timezone: 'Asia/Kolkata',
          defaultTab: 'orchestrator',
          todayOnlyUi: true,
          alertsEnabled: true,
          soundEnabled: false,
          compactMode: false,
          upstoxPauseStartIst: '15:50',
          upstoxResumeStartIst: '08:30',
          firebaseFailoverEnabled: true,
          isActive: true,
          createdAt: now,
          updatedAt: now,
        })
        .onConflictDoNothing({ target: userPreferences.scopeKey });
    }

    markPgWrite('users', `Synced SSO profile & default prefs (${args.email.toLowerCase()})`);
    return userRow;
  } catch (error) {
    console.error('[CloudSQL] upsertSsoUserPg failed:', error);
    throw new Error('Database user sync failed. Please try again later.', { cause: error });
  }
}

/**
 * 2. Append-Only Google SSO Session (`is_active` lifecycle).
 * Reuses the active unexpired row for the same session token; on new login or expiry,
 * marks prior active rows `is_active = false` and inserts a brand-new row.
 */
export async function upsertOrRotateSsoSessionPg(args: {
  userId: number;
  sessionTokenRaw: string;
  expiresAtIso?: string;
  deviceHint?: string;
}): Promise<{ reused: boolean; sessionId: number }> {
  if (!isSqlConfigured()) return { reused: true, sessionId: 0 };
  try {
    const now = new Date();
    const sessionHash = sha256Hex(args.sessionTokenRaw);
    const expiresAt = args.expiresAtIso ? new Date(args.expiresAtIso) : new Date(now.getTime() + 60 * 60 * 1000);
    const safeExpiresAt = Number.isFinite(expiresAt.getTime())
      ? expiresAt
      : new Date(now.getTime() + 60 * 60 * 1000);

    // 1. Check if this exact session already exists and is active & unexpired
    const existing = await db
      .select()
      .from(ssoSessions)
      .where(and(eq(ssoSessions.sessionHash, sessionHash), eq(ssoSessions.isActive, true)))
      .limit(1);

    if (existing[0] && existing[0].expiresAt.getTime() > now.getTime()) {
      return { reused: true, sessionId: existing[0].id };
    }

    // 2. Mark any expired or superseded active sessions for this user as stale (`is_active = false`)
    await db
      .update(ssoSessions)
      .set({
        isActive: false,
        deactivatedAt: now,
        deactivationReason: 'ROTATED_OR_EXPIRED',
      })
      .where(and(eq(ssoSessions.userId, args.userId), eq(ssoSessions.isActive, true)));

    // 3. Insert brand-new active session row (never overwrite historical row)
    const inserted = await db
      .insert(ssoSessions)
      .values({
        userId: args.userId,
        sessionHash,
        providerId: 'google.com',
        deviceHint: (args.deviceHint || 'Web Session').slice(0, 120),
        issuedAt: now,
        expiresAt: safeExpiresAt,
        isActive: true,
        deactivatedAt: null,
        deactivationReason: null,
        createdAt: now,
      })
      .onConflictDoNothing({ target: ssoSessions.sessionHash })
      .returning({ id: ssoSessions.id });

    markPgWrite('sso_sessions', `Issued new active SSO session for user #${args.userId}`);
    return { reused: false, sessionId: inserted[0]?.id ?? 0 };
  } catch (error) {
    handleBackgroundPgError('upsertOrRotateSsoSessionPg', error);
    return { reused: false, sessionId: 0 };
  }
}

/**
 * 3. Append-Only Broker Token Session (`is_active` lifecycle; stores SHA-256 hash + masked preview ONLY).
 * Reuses current active unexpired token until expiry/401/new token; never mutates stale rows in-place.
 */
export async function upsertOrRotateBrokerTokenSessionPg(args: {
  provider?: string;
  tokenRaw: string;
  tokenMasked: string;
  source: string;
  issuedIstDate: string;
  expiresAtIso: string;
  rotationReason?: string;
}): Promise<{ reused: boolean; id: number }> {
  if (!canRunBackgroundPgWrite() || !args.tokenRaw) return { reused: true, id: 0 };
  try {
    const now = new Date();
    const provider = (args.provider || 'UPSTOX_V3').slice(0, 32);
    const tokenHash = sha256Hex(args.tokenRaw);
    const expiresAt = new Date(args.expiresAtIso);
    const safeExpiresAt = Number.isFinite(expiresAt.getTime())
      ? expiresAt
      : new Date(now.getTime() + 18 * 60 * 60 * 1000);

    // 1. Check if this exact token hash is already active and unexpired
    const existing = await db
      .select()
      .from(brokerTokenSessions)
      .where(
        and(
          eq(brokerTokenSessions.provider, provider),
          eq(brokerTokenSessions.tokenHash, tokenHash),
          eq(brokerTokenSessions.isActive, true)
        )
      )
      .limit(1);

    if (existing[0] && existing[0].expiresAt.getTime() > now.getTime()) {
      return { reused: true, id: existing[0].id };
    }

    // 2. Deactivate previous active broker token rows for this provider
    await db
      .update(brokerTokenSessions)
      .set({
        isActive: false,
        deactivatedAt: now,
        deactivationReason: (args.rotationReason || 'NEW_TOKEN_ISSUED').slice(0, 80),
      })
      .where(and(eq(brokerTokenSessions.provider, provider), eq(brokerTokenSessions.isActive, true)));

    // 3. Insert brand-new active token session row (never raw secret)
    const inserted = await db
      .insert(brokerTokenSessions)
      .values({
        provider,
        tokenHash,
        tokenMasked: args.tokenMasked.slice(0, 40),
        source: args.source.slice(0, 40),
        issuedIstDate: args.issuedIstDate.slice(0, 16),
        issuedAt: now,
        expiresAt: safeExpiresAt,
        isActive: true,
        deactivatedAt: null,
        deactivationReason: null,
        createdAt: now,
      })
      .onConflictDoNothing({ target: brokerTokenSessions.tokenHash })
      .returning({ id: brokerTokenSessions.id });

    markPgWrite('broker_token_sessions', `Rotated active ${provider} token (${args.tokenMasked})`);
    return { reused: false, id: inserted[0]?.id ?? 0 };
  } catch (error) {
    handleBackgroundPgError('upsertOrRotateBrokerTokenSessionPg', error);
    return { reused: false, id: 0 };
  }
}

export async function deactivateActiveBrokerTokenPg(
  reason: string,
  provider = 'UPSTOX_V3'
): Promise<void> {
  if (!canRunBackgroundPgWrite()) return;
  try {
    const now = new Date();
    await db
      .update(brokerTokenSessions)
      .set({
        isActive: false,
        deactivatedAt: now,
        deactivationReason: reason.slice(0, 80),
      })
      .where(and(eq(brokerTokenSessions.provider, provider), eq(brokerTokenSessions.isActive, true)));
    markPgWrite('broker_token_sessions', `Deactivated ${provider} token (${reason})`);
  } catch (error) {
    handleBackgroundPgError('deactivateActiveBrokerTokenPg', error);
  }
}

/**
 * 4. Structured Real-Stream AI Decisions (`ai_decisions`).
 */
export async function logAiDecisionPg(input: AiDecisionLogInput): Promise<number | null> {
  if (!canRunBackgroundPgWrite() || !input.decisionId) return null;
  try {
    const now = new Date();
    const dateIst = (input.dateIst || getIstDateString(now)).slice(0, 16);
    const timeIst = (input.timeIst || getIstTimeHHMMSS(now)).slice(0, 16);
    const timestampIso = (input.timestampIso || now.toISOString()).slice(0, 40);

    const rows = await db
      .insert(aiDecisions)
      .values({
        decisionId: input.decisionId.slice(0, 128),
        dateIst,
        timeIst,
        timestampIso,
        symbol: input.symbol.slice(0, 32),
        assetGroup: (input.assetGroup || 'NSE_INDEX').slice(0, 32),
        direction: input.direction.slice(0, 24),
        marketRegime: input.marketRegime.slice(0, 40),
        modelVersion: Math.round(finiteOr(input.modelVersion, 1)),
        specialistAProb: finiteOr(input.specialistAProb, 0),
        specialistBProb: finiteOr(input.specialistBProb, 0),
        calibratedProbPct: finiteOr(input.calibratedProbPct, 0),
        gatesPassed: Math.round(finiteOr(input.gatesPassed, 0)),
        geminiVerdict: (input.geminiVerdict || 'NOT_INVOKED').slice(0, 40),
        geminiRationale: (input.geminiRationale || '').slice(0, 1000),
        approved: Boolean(input.approved),
        rejectionReason: input.rejectionReason ? input.rejectionReason.slice(0, 200) : null,
        spotPrice: finiteOr(input.spotPrice, 0),
        indiaVix: finiteOr(input.indiaVix, 14),
        optionInstrumentKey: input.optionInstrumentKey
          ? input.optionInstrumentKey.slice(0, 80)
          : null,
        optionLtp: nullableFinite(input.optionLtp),
        featureVectorJson: input.featureVectorJson ?? null,
        dataOrigin: 'REAL_STREAM',
        createdAt: now,
      })
      .onConflictDoUpdate({
        target: aiDecisions.decisionId,
        set: {
          geminiVerdict: (input.geminiVerdict || 'NOT_INVOKED').slice(0, 40),
          geminiRationale: (input.geminiRationale || '').slice(0, 1000),
          approved: Boolean(input.approved),
          rejectionReason: input.rejectionReason ? input.rejectionReason.slice(0, 200) : null,
        },
      })
      .returning({ id: aiDecisions.id });

    markPgWrite('ai_decisions', `Logged AI decision ${input.symbol} (${input.approved ? 'APPROVED' : 'VETOED'})`);
    return rows[0]?.id ?? null;
  } catch (error) {
    handleBackgroundPgError('logAiDecisionPg', error);
    return null;
  }
}

/**
 * Appends a non-blocking shadow-audit annotation (e.g. Gemini Decision 2)
 * onto an existing `ai_decisions` row's `gemini_rationale` without altering
 * `approved` or `gemini_verdict`.
 */
export async function appendAiDecisionRationalePg(
  decisionId: string,
  rationaleSuffix: string
): Promise<boolean> {
  if (!canRunBackgroundPgWrite() || !decisionId || !rationaleSuffix) return false;
  try {
    const cleanSuffix = rationaleSuffix.trim().slice(0, 420);
    await db
      .update(aiDecisions)
      .set({
        geminiRationale: sql`LEFT(COALESCE(${aiDecisions.geminiRationale}, '') || ' | ' || ${cleanSuffix}, 1000)`,
      })
      .where(eq(aiDecisions.decisionId, decisionId.slice(0, 128)));
    return true;
  } catch (error) {
    handleBackgroundPgError('appendAiDecisionRationalePg', error);
    return false;
  }
}

export async function loadTodayAiDecisionsPg(todayIst: string, limitCount = 100) {
  if (!isSqlConfigured()) return [];
  try {
    return await db
      .select()
      .from(aiDecisions)
      .where(eq(aiDecisions.dateIst, todayIst))
      .orderBy(desc(aiDecisions.timestampIso))
      .limit(Math.max(1, Math.min(300, limitCount)));
  } catch (error) {
    console.error('[CloudSQL] loadTodayAiDecisionsPg failed:', error);
    return [];
  }
}

/**
 * 5. Canonical Orders Audit (`orders_audit` — PostgreSQL Primary Source of Truth).
 */
export async function saveExecutionAuditsPg(
  audits: readonly ExecutionAuditRecord[],
  aiDecisionIdMap?: Map<string, number>
): Promise<number> {
  if (!canRunBackgroundPgWrite() || audits.length === 0) return 0;
  try {
    const now = new Date();
    let upserted = 0;
    for (const a of audits.slice(0, 200)) {
      if (!a?.auditId) continue;
      const startTimeIst =
        a.startTimeIst || formatIsoToIstHHMMSS(a.timestamp) || getIstTimeHHMMSS(now);
      const endTimeIst =
        a.endTimeIst ?? (a.exitTimestamp ? formatIsoToIstHHMMSS(a.exitTimestamp) : null);
      const aiDecisionId = aiDecisionIdMap?.get(a.auditId) ?? null;

      await db
        .insert(ordersAudit)
        .values({
          auditId: String(a.auditId).slice(0, 128),
          aiDecisionId,
          clientOrderId: String(a.clientOrderId || a.auditId).slice(0, 128),
          brokerOrderId: String(a.brokerOrderId || 'NONE').slice(0, 128),
          slOrderId: a.slOrderId ? String(a.slOrderId).slice(0, 128) : null,
          hedgeOrderId: a.hedgeOrderId ? String(a.hedgeOrderId).slice(0, 128) : null,
          mode: String(a.mode || 'LIVE').slice(0, 32),
          dateIst: String(a.dateIst || getIstDateString(now)).slice(0, 16),
          timestampIso: String(a.timestamp || now.toISOString()).slice(0, 40),
          startTimeIst: String(startTimeIst).slice(0, 16),
          exitTimestampIso: a.exitTimestamp ? String(a.exitTimestamp).slice(0, 40) : null,
          endTimeIst: endTimeIst ? String(endTimeIst).slice(0, 16) : null,
          symbol: String(a.symbol || 'NIFTY').slice(0, 32),
          instrumentKey: String(a.instrumentKey || '').slice(0, 80),
          direction: String(a.direction || 'BUY_CALL').slice(0, 24),
          strategyMode: String(a.strategyMode || 'NAKED_BUYING').slice(0, 32),
          marketRegime: String(a.marketRegime || 'TRENDING_EXPANSION').slice(0, 40),
          gatesPassed: Math.round(finiteOr(a.gatesPassed, 0)),
          calibratedProbPct: finiteOr(a.calibratedProbPct, 0),
          strike: finiteOr(a.strike, 0),
          shortLegStrike: nullableFinite(a.shortLegStrike),
          optionType: a.optionType === 'PE' ? 'PE' : 'CE',
          lots: Math.round(finiteOr(a.lots, 0)),
          quantity: Math.round(finiteOr(a.quantity, 0)),
          signalPrice: finiteOr(a.signalPrice, 0),
          fillPrice: finiteOr(a.fillPrice, 0),
          initialStopLoss: nullableFinite(a.initialStopLoss),
          stopLossPrice: nullableFinite(a.stopLossPrice),
          targetPrice: nullableFinite(a.targetPrice),
          exitPrice: nullableFinite(a.exitPrice),
          bidAskSpreadPct: finiteOr(a.bidAskSpreadPct, 0),
          repriceAttempts: Math.round(finiteOr(a.repriceAttempts, 0)),
          slippagePts: finiteOr(a.slippagePts, 0),
          slippagePct: finiteOr(a.slippagePct, 0),
          chargesJson: a.chargesBreakdown ?? {
            brokerage: 0,
            stt: 0,
            exchangeTxn: 0,
            sebiCharges: 0,
            stampDuty: 0,
            gst: 0,
            totalCharges: 0,
          },
          totalChargesInr: finiteOr(a.chargesBreakdown?.totalCharges, 0),
          grossPnlInr: finiteOr(a.grossPnlInr, 0),
          netPnlInr: finiteOr(a.netPnlInr, 0),
          status: String(a.status || 'OPEN').slice(0, 40),
          forensicTag: String(a.forensicTag || 'MONITORING').slice(0, 40),
          vixAtEntry: finiteOr(a.vixAtEntry, 14),
          notes: String(a.notes || '').slice(0, 1200),
          dataOrigin: 'REAL_STREAM',
          createdAt: now,
          updatedAt: now,
        })
        .onConflictDoUpdate({
          target: ordersAudit.auditId,
          set: {
            slOrderId: a.slOrderId ? String(a.slOrderId).slice(0, 128) : null,
            startTimeIst: String(startTimeIst).slice(0, 16),
            exitTimestampIso: a.exitTimestamp ? String(a.exitTimestamp).slice(0, 40) : null,
            endTimeIst: endTimeIst ? String(endTimeIst).slice(0, 16) : null,
            initialStopLoss: nullableFinite(a.initialStopLoss),
            stopLossPrice: nullableFinite(a.stopLossPrice),
            targetPrice: nullableFinite(a.targetPrice),
            exitPrice: nullableFinite(a.exitPrice),
            chargesJson: a.chargesBreakdown ?? {
              brokerage: 0,
              stt: 0,
              exchangeTxn: 0,
              sebiCharges: 0,
              stampDuty: 0,
              gst: 0,
              totalCharges: 0,
            },
            totalChargesInr: finiteOr(a.chargesBreakdown?.totalCharges, 0),
            grossPnlInr: finiteOr(a.grossPnlInr, 0),
            netPnlInr: finiteOr(a.netPnlInr, 0),
            status: String(a.status || 'OPEN').slice(0, 40),
            forensicTag: String(a.forensicTag || 'MONITORING').slice(0, 40),
            notes: String(a.notes || '').slice(0, 1200),
            updatedAt: now,
          },
          setWhere: eq(ordersAudit.status, 'OPEN'),
        });
      upserted += 1;
    }
    markPgWrite('orders_audit', `Persisted ${upserted} order audit record(s)`);
    return upserted;
  } catch (error) {
    handleBackgroundPgError('saveExecutionAuditsPg', error);
    return 0;
  }
}

function mapOrdersAuditRow(r: typeof ordersAudit.$inferSelect): ExecutionAuditRecord {
  return {
    auditId: r.auditId,
    clientOrderId: r.clientOrderId,
    brokerOrderId: r.brokerOrderId,
    slOrderId: r.slOrderId,
    hedgeOrderId: r.hedgeOrderId,
    mode: r.mode as ExecutionAuditRecord['mode'],
    dateIst: r.dateIst,
    timestamp: r.timestampIso,
    startTimeIst: r.startTimeIst,
    exitTimestamp: r.exitTimestampIso,
    endTimeIst: r.endTimeIst,
    symbol: r.symbol,
    instrumentKey: r.instrumentKey,
    direction: r.direction === 'BUY_PUT' ? 'BUY_PUT' : 'BUY_CALL',
    strategyMode: r.strategyMode as ExecutionAuditRecord['strategyMode'],
    marketRegime: r.marketRegime as ExecutionAuditRecord['marketRegime'],
    gatesPassed: r.gatesPassed,
    calibratedProbPct: r.calibratedProbPct,
    strike: r.strike,
    shortLegStrike: r.shortLegStrike,
    optionType: r.optionType === 'PE' ? 'PE' : 'CE',
    lots: r.lots,
    quantity: r.quantity,
    signalPrice: r.signalPrice,
    fillPrice: r.fillPrice,
    initialStopLoss: r.initialStopLoss,
    stopLossPrice: r.stopLossPrice,
    targetPrice: r.targetPrice,
    exitPrice: r.exitPrice,
    bidAskSpreadPct: r.bidAskSpreadPct,
    repriceAttempts: r.repriceAttempts,
    slippagePts: r.slippagePts,
    slippagePct: r.slippagePct,
    chargesBreakdown: r.chargesJson as ExecutionAuditRecord['chargesBreakdown'],
    grossPnlInr: r.grossPnlInr,
    netPnlInr: r.netPnlInr,
    status: r.status as ExecutionAuditRecord['status'],
    forensicTag: r.forensicTag as ExecutionAuditRecord['forensicTag'],
    vixAtEntry: r.vixAtEntry,
    notes: r.notes,
  };
}

export async function loadExecutionAuditsPg(
  limitCount = 200,
  onlyDateIst?: string
): Promise<ExecutionAuditRecord[]> {
  if (!isSqlConfigured()) return [];
  try {
    const query = onlyDateIst
      ? db
          .select()
          .from(ordersAudit)
          .where(eq(ordersAudit.dateIst, onlyDateIst))
          .orderBy(desc(ordersAudit.timestampIso))
          .limit(Math.max(1, Math.min(500, limitCount)))
      : db
          .select()
          .from(ordersAudit)
          .orderBy(desc(ordersAudit.timestampIso))
          .limit(Math.max(1, Math.min(500, limitCount)));

    const rows = await query;
    return rows.map(mapOrdersAuditRow);
  } catch (error) {
    console.error('[CloudSQL] loadExecutionAuditsPg failed:', error);
    throw new Error('Failed to load order audit records.', { cause: error });
  }
}

/**
 * 6. Immutable Append-Only Position SL/Target Adjustments (`position_adjustments`).
 */
export async function logPositionAdjustmentPg(input: PositionAdjustmentInput): Promise<void> {
  if (!canRunBackgroundPgWrite() || !input.auditIdRef) return;
  try {
    const parent = await db
      .select({ id: ordersAudit.id })
      .from(ordersAudit)
      .where(eq(ordersAudit.auditId, input.auditIdRef))
      .limit(1);
    const orderAuditId = parent[0]?.id;
    if (!orderAuditId) return;

    const existingCount = await db
      .select({ n: count() })
      .from(positionAdjustments)
      .where(eq(positionAdjustments.orderAuditId, orderAuditId));
    const sequenceNo = Number(existingCount[0]?.n ?? 0) + 1;

    const now = new Date();
    await db.insert(positionAdjustments).values({
      orderAuditId,
      auditIdRef: input.auditIdRef.slice(0, 128),
      sequenceNo,
      triggerSource: input.triggerSource.slice(0, 40),
      previousSl: nullableFinite(input.previousSl),
      newSl: nullableFinite(input.newSl),
      previousTarget: nullableFinite(input.previousTarget),
      newTarget: nullableFinite(input.newTarget),
      optionLtp: finiteOr(input.optionLtp, 0),
      dateIst: getIstDateString(now),
      timeIst: getIstTimeHHMMSS(now),
      timestampIso: now.toISOString(),
      reason: input.reason.slice(0, 400),
      createdAt: now,
    });
    markPgWrite('position_adjustments', `Logged SL/Target adjustment #${sequenceNo} for ${input.auditIdRef}`);
  } catch (error) {
    handleBackgroundPgError('logPositionAdjustmentPg', error);
  }
}

/**
 * 7. Counterfactual Outcomes (`counterfactual_outcomes` — post-veto real-stream tracking).
 */
export async function upsertCounterfactualOutcomePg(input: CounterfactualOutcomeInput): Promise<void> {
  if (!canRunBackgroundPgWrite() || !input.decisionIdRef) return;
  try {
    const parent = await db
      .select({ id: aiDecisions.id })
      .from(aiDecisions)
      .where(eq(aiDecisions.decisionId, input.decisionIdRef))
      .limit(1);
    const aiDecisionId = parent[0]?.id;
    if (!aiDecisionId) return;

    const now = new Date();
    await db
      .insert(counterfactualOutcomes)
      .values({
        aiDecisionId,
        decisionIdRef: input.decisionIdRef.slice(0, 128),
        dateIst: input.dateIst.slice(0, 16),
        symbol: input.symbol.slice(0, 32),
        optionInstrumentKey: input.optionInstrumentKey.slice(0, 80),
        vetoEntryPrice: finiteOr(input.vetoEntryPrice, 0),
        priceAfter5m: nullableFinite(input.priceAfter5m),
        priceAfter15m: nullableFinite(input.priceAfter15m),
        priceAfter30m: nullableFinite(input.priceAfter30m),
        simulatedNetPnlInr: finiteOr(input.simulatedNetPnlInr, 0),
        verdict: input.verdict,
        evaluatedTimeIst: input.verdict === 'PENDING' ? null : getIstTimeHHMMSS(now),
        evaluatedAt: input.verdict === 'PENDING' ? null : now,
        createdAt: now,
      })
      .onConflictDoUpdate({
        target: counterfactualOutcomes.decisionIdRef,
        set: {
          priceAfter5m: nullableFinite(input.priceAfter5m),
          priceAfter15m: nullableFinite(input.priceAfter15m),
          priceAfter30m: nullableFinite(input.priceAfter30m),
          simulatedNetPnlInr: finiteOr(input.simulatedNetPnlInr, 0),
          verdict: input.verdict,
          evaluatedTimeIst: input.verdict === 'PENDING' ? null : getIstTimeHHMMSS(now),
          evaluatedAt: input.verdict === 'PENDING' ? null : now,
        },
      });
    markPgWrite('counterfactual_outcomes', `Updated counterfactual ${input.decisionIdRef} (${input.verdict})`);
  } catch (error) {
    handleBackgroundPgError('upsertCounterfactualOutcomePg', error);
  }
}

/**
 * 8. Daily Ledger Snapshot + Orders Write-Through (today-focused hydration).
 */
export async function saveDailyLedgerSnapshotPg(
  snapshot: PersistedDailyLedgerState
): Promise<void> {
  if (!canRunBackgroundPgWrite()) return;
  try {
    const now = new Date();
    await db
      .insert(dailyLedgerSnapshots)
      .values({
        dateIst: snapshot.dateIst,
        executionMode: snapshot.riskSettings.executionMode,
        riskSettingsJson: snapshot.riskSettings,
        dailyCountersJson: snapshot.dailyCounters,
        updatedAtIso: snapshot.updatedAtIso,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: dailyLedgerSnapshots.dateIst,
        set: {
          executionMode: snapshot.riskSettings.executionMode,
          riskSettingsJson: snapshot.riskSettings,
          dailyCountersJson: snapshot.dailyCounters,
          updatedAtIso: snapshot.updatedAtIso,
          updatedAt: now,
        },
      });

    if (Array.isArray(snapshot.audits) && snapshot.audits.length > 0) {
      await saveExecutionAuditsPg(snapshot.audits);
    }
    markPgWrite('daily_ledger_snapshots', `Saved daily ledger (${snapshot.dateIst}, ${snapshot.audits.length} orders)`);
  } catch (error) {
    if (isTransientSqlProxyError(error)) {
      markTransientSqlBackoff('saveDailyLedgerSnapshotPg', error);
      return;
    }
    console.warn(`[CloudSQL] saveDailyLedgerSnapshotPg failed: ${formatSqlErrorSummary(error)}`);
    throw new Error('Failed to persist daily execution ledger.', { cause: error });
  }
}

export async function loadLatestDailyLedgerSnapshotPg(
  todayIst: string
): Promise<PersistedDailyLedgerState | null> {
  if (!isSqlConfigured()) return null;
  try {
    // Load TODAY'S orders only for UI/runtime consistency (historical days remain in orders_audit for ML)
    const [todayRows, todayAudits] = await Promise.all([
      db
        .select()
        .from(dailyLedgerSnapshots)
        .where(eq(dailyLedgerSnapshots.dateIst, todayIst))
        .limit(1),
      loadExecutionAuditsPg(200, todayIst),
    ]);

    const ledgerRow = todayRows[0];
    if (!ledgerRow && todayAudits.length === 0) return null;

    return {
      schemaVersion: 1,
      dateIst: ledgerRow?.dateIst ?? todayIst,
      riskSettings: (ledgerRow?.riskSettingsJson as PersistedDailyLedgerState['riskSettings']) ?? {
        executionMode: 'LIVE',
        defaultCapitalInr: 500_000,
        riskPerTradePct: 1.0,
        maxDailyLossPct: 2.0,
        maxConsecutiveSl: 3,
        maxConsecutiveSlippageBreaches: 2,
        maxSlippageBreachPct: 2.0,
      },
      dailyCounters: (ledgerRow?.dailyCountersJson as PersistedDailyLedgerState['dailyCounters']) ?? {
        dailyRealizedLossInr: 0,
        consecutiveFullSlCount: 0,
        consecutiveSlippageBreachCount: 0,
        paused: false,
        triggeredReasons: [],
        rolling5dDrawdownPct: 0,
        shadowVetoSummary: {
          vetoedCount: 0,
          vetoCorrectAvoidedLossCount: 0,
          vetoMissedWinnerCount: 0,
          avoidedLossInr: 0,
          missedProfitInr: 0,
          netVetoValueInr: 0,
          vetoAccuracyPct: 0,
        },
      },
      audits: todayAudits,
      updatedAtIso: ledgerRow?.updatedAtIso ?? new Date().toISOString(),
    };
  } catch (error) {
    console.error('[CloudSQL] loadLatestDailyLedgerSnapshotPg failed:', error);
    throw new Error('Failed to load daily execution ledger.', { cause: error });
  }
}

/**
 * 9. Append-Only Model Registry (`model_registry` with `is_active` lifecycle).
 * Reuses active record if same version & fingerprint; when a new version is promoted,
 * retires prior `is_active = true` rows (`is_active = false`, `retired_at = now()`) and inserts a new row.
 */
export async function saveModelSnapshotPg(
  payload: PersistedAstraqModelState,
  trainingDataSource: 'FROZEN_BASE_UNTIL_REAL_DATA' | 'REAL_STREAM_TRAINED' = 'FROZEN_BASE_UNTIL_REAL_DATA',
  realSampleCount = 0
): Promise<void> {
  if (!canRunBackgroundPgWrite()) return;
  try {
    let promoted = false;
    await db.transaction(async (tx) => {
      // Serialize concurrent model promotions so strictly 1 row is ever is_active = true
      await tx.execute(sql`SELECT pg_advisory_xact_lock(904211)`);

      const activeRows = await tx
        .select()
        .from(modelRegistry)
        .where(eq(modelRegistry.isActive, true))
        .orderBy(desc(modelRegistry.id))
        .limit(1);

      const active = activeRows[0];
      if (active && payload.champion.version < active.version) {
        return; // Monotonic version guard
      }

      const now = new Date();
      // Reuse the active row whenever modelId, version, and trainingDataSource match
      // (so incremental Specialist B live-sample refreshes update in place rather than
      // piling up duplicate v11 rows in model_registry). Retire & insert a new row ONLY
      // when a new version is promoted or trainingDataSource transitions.
      const isSameActiveVersion =
        Boolean(active) &&
        active.version === payload.champion.version &&
        active.modelId === payload.champion.modelId &&
        (active.trainingDataSource === trainingDataSource ||
          (active.trainingDataSource === 'REAL_STREAM_TRAINED' &&
            trainingDataSource === 'FROZEN_BASE_UNTIL_REAL_DATA'));

      if (isSameActiveVersion) {
        await tx
          .update(modelRegistry)
          .set({
            championJson: payload.champion,
            predictionFingerprint: payload.predictionFingerprint ?? active.predictionFingerprint,
            realSampleCount: Math.max(active.realSampleCount, Math.round(finiteOr(realSampleCount, 0))),
            oosProfitFactor: finiteOr(payload.champion.guardrail?.oosProfitFactor, active.oosProfitFactor),
            oosRocAuc: finiteOr(payload.champion.guardrail?.oosRocAuc, active.oosRocAuc),
            oosBrierScore: finiteOr(payload.champion.guardrail?.oosBrierScore, active.oosBrierScore),
            lastAutoTrainIstDate: payload.lastAutoTrainIstDate ?? active.lastAutoTrainIstDate,
            lastMlTrainIso: payload.lastMlTrainIso ?? active.lastMlTrainIso,
            lastMlTrainOutcome: payload.lastMlTrainOutcome ?? active.lastMlTrainOutcome,
            latestGeminiReflection: payload.latestGeminiReflection ?? active.latestGeminiReflection,
          })
          .where(eq(modelRegistry.id, active.id));
        return;
      }

      const deactivateReason =
        active && active.version === payload.champion.version
          ? `RETRAINED_${trainingDataSource}_V${payload.champion.version}`
          : `SUPERSEDED_BY_V${payload.champion.version}`;

      // Retire all prior active versions before inserting the new active record
      await tx
        .update(modelRegistry)
        .set({
          isActive: false,
          retiredAt: now,
          deactivationReason: deactivateReason,
        })
        .where(eq(modelRegistry.isActive, true));

      await tx.insert(modelRegistry).values({
        modelId: payload.champion.modelId,
        version: payload.champion.version,
        isActive: true,
        trainingDataSource,
        realSampleCount: Math.round(finiteOr(realSampleCount, 0)),
        oosProfitFactor: finiteOr(payload.champion.guardrail?.oosProfitFactor, 0),
        oosRocAuc: finiteOr(payload.champion.guardrail?.oosRocAuc, 0),
        oosBrierScore: finiteOr(payload.champion.guardrail?.oosBrierScore, 0),
        predictionFingerprint: payload.predictionFingerprint ?? null,
        lastAutoTrainIstDate: payload.lastAutoTrainIstDate ?? null,
        lastMlTrainIso: payload.lastMlTrainIso ?? null,
        lastMlTrainOutcome: payload.lastMlTrainOutcome ?? null,
        latestGeminiReflection: payload.latestGeminiReflection ?? null,
        championJson: payload.champion,
        promotedAt: now,
        retiredAt: null,
        deactivationReason: null,
        createdAt: now,
      });
      promoted = true;
    });

    if (promoted) {
      markPgWrite('model_registry', `Promoted active AstraQ model v${payload.champion.version} (${trainingDataSource})`);
    }
  } catch (error) {
    if (isTransientSqlProxyError(error)) {
      markTransientSqlBackoff('saveModelSnapshotPg', error);
      return;
    }
    console.warn(`[CloudSQL] saveModelSnapshotPg failed: ${formatSqlErrorSummary(error)}`);
    throw new Error('Failed to persist AstraQ ML model registry entry.', { cause: error });
  }
}

export async function loadModelSnapshotPg(): Promise<PersistedAstraqModelState | null> {
  if (!isSqlConfigured()) return null;
  try {
    const rows = await db
      .select()
      .from(modelRegistry)
      .where(eq(modelRegistry.isActive, true))
      .orderBy(desc(modelRegistry.id))
      .limit(1);
    const active = rows[0];
    if (!active || !active.championJson) return null;

    const prevRows = await db
      .select()
      .from(modelRegistry)
      .where(eq(modelRegistry.isActive, false))
      .orderBy(desc(modelRegistry.id))
      .limit(1);

    return {
      schemaVersion: 1,
      champion: active.championJson as TwoSpecialistBrainModelV2,
      previousChampion: (prevRows[0]?.championJson as TwoSpecialistBrainModelV2 | null) ?? null,
      lastAutoTrainIstDate: active.lastAutoTrainIstDate ?? null,
      lastMlTrainIso: active.lastMlTrainIso ?? null,
      lastMlTrainOutcome: active.lastMlTrainOutcome ?? null,
      latestGeminiReflection: active.latestGeminiReflection ?? null,
      predictionFingerprint: active.predictionFingerprint ?? null,
      updatedAtIso: active.promotedAt ? active.promotedAt.toISOString() : new Date().toISOString(),
    };
  } catch (error) {
    console.error('[CloudSQL] loadModelSnapshotPg failed:', error);
    throw new Error('Failed to load active AstraQ ML model from registry.', { cause: error });
  }
}

const VALID_REGIME_SET = new Set<MarketRegimeTag>([
  'OPENING_DRIVE',
  'TRENDING_EXPANSION',
  'MEAN_REVERSION',
  'HIGH_VOL_SHOCK',
  'LUNCH_CHOP',
  'EXHAUSTION_REVERSAL',
]);

function normalizeMarketRegimeTag(raw: unknown): MarketRegimeTag {
  const s = typeof raw === 'string' ? raw.toUpperCase() : '';
  if (VALID_REGIME_SET.has(s as MarketRegimeTag)) {
    return s as MarketRegimeTag;
  }
  return 'TRENDING_EXPANSION';
}

function lotSizeForSymbol(symbol: string): number {
  const sym = symbol.toUpperCase();
  if (sym === 'NIFTY') return 65;
  if (sym === 'BANKNIFTY') return 30;
  if (sym === 'SENSEX') return 20;
  return 250;
}

function parseMinutesOfDayIst(timeIst: string): number {
  const parts = String(timeIst || '10:00').split(':').map(Number);
  const hh = Number.isFinite(parts[0]) ? parts[0] : 10;
  const mm = Number.isFinite(parts[1]) ? parts[1] : 0;
  return hh * 60 + mm;
}

export interface RealPgTrainingCorpusBundle {
  corpus: HistoricalLabeledSetupV2[];
  microSamples: LiveMicroSampleRecord[];
  stats: {
    aiDecisionForwardCount: number;
    counterfactualCount: number;
    liveSampleCount: number;
    totalCorpusCount: number;
    wins: number;
    losses: number;
    dateRange: string;
  };
}

/**
 * Loads 100% genuine real-stream labeled training setups directly from PostgreSQL:
 *  1) Deduplicated 5-min `ai_decisions` rows paired with verified future real option LTP
 *     (+10 to +35 min later on the exact same `option_instrument_key` and trading day).
 *  2) Resolved `counterfactual_outcomes` joined with their real 35-dim `ai_decisions` vectors.
 *  3) Existing `ml_live_samples` (real live trades & resolved shadow vetoes).
 * Zero synthetic bars, zero PRNG random walks, zero fabricated premiums.
 */
export async function loadRealStreamTrainingCorpusPg(): Promise<RealPgTrainingCorpusBundle> {
  const empty: RealPgTrainingCorpusBundle = {
    corpus: [],
    microSamples: [],
    stats: {
      aiDecisionForwardCount: 0,
      counterfactualCount: 0,
      liveSampleCount: 0,
      totalCorpusCount: 0,
      wins: 0,
      losses: 0,
      dateRange: 'none',
    },
  };
  if (!isSqlConfigured() || isSqlInTransientBackoff() || !isSqlSocketAvailable()) {
    return empty;
  }

  try {
    const refDate = getIstDateString();
    const corpus: HistoricalLabeledSetupV2[] = [];
    const microMap = new Map<string, LiveMicroSampleRecord>();

    // 1. Existing persisted ml_live_samples
    const existingLive = await loadLiveSamplesPg(2000);
    for (const s of existingLive) {
      if (!Array.isArray(s.x35) || s.x35.length !== 35) continue;
      microMap.set(hashSample(s), s);
    }

    // 2. Real forward-labeled 5-minute deduplicated stream setups from ai_decisions
    const forwardRes = await db.execute(sql`
      WITH ordered AS (
        SELECT
          id,
          decision_id,
          date_ist,
          time_ist,
          timestamp_iso::timestamptz AS ts,
          symbol,
          option_instrument_key,
          direction,
          market_regime,
          gates_passed,
          spot_price,
          india_vix,
          option_ltp,
          feature_vector_json,
          date_trunc('minute', timestamp_iso::timestamptz)
            - (((extract(minute from timestamp_iso::timestamptz)::int % 5)) * interval '1 minute') AS bucket_5m
        FROM ai_decisions
        WHERE feature_vector_json IS NOT NULL
          AND jsonb_typeof(feature_vector_json) = 'array'
          AND jsonb_array_length(feature_vector_json) = 35
          AND option_ltp > 0
          AND option_instrument_key IS NOT NULL
      ),
      dedup AS (
        SELECT DISTINCT ON (date_ist, symbol, option_instrument_key, bucket_5m)
          id, decision_id, date_ist, time_ist, ts, symbol, option_instrument_key,
          direction, market_regime, gates_passed, spot_price, india_vix, option_ltp, feature_vector_json
        FROM ordered
        ORDER BY date_ist, symbol, option_instrument_key, bucket_5m, ts ASC
      )
      SELECT
        d.id,
        d.decision_id,
        d.date_ist,
        d.time_ist,
        EXTRACT(EPOCH FROM d.ts) * 1000.0 AS ts_ms,
        d.symbol,
        d.direction,
        d.market_regime,
        d.gates_passed,
        d.spot_price,
        d.india_vix,
        d.option_ltp AS entry_ltp,
        f.option_ltp AS exit_ltp,
        EXTRACT(EPOCH FROM (f.ts - d.ts)) / 60.0 AS hold_mins,
        d.feature_vector_json
      FROM dedup d
      INNER JOIN LATERAL (
        SELECT option_ltp, ts
        FROM ordered o
        WHERE o.date_ist = d.date_ist
          AND o.option_instrument_key = d.option_instrument_key
          AND o.ts >= d.ts + interval '10 minutes'
          AND o.ts <= d.ts + interval '35 minutes'
        ORDER BY ABS(EXTRACT(EPOCH FROM (o.ts - (d.ts + interval '20 minutes')))) ASC
        LIMIT 1
      ) f ON true
      ORDER BY d.ts ASC
      LIMIT 4000
    `);

    const seenDecisionIds = new Set<string>();
    let aiDecisionForwardCount = 0;

    const forwardRows = (forwardRes.rows ?? []) as Array<Record<string, unknown>>;
    for (const row of forwardRows) {
      const fvRaw = row.feature_vector_json;
      if (!Array.isArray(fvRaw) || fvRaw.length !== 35) continue;
      const x35 = fvRaw.map((v) => finiteOr(v, 0));
      const entryLtp = finiteOr(row.entry_ltp, 0);
      const exitLtp = finiteOr(row.exit_ltp, 0);
      if (entryLtp <= 0 || exitLtp <= 0) continue;

      const decisionId = String(row.decision_id ?? `PG-DEC-${row.id}`);
      seenDecisionIds.add(decisionId);
      const dateIst = String(row.date_ist ?? refDate);
      const timeIst = String(row.time_ist ?? '10:00:00');
      const symbol = String(row.symbol ?? 'NIFTY');
      const qty = lotSizeForSymbol(symbol);
      const charges = calculateIndianFnOCharges(entryLtp, exitLtp, qty).totalCharges;
      const grossInr = Number(((exitLtp - entryLtp) * qty).toFixed(2));
      const netInr = Number((grossInr - charges).toFixed(2));
      const grossPct = Number((((exitLtp - entryLtp) / entryLtp) * 100).toFixed(2));
      const netPct = Number(((netInr / Math.max(1, entryLtp * qty)) * 100).toFixed(2));
      const label: 0 | 1 = exitLtp > entryLtp ? 1 : 0;

      corpus.push({
        id: `PG-FWD-${row.id}`,
        dateIst,
        year: dateIst.slice(0, 4),
        timestampMs: Math.round(finiteOr(row.ts_ms, Date.now())),
        minutesOfDayIst: parseMinutesOfDayIst(timeIst),
        direction: String(row.direction) === 'BUY_PUT' ? 'BUY_PUT' : 'BUY_CALL',
        spotPrice: finiteOr(row.spot_price, 0),
        indiaVix: finiteOr(row.india_vix, 14),
        dte: Math.max(0, Number(((x35[32] ?? 0) * 5).toFixed(2))),
        isExpiryDay: (x35[33] ?? 0) >= 0.5,
        marketRegime: normalizeMarketRegimeTag(row.market_regime),
        waveLegNumber: Math.max(1, Math.round((x35[18] ?? 0) * 3 + 1)),
        gatesPassed: Math.max(0, Math.min(5, Math.round(finiteOr(row.gates_passed, 3)))),
        featureVector35: x35,
        recencyWeight: computeRecencyWeight(dateIst, refDate),
        label,
        grossPnlPct: grossPct,
        netPnlPct: netPct,
        entryPremium: entryLtp,
        exitPremium: exitLtp,
        chargesInr: Number(charges.toFixed(2)),
        netPnlInr: netInr,
        holdMinutes: Math.max(10, Math.round(finiteOr(row.hold_mins, 20))),
        source: 'SHADOW_VETO',
      });
      aiDecisionForwardCount += 1;

      // Feed decisive real forward outcomes (>=1.5% move) into Specialist B microstructure samples
      if (Math.abs(grossPct) >= 1.5) {
        const microRec: LiveMicroSampleRecord = {
          x35,
          y: label,
          kind: 'SHADOW_VETO',
        };
        microMap.set(hashSample(microRec), microRec);
      }
    }

    // 3. Resolved real counterfactual_outcomes joined with ai_decisions
    const cfRes = await db.execute(sql`
      SELECT
        c.id,
        c.decision_id_ref,
        c.date_ist,
        c.symbol,
        c.veto_entry_price,
        COALESCE(c.price_after_30m, c.price_after_15m, c.price_after_5m) AS exit_ltp,
        c.simulated_net_pnl_inr,
        c.verdict,
        d.time_ist,
        EXTRACT(EPOCH FROM d.timestamp_iso::timestamptz) * 1000.0 AS ts_ms,
        d.direction,
        d.market_regime,
        d.gates_passed,
        d.spot_price,
        d.india_vix,
        d.feature_vector_json
      FROM counterfactual_outcomes c
      INNER JOIN ai_decisions d
        ON (d.id = c.ai_decision_id OR d.decision_id = c.decision_id_ref)
      WHERE c.verdict IN ('MISSED_WINNER', 'AVOIDED_LOSS', 'FLAT')
        AND d.feature_vector_json IS NOT NULL
        AND jsonb_typeof(d.feature_vector_json) = 'array'
        AND jsonb_array_length(d.feature_vector_json) = 35
      ORDER BY d.timestamp_iso ASC
      LIMIT 1000
    `);

    let counterfactualCount = 0;
    const cfRows = (cfRes.rows ?? []) as Array<Record<string, unknown>>;
    for (const row of cfRows) {
      const fvRaw = row.feature_vector_json;
      if (!Array.isArray(fvRaw) || fvRaw.length !== 35) continue;
      const x35 = fvRaw.map((v) => finiteOr(v, 0));
      const entryLtp = finiteOr(row.veto_entry_price, 0);
      const exitLtp = finiteOr(row.exit_ltp, 0);
      if (entryLtp <= 0 || exitLtp <= 0) continue;

      const decRef = String(row.decision_id_ref ?? `CF-${row.id}`);
      const label: 0 | 1 =
        String(row.verdict) === 'MISSED_WINNER' || exitLtp > entryLtp ? 1 : 0;

      const microRec: LiveMicroSampleRecord = {
        x35,
        y: label,
        kind: 'SHADOW_VETO',
      };
      microMap.set(hashSample(microRec), microRec);

      if (!seenDecisionIds.has(decRef)) {
        const dateIst = String(row.date_ist ?? refDate);
        const timeIst = String(row.time_ist ?? '10:00:00');
        const symbol = String(row.symbol ?? 'NIFTY');
        const qty = lotSizeForSymbol(symbol);
        const charges = calculateIndianFnOCharges(entryLtp, exitLtp, qty).totalCharges;
        const grossInr = Number(((exitLtp - entryLtp) * qty).toFixed(2));
        const netInr = Number((grossInr - charges).toFixed(2));
        const grossPct = Number((((exitLtp - entryLtp) / entryLtp) * 100).toFixed(2));
        const netPct = Number(((netInr / Math.max(1, entryLtp * qty)) * 100).toFixed(2));

        corpus.push({
          id: `PG-CF-${row.id}`,
          dateIst,
          year: dateIst.slice(0, 4),
          timestampMs: Math.round(finiteOr(row.ts_ms, Date.now())),
          minutesOfDayIst: parseMinutesOfDayIst(timeIst),
          direction: String(row.direction) === 'BUY_PUT' ? 'BUY_PUT' : 'BUY_CALL',
          spotPrice: finiteOr(row.spot_price, 0),
          indiaVix: finiteOr(row.india_vix, 14),
          dte: Math.max(0, Number(((x35[32] ?? 0) * 5).toFixed(2))),
          isExpiryDay: (x35[33] ?? 0) >= 0.5,
          marketRegime: normalizeMarketRegimeTag(row.market_regime),
          waveLegNumber: Math.max(1, Math.round((x35[18] ?? 0) * 3 + 1)),
          gatesPassed: Math.max(0, Math.min(5, Math.round(finiteOr(row.gates_passed, 3)))),
          featureVector35: x35,
          recencyWeight: computeRecencyWeight(dateIst, refDate),
          label,
          grossPnlPct: grossPct,
          netPnlPct: netPct,
          entryPremium: entryLtp,
          exitPremium: exitLtp,
          chargesInr: Number(charges.toFixed(2)),
          netPnlInr: netInr,
          holdMinutes: 30,
          source: 'SHADOW_VETO',
        });
        counterfactualCount += 1;
      }
    }

    corpus.sort((a, b) => a.timestampMs - b.timestampMs);
    const microSamples = Array.from(microMap.values());
    const wins = corpus.filter((c) => c.label === 1).length;
    const losses = corpus.length - wins;
    const dateRange =
      corpus.length > 0
        ? `${corpus[0].dateIst} → ${corpus[corpus.length - 1].dateIst}`
        : 'none';

    return {
      corpus,
      microSamples,
      stats: {
        aiDecisionForwardCount,
        counterfactualCount,
        liveSampleCount: existingLive.length,
        totalCorpusCount: corpus.length,
        wins,
        losses,
        dateRange,
      },
    };
  } catch (error) {
    if (isTransientSqlProxyError(error)) {
      markTransientSqlBackoff('loadRealStreamTrainingCorpusPg', error);
      return empty;
    }
    console.warn(`[CloudSQL] loadRealStreamTrainingCorpusPg failed: ${formatSqlErrorSummary(error)}`);
    return empty;
  }
}

/**
 * Aggregates real verified post-veto `counterfactual_outcomes` from PostgreSQL
 * into a live Shadow Veto scorecard (zero placeholder zeros).
 */
export async function loadShadowVetoSummaryPg(dateIst?: string): Promise<{
  correctVetoes: number;
  missedWinners: number;
  stalledVetoes: number;
  netInrSaved: number;
  vetoAccuracyPct: number;
  pendingCount: number;
} | null> {
  if (!isSqlConfigured() || isSqlInTransientBackoff() || !isSqlSocketAvailable()) {
    return null;
  }
  try {
    const res = dateIst
      ? await db.execute(sql`
          SELECT
            COUNT(*) FILTER (WHERE verdict = 'AVOIDED_LOSS')::int AS avoided,
            COUNT(*) FILTER (WHERE verdict = 'MISSED_WINNER')::int AS missed,
            COUNT(*) FILTER (WHERE verdict = 'FLAT')::int AS flat,
            COUNT(*) FILTER (WHERE verdict = 'PENDING')::int AS pending,
            COALESCE(SUM(CASE
              WHEN verdict = 'AVOIDED_LOSS' THEN ABS(simulated_net_pnl_inr)
              WHEN verdict = 'MISSED_WINNER' THEN -ABS(simulated_net_pnl_inr)
              ELSE 0
            END), 0)::double precision AS net_saved
          FROM counterfactual_outcomes
          WHERE date_ist = ${dateIst}
        `)
      : await db.execute(sql`
          SELECT
            COUNT(*) FILTER (WHERE verdict = 'AVOIDED_LOSS')::int AS avoided,
            COUNT(*) FILTER (WHERE verdict = 'MISSED_WINNER')::int AS missed,
            COUNT(*) FILTER (WHERE verdict = 'FLAT')::int AS flat,
            COUNT(*) FILTER (WHERE verdict = 'PENDING')::int AS pending,
            COALESCE(SUM(CASE
              WHEN verdict = 'AVOIDED_LOSS' THEN ABS(simulated_net_pnl_inr)
              WHEN verdict = 'MISSED_WINNER' THEN -ABS(simulated_net_pnl_inr)
              ELSE 0
            END), 0)::double precision AS net_saved
          FROM counterfactual_outcomes
        `);
    const row = ((res.rows ?? [])[0] ?? {}) as Record<string, unknown>;
    const correctVetoes = Number(row.avoided ?? 0);
    const missedWinners = Number(row.missed ?? 0);
    const stalledVetoes = Number(row.flat ?? 0);
    const pendingCount = Number(row.pending ?? 0);
    const netInrSaved = Number(Number(row.net_saved ?? 0).toFixed(2));
    const decisive = correctVetoes + missedWinners;
    const vetoAccuracyPct =
      decisive > 0 ? Number(((correctVetoes / decisive) * 100).toFixed(1)) : 0;
    return {
      correctVetoes,
      missedWinners,
      stalledVetoes,
      netInrSaved,
      vetoAccuracyPct,
      pendingCount,
    };
  } catch (error) {
    if (isTransientSqlProxyError(error)) {
      markTransientSqlBackoff('loadShadowVetoSummaryPg', error);
      return null;
    }
    console.warn(`[CloudSQL] loadShadowVetoSummaryPg failed: ${formatSqlErrorSummary(error)}`);
    return null;
  }
}

/**
 * 10. Normalized Real-Stream 5-Minute Market Bars (`market_bars_5m`).
 */
export async function saveMarketArchivesPg(
  archives: readonly DailyMarketArchive[]
): Promise<number> {
  if (!canRunBackgroundPgWrite() || archives.length === 0) return 0;
  try {
    let savedBars = 0;
    for (const arch of archives.slice(-15)) {
      if (!arch?.meta?.dateIst || !Array.isArray(arch.bars)) continue;
      for (const bar of arch.bars.slice(-100)) {
        if (!bar?.timeIst || !bar.spotClose || bar.spotClose <= 0) continue;
        await db
          .insert(marketBars5m)
          .values({
            dateIst: bar.dateIst || arch.meta.dateIst,
            timeIst: bar.timeIst.slice(0, 16),
            timestampIso: (bar.timestampIso || new Date().toISOString()).slice(0, 40),
            symbol: 'NIFTY',
            spotOpen: finiteOr(bar.spotOpen, bar.spotClose),
            spotHigh: finiteOr(bar.spotHigh, bar.spotClose),
            spotLow: finiteOr(bar.spotLow, bar.spotClose),
            spotClose: finiteOr(bar.spotClose, 0),
            indiaVix: finiteOr(bar.indiaVix, 14),
            futuresLtp: finiteOr(bar.futuresLtp, bar.spotClose),
            futuresVwap: finiteOr(bar.futuresVwap, bar.spotClose),
            futuresRvol: finiteOr(bar.futuresRvol, 1),
            futuresBasis: finiteOr(bar.futuresBasis, 0),
            breadthPct: finiteOr(bar.breadthPct, 50),
            dte: Math.round(finiteOr(bar.dte, 3)),
            atmStrike: finiteOr(bar.atmStrike, 0),
            strikesJson: Array.isArray(bar.strikes) ? bar.strikes : [],
            dataOrigin: 'REAL_STREAM',
          })
          .onConflictDoUpdate({
            target: [marketBars5m.dateIst, marketBars5m.timeIst, marketBars5m.symbol],
            set: {
              spotHigh: finiteOr(bar.spotHigh, bar.spotClose),
              spotLow: finiteOr(bar.spotLow, bar.spotClose),
              spotClose: finiteOr(bar.spotClose, 0),
              indiaVix: finiteOr(bar.indiaVix, 14),
              futuresLtp: finiteOr(bar.futuresLtp, bar.spotClose),
              futuresVwap: finiteOr(bar.futuresVwap, bar.spotClose),
              futuresRvol: finiteOr(bar.futuresRvol, 1),
              futuresBasis: finiteOr(bar.futuresBasis, 0),
              breadthPct: finiteOr(bar.breadthPct, 50),
              strikesJson: Array.isArray(bar.strikes) ? bar.strikes : [],
            },
          });
        savedBars += 1;
      }
    }
    if (savedBars > 0) {
      markPgWrite('market_bars_5m', `Persisted ${savedBars} real 5-min market bar(s)`);
    }
    return savedBars;
  } catch (error) {
    if (isTransientSqlProxyError(error)) {
      markTransientSqlBackoff('saveMarketArchivesPg', error);
      return 0;
    }
    console.warn(`[CloudSQL] saveMarketArchivesPg failed: ${formatSqlErrorSummary(error)}`);
    throw new Error('Failed to persist 5-minute market bars.', { cause: error });
  }
}

export async function loadMarketArchivesPg(limitDays = 15): Promise<DailyMarketArchive[]> {
  if (!isSqlConfigured()) return [];
  try {
    const rows = await db
      .select()
      .from(marketBars5m)
      .orderBy(desc(marketBars5m.dateIst), desc(marketBars5m.timeIst))
      .limit(Math.max(10, Math.min(1500, limitDays * 80)));

    if (rows.length === 0) return [];

    const byDate = new Map<string, RecordedOptionChainBar[]>();
    for (const r of rows.reverse()) {
      const list = byDate.get(r.dateIst) ?? [];
      list.push({
        timestampIso: r.timestampIso,
        dateIst: r.dateIst,
        timeIst: r.timeIst,
        spotOpen: r.spotOpen,
        spotHigh: r.spotHigh,
        spotLow: r.spotLow,
        spotClose: r.spotClose,
        indiaVix: r.indiaVix,
        futuresLtp: r.futuresLtp,
        futuresVwap: r.futuresVwap,
        futuresRvol: r.futuresRvol,
        futuresBasis: r.futuresBasis,
        breadthPct: r.breadthPct,
        dte: r.dte,
        atmStrike: r.atmStrike,
        strikes: Array.isArray(r.strikesJson)
          ? (r.strikesJson as RecordedOptionChainBar['strikes'])
          : [],
      });
      byDate.set(r.dateIst, list);
    }

    const archives: DailyMarketArchive[] = [];
    for (const [dateIst, bars] of Array.from(byDate.entries()).sort((a, b) =>
      a[0].localeCompare(b[0])
    )) {
      const firstBar = bars[0] ?? null;
      const lastBar = bars[bars.length - 1] ?? null;
      const spotClose = lastBar?.spotClose ?? 0;
      const spotOpen = firstBar?.spotOpen ?? spotClose;
      const spotHigh = Math.max(...bars.map((b) => finiteOr(b.spotHigh, spotClose)));
      const spotLow = Math.min(...bars.map((b) => finiteOr(b.spotLow, spotClose)));
      const avgVix =
        bars.reduce((s, b) => s + finiteOr(b.indiaVix, 14), 0) / Math.max(1, bars.length);
      const approxBytes = JSON.stringify(bars).length;
      const meta: MarketArchiveMeta = {
        dateIst,
        barsRecorded: bars.length,
        expectedBars: 75,
        completenessPct: Number(Math.min(100, (bars.length / 75) * 100).toFixed(1)),
        firstBarIst: firstBar?.timeIst ?? null,
        lastBarIst: lastBar?.timeIst ?? null,
        spotOpen,
        spotHigh,
        spotLow,
        spotClose,
        avgVix: Number(avgVix.toFixed(2)),
        avgSpreadPct: 0.25,
        approxBytes,
        storageKey: `pg:market_bars_5m:${dateIst}`,
        updatedAt: lastBar?.timestampIso ?? new Date().toISOString(),
      };
      archives.push({ meta, bars });
    }
    return archives.slice(-limitDays);
  } catch (error) {
    console.error('[CloudSQL] loadMarketArchivesPg failed:', error);
    throw new Error('Failed to load 5-minute market bars.', { cause: error });
  }
}

/**
 * Load the latest real closing price per symbol from `market_bars_5m`
 * so paused off-hours UI displays real closing prices (zero dummy data).
 */
export async function loadLastClosingPricesPg(): Promise<LastClosingQuoteRow[]> {
  if (!isSqlConfigured()) return [];
  try {
    const res = await db.execute(sql`
      SELECT DISTINCT ON (symbol)
        symbol,
        date_ist,
        time_ist,
        spot_close,
        india_vix,
        futures_ltp,
        futures_vwap,
        atm_strike
      FROM market_bars_5m
      WHERE data_origin = 'REAL_STREAM' AND spot_close > 0
      ORDER BY symbol, date_ist DESC, time_ist DESC
    `);

    return ((res.rows ?? []) as Array<Record<string, unknown>>).map((r) => ({
      symbol: String(r.symbol || 'NIFTY'),
      dateIst: String(r.date_ist || ''),
      timeIst: String(r.time_ist || ''),
      spotClose: finiteOr(r.spot_close, 0),
      indiaVix: finiteOr(r.india_vix, 14),
      futuresLtp: finiteOr(r.futures_ltp, 0),
      futuresVwap: finiteOr(r.futures_vwap, 0),
      atmStrike: finiteOr(r.atm_strike, 0),
    }));
  } catch (error) {
    console.error('[CloudSQL] loadLastClosingPricesPg failed:', error);
    return [];
  }
}

/**
 * 11. User Usage & Admin Analytics Events (`user_usage_events`).
 */
export async function logUserUsageEventPg(args: {
  userId?: number | null;
  sessionId?: string;
  eventType: string;
  tabName?: string | null;
  deviceHint?: string;
  metadata?: Record<string, unknown> | null;
}): Promise<void> {
  if (!canRunBackgroundPgWrite()) return;
  try {
    const now = new Date();
    await db.insert(userUsageEvents).values({
      userId: args.userId ?? null,
      sessionId: (args.sessionId || 'web').slice(0, 80),
      eventType: args.eventType.slice(0, 40),
      tabName: args.tabName ? args.tabName.slice(0, 40) : null,
      deviceHint: (args.deviceHint || 'Web Session').slice(0, 120),
      dateIst: getIstDateString(now),
      timeIst: getIstTimeHHMMSS(now),
      metadataJson: args.metadata ?? null,
      createdAt: now,
    });
    markPgWrite('user_usage_events', `Logged usage event (${args.eventType})`);
  } catch (error) {
    handleBackgroundPgError('logUserUsageEventPg', error);
  }
}

/**
 * 12. Specialist B Real Live Microstructure Samples (`ml_live_samples`).
 */
export async function saveLiveSamplesPg(
  samples: readonly LiveMicroSampleRecord[]
): Promise<number> {
  if (!canRunBackgroundPgWrite() || samples.length === 0) return 0;
  try {
    const recent = samples.slice(-500);
    const rows = recent.map((s) => ({
      sampleHash: hashSample(s),
      kind: s.kind === 'SHADOW_VETO' ? 'SHADOW_VETO' : 'LIVE_TRADE',
      labelY: s.y === 1 ? 1 : 0,
      x35Json: s.x35.map((n) => Number(finiteOr(n, 0).toFixed(4))),
      dataOrigin: 'REAL_STREAM',
    }));

    for (let i = 0; i < rows.length; i += 100) {
      await db
        .insert(mlLiveSamples)
        .values(rows.slice(i, i + 100))
        .onConflictDoNothing({ target: mlLiveSamples.sampleHash });
    }
    markPgWrite('ml_live_samples', `Synced ${rows.length} real Specialist B sample(s)`);
    return rows.length;
  } catch (error) {
    if (isTransientSqlProxyError(error)) {
      markTransientSqlBackoff('saveLiveSamplesPg', error);
      return 0;
    }
    console.warn(`[CloudSQL] saveLiveSamplesPg failed: ${formatSqlErrorSummary(error)}`);
    throw new Error('Failed to persist live microstructure samples.', { cause: error });
  }
}

export async function loadLiveSamplesPg(limitCount = 2000): Promise<LiveMicroSampleRecord[]> {
  if (!isSqlConfigured()) return [];
  try {
    const rows = await db
      .select()
      .from(mlLiveSamples)
      .where(eq(mlLiveSamples.dataOrigin, 'REAL_STREAM'))
      .orderBy(desc(mlLiveSamples.id))
      .limit(Math.max(1, Math.min(2000, limitCount)));
    return rows.reverse().map((r) => ({
      x35: Array.isArray(r.x35Json) ? (r.x35Json as number[]) : [],
      y: r.labelY === 1 ? 1 : 0,
      kind: r.kind === 'SHADOW_VETO' ? 'SHADOW_VETO' : 'LIVE_TRADE',
    }));
  } catch (error) {
    console.error('[CloudSQL] loadLiveSamplesPg failed:', error);
    throw new Error('Failed to load live microstructure samples.', { cause: error });
  }
}

/**
 * 13. Autonomous Engine Timeline Events (`decision_events`).
 */
export async function saveDecisionEventsPg(
  events: readonly PersistedDecisionEventRecord[]
): Promise<number> {
  if (!canRunBackgroundPgWrite() || events.length === 0) return 0;
  try {
    const recent = events.slice(0, 50);
    for (const ev of recent) {
      if (!ev?.id) continue;
      const dateIst = ev.timestampIso
        ? getIstDateString(new Date(Date.parse(ev.timestampIso) || Date.now()))
        : getIstDateString();
      await db
        .insert(decisionEvents)
        .values({
          eventId: String(ev.id).slice(0, 128),
          dateIst,
          timestampIso: String(ev.timestampIso || new Date().toISOString()).slice(0, 40),
          timeIst: String(ev.timeIst || '').slice(0, 16),
          category: String(ev.category || 'SCAN').slice(0, 32),
          summary: String(ev.summary || '').slice(0, 300),
          detail: String(ev.detail || '').slice(0, 1200),
        })
        .onConflictDoUpdate({
          target: decisionEvents.eventId,
          set: {
            summary: String(ev.summary || '').slice(0, 300),
            detail: String(ev.detail || '').slice(0, 1200),
          },
        });
    }
    markPgWrite('decision_events', `Persisted ${recent.length} decision event(s)`);
    return recent.length;
  } catch (error) {
    if (isTransientSqlProxyError(error)) {
      markTransientSqlBackoff('saveDecisionEventsPg', error);
      return 0;
    }
    console.warn(`[CloudSQL] saveDecisionEventsPg failed: ${formatSqlErrorSummary(error)}`);
    throw new Error('Failed to persist decision events.', { cause: error });
  }
}

export async function loadDecisionEventsPg(
  limitCount = 30,
  onlyDateIst?: string
): Promise<PersistedDecisionEventRecord[]> {
  if (!isSqlConfigured()) return [];
  try {
    const query = onlyDateIst
      ? db
          .select()
          .from(decisionEvents)
          .where(eq(decisionEvents.dateIst, onlyDateIst))
          .orderBy(desc(decisionEvents.timestampIso))
          .limit(Math.max(1, Math.min(100, limitCount)))
      : db
          .select()
          .from(decisionEvents)
          .orderBy(desc(decisionEvents.timestampIso))
          .limit(Math.max(1, Math.min(100, limitCount)));

    const rows = await query;
    return rows.map((r) => ({
      id: r.eventId,
      timestampIso: r.timestampIso,
      timeIst: r.timeIst,
      category: r.category as PersistedDecisionEventRecord['category'],
      summary: r.summary,
      detail: r.detail,
    }));
  } catch (error) {
    console.error('[CloudSQL] loadDecisionEventsPg failed:', error);
    throw new Error('Failed to load decision events.', { cause: error });
  }
}

/**
 * 14. Rolling Regime Performance Stats (`regime_performance_stats`).
 */
export async function saveRegimeStatsPg(docs: readonly RegimePerformanceDoc[]): Promise<number> {
  if (!canRunBackgroundPgWrite() || docs.length === 0) return 0;
  try {
    const now = new Date();
    for (const d of docs) {
      await db
        .insert(regimePerformanceStats)
        .values({
          regimeId: d.regimeId,
          rolling30dTrades: Math.round(finiteOr(d.rolling30dTrades, 0)),
          winRatePct: finiteOr(d.winRatePct, 0),
          netExpectancyInr: finiteOr(d.netExpectancyInr, 0),
          netProfitFactor: finiteOr(d.netProfitFactor, 0),
          slWickOutRatePct: finiteOr(d.slWickOutRatePct, 0),
          activeRegimeMultiplier: finiteOr(d.activeRegimeMultiplier, 1),
          slAtrWideningPct: finiteOr(d.slAtrWideningPct, 0),
          updatedAt: now,
        })
        .onConflictDoUpdate({
          target: regimePerformanceStats.regimeId,
          set: {
            rolling30dTrades: Math.round(finiteOr(d.rolling30dTrades, 0)),
            winRatePct: finiteOr(d.winRatePct, 0),
            netExpectancyInr: finiteOr(d.netExpectancyInr, 0),
            netProfitFactor: finiteOr(d.netProfitFactor, 0),
            slWickOutRatePct: finiteOr(d.slWickOutRatePct, 0),
            activeRegimeMultiplier: finiteOr(d.activeRegimeMultiplier, 1),
            slAtrWideningPct: finiteOr(d.slAtrWideningPct, 0),
            updatedAt: now,
          },
        });
    }
    markPgWrite('regime_performance_stats', `Updated ${docs.length} regime performance stat(s)`);
    return docs.length;
  } catch (error) {
    if (isTransientSqlProxyError(error)) {
      markTransientSqlBackoff('saveRegimeStatsPg', error);
      return 0;
    }
    console.warn(`[CloudSQL] saveRegimeStatsPg failed: ${formatSqlErrorSummary(error)}`);
    throw new Error('Failed to persist regime performance stats.', { cause: error });
  }
}

/**
 * 15. Go-Live Readiness Tracker State (`readiness_tracker_state`).
 */
export async function saveReadinessStatePg(
  overallCompletionPct: number,
  payload: Record<string, unknown>
): Promise<void> {
  if (!canRunBackgroundPgWrite()) return;
  try {
    const now = new Date();
    await db
      .insert(readinessTrackerState)
      .values({
        stateKey: 'default',
        overallCompletionPct: finiteOr(overallCompletionPct, 0),
        payloadJson: payload,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: readinessTrackerState.stateKey,
        set: {
          overallCompletionPct: finiteOr(overallCompletionPct, 0),
          payloadJson: payload,
          updatedAt: now,
        },
      });
    markPgWrite('readiness_tracker_state', `Persisted Go-Live readiness (${overallCompletionPct.toFixed(1)}%)`);
  } catch (error) {
    if (isTransientSqlProxyError(error)) {
      markTransientSqlBackoff('saveReadinessStatePg', error);
      return;
    }
    console.warn(`[CloudSQL] saveReadinessStatePg failed: ${formatSqlErrorSummary(error)}`);
    throw new Error('Failed to persist readiness tracker state.', { cause: error });
  }
}

export async function loadReadinessStatePg(): Promise<Record<string, unknown> | null> {
  if (!isSqlConfigured()) return null;
  try {
    const rows = await db
      .select()
      .from(readinessTrackerState)
      .where(eq(readinessTrackerState.stateKey, 'default'))
      .limit(1);
    const row = rows[0];
    if (!row || !row.payloadJson || typeof row.payloadJson !== 'object') return null;
    return row.payloadJson as Record<string, unknown>;
  } catch (error) {
    console.warn(`[CloudSQL] loadReadinessStatePg failed: ${formatSqlErrorSummary(error)}`);
    throw new Error('Failed to load readiness tracker state.', { cause: error });
  }
}

/**
 * 16. Read-Only App Configuration Snapshots (`app_settings_snapshots`).
 */
export async function saveSettingsSnapshotPg(
  configKey: string,
  payload: Record<string, unknown>,
  updatedByUserId?: number
): Promise<void> {
  if (!canRunBackgroundPgWrite()) return;
  try {
    const now = new Date();
    await db
      .insert(appSettingsSnapshots)
      .values({
        configKey: configKey.slice(0, 64),
        updatedByUserId: updatedByUserId ?? null,
        payloadJson: payload,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: appSettingsSnapshots.configKey,
        set: {
          updatedByUserId: updatedByUserId ?? null,
          payloadJson: payload,
          updatedAt: now,
        },
      });
    markPgWrite('app_settings_snapshots', `Persisted config snapshot (${configKey})`);
  } catch (error) {
    if (isTransientSqlProxyError(error)) {
      markTransientSqlBackoff('saveSettingsSnapshotPg', error);
      return;
    }
    console.warn(`[CloudSQL] saveSettingsSnapshotPg failed: ${formatSqlErrorSummary(error)}`);
    throw new Error('Failed to persist settings snapshot.', { cause: error });
  }
}

/**
 * One-time cleanup of pre-today historical rows (`date_ist < todayIst`).
 * Retains today's and all future days permanently for ML training.
 */
export async function cleanPreTodayRecordsPg(todayIst: string): Promise<{
  ordersDeleted: number;
  decisionsDeleted: number;
  barsDeleted: number;
  ledgersDeleted: number;
  eventsDeleted: number;
}> {
  if (!isSqlConfigured()) {
    return {
      ordersDeleted: 0,
      decisionsDeleted: 0,
      barsDeleted: 0,
      ledgersDeleted: 0,
      eventsDeleted: 0,
    };
  }
  const [oDel, dDel, bDel, lDel, eDel] = await Promise.all([
    db.delete(ordersAudit).where(lt(ordersAudit.dateIst, todayIst)).returning({ id: ordersAudit.id }),
    db.delete(aiDecisions).where(lt(aiDecisions.dateIst, todayIst)).returning({ id: aiDecisions.id }),
    db.delete(marketBars5m).where(lt(marketBars5m.dateIst, todayIst)).returning({ id: marketBars5m.id }),
    db
      .delete(dailyLedgerSnapshots)
      .where(lt(dailyLedgerSnapshots.dateIst, todayIst))
      .returning({ id: dailyLedgerSnapshots.id }),
    db
      .delete(decisionEvents)
      .where(and(lt(decisionEvents.dateIst, todayIst)))
      .returning({ id: decisionEvents.id }),
  ]);
  markPgWrite(
    'orders_audit',
    `Cleaned pre-${todayIst} rows (orders=${oDel.length}, decisions=${dDel.length}, bars=${bDel.length})`
  );
  return {
    ordersDeleted: oDel.length,
    decisionsDeleted: dDel.length,
    barsDeleted: bDel.length,
    ledgersDeleted: lDel.length,
    eventsDeleted: eDel.length,
  };
}

/**
 * Export compact sanitized slices of all 9 canonical tables for asynchronous Firebase Failover mirroring.
 */
export async function exportNineFailoverBackupTablesPg(todayIst: string) {
  const [
    userRows,
    prefRows,
    orderRows,
    adjRows,
    decisionRows,
    cfRows,
    modelRows,
    barRows,
    usageRows,
  ] = await Promise.all([
    db
      .select({
        uid: users.uid,
        email: users.email,
        displayName: users.displayName,
        role: users.role,
        loginCount: users.loginCount,
        lastDeviceHint: users.lastDeviceHint,
        lastLoginAt: users.lastLoginAt,
      })
      .from(users)
      .limit(20),
    db.select().from(userPreferences).limit(20),
    db
      .select()
      .from(ordersAudit)
      .where(eq(ordersAudit.dateIst, todayIst))
      .orderBy(desc(ordersAudit.timestampIso))
      .limit(100),
    db
      .select()
      .from(positionAdjustments)
      .where(eq(positionAdjustments.dateIst, todayIst))
      .orderBy(desc(positionAdjustments.timestampIso))
      .limit(100),
    db
      .select({
        decisionId: aiDecisions.decisionId,
        dateIst: aiDecisions.dateIst,
        timeIst: aiDecisions.timeIst,
        timestampIso: aiDecisions.timestampIso,
        symbol: aiDecisions.symbol,
        direction: aiDecisions.direction,
        marketRegime: aiDecisions.marketRegime,
        modelVersion: aiDecisions.modelVersion,
        specialistAProb: aiDecisions.specialistAProb,
        specialistBProb: aiDecisions.specialistBProb,
        calibratedProbPct: aiDecisions.calibratedProbPct,
        gatesPassed: aiDecisions.gatesPassed,
        geminiVerdict: aiDecisions.geminiVerdict,
        approved: aiDecisions.approved,
        rejectionReason: aiDecisions.rejectionReason,
        spotPrice: aiDecisions.spotPrice,
        indiaVix: aiDecisions.indiaVix,
        dataOrigin: aiDecisions.dataOrigin,
      })
      .from(aiDecisions)
      .where(eq(aiDecisions.dateIst, todayIst))
      .orderBy(desc(aiDecisions.timestampIso))
      .limit(100),
    db
      .select()
      .from(counterfactualOutcomes)
      .where(eq(counterfactualOutcomes.dateIst, todayIst))
      .orderBy(desc(counterfactualOutcomes.createdAt))
      .limit(100),
    db
      .select({
        modelId: modelRegistry.modelId,
        version: modelRegistry.version,
        isActive: modelRegistry.isActive,
        trainingDataSource: modelRegistry.trainingDataSource,
        realSampleCount: modelRegistry.realSampleCount,
        oosProfitFactor: modelRegistry.oosProfitFactor,
        oosRocAuc: modelRegistry.oosRocAuc,
        oosBrierScore: modelRegistry.oosBrierScore,
        predictionFingerprint: modelRegistry.predictionFingerprint,
        lastAutoTrainIstDate: modelRegistry.lastAutoTrainIstDate,
        lastMlTrainOutcome: modelRegistry.lastMlTrainOutcome,
        promotedAt: modelRegistry.promotedAt,
      })
      .from(modelRegistry)
      .orderBy(desc(modelRegistry.id))
      .limit(15),
    db
      .select({
        dateIst: marketBars5m.dateIst,
        timeIst: marketBars5m.timeIst,
        symbol: marketBars5m.symbol,
        spotOpen: marketBars5m.spotOpen,
        spotHigh: marketBars5m.spotHigh,
        spotLow: marketBars5m.spotLow,
        spotClose: marketBars5m.spotClose,
        indiaVix: marketBars5m.indiaVix,
        futuresLtp: marketBars5m.futuresLtp,
        futuresVwap: marketBars5m.futuresVwap,
        atmStrike: marketBars5m.atmStrike,
        dataOrigin: marketBars5m.dataOrigin,
      })
      .from(marketBars5m)
      .where(eq(marketBars5m.dateIst, todayIst))
      .orderBy(desc(marketBars5m.timeIst))
      .limit(80),
    db
      .select({
        id: userUsageEvents.id,
        eventType: userUsageEvents.eventType,
        tabName: userUsageEvents.tabName,
        deviceHint: userUsageEvents.deviceHint,
        dateIst: userUsageEvents.dateIst,
        timeIst: userUsageEvents.timeIst,
      })
      .from(userUsageEvents)
      .where(eq(userUsageEvents.dateIst, todayIst))
      .orderBy(desc(userUsageEvents.id))
      .limit(100),
  ]);

  return {
    snapshotDateIst: todayIst,
    mirroredAtIso: new Date().toISOString(),
    mirroredAtIst: getIstTimeHHMMSS(),
    backup_users: userRows,
    backup_user_preferences: prefRows,
    backup_orders_audit: orderRows.map(mapOrdersAuditRow),
    backup_position_adjustments: adjRows,
    backup_ai_decisions: decisionRows,
    backup_counterfactual_outcomes: cfRows,
    backup_model_registry: modelRows,
    backup_market_bars_5m: barRows,
    backup_user_usage_events: usageRows,
  };
}

function formatBytesPretty(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} kB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

const TABLE_META: Record<
  PostgresTableName,
  { label: string; category: 'CANONICAL' | 'LIFECYCLE' | 'OPERATIONAL' }
> = {
  users: { label: 'Users (Google SSO)', category: 'CANONICAL' },
  user_preferences: { label: 'User Preferences (Defaults)', category: 'LIFECYCLE' },
  sso_sessions: { label: 'SSO Sessions (is_active)', category: 'LIFECYCLE' },
  broker_token_sessions: { label: 'Broker Token Sessions (is_active)', category: 'LIFECYCLE' },
  orders_audit: { label: 'Orders Audit Ledger (Primary)', category: 'CANONICAL' },
  position_adjustments: { label: 'Position SL/Target Adjustments', category: 'CANONICAL' },
  ai_decisions: { label: 'AI Agent Decisions (Real Stream)', category: 'CANONICAL' },
  counterfactual_outcomes: { label: 'Counterfactual Veto Outcomes', category: 'CANONICAL' },
  model_registry: { label: 'AstraQ Model Registry (is_active)', category: 'LIFECYCLE' },
  market_bars_5m: { label: '5-Min Real Market Bars', category: 'CANONICAL' },
  user_usage_events: { label: 'User Usage & Analytics Events', category: 'CANONICAL' },
  daily_ledger_snapshots: { label: 'Daily Risk & Kill-Switch Ledgers', category: 'OPERATIONAL' },
  ml_live_samples: { label: 'Specialist B Real Samples', category: 'OPERATIONAL' },
  decision_events: { label: 'Engine Timeline Events', category: 'OPERATIONAL' },
  regime_performance_stats: { label: 'Regime Performance Metrics', category: 'OPERATIONAL' },
  readiness_tracker_state: { label: 'Go-Live Readiness State', category: 'OPERATIONAL' },
  app_settings_snapshots: { label: 'System Config Snapshots', category: 'OPERATIONAL' },
};

/**
 * Live PostgreSQL Connectivity, Latency, Storage & `is_active` Utilization Report.
 */
export async function getPostgresConnectivityAndUtilityReport(): Promise<PostgresConnectivityReport> {
  const now = new Date();
  const checkedAtIso = now.toISOString();
  const checkedAtIst = getIstTimeHHMMSS(now);
  const poolStats = getPoolMetrics();

  if (!isSqlConfigured()) {
    return {
      configured: false,
      connected: false,
      status: 'UNCONFIGURED',
      edition: 'Cloud SQL PostgreSQL (Developer Edition)',
      databaseName: null,
      postgresVersion: null,
      latencyMs: null,
      totalDatabaseBytes: 0,
      totalDatabasePretty: '0 B',
      developerFreeQuotaBytes: DEVELOPER_EDITION_STORAGE_QUOTA_BYTES,
      storageUtilizationPct: 0,
      totalPersistedRows: 0,
      pool: poolStats,
      tables: ALLOWED_POSTGRES_TABLES.map((t) => ({
        tableName: t,
        label: TABLE_META[t].label,
        category: TABLE_META[t].category,
        rowCount: 0,
        activeCount: null,
        staleCount: null,
        totalBytes: 0,
        prettySize: '0 B',
        lastUpdatedIso: null,
      })),
      lastWriteAtIso,
      lastWriteTimeIst,
      lastWriteTarget,
      lastSyncSummary,
      checkedAtIso,
      checkedAtIst,
      errorMessage: 'SQL_* environment variables are not configured in this runtime.',
    };
  }

  const startedMs = Date.now();
  try {
    const [
      metaResult,
      sizesResult,
      countsResult,
    ] = await Promise.all([
      db.execute(sql`
        SELECT
          current_database() AS db_name,
          current_setting('server_version') AS pg_version,
          pg_database_size(current_database())::bigint AS db_bytes,
          pg_size_pretty(pg_database_size(current_database())) AS db_pretty
      `),
      db.execute(sql`
        SELECT
          relname AS table_name,
          pg_total_relation_size(relid)::bigint AS total_bytes,
          pg_size_pretty(pg_total_relation_size(relid)) AS pretty_size
        FROM pg_stat_user_tables
        WHERE schemaname = 'public'
      `),
      db.execute(sql`
        SELECT 'users' AS tbl, COUNT(*)::int AS total, NULL::int AS active_cnt FROM users
        UNION ALL SELECT 'user_preferences', COUNT(*)::int, COUNT(*) FILTER (WHERE is_active = true)::int FROM user_preferences
        UNION ALL SELECT 'sso_sessions', COUNT(*)::int, COUNT(*) FILTER (WHERE is_active = true)::int FROM sso_sessions
        UNION ALL SELECT 'broker_token_sessions', COUNT(*)::int, COUNT(*) FILTER (WHERE is_active = true)::int FROM broker_token_sessions
        UNION ALL SELECT 'orders_audit', COUNT(*)::int, NULL::int FROM orders_audit
        UNION ALL SELECT 'position_adjustments', COUNT(*)::int, NULL::int FROM position_adjustments
        UNION ALL SELECT 'ai_decisions', COUNT(*)::int, NULL::int FROM ai_decisions
        UNION ALL SELECT 'counterfactual_outcomes', COUNT(*)::int, NULL::int FROM counterfactual_outcomes
        UNION ALL SELECT 'model_registry', COUNT(*)::int, COUNT(*) FILTER (WHERE is_active = true)::int FROM model_registry
        UNION ALL SELECT 'market_bars_5m', COUNT(*)::int, NULL::int FROM market_bars_5m
        UNION ALL SELECT 'user_usage_events', COUNT(*)::int, NULL::int FROM user_usage_events
        UNION ALL SELECT 'daily_ledger_snapshots', COUNT(*)::int, NULL::int FROM daily_ledger_snapshots
        UNION ALL SELECT 'ml_live_samples', COUNT(*)::int, NULL::int FROM ml_live_samples
        UNION ALL SELECT 'decision_events', COUNT(*)::int, NULL::int FROM decision_events
        UNION ALL SELECT 'regime_performance_stats', COUNT(*)::int, NULL::int FROM regime_performance_stats
        UNION ALL SELECT 'readiness_tracker_state', COUNT(*)::int, NULL::int FROM readiness_tracker_state
        UNION ALL SELECT 'app_settings_snapshots', COUNT(*)::int, NULL::int FROM app_settings_snapshots
      `),
    ]);

    const latencyMs = Math.max(1, Date.now() - startedMs);
    const metaRow = (metaResult.rows?.[0] ?? {}) as {
      db_name?: string;
      pg_version?: string;
      db_bytes?: string | number;
      db_pretty?: string;
    };

    const sizeMap = new Map<string, { bytes: number; pretty: string }>();
    for (const raw of (sizesResult.rows ?? []) as Array<{
      table_name?: string;
      total_bytes?: string | number;
      pretty_size?: string;
    }>) {
      if (raw.table_name) {
        const b = Number(raw.total_bytes ?? 0);
        sizeMap.set(raw.table_name, {
          bytes: Number.isFinite(b) ? b : 0,
          pretty: raw.pretty_size || formatBytesPretty(b),
        });
      }
    }

    const countMap = new Map<string, { total: number; active: number | null }>();
    for (const raw of (countsResult.rows ?? []) as Array<{
      tbl?: string;
      total?: number | string;
      active_cnt?: number | string | null;
    }>) {
      if (raw.tbl) {
        const total = Number(raw.total ?? 0);
        const active =
          raw.active_cnt === null || raw.active_cnt === undefined ? null : Number(raw.active_cnt);
        countMap.set(raw.tbl, { total, active });
      }
    }

    const tables: PostgresTableMetric[] = ALLOWED_POSTGRES_TABLES.map((t) => {
      const sz = sizeMap.get(t);
      const c = countMap.get(t) ?? { total: 0, active: null };
      const stale = c.active !== null ? Math.max(0, c.total - c.active) : null;
      return {
        tableName: t,
        label: TABLE_META[t].label,
        category: TABLE_META[t].category,
        rowCount: c.total,
        activeCount: c.active,
        staleCount: stale,
        totalBytes: sz?.bytes ?? 0,
        prettySize: sz?.pretty ?? '0 B',
        lastUpdatedIso: lastWriteTarget === t ? lastWriteAtIso : null,
      };
    });

    const totalDatabaseBytes = Number(metaRow.db_bytes ?? 0) || 0;
    const totalPersistedRows = tables.reduce((sum, t) => sum + t.rowCount, 0);
    const storageUtilizationPct = Number(
      Math.min(100, (totalDatabaseBytes / DEVELOPER_EDITION_STORAGE_QUOTA_BYTES) * 100).toFixed(4)
    );

    clearTransientSqlBackoff();
    return {
      configured: true,
      connected: true,
      status: 'CONNECTED',
      edition: 'Cloud SQL PostgreSQL (Developer Edition)',
      databaseName: metaRow.db_name ?? process.env['SQL_DB_NAME'] ?? null,
      postgresVersion: metaRow.pg_version ? `PostgreSQL ${metaRow.pg_version}` : 'PostgreSQL',
      latencyMs,
      totalDatabaseBytes,
      totalDatabasePretty: metaRow.db_pretty || formatBytesPretty(totalDatabaseBytes),
      developerFreeQuotaBytes: DEVELOPER_EDITION_STORAGE_QUOTA_BYTES,
      storageUtilizationPct,
      totalPersistedRows,
      pool: getPoolMetrics(),
      tables,
      lastWriteAtIso,
      lastWriteTimeIst,
      lastWriteTarget,
      lastSyncSummary,
      checkedAtIso,
      checkedAtIst,
      errorMessage: null,
    };
  } catch (error) {
    handleBackgroundPgError('Connectivity check', error);
    return {
      configured: true,
      connected: false,
      status: 'DISCONNECTED',
      edition: 'Cloud SQL PostgreSQL (Developer Edition)',
      databaseName: process.env['SQL_DB_NAME'] ?? null,
      postgresVersion: null,
      latencyMs: Math.max(1, Date.now() - startedMs),
      totalDatabaseBytes: 0,
      totalDatabasePretty: '0 B',
      developerFreeQuotaBytes: DEVELOPER_EDITION_STORAGE_QUOTA_BYTES,
      storageUtilizationPct: 0,
      totalPersistedRows: 0,
      pool: getPoolMetrics(),
      tables: ALLOWED_POSTGRES_TABLES.map((t) => ({
        tableName: t,
        label: TABLE_META[t].label,
        category: TABLE_META[t].category,
        rowCount: 0,
        activeCount: null,
        staleCount: null,
        totalBytes: 0,
        prettySize: '0 B',
        lastUpdatedIso: null,
      })),
      lastWriteAtIso,
      lastWriteTimeIst,
      lastWriteTarget,
      lastSyncSummary,
      checkedAtIso,
      checkedAtIst,
      errorMessage: 'Unable to reach Cloud SQL PostgreSQL instance. Firebase Failover Backup ready.',
    };
  }
}

/**
 * Read-Only Allowlisted Table Inspector for the Settings Data Utility.
 */
export async function inspectPostgresTablePreview(
  tableName: PostgresTableName,
  limitRows = 15
): Promise<{ tableName: PostgresTableName; rows: Array<Record<string, unknown>> }> {
  const safeLimit = Math.max(1, Math.min(50, Math.round(limitRows)));
  try {
    switch (tableName) {
      case 'users': {
        const rows = await db
          .select({
            id: users.id,
            email: users.email,
            displayName: users.displayName,
            role: users.role,
            loginCount: users.loginCount,
            lastDeviceHint: users.lastDeviceHint,
            lastLoginAt: users.lastLoginAt,
          })
          .from(users)
          .orderBy(desc(users.lastLoginAt))
          .limit(safeLimit);
        return { tableName, rows };
      }
      case 'user_preferences': {
        const rows = await db
          .select({
            id: userPreferences.id,
            scopeKey: userPreferences.scopeKey,
            currency: userPreferences.currency,
            timezone: userPreferences.timezone,
            defaultTab: userPreferences.defaultTab,
            todayOnlyUi: userPreferences.todayOnlyUi,
            upstoxPauseStartIst: userPreferences.upstoxPauseStartIst,
            upstoxResumeStartIst: userPreferences.upstoxResumeStartIst,
            firebaseFailoverEnabled: userPreferences.firebaseFailoverEnabled,
            isActive: userPreferences.isActive,
          })
          .from(userPreferences)
          .orderBy(desc(userPreferences.updatedAt))
          .limit(safeLimit);
        return { tableName, rows };
      }
      case 'sso_sessions': {
        const rows = await db
          .select({
            id: ssoSessions.id,
            userId: ssoSessions.userId,
            deviceHint: ssoSessions.deviceHint,
            isActive: ssoSessions.isActive,
            issuedAt: ssoSessions.issuedAt,
            expiresAt: ssoSessions.expiresAt,
            deactivationReason: ssoSessions.deactivationReason,
          })
          .from(ssoSessions)
          .orderBy(desc(ssoSessions.id))
          .limit(safeLimit);
        return { tableName, rows };
      }
      case 'broker_token_sessions': {
        const rows = await db
          .select({
            id: brokerTokenSessions.id,
            provider: brokerTokenSessions.provider,
            tokenMasked: brokerTokenSessions.tokenMasked,
            source: brokerTokenSessions.source,
            issuedIstDate: brokerTokenSessions.issuedIstDate,
            isActive: brokerTokenSessions.isActive,
            expiresAt: brokerTokenSessions.expiresAt,
            deactivationReason: brokerTokenSessions.deactivationReason,
          })
          .from(brokerTokenSessions)
          .orderBy(desc(brokerTokenSessions.id))
          .limit(safeLimit);
        return { tableName, rows };
      }
      case 'orders_audit': {
        const rows = await db
          .select({
            auditId: ordersAudit.auditId,
            dateIst: ordersAudit.dateIst,
            startTimeIst: ordersAudit.startTimeIst,
            endTimeIst: ordersAudit.endTimeIst,
            symbol: ordersAudit.symbol,
            strike: ordersAudit.strike,
            optionType: ordersAudit.optionType,
            status: ordersAudit.status,
            fillPrice: ordersAudit.fillPrice,
            initialStopLoss: ordersAudit.initialStopLoss,
            stopLossPrice: ordersAudit.stopLossPrice,
            targetPrice: ordersAudit.targetPrice,
            exitPrice: ordersAudit.exitPrice,
            netPnlInr: ordersAudit.netPnlInr,
            dataOrigin: ordersAudit.dataOrigin,
          })
          .from(ordersAudit)
          .orderBy(desc(ordersAudit.timestampIso))
          .limit(safeLimit);
        return { tableName, rows };
      }
      case 'position_adjustments': {
        const rows = await db
          .select({
            id: positionAdjustments.id,
            auditIdRef: positionAdjustments.auditIdRef,
            sequenceNo: positionAdjustments.sequenceNo,
            triggerSource: positionAdjustments.triggerSource,
            previousSl: positionAdjustments.previousSl,
            newSl: positionAdjustments.newSl,
            optionLtp: positionAdjustments.optionLtp,
            dateIst: positionAdjustments.dateIst,
            timeIst: positionAdjustments.timeIst,
            reason: positionAdjustments.reason,
          })
          .from(positionAdjustments)
          .orderBy(desc(positionAdjustments.id))
          .limit(safeLimit);
        return { tableName, rows };
      }
      case 'ai_decisions': {
        const rows = await db
          .select({
            decisionId: aiDecisions.decisionId,
            dateIst: aiDecisions.dateIst,
            timeIst: aiDecisions.timeIst,
            symbol: aiDecisions.symbol,
            direction: aiDecisions.direction,
            marketRegime: aiDecisions.marketRegime,
            calibratedProbPct: aiDecisions.calibratedProbPct,
            gatesPassed: aiDecisions.gatesPassed,
            geminiVerdict: aiDecisions.geminiVerdict,
            approved: aiDecisions.approved,
            rejectionReason: aiDecisions.rejectionReason,
            dataOrigin: aiDecisions.dataOrigin,
          })
          .from(aiDecisions)
          .orderBy(desc(aiDecisions.timestampIso))
          .limit(safeLimit);
        return { tableName, rows };
      }
      case 'counterfactual_outcomes': {
        const rows = await db
          .select({
            decisionIdRef: counterfactualOutcomes.decisionIdRef,
            dateIst: counterfactualOutcomes.dateIst,
            symbol: counterfactualOutcomes.symbol,
            vetoEntryPrice: counterfactualOutcomes.vetoEntryPrice,
            priceAfter5m: counterfactualOutcomes.priceAfter5m,
            priceAfter15m: counterfactualOutcomes.priceAfter15m,
            priceAfter30m: counterfactualOutcomes.priceAfter30m,
            simulatedNetPnlInr: counterfactualOutcomes.simulatedNetPnlInr,
            verdict: counterfactualOutcomes.verdict,
          })
          .from(counterfactualOutcomes)
          .orderBy(desc(counterfactualOutcomes.id))
          .limit(safeLimit);
        return { tableName, rows };
      }
      case 'model_registry': {
        const rows = await db
          .select({
            id: modelRegistry.id,
            modelId: modelRegistry.modelId,
            version: modelRegistry.version,
            isActive: modelRegistry.isActive,
            trainingDataSource: modelRegistry.trainingDataSource,
            realSampleCount: modelRegistry.realSampleCount,
            oosProfitFactor: modelRegistry.oosProfitFactor,
            oosRocAuc: modelRegistry.oosRocAuc,
            promotedAt: modelRegistry.promotedAt,
            retiredAt: modelRegistry.retiredAt,
          })
          .from(modelRegistry)
          .orderBy(desc(modelRegistry.id))
          .limit(safeLimit);
        return { tableName, rows };
      }
      case 'market_bars_5m': {
        const rows = await db
          .select({
            dateIst: marketBars5m.dateIst,
            timeIst: marketBars5m.timeIst,
            symbol: marketBars5m.symbol,
            spotOpen: marketBars5m.spotOpen,
            spotHigh: marketBars5m.spotHigh,
            spotLow: marketBars5m.spotLow,
            spotClose: marketBars5m.spotClose,
            indiaVix: marketBars5m.indiaVix,
            atmStrike: marketBars5m.atmStrike,
            dataOrigin: marketBars5m.dataOrigin,
          })
          .from(marketBars5m)
          .orderBy(desc(marketBars5m.dateIst), desc(marketBars5m.timeIst))
          .limit(safeLimit);
        return { tableName, rows };
      }
      case 'user_usage_events': {
        const rows = await db
          .select({
            id: userUsageEvents.id,
            eventType: userUsageEvents.eventType,
            tabName: userUsageEvents.tabName,
            deviceHint: userUsageEvents.deviceHint,
            dateIst: userUsageEvents.dateIst,
            timeIst: userUsageEvents.timeIst,
          })
          .from(userUsageEvents)
          .orderBy(desc(userUsageEvents.id))
          .limit(safeLimit);
        return { tableName, rows };
      }
      case 'daily_ledger_snapshots': {
        const rows = await db
          .select({
            id: dailyLedgerSnapshots.id,
            dateIst: dailyLedgerSnapshots.dateIst,
            executionMode: dailyLedgerSnapshots.executionMode,
            updatedAtIso: dailyLedgerSnapshots.updatedAtIso,
          })
          .from(dailyLedgerSnapshots)
          .orderBy(desc(dailyLedgerSnapshots.dateIst))
          .limit(safeLimit);
        return { tableName, rows };
      }
      case 'ml_live_samples': {
        const rows = await db
          .select({
            id: mlLiveSamples.id,
            sampleHash: mlLiveSamples.sampleHash,
            kind: mlLiveSamples.kind,
            labelY: mlLiveSamples.labelY,
            dataOrigin: mlLiveSamples.dataOrigin,
            createdAt: mlLiveSamples.createdAt,
          })
          .from(mlLiveSamples)
          .orderBy(desc(mlLiveSamples.id))
          .limit(safeLimit);
        return { tableName, rows };
      }
      case 'decision_events': {
        const rows = await db
          .select({
            eventId: decisionEvents.eventId,
            dateIst: decisionEvents.dateIst,
            timeIst: decisionEvents.timeIst,
            category: decisionEvents.category,
            summary: decisionEvents.summary,
          })
          .from(decisionEvents)
          .orderBy(desc(decisionEvents.timestampIso))
          .limit(safeLimit);
        return { tableName, rows };
      }
      case 'regime_performance_stats': {
        const rows = await db
          .select({
            regimeId: regimePerformanceStats.regimeId,
            rolling30dTrades: regimePerformanceStats.rolling30dTrades,
            winRatePct: regimePerformanceStats.winRatePct,
            netExpectancyInr: regimePerformanceStats.netExpectancyInr,
            netProfitFactor: regimePerformanceStats.netProfitFactor,
            activeRegimeMultiplier: regimePerformanceStats.activeRegimeMultiplier,
          })
          .from(regimePerformanceStats)
          .orderBy(desc(regimePerformanceStats.updatedAt))
          .limit(safeLimit);
        return { tableName, rows };
      }
      case 'readiness_tracker_state': {
        const rows = await db
          .select({
            stateKey: readinessTrackerState.stateKey,
            overallCompletionPct: readinessTrackerState.overallCompletionPct,
            updatedAt: readinessTrackerState.updatedAt,
          })
          .from(readinessTrackerState)
          .limit(safeLimit);
        return { tableName, rows };
      }
      case 'app_settings_snapshots': {
        const rows = await db
          .select({
            configKey: appSettingsSnapshots.configKey,
            updatedAt: appSettingsSnapshots.updatedAt,
            payloadJson: appSettingsSnapshots.payloadJson,
          })
          .from(appSettingsSnapshots)
          .orderBy(desc(appSettingsSnapshots.updatedAt))
          .limit(safeLimit);
        return { tableName, rows };
      }
    }
  } catch (error) {
    console.error(`[CloudSQL] inspectPostgresTablePreview(${tableName}) failed:`, error);
    throw new Error('Failed to inspect persisted table records.', { cause: error });
  }
}

/**
 * Full Sanitized Data Export across all PostgreSQL tables for Settings Data Utility.
 */
export async function exportAllPostgresSnapshot(): Promise<Record<string, unknown>> {
  try {
    const todayIst = getIstDateString();
    const [nineTables, ssoRows, brokerRows, ledgerRows, sampleCount, regimeRows, readinessRows] =
      await Promise.all([
        exportNineFailoverBackupTablesPg(todayIst),
        db
          .select({
            id: ssoSessions.id,
            userId: ssoSessions.userId,
            deviceHint: ssoSessions.deviceHint,
            isActive: ssoSessions.isActive,
            issuedAt: ssoSessions.issuedAt,
            expiresAt: ssoSessions.expiresAt,
          })
          .from(ssoSessions)
          .orderBy(desc(ssoSessions.id))
          .limit(50),
        db
          .select({
            id: brokerTokenSessions.id,
            provider: brokerTokenSessions.provider,
            tokenMasked: brokerTokenSessions.tokenMasked,
            issuedIstDate: brokerTokenSessions.issuedIstDate,
            isActive: brokerTokenSessions.isActive,
            expiresAt: brokerTokenSessions.expiresAt,
          })
          .from(brokerTokenSessions)
          .orderBy(desc(brokerTokenSessions.id))
          .limit(50),
        db.select().from(dailyLedgerSnapshots).orderBy(desc(dailyLedgerSnapshots.dateIst)).limit(30),
        db.select({ n: count() }).from(mlLiveSamples),
        db.select().from(regimePerformanceStats).limit(20),
        db.select().from(readinessTrackerState).limit(5),
      ]);

    return {
      exportedAtIso: new Date().toISOString(),
      exportedAtIst: getIstTimeHHMMSS(),
      databaseEngine: 'Google Cloud SQL for PostgreSQL (Developer Edition)',
      tables: {
        users: nineTables.backup_users,
        user_preferences: nineTables.backup_user_preferences,
        sso_sessions: ssoRows,
        broker_token_sessions: brokerRows,
        orders_audit: nineTables.backup_orders_audit,
        position_adjustments: nineTables.backup_position_adjustments,
        ai_decisions: nineTables.backup_ai_decisions,
        counterfactual_outcomes: nineTables.backup_counterfactual_outcomes,
        model_registry: nineTables.backup_model_registry,
        market_bars_5m: nineTables.backup_market_bars_5m,
        user_usage_events: nineTables.backup_user_usage_events,
        daily_ledger_snapshots: ledgerRows,
        ml_live_samples_count: Number(sampleCount[0]?.n ?? 0),
        regime_performance_stats: regimeRows,
        readiness_tracker_state: readinessRows,
      },
    };
  } catch (error) {
    console.error('[CloudSQL] exportAllPostgresSnapshot failed:', error);
    throw new Error('Failed to export database snapshot.', { cause: error });
  }
}
