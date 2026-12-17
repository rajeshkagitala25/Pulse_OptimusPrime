import { relations } from 'drizzle-orm';
import {
  boolean,
  doublePrecision,
  index,
  integer,
  jsonb,
  pgTable,
  serial,
  text,
  timestamp,
  uniqueIndex,
} from 'drizzle-orm/pg-core';

/**
 * 1. Authenticated Google SSO Users (linked via Firebase Auth UID).
 */
export const users = pgTable('users', {
  id: serial('id').primaryKey(),
  uid: text('uid').notNull().unique(),
  email: text('email').notNull(),
  displayName: text('display_name').notNull().default(''),
  photoUrl: text('photo_url').notNull().default(''),
  providerId: text('provider_id').notNull().default('google.com'),
  role: text('role').notNull().default('VIEWER'),
  loginCount: integer('login_count').notNull().default(1),
  lastDeviceHint: text('last_device_hint').notNull().default(''),
  lastLoginAt: timestamp('last_login_at', { withTimezone: true }).defaultNow().notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
});

/**
 * 2. User Preferences & Global Defaults (seeded with explicit default values).
 * Uses `is_active` so preference revisions can be audited cleanly if rotated.
 */
export const userPreferences = pgTable(
  'user_preferences',
  {
    id: serial('id').primaryKey(),
    userId: integer('user_id').references(() => users.id, { onDelete: 'cascade' }),
    scopeKey: text('scope_key').notNull().unique(), // 'system_default' or 'user:<uid>'
    currency: text('currency').notNull().default('INR'),
    timezone: text('timezone').notNull().default('Asia/Kolkata'),
    defaultTab: text('default_tab').notNull().default('orchestrator'),
    todayOnlyUi: boolean('today_only_ui').notNull().default(true),
    alertsEnabled: boolean('alerts_enabled').notNull().default(true),
    soundEnabled: boolean('sound_enabled').notNull().default(false),
    compactMode: boolean('compact_mode').notNull().default(false),
    upstoxPauseStartIst: text('upstox_pause_start_ist').notNull().default('15:50'),
    upstoxResumeStartIst: text('upstox_resume_start_ist').notNull().default('08:30'),
    firebaseFailoverEnabled: boolean('firebase_failover_enabled').notNull().default(true),
    isActive: boolean('is_active').notNull().default(true),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index('idx_user_preferences_user_id').on(table.userId),
    index('idx_user_preferences_active').on(table.isActive),
  ]
);

/**
 * 3. Append-Only Google SSO Sessions (`is_active` lifecycle: reuse until expiry, insert new row on fresh login).
 */
export const ssoSessions = pgTable(
  'sso_sessions',
  {
    id: serial('id').primaryKey(),
    userId: integer('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    sessionHash: text('session_hash').notNull().unique(),
    providerId: text('provider_id').notNull().default('google.com'),
    deviceHint: text('device_hint').notNull().default('Web Session'),
    issuedAt: timestamp('issued_at', { withTimezone: true }).defaultNow().notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    isActive: boolean('is_active').notNull().default(true),
    deactivatedAt: timestamp('deactivated_at', { withTimezone: true }),
    deactivationReason: text('deactivation_reason'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index('idx_sso_sessions_user_active').on(table.userId, table.isActive),
    index('idx_sso_sessions_expires').on(table.expiresAt),
  ]
);

/**
 * 4. Append-Only Broker Token Sessions (`is_active` lifecycle; stores SHA-256 hash + masked preview ONLY, zero plaintext tokens).
 */
export const brokerTokenSessions = pgTable(
  'broker_token_sessions',
  {
    id: serial('id').primaryKey(),
    provider: text('provider').notNull().default('UPSTOX_V3'),
    tokenHash: text('token_hash').notNull().unique(),
    tokenMasked: text('token_masked').notNull(),
    source: text('source').notNull().default('RUNTIME_TOKEN'),
    issuedIstDate: text('issued_ist_date').notNull(),
    issuedAt: timestamp('issued_at', { withTimezone: true }).defaultNow().notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    isActive: boolean('is_active').notNull().default(true),
    deactivatedAt: timestamp('deactivated_at', { withTimezone: true }),
    deactivationReason: text('deactivation_reason'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index('idx_broker_token_sessions_provider_active').on(table.provider, table.isActive),
    index('idx_broker_token_sessions_date_ist').on(table.issuedIstDate),
  ]
);

/**
 * 5. Append-Only AstraQ ML Model Registry (`is_active` lifecycle: reuse active version until new promotion).
 */
export const modelRegistry = pgTable(
  'model_registry',
  {
    id: serial('id').primaryKey(),
    modelId: text('model_id').notNull(),
    version: integer('version').notNull(),
    isActive: boolean('is_active').notNull().default(true),
    trainingDataSource: text('training_data_source')
      .notNull()
      .default('FROZEN_BASE_UNTIL_REAL_DATA'),
    realSampleCount: integer('real_sample_count').notNull().default(0),
    oosProfitFactor: doublePrecision('oos_profit_factor').notNull().default(0),
    oosRocAuc: doublePrecision('oos_roc_auc').notNull().default(0),
    oosBrierScore: doublePrecision('oos_brier_score').notNull().default(0),
    predictionFingerprint: text('prediction_fingerprint'),
    lastAutoTrainIstDate: text('last_auto_train_ist_date'),
    lastMlTrainIso: text('last_ml_train_iso'),
    lastMlTrainOutcome: text('last_ml_train_outcome'),
    latestGeminiReflection: text('latest_gemini_reflection'),
    championJson: jsonb('champion_json').notNull(),
    promotedAt: timestamp('promoted_at', { withTimezone: true }).defaultNow().notNull(),
    retiredAt: timestamp('retired_at', { withTimezone: true }),
    deactivationReason: text('deactivation_reason'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index('idx_model_registry_active').on(table.isActive),
    index('idx_model_registry_version').on(table.version),
  ]
);

/**
 * 6. Structured Real-Stream AI Agent Decisions (every setup scored by Specialist A/B + Gemini, approved or vetoed).
 */
export const aiDecisions = pgTable(
  'ai_decisions',
  {
    id: serial('id').primaryKey(),
    decisionId: text('decision_id').notNull().unique(),
    dateIst: text('date_ist').notNull(),
    timeIst: text('time_ist').notNull(),
    timestampIso: text('timestamp_iso').notNull(),
    symbol: text('symbol').notNull(),
    assetGroup: text('asset_group').notNull().default('NSE_INDEX'),
    direction: text('direction').notNull(),
    marketRegime: text('market_regime').notNull(),
    modelVersion: integer('model_version').notNull().default(1),
    specialistAProb: doublePrecision('specialist_a_prob').notNull().default(0),
    specialistBProb: doublePrecision('specialist_b_prob').notNull().default(0),
    calibratedProbPct: doublePrecision('calibrated_prob_pct').notNull().default(0),
    gatesPassed: integer('gates_passed').notNull().default(0),
    geminiVerdict: text('gemini_verdict').notNull().default('NOT_INVOKED'),
    geminiRationale: text('gemini_rationale').notNull().default(''),
    approved: boolean('approved').notNull().default(false),
    rejectionReason: text('rejection_reason'),
    spotPrice: doublePrecision('spot_price').notNull().default(0),
    indiaVix: doublePrecision('india_vix').notNull().default(14),
    optionInstrumentKey: text('option_instrument_key'),
    optionLtp: doublePrecision('option_ltp'),
    featureVectorJson: jsonb('feature_vector_json'),
    dataOrigin: text('data_origin').notNull().default('REAL_STREAM'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index('idx_ai_decisions_date_ist').on(table.dateIst),
    index('idx_ai_decisions_symbol').on(table.symbol),
    index('idx_ai_decisions_approved').on(table.approved),
  ]
);

/**
 * 7. Canonical Orders Audit Ledger (PostgreSQL primary source of truth with exact IST start/end times, Entry/SL/Target/Exit).
 */
export const ordersAudit = pgTable(
  'orders_audit',
  {
    id: serial('id').primaryKey(),
    auditId: text('audit_id').notNull().unique(),
    aiDecisionId: integer('ai_decision_id').references(() => aiDecisions.id, {
      onDelete: 'set null',
    }),
    clientOrderId: text('client_order_id').notNull(),
    brokerOrderId: text('broker_order_id').notNull(),
    slOrderId: text('sl_order_id'),
    hedgeOrderId: text('hedge_order_id'),
    mode: text('mode').notNull(),
    dateIst: text('date_ist').notNull(),
    timestampIso: text('timestamp_iso').notNull(),
    startTimeIst: text('start_time_ist').notNull(),
    exitTimestampIso: text('exit_timestamp_iso'),
    endTimeIst: text('end_time_ist'),
    symbol: text('symbol').notNull(),
    instrumentKey: text('instrument_key').notNull(),
    direction: text('direction').notNull(),
    strategyMode: text('strategy_mode').notNull(),
    marketRegime: text('market_regime').notNull(),
    gatesPassed: integer('gates_passed').notNull().default(0),
    calibratedProbPct: doublePrecision('calibrated_prob_pct').notNull().default(0),
    strike: doublePrecision('strike').notNull().default(0),
    shortLegStrike: doublePrecision('short_leg_strike'),
    optionType: text('option_type').notNull(),
    lots: integer('lots').notNull().default(0),
    quantity: integer('quantity').notNull().default(0),
    signalPrice: doublePrecision('signal_price').notNull().default(0),
    fillPrice: doublePrecision('fill_price').notNull().default(0),
    initialStopLoss: doublePrecision('initial_stop_loss'),
    stopLossPrice: doublePrecision('stop_loss_price'),
    targetPrice: doublePrecision('target_price'),
    exitPrice: doublePrecision('exit_price'),
    bidAskSpreadPct: doublePrecision('bid_ask_spread_pct').notNull().default(0),
    repriceAttempts: integer('reprice_attempts').notNull().default(0),
    slippagePts: doublePrecision('slippage_pts').notNull().default(0),
    slippagePct: doublePrecision('slippage_pct').notNull().default(0),
    chargesJson: jsonb('charges_json').notNull(),
    totalChargesInr: doublePrecision('total_charges_inr').notNull().default(0),
    grossPnlInr: doublePrecision('gross_pnl_inr').notNull().default(0),
    netPnlInr: doublePrecision('net_pnl_inr').notNull().default(0),
    status: text('status').notNull(),
    forensicTag: text('forensic_tag').notNull(),
    vixAtEntry: doublePrecision('vix_at_entry').notNull().default(14),
    notes: text('notes').notNull().default(''),
    dataOrigin: text('data_origin').notNull().default('REAL_STREAM'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index('idx_orders_audit_date_ist').on(table.dateIst),
    index('idx_orders_audit_status').on(table.status),
    index('idx_orders_audit_symbol').on(table.symbol),
  ]
);

/**
 * 8. Immutable Append-Only Position SL / Target Adjustment Audit Log.
 */
export const positionAdjustments = pgTable(
  'position_adjustments',
  {
    id: serial('id').primaryKey(),
    orderAuditId: integer('order_audit_id')
      .notNull()
      .references(() => ordersAudit.id, { onDelete: 'cascade' }),
    auditIdRef: text('audit_id_ref').notNull(),
    sequenceNo: integer('sequence_no').notNull().default(1),
    triggerSource: text('trigger_source').notNull().default('BREAKEVEN_TRAIL'),
    previousSl: doublePrecision('previous_sl'),
    newSl: doublePrecision('new_sl'),
    previousTarget: doublePrecision('previous_target'),
    newTarget: doublePrecision('new_target'),
    optionLtp: doublePrecision('option_ltp').notNull().default(0),
    dateIst: text('date_ist').notNull(),
    timeIst: text('time_ist').notNull(),
    timestampIso: text('timestamp_iso').notNull(),
    reason: text('reason').notNull().default(''),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index('idx_position_adjustments_order').on(table.orderAuditId),
    index('idx_position_adjustments_date_ist').on(table.dateIst),
  ]
);

/**
 * 9. Counterfactual Outcomes for Vetoed / Skipped Real-Stream Setups (5m / 15m / 30m post-veto tracking).
 */
export const counterfactualOutcomes = pgTable(
  'counterfactual_outcomes',
  {
    id: serial('id').primaryKey(),
    aiDecisionId: integer('ai_decision_id')
      .notNull()
      .references(() => aiDecisions.id, { onDelete: 'cascade' }),
    decisionIdRef: text('decision_id_ref').notNull().unique(),
    dateIst: text('date_ist').notNull(),
    symbol: text('symbol').notNull(),
    optionInstrumentKey: text('option_instrument_key').notNull(),
    vetoEntryPrice: doublePrecision('veto_entry_price').notNull().default(0),
    priceAfter5m: doublePrecision('price_after_5m'),
    priceAfter15m: doublePrecision('price_after_15m'),
    priceAfter30m: doublePrecision('price_after_30m'),
    simulatedNetPnlInr: doublePrecision('simulated_net_pnl_inr').notNull().default(0),
    verdict: text('verdict').notNull().default('PENDING'), // PENDING | AVOIDED_LOSS | MISSED_WINNER | FLAT
    evaluatedTimeIst: text('evaluated_time_ist'),
    evaluatedAt: timestamp('evaluated_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index('idx_counterfactual_outcomes_date_ist').on(table.dateIst),
    index('idx_counterfactual_outcomes_verdict').on(table.verdict),
  ]
);

/**
 * 10. Normalized Real-Stream 5-Minute Market & Option-Chain Bars (1 row per real 5m bar, zero dummy rows).
 */
export const marketBars5m = pgTable(
  'market_bars_5m',
  {
    id: serial('id').primaryKey(),
    dateIst: text('date_ist').notNull(),
    timeIst: text('time_ist').notNull(),
    timestampIso: text('timestamp_iso').notNull(),
    symbol: text('symbol').notNull().default('NIFTY'),
    spotOpen: doublePrecision('spot_open').notNull().default(0),
    spotHigh: doublePrecision('spot_high').notNull().default(0),
    spotLow: doublePrecision('spot_low').notNull().default(0),
    spotClose: doublePrecision('spot_close').notNull().default(0),
    indiaVix: doublePrecision('india_vix').notNull().default(14),
    futuresLtp: doublePrecision('futures_ltp').notNull().default(0),
    futuresVwap: doublePrecision('futures_vwap').notNull().default(0),
    futuresRvol: doublePrecision('futures_rvol').notNull().default(1),
    futuresBasis: doublePrecision('futures_basis').notNull().default(0),
    breadthPct: doublePrecision('breadth_pct').notNull().default(50),
    dte: integer('dte').notNull().default(3),
    atmStrike: doublePrecision('atm_strike').notNull().default(0),
    strikesJson: jsonb('strikes_json').notNull(),
    dataOrigin: text('data_origin').notNull().default('REAL_STREAM'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex('uq_market_bars_5m_date_time_symbol').on(table.dateIst, table.timeIst, table.symbol),
    index('idx_market_bars_5m_date_ist').on(table.dateIst),
    index('idx_market_bars_5m_symbol').on(table.symbol),
  ]
);

/**
 * 11. User Usage & Admin Analytics Events (sign-ins, tab visits, DB inspections, exports).
 */
export const userUsageEvents = pgTable(
  'user_usage_events',
  {
    id: serial('id').primaryKey(),
    userId: integer('user_id').references(() => users.id, { onDelete: 'set null' }),
    sessionId: text('session_id').notNull().default('anon'),
    eventType: text('event_type').notNull(), // SIGN_IN | TAB_VISIT | DB_INSPECT | DB_EXPORT | SYNC_TRIGGER
    tabName: text('tab_name'),
    deviceHint: text('device_hint').notNull().default('Web Session'),
    dateIst: text('date_ist').notNull(),
    timeIst: text('time_ist').notNull(),
    metadataJson: jsonb('metadata_json'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index('idx_user_usage_events_date_ist').on(table.dateIst),
    index('idx_user_usage_events_type').on(table.eventType),
  ]
);

/* -------------------------------------------------------------------------- */
/* Supporting Operational Tables (retained for seamless operational continuity)*/
/* -------------------------------------------------------------------------- */

export const dailyLedgerSnapshots = pgTable('daily_ledger_snapshots', {
  id: serial('id').primaryKey(),
  dateIst: text('date_ist').notNull().unique(),
  executionMode: text('execution_mode').notNull(),
  riskSettingsJson: jsonb('risk_settings_json').notNull(),
  dailyCountersJson: jsonb('daily_counters_json').notNull(),
  updatedAtIso: text('updated_at_iso').notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
});

export const mlLiveSamples = pgTable(
  'ml_live_samples',
  {
    id: serial('id').primaryKey(),
    sampleHash: text('sample_hash').notNull().unique(),
    kind: text('kind').notNull(),
    labelY: integer('label_y').notNull(),
    x35Json: jsonb('x35_json').notNull(),
    dataOrigin: text('data_origin').notNull().default('REAL_STREAM'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [index('idx_ml_live_samples_kind').on(table.kind)]
);

export const decisionEvents = pgTable(
  'decision_events',
  {
    id: serial('id').primaryKey(),
    eventId: text('event_id').notNull().unique(),
    dateIst: text('date_ist').notNull().default(''),
    timestampIso: text('timestamp_iso').notNull(),
    timeIst: text('time_ist').notNull(),
    category: text('category').notNull(),
    summary: text('summary').notNull(),
    detail: text('detail').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [index('idx_decision_events_category').on(table.category)]
);

export const regimePerformanceStats = pgTable('regime_performance_stats', {
  id: serial('id').primaryKey(),
  regimeId: text('regime_id').notNull().unique(),
  rolling30dTrades: integer('rolling_30d_trades').notNull().default(0),
  winRatePct: doublePrecision('win_rate_pct').notNull().default(0),
  netExpectancyInr: doublePrecision('net_expectancy_inr').notNull().default(0),
  netProfitFactor: doublePrecision('net_profit_factor').notNull().default(0),
  slWickOutRatePct: doublePrecision('sl_wick_out_rate_pct').notNull().default(0),
  activeRegimeMultiplier: doublePrecision('active_regime_multiplier').notNull().default(1),
  slAtrWideningPct: doublePrecision('sl_atr_widening_pct').notNull().default(0),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
});

export const readinessTrackerState = pgTable('readiness_tracker_state', {
  id: serial('id').primaryKey(),
  stateKey: text('state_key').notNull().unique(),
  overallCompletionPct: doublePrecision('overall_completion_pct').notNull().default(0),
  payloadJson: jsonb('payload_json').notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
});

export const appSettingsSnapshots = pgTable('app_settings_snapshots', {
  id: serial('id').primaryKey(),
  configKey: text('config_key').notNull().unique(),
  updatedByUserId: integer('updated_by_user_id').references(() => users.id),
  payloadJson: jsonb('payload_json').notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
});

/* Legacy tables kept in Drizzle metadata to avoid destructive interactive drops */
export const executionAudits = pgTable('execution_audits', {
  id: serial('id').primaryKey(),
  auditId: text('audit_id').notNull().unique(),
  clientOrderId: text('client_order_id').notNull(),
  brokerOrderId: text('broker_order_id').notNull(),
  slOrderId: text('sl_order_id'),
  hedgeOrderId: text('hedge_order_id'),
  mode: text('mode').notNull(),
  dateIst: text('date_ist').notNull(),
  timestampIso: text('timestamp_iso').notNull(),
  startTimeIst: text('start_time_ist'),
  exitTimestampIso: text('exit_timestamp_iso'),
  endTimeIst: text('end_time_ist'),
  symbol: text('symbol').notNull(),
  instrumentKey: text('instrument_key').notNull(),
  direction: text('direction').notNull(),
  strategyMode: text('strategy_mode').notNull(),
  marketRegime: text('market_regime').notNull(),
  gatesPassed: integer('gates_passed').notNull().default(0),
  calibratedProbPct: doublePrecision('calibrated_prob_pct').notNull().default(0),
  strike: doublePrecision('strike').notNull().default(0),
  shortLegStrike: doublePrecision('short_leg_strike'),
  optionType: text('option_type').notNull(),
  lots: integer('lots').notNull().default(0),
  quantity: integer('quantity').notNull().default(0),
  signalPrice: doublePrecision('signal_price').notNull().default(0),
  fillPrice: doublePrecision('fill_price').notNull().default(0),
  initialStopLoss: doublePrecision('initial_stop_loss'),
  stopLossPrice: doublePrecision('stop_loss_price'),
  targetPrice: doublePrecision('target_price'),
  exitPrice: doublePrecision('exit_price'),
  bidAskSpreadPct: doublePrecision('bid_ask_spread_pct').notNull().default(0),
  repriceAttempts: integer('reprice_attempts').notNull().default(0),
  slippagePts: doublePrecision('slippage_pts').notNull().default(0),
  slippagePct: doublePrecision('slippage_pct').notNull().default(0),
  chargesJson: jsonb('charges_json').notNull(),
  totalChargesInr: doublePrecision('total_charges_inr').notNull().default(0),
  grossPnlInr: doublePrecision('gross_pnl_inr').notNull().default(0),
  netPnlInr: doublePrecision('net_pnl_inr').notNull().default(0),
  status: text('status').notNull(),
  forensicTag: text('forensic_tag').notNull(),
  vixAtEntry: doublePrecision('vix_at_entry').notNull().default(14),
  notes: text('notes').notNull().default(''),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
});

export const mlModelSnapshots = pgTable('ml_model_snapshots', {
  id: serial('id').primaryKey(),
  slotKey: text('slot_key').notNull().unique(),
  modelId: text('model_id').notNull(),
  version: integer('version').notNull(),
  previousChampionVersion: integer('previous_champion_version'),
  oosProfitFactor: doublePrecision('oos_profit_factor').notNull().default(0),
  oosRocAuc: doublePrecision('oos_roc_auc').notNull().default(0),
  oosBrierScore: doublePrecision('oos_brier_score').notNull().default(0),
  specialistBSamples: integer('specialist_b_samples').notNull().default(0),
  predictionFingerprint: text('prediction_fingerprint'),
  lastAutoTrainIstDate: text('last_auto_train_ist_date'),
  lastMlTrainIso: text('last_ml_train_iso'),
  lastMlTrainOutcome: text('last_ml_train_outcome'),
  latestGeminiReflection: text('latest_gemini_reflection'),
  championJson: jsonb('champion_json').notNull(),
  previousChampionJson: jsonb('previous_champion_json'),
  updatedAtIso: text('updated_at_iso').notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
});

export const marketOptionArchives = pgTable('market_option_archives', {
  id: serial('id').primaryKey(),
  dateIst: text('date_ist').notNull().unique(),
  barsRecorded: integer('bars_recorded').notNull().default(0),
  expectedBars: integer('expected_bars').notNull().default(75),
  completenessPct: doublePrecision('completeness_pct').notNull().default(0),
  spotClose: doublePrecision('spot_close').notNull().default(0),
  avgVix: doublePrecision('avg_vix').notNull().default(14),
  approxBytes: integer('approx_bytes').notNull().default(0),
  storageKey: text('storage_key').notNull(),
  barsJson: jsonb('bars_json').notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
});

/* -------------------------------------------------------------------------- */
/* Drizzle Relations                                                          */
/* -------------------------------------------------------------------------- */

export const usersRelations = relations(users, ({ many }) => ({
  preferences: many(userPreferences),
  ssoSessions: many(ssoSessions),
  usageEvents: many(userUsageEvents),
  settingsSnapshots: many(appSettingsSnapshots),
}));

export const userPreferencesRelations = relations(userPreferences, ({ one }) => ({
  user: one(users, {
    fields: [userPreferences.userId],
    references: [users.id],
  }),
}));

export const ssoSessionsRelations = relations(ssoSessions, ({ one }) => ({
  user: one(users, {
    fields: [ssoSessions.userId],
    references: [users.id],
  }),
}));

export const aiDecisionsRelations = relations(aiDecisions, ({ many }) => ({
  orders: many(ordersAudit),
  counterfactuals: many(counterfactualOutcomes),
}));

export const ordersAuditRelations = relations(ordersAudit, ({ one, many }) => ({
  aiDecision: one(aiDecisions, {
    fields: [ordersAudit.aiDecisionId],
    references: [aiDecisions.id],
  }),
  adjustments: many(positionAdjustments),
}));

export const positionAdjustmentsRelations = relations(positionAdjustments, ({ one }) => ({
  orderAudit: one(ordersAudit, {
    fields: [positionAdjustments.orderAuditId],
    references: [ordersAudit.id],
  }),
}));

export const counterfactualOutcomesRelations = relations(counterfactualOutcomes, ({ one }) => ({
  aiDecision: one(aiDecisions, {
    fields: [counterfactualOutcomes.aiDecisionId],
    references: [aiDecisions.id],
  }),
}));

export const userUsageEventsRelations = relations(userUsageEvents, ({ one }) => ({
  user: one(users, {
    fields: [userUsageEvents.userId],
    references: [users.id],
  }),
}));

export const appSettingsSnapshotsRelations = relations(appSettingsSnapshots, ({ one }) => ({
  updatedByUser: one(users, {
    fields: [appSettingsSnapshots.updatedByUserId],
    references: [users.id],
  }),
}));
