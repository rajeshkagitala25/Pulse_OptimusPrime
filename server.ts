/**
 * PulseOptimus_Gemini_v3 — Full-Stack Express + Vite + WebSocket Server (Port 3000).
 *
 * Unifies:
 *  - PulseOptimus MultiAssetOrchestrator, V2 API Router, and Live Cockpit WebSocket Server
 *  - Upgrade 1: Upstox V3 WebSocket Feed + 5s Stale-Feed Watchdog + Smart Limit-Chase Execution Engine
 *  - Upgrade 2: 35-Feature Two-Specialist Hybrid Brain (Shallow GBDT + Live Microstructure + Platt + Gemini)
 *  - Upgrade 3: 5-Minute Live NSE Option-Chain Recorder & Real Option-Chain Replay Backtester
 *  - Upgrade 4: 6-Regime Playbook, Dynamic Volatility/Drawdown Sizer, Debit Spreads & Forensic SL Calibration
 *  - Upgrade 5: Rolling Walk-Forward Validation (24m->3m, 12+ folds), Monte Carlo DD & Net-P&L Execution Audit
 */

import 'dotenv/config';
import http from 'node:http';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { createServer as createViteServer } from 'vite';

import { createPulseOptimusEngine } from './src/bootstrap.ts';
import { CORE_INDEX_SPECS } from './src/core/instrumentMaster.ts';
import { TOP_10_NSE_STOCK_SPECS } from './src/core/stockUniverse.ts';
import {
  getIstDateString,
  getIstTimeHHMM,
  getUpstoxFeedPauseState,
  isTradingDay,
  isUpstoxFeedWindowOpen,
} from './src/core/sessionClock.ts';
import { UpstoxV3FeedAdapter } from './src/feeds/marketFeedAdapter.ts';
import { MultiAssetOrchestrator } from './src/runtime/multiAssetOrchestrator.ts';
import { createStateRepositoryFromEnv } from './src/runtime/stateRepository.ts';
import { TelegramReporter } from './src/runtime/telegramReporter.ts';
import { createV2Router } from './src/server/v2Routes.ts';
import { CockpitWsServer, LivePulseWsServer } from './src/server/wsServer.ts';

import { buildOptionChain, computeFnOTaxReport, NIFTY_LOT_SIZE } from './src/lib/quant.ts';
import {
  buildRealCorpusFromLiveSamples,
  extractFeatureVector35,
} from './src/lib/historicalMlCorpus.ts';
import {
  computeSpecialistBBlendWeight,
  createFrozenNeutralBaseModel,
  getGeminiDecisionShadowStatus,
  predictTwoSpecialistBrainV2,
  runServerGeminiDecisionCheck,
  runServerGeminiEodReflection,
  trainTwoSpecialistBrainV2,
} from './src/lib/hybridBrain.ts';
import { fetchUpstoxLiveOptionChain } from './src/lib/upstoxOptionChain.ts';
import { runRollingWalkForwardBenchmark } from './src/lib/mlBenchmarkFramework.ts';
import {
  computeFeatureCorrelationMatrix,
  runHyperparameterDebugExperiment,
  runHyperparameterSensitivitySweep,
  sanitizeTunedGbdtConfig,
  type CorrelationFeatureGroup,
  type SweepParamKey,
} from './src/lib/mlDiagnostics.ts';
import {
  buildCompactOptionChainSnapshot,
  MarketOptionChainRecorder,
} from './src/lib/marketRecorder.ts';
import { runRealOptionChainReplay } from './src/lib/realOptionBacktester.ts';
import {
  buildRegimePerformanceDocs,
  buildVerticalDebitSpreadPlan,
  computeDynamicPositionSize,
  computeForensicSlCalibration,
  evaluateRegimePlaybook,
  REGIME_PLAYBOOK_TABLE,
} from './src/lib/positionSizing.ts';
import { UpstoxWebsocketFeed } from './src/lib/upstoxWebsocketFeed.ts';
import { ExecutionEngine } from './src/lib/executionEngine.ts';
import {
  AutonomousRuntimeDaemon,
  hasConfiguredUpstoxToken,
} from './src/lib/autonomousDaemon.ts';
import { UpstoxTokenLifecycleManager } from './src/lib/upstoxTokenLifecycle.ts';
import {
  AstraqStateStore,
  validateBrainModelStructure,
  verifyRetainedBrainModel,
  type LiveMicroSampleRecord,
} from './src/lib/astraqStateStore.ts';
import {
  ReadinessTrackerManager,
  type ReadinessMilestoneId,
} from './src/lib/readinessTracker.ts';
import {
  getValidatedBearerToken,
  listGoogleTasksForTracker,
  sendGmailReadinessReport,
  syncMilestonesToGoogleTasks,
} from './src/lib/googleWorkspaceProxy.ts';
import type {
  ExecutionMode,
  MarketRegimeTag,
  TwoSpecialistBrainModelV2,
  WalkForwardBenchmarkReport,
} from './src/lib/hybridBrainTypes.ts';
import { adminAuth } from './src/lib/firebase-admin.ts';
import {
  isOwnerToken,
  OWNER_EMAIL,
  requireAuth,
  requireOwnerAuth,
  type AuthRequest,
} from './src/middleware/auth.ts';
import { isSqlConfigured } from './src/db/index.ts';
import {
  ALLOWED_POSTGRES_TABLES,
  appendAiDecisionRationalePg,
  cleanPreTodayRecordsPg,
  deactivateActiveBrokerTokenPg,
  ensureDefaultRecordsPg,
  exportAllPostgresSnapshot,
  exportNineFailoverBackupTablesPg,
  getPostgresConnectivityAndUtilityReport,
  inspectPostgresTablePreview,
  loadDecisionEventsPg,
  loadLastClosingPricesPg,
  loadLatestDailyLedgerSnapshotPg,
  loadLiveSamplesPg,
  loadMarketArchivesPg,
  loadModelSnapshotPg,
  loadReadinessStatePg,
  loadRealStreamTrainingCorpusPg,
  loadShadowVetoSummaryPg,
  logAiDecisionPg,
  logPositionAdjustmentPg,
  logUserUsageEventPg,
  saveDailyLedgerSnapshotPg,
  saveDecisionEventsPg,
  saveLiveSamplesPg,
  saveMarketArchivesPg,
  saveModelSnapshotPg,
  saveReadinessStatePg,
  saveRegimeStatsPg,
  saveSettingsSnapshotPg,
  upsertCounterfactualOutcomePg,
  upsertOrRotateBrokerTokenSessionPg,
  upsertOrRotateSsoSessionPg,
  upsertSsoUserPg,
  type PostgresTableName,
} from './src/db/postgresRepository.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PORT = Number(process.env.PORT || 3000);
const IS_PROD = process.env.NODE_ENV === 'production';
const SETTINGS_READ_ONLY_MESSAGE =
  'Settings are locked in read-only mode across all devices to protect multi-user access.';

async function verifyFirebaseSsoBearer(authHeader: string | undefined): Promise<{
  ok: boolean;
  uid?: string;
  email?: string;
  emailVerified?: boolean;
  isOwner?: boolean;
  error?: string;
}> {
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return { ok: false, error: 'Missing Google SSO Firebase ID token.' };
  }
  const idToken = authHeader.slice(7).trim();
  if (idToken.length < 40 || idToken.length > 4096) {
    return { ok: false, error: 'Invalid Firebase ID token format.' };
  }
  try {
    const decoded = await adminAuth.verifyIdToken(idToken);
    if (!decoded.uid || !decoded.email) {
      return { ok: false, error: 'Unable to verify Google SSO account identity.' };
    }
    const emailLower = decoded.email.toLowerCase();
    const emailVerified = Boolean(decoded.email_verified);
    return {
      ok: true,
      uid: decoded.uid,
      email: emailLower,
      emailVerified,
      isOwner: emailVerified && emailLower === OWNER_EMAIL,
    };
  } catch (error) {
    console.error('Error verifying Firebase ID token:', error);
    return { ok: false, error: 'Invalid or expired Google SSO session token.' };
  }
}

async function startServer(): Promise<void> {
  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json({ limit: '1mb' }));

  // 1. Initialize Proven PulseOptimus Multi-Asset Spine
  const engine = createPulseOptimusEngine();
  const resolvedRepo = createStateRepositoryFromEnv({});
  const initialSpecs = [...CORE_INDEX_SPECS, ...TOP_10_NSE_STOCK_SPECS];
  // Pass accessToken: null so UpstoxWebsocketFeed owns the single authoritative Upstox connection
  // (preventing duplicate competing WebSocket handshakes that trigger Upstox HTTP 403).
  const adapter = new UpstoxV3FeedAdapter({ specs: initialSpecs, accessToken: null });
  const reporter = new TelegramReporter({
    botToken: process.env.TELEGRAM_BOT_TOKEN,
    chatId: process.env.TELEGRAM_CHAT_ID,
  });

  const orchestrator = new MultiAssetOrchestrator({
    adapter,
    repository: resolvedRepo.repository,
    persistenceBackend: resolvedRepo.backendLabel,
    reporter,
    schedulerEnabled: true,
    riskConfig: {
      paperMode: true,
      capitalInr: Number(process.env.DEFAULT_CAPITAL_INR || 500_000),
    },
  });
  await orchestrator.start();

  // 2. Initialize PulseOptimus_Gemini_v3 Upgraded Engines
  const wsFeed = new UpstoxWebsocketFeed();
  const executionEngine = new ExecutionEngine(wsFeed, {
    onUrgentAlert: async (title, body) => {
      await reporter.notify({
        eventType: 'RISK_HALT',
        title,
        body,
        timestamp: new Date().toISOString(),
        istDate: getIstDateString(),
        severity: 'CRITICAL',
      });
    },
  });
  const marketRecorder = new MarketOptionChainRecorder();

  // 2b. Automatic Dual-Layer Persistence Hydration (Local Atomic Cache + Cloud Firestore Server Vault)
  // Restores exact Champion Model (v11+), previous Champion backup, accumulated live samples,
  // and daily execution ledger/risk settings automatically on every boot/deployment (zero manual steps).
  const astraqStateStore = new AstraqStateStore();
  const bootHydrated = await astraqStateStore.hydrateOnBoot();

  // Automatically restore daily execution ledger & risk settings (liveBrokerDispatchEnabled stays strictly FALSE)
  executionEngine.restoreDailyLedgerSnapshot(bootHydrated.dailyLedger, getIstDateString());
  let livePulseWsRef: LivePulseWsServer | null = null;
  let pgHydrateTriggerRef: (() => Promise<void>) | null = null;
  executionEngine.setPositionAdjustmentListener((adj) => {
    if (isSqlConfigured()) {
      void (pgHydrateTriggerRef ? pgHydrateTriggerRef() : Promise.resolve())
        .then(() => logPositionAdjustmentPg(adj))
        .catch((err) => console.error('[CloudSQL] position_adjustments write error:', err));
    }
  });
  executionEngine.setStateChangeListener(() => {
    astraqStateStore.scheduleSaveDailyLedger(
      executionEngine.exportDailyLedgerSnapshot(getIstDateString())
    );
    livePulseWsRef?.broadcastNow('PULSE_UPDATE');
  });

  let liveMicroSamplesRef: LiveMicroSampleRecord[] = [...bootHydrated.liveSamples];
  let realPgCorpusRef: ReturnType<typeof buildRealCorpusFromLiveSamples> = [];
  const getRealCorpusV2 = () =>
    realPgCorpusRef.length > 0
      ? realPgCorpusRef
      : buildRealCorpusFromLiveSamples(liveMicroSamplesRef);
  let previousChampionModel: TwoSpecialistBrainModelV2 | null =
    bootHydrated.modelState?.previousChampion ?? null;
  let eodMetaState = {
    lastAutoTrainIstDate: bootHydrated.modelState?.lastAutoTrainIstDate ?? null,
    lastMlTrainIso: bootHydrated.modelState?.lastMlTrainIso ?? null,
    lastMlTrainOutcome: bootHydrated.modelState?.lastMlTrainOutcome ?? null,
    latestGeminiReflection: bootHydrated.modelState?.latestGeminiReflection ?? null,
  };

  let activeBrainModel: TwoSpecialistBrainModelV2;
  let bootSelfTest = bootHydrated.modelState
    ? verifyRetainedBrainModel({
        model: bootHydrated.modelState.champion,
        corpus: getRealCorpusV2(),
        expectedFingerprint: bootHydrated.modelState.predictionFingerprint,
      })
    : null;

  if (bootHydrated.modelState && bootSelfTest?.passed) {
    activeBrainModel = bootHydrated.modelState.champion;
  } else if (bootHydrated.modelState?.previousChampion) {
    const prevSelfTest = verifyRetainedBrainModel({
      model: bootHydrated.modelState.previousChampion,
      corpus: getRealCorpusV2(),
    });
    if (prevSelfTest.passed) {
      activeBrainModel = bootHydrated.modelState.previousChampion;
      bootSelfTest = prevSelfTest;
      previousChampionModel = null;
    } else {
      activeBrainModel =
        liveMicroSamplesRef.length >= 30
          ? trainTwoSpecialistBrainV2({
              corpus: getRealCorpusV2(),
              liveMicrostructureSamples: liveMicroSamplesRef,
              version: 10,
            })
          : createFrozenNeutralBaseModel(10);
      bootSelfTest = verifyRetainedBrainModel({ model: activeBrainModel, corpus: getRealCorpusV2() });
    }
  } else {
    activeBrainModel =
      liveMicroSamplesRef.length >= 30
        ? trainTwoSpecialistBrainV2({
            corpus: getRealCorpusV2(),
            liveMicrostructureSamples: liveMicroSamplesRef,
            version: 10,
          })
        : createFrozenNeutralBaseModel(10);
    bootSelfTest = verifyRetainedBrainModel({ model: activeBrainModel, corpus: getRealCorpusV2() });
  }

  // Enforce conservative live-fill blend policy on restored models (0% until >= 60 LIVE_TRADE fills)
  {
    const maxAllowedB = computeSpecialistBBlendWeight(activeBrainModel.specialistB.liveSamplesCount);
    if (activeBrainModel.specialistB.activeBlendWeight > maxAllowedB) {
      activeBrainModel = {
        ...activeBrainModel,
        specialistB: {
          ...activeBrainModel.specialistB,
          activeBlendWeight: maxAllowedB,
        },
      };
    }
  }

  // Compute initial rolling walk-forward benchmark strictly from real PostgreSQL samples (zero synthetic data)
  let latestWalkForwardReport: WalkForwardBenchmarkReport = runRollingWalkForwardBenchmark({
    corpus: getRealCorpusV2(),
    approvalThresholdPct: 58,
    capitalInr: executionEngine.getKillSwitchState().capitalInr,
  });

  if (bootHydrated.restoredFrom === 'FRESH_BASELINE') {
    activeBrainModel.guardrail = {
      ...activeBrainModel.guardrail,
      oosProfitFactor: latestWalkForwardReport.aggregateGbdt.netProfitFactor,
      oosRocAuc: latestWalkForwardReport.aggregateGbdt.rocAuc,
      oosBrierScore: latestWalkForwardReport.aggregateGbdt.brierScore,
      oosApprovals: latestWalkForwardReport.aggregateGbdt.approvals,
      promoted: latestWalkForwardReport.promotionGate.passed,
      rolledBack: !latestWalkForwardReport.promotionGate.passed,
    };
    bootSelfTest = verifyRetainedBrainModel({ model: activeBrainModel, corpus: getRealCorpusV2() });
    astraqStateStore.saveModelState({
      champion: activeBrainModel,
      previousChampion: previousChampionModel,
      ...eodMetaState,
      predictionFingerprint: bootSelfTest.predictionFingerprint,
    });
  }
  astraqStateStore.recordSelfTestReport(bootSelfTest);

  const commitAndPersistActiveModel = (
    nextModel: TwoSpecialistBrainModelV2,
    metaPatch?: Partial<typeof eodMetaState>,
    persistOpts?: {
      trainingDataSource?: 'FROZEN_BASE_UNTIL_REAL_DATA' | 'REAL_STREAM_TRAINED';
      realSampleCount?: number;
    }
  ) => {
    if (nextModel.version > activeBrainModel.version) {
      previousChampionModel = activeBrainModel;
    }
    activeBrainModel = nextModel;
    if (metaPatch) {
      eodMetaState = { ...eodMetaState, ...metaPatch };
    }
    const corpusForCheck = getRealCorpusV2();
    const selfTest = verifyRetainedBrainModel({
      model: activeBrainModel,
      corpus: corpusForCheck,
    });
    const realCount =
      persistOpts?.realSampleCount ??
      Math.max(corpusForCheck.length, realPgCorpusRef.length, liveMicroSamplesRef.length);
    const trainingDataSource =
      persistOpts?.trainingDataSource ??
      (realCount >= 30 && activeBrainModel.specialistA.trainedSamples >= 30
        ? 'REAL_STREAM_TRAINED'
        : 'FROZEN_BASE_UNTIL_REAL_DATA');
    astraqStateStore.recordSelfTestReport(selfTest);
    astraqStateStore.saveModelState({
      champion: activeBrainModel,
      previousChampion: previousChampionModel,
      ...eodMetaState,
      predictionFingerprint: selfTest.predictionFingerprint,
      trainingDataSource,
      realSampleCount: realCount,
    });
    return selfTest;
  };

  let latestReplayReport = runRealOptionChainReplay({
    archives: marketRecorder.getAllArchivesChronological(),
    lots: 1,
  });

  // 3. Start Always-On Parallel Multi-Worker Orchestrator & Self-Training ML Daemon
  let tokenLifecycleRef: UpstoxTokenLifecycleManager | null = null;
  const autonomousDaemon = new AutonomousRuntimeDaemon({
    wsFeed,
    executionEngine,
    marketRecorder,
    getRealCorpusV2,
    seedLiveMicroSamples: liveMicroSamplesRef,
    getAccessToken: () => tokenLifecycleRef?.getActiveToken() ?? null,
    onUnauthorized401: (source, detail) => {
      void tokenLifecycleRef?.reportUnauthorized401(
        source,
        detail,
        tokenLifecycleRef?.getActiveToken()
      );
    },
    getActiveModel: () => activeBrainModel,
    setActiveModel: (nextModel) => {
      commitAndPersistActiveModel(nextModel);
    },
    getNextModelVersion: (currentVersion) =>
      astraqStateStore.getNextMonotonicVersion(currentVersion),
    initialPersistenceState: {
      restoredFrom: bootHydrated.restoredFrom,
      lastAutoTrainIstDate: eodMetaState.lastAutoTrainIstDate,
      lastMlTrainIso: eodMetaState.lastMlTrainIso,
      lastMlTrainOutcome: eodMetaState.lastMlTrainOutcome,
      latestGeminiReflection: eodMetaState.latestGeminiReflection,
      selfTestPassed: bootSelfTest.passed,
      selfTestFingerprint: bootSelfTest.predictionFingerprint,
    },
    onLiveSamplesChanged: (samples) => {
      liveMicroSamplesRef = [...samples];
      astraqStateStore.saveLiveSamples(liveMicroSamplesRef);
    },
    getRealPgCorpus: () => realPgCorpusRef,
    onRefreshShadowVetoSummary: async () => {
      if (!isSqlConfigured()) return;
      const vetoSummary = await loadShadowVetoSummaryPg(getIstDateString()).catch(() => null);
      if (vetoSummary) {
        executionEngine.setShadowVetoSummary(vetoSummary);
      }
    },
    onEodMetadataChanged: (meta) => {
      eodMetaState = { ...meta };
      const effectiveCount = Math.max(
        getRealCorpusV2().length,
        realPgCorpusRef.length,
        liveMicroSamplesRef.length
      );
      const trainingDataSource =
        effectiveCount >= 30 && activeBrainModel.specialistA.trainedSamples >= 30
          ? 'REAL_STREAM_TRAINED'
          : 'FROZEN_BASE_UNTIL_REAL_DATA';
      astraqStateStore.saveModelState({
        champion: activeBrainModel,
        previousChampion: previousChampionModel,
        ...eodMetaState,
        predictionFingerprint:
          astraqStateStore.getTelemetry(activeBrainModel.version).selfTest?.predictionFingerprint ??
          null,
        trainingDataSource,
        realSampleCount: effectiveCount,
      });
    },
    seedDecisionEvents: bootHydrated.decisionEvents,
    onDecisionEventsChanged: (events) => {
      astraqStateStore.saveDecisionEvents(events);
      livePulseWsRef?.broadcastNow('PULSE_UPDATE');
    },
    getLatestWalkForward: () => latestWalkForwardReport,
    setLatestWalkForward: (nextWf) => {
      latestWalkForwardReport = nextWf;
    },
    getLatestReplay: () => latestReplayReport,
    setLatestReplay: (nextReplay) => {
      latestReplayReport = nextReplay;
    },
    onEodReportReady: async (summary) => {
      await reporter.notify({
        eventType: 'EOD_SUMMARY_1531',
        title: '15:31 IST AstraQ Self-Training Complete',
        body: summary,
        timestamp: new Date().toISOString(),
        istDate: getIstDateString(),
        severity: 'INFO',
      });
    },
    onEnsurePostgresReady: async () => {
      if (pgHydrateTriggerRef) {
        await pgHydrateTriggerRef();
      }
    },
    onAiDecisionEvaluated: async (decision) => {
      if (!isSqlConfigured()) return null;
      if (pgHydrateTriggerRef) await pgHydrateTriggerRef();
      return await logAiDecisionPg(decision);
    },
    onAiDecisionShadowAudit: async ({ decisionId, rationaleSuffix }) => {
      if (!isSqlConfigured()) return;
      if (pgHydrateTriggerRef) await pgHydrateTriggerRef();
      await appendAiDecisionRationalePg(decisionId, rationaleSuffix);
    },
    onCounterfactualOutcome: async (outcome) => {
      if (!isSqlConfigured()) return;
      if (pgHydrateTriggerRef) await pgHydrateTriggerRef();
      await upsertCounterfactualOutcomePg(outcome);
    },
  });
  autonomousDaemon.start();

  // 4. Upstox V3 Auto-Token Lifecycle (08:30 IST Request + Notifier Webhook + Append-Only Postgres Session + 401 Watchdog)
  const tokenLifecycle = new UpstoxTokenLifecycleManager({
    onApplyHotReloadToken: async (token) => {
      const wsStatus = await wsFeed.connectLiveUpstoxV3(token);
      autonomousDaemon.onLiveTokenReady();
      if (isSqlConfigured()) {
        const statusSnap = tokenLifecycle.getStatus();
        void (pgHydrateTriggerRef ? pgHydrateTriggerRef() : Promise.resolve())
          .then(() =>
            upsertOrRotateBrokerTokenSessionPg({
              provider: 'UPSTOX_V3',
              tokenRaw: token,
              tokenMasked: statusSnap.tokenMasked || `${token.slice(0, 6)}…${token.slice(-4)}`,
              source: statusSnap.tokenSource || 'RUNTIME_TOKEN',
              issuedIstDate: statusSnap.issuedIstDate || getIstDateString(),
              expiresAtIso:
                statusSnap.expiresAtIso || new Date(Date.now() + 18 * 60 * 60 * 1000).toISOString(),
              rotationReason: 'HOT_RELOAD_TOKEN_APPLIED',
            })
          )
          .catch((err) => console.error('[CloudSQL] broker_token_sessions rotation error:', err));
      }
      return {
        wsConnected:
          wsStatus.connected ||
          wsStatus.mode === 'LIVE_UPSTOX_V3' ||
          wsStatus.mode === 'LIVE_UPSTOX_REST' ||
          wsStatus.mode === 'MARKET_CLOSED_PAUSED',
      };
    },
    onTokenInvalidated: (reason) => {
      wsFeed.disconnectOnTokenExpired(reason);
      if (isSqlConfigured()) {
        void deactivateActiveBrokerTokenPg(reason, 'UPSTOX_V3').catch((err) =>
          console.error('[CloudSQL] deactivateActiveBrokerTokenPg error:', err)
        );
      }
    },
    onNotifyTelegram: async ({ severity, title, body }) => {
      try {
        const mappedSeverity = severity === 'WARN' ? 'WARNING' : severity;
        const res = await reporter.notify({
          eventType: severity === 'CRITICAL' ? 'RISK_HALT' : 'PRE_MARKET_0908',
          title,
          body,
          timestamp: new Date().toISOString(),
          istDate: getIstDateString(),
          severity: mappedSeverity,
        });
        return Boolean((res as { ok?: boolean; sent?: boolean } | undefined)?.ok ?? true);
      } catch {
        return false;
      }
    },
    onRecordEvent: (summary, detail) => {
      autonomousDaemon.recordSystemEvent(summary, detail);
    },
  });
  tokenLifecycleRef = tokenLifecycle;

  // Forward real Upstox ticks from single authoritative wsFeed into MultiAssetOrchestrator's adapter
  wsFeed.onTick((tick) => {
    if (tick.liveSource === 'LIVE_WS' || tick.liveSource === 'LIVE_REST') {
      adapter.emitTick({
        instrumentKey: tick.instrumentKey,
        ltp: tick.ltp,
        prevClose: tick.prevClose,
        bid: tick.bid,
        ask: tick.ask,
        volume: tick.volume,
        oi: tick.oi,
        timestampMs: tick.updatedAtMs,
      });
    }
    livePulseWsRef?.enqueueTickDelta(
      {
        instrumentKey: tick.instrumentKey,
        symbol: tick.symbol,
        ltp: tick.ltp,
        prevClose: tick.prevClose,
        changePct: tick.changePct,
        bid: tick.bid,
        ask: tick.ask,
        spreadPct: tick.spreadPct,
        volume: tick.volume,
        oi: tick.oi,
        updatedAtMs: tick.updatedAtMs,
        liveSource: tick.liveSource,
      },
      wsFeed.getStatus().liveTickCount
    );
    livePulseWsRef?.scheduleBroadcast();
  });

  // Attach 401 Watchdog handlers BEFORE connecting live market feed so boot 401s are never missed
  wsFeed.setUnauthorized401Handler((source, detail, failedToken) => {
    void tokenLifecycle.reportUnauthorized401(source, detail, failedToken);
  });
  executionEngine.setUnauthorized401Handler((source, detail) => {
    void tokenLifecycle.reportUnauthorized401(source, detail, tokenLifecycle.getActiveToken());
  });
  executionEngine.setAccessTokenProvider(() => tokenLifecycle.getActiveToken());
  adapter.onStatusChange((status) => {
    if (status.lastError && /\b401\b/.test(status.lastError)) {
      void tokenLifecycle.reportUnauthorized401('UPSTOX_V3_ADAPTER', status.lastError, tokenLifecycle.getActiveToken());
    }
  });

  // Non-blocking boot helper: restores persisted Firestore/disk token, starts 08:30 IST scheduler,
  // and connects real live Upstox market data (or enters clean MARKET_CLOSED_PAUSED state)
  // immediately once port 3000 is listening so external network latency never delays startup.
  const startTokenLifecycleAndFeedOnBoot = async (): Promise<void> => {
    try {
      await tokenLifecycle.start();
      const bootUpstoxToken = tokenLifecycle.getActiveToken();
      if (bootUpstoxToken && wsFeed.getStatus().mode === 'AWAITING_TOKEN' && isUpstoxFeedWindowOpen()) {
        const feedStatus = await wsFeed.connectLiveUpstoxV3(bootUpstoxToken);
        autonomousDaemon.recordSystemEvent(
          feedStatus.liveDataActive ? 'Live Upstox Market Stream Active' : 'Upstox Live Stream Initializing',
          feedStatus.transportNotice ||
            `Mode=${feedStatus.mode} · ${feedStatus.liveInstrumentsCount} live instruments hydrated`
        );
        if (feedStatus.liveDataActive) {
          autonomousDaemon.triggerScanNow();
        }
      } else if (bootUpstoxToken && !isUpstoxFeedWindowOpen()) {
        await wsFeed.connectLiveUpstoxV3(bootUpstoxToken); // Stores token & enters clean MARKET_CLOSED_PAUSED state (0 API calls)
      }
    } catch (err) {
      console.error('[Boot] Non-fatal Upstox token/feed startup error:', err);
    }
  };

  // 5. Daily 15% Production-Readiness Tracker (Gemini EOD Briefing + Google Tasks + Gmail)
  const readinessTracker = new ReadinessTrackerManager({
    getLiveTelemetry: () => {
      const wsStatus = wsFeed.getStatus();
      const ticks = wsFeed.getAllTicks();
      const liveFoContractsCount = ticks.filter(
        (t) =>
          (t.instrumentKey.startsWith('NSE_FO|') || t.instrumentKey.startsWith('BSE_FO|')) &&
          t.ltp > 0 &&
          (t.liveSource === 'LIVE_WS' || t.liveSource === 'LIVE_REST')
      ).length;
      const lifecycle = tokenLifecycle.getStatus();
      const recorderSummary = marketRecorder.getRecorderSummary();
      const execSummary = executionEngine.getExecutionAuditSummary();
      const hasCertifiedLiveBrokerOrder = execSummary.audits.some(
        (a) =>
          (a.mode === 'LIVE' || a.mode === 'SEMI_AUTO') &&
          !a.brokerOrderId.startsWith('PAPER') &&
          !a.brokerOrderId.startsWith('SHADOW') &&
          !a.brokerOrderId.startsWith('LIVE-SHADOW') &&
          !a.brokerOrderId.startsWith('SEMI-') &&
          Boolean(a.slOrderId)
      );
      const todayIst = getIstDateString();
      const todayArchive = recorderSummary.archives.find((a) => a.dateIst === todayIst);
      return {
        istDate: todayIst,
        istTime: getIstTimeHHMM(),
        isTradingDay: isTradingDay(),
        wsMode: wsStatus.mode,
        wsConnected: wsStatus.connected,
        liveDataActive: wsStatus.liveDataActive,
        liveInstrumentsCount: wsStatus.liveInstrumentsCount,
        liveFoContractsCount,
        specialistBSamples: activeBrainModel.specialistB.totalMicrostructureSamples,
        specialistBBlendPct: Number((activeBrainModel.specialistB.activeBlendWeight * 100).toFixed(1)),
        firestoreStatus: lifecycle.firestorePersistence.status,
        lastWebhookReceivedAtIso: lifecycle.lastWebhookReceivedAtIso,
        upstoxTokenStatus: lifecycle.tokenStatus,
        qualifiedRecorderDays: recorderSummary.consecutiveQualifiedDays,
        todayBarsRecorded: todayArchive?.barsRecorded ?? 0,
        executionMode: execSummary.mode,
        liveBrokerDispatchEnabled: execSummary.liveBrokerDispatchEnabled,
        totalAudits: execSummary.totals.totalExecutions,
        resolvedAudits: execSummary.totals.resolvedCount,
        netPnlInr: execSummary.totals.netPnlInr,
        hasCertifiedLiveBrokerOrder,
      };
    },
    onNotifyTelegram: async ({ title, body }) => {
      try {
        await reporter.notify({
          eventType: 'EOD_SUMMARY_1531',
          title,
          body,
          timestamp: new Date().toISOString(),
          istDate: getIstDateString(),
          severity: 'INFO',
        });
      } catch {
        // Non-fatal
      }
    },
    onRecordEvent: (summary, detail) => {
      autonomousDaemon.recordSystemEvent(summary, detail);
    },
  });
  readinessTracker.start();

  // 5b. Lazy Cloud SQL PostgreSQL Hydration & Complete Application Write-Through (NO Eager Startup Probes)
  let pgInitialHydrationPromise: Promise<void> | null = null;
  let pgWriteThroughActive = false;

  marketRecorder.setArchiveChangeListener((archive) => {
    if (pgWriteThroughActive && isSqlConfigured()) {
      void saveMarketArchivesPg([archive]).catch((err) => {
        console.error('[CloudSQL] Market archive write-through error:', err);
      });
    }
  });

  readinessTracker.setStateChangeListener((state) => {
    if (pgWriteThroughActive && isSqlConfigured()) {
      const status = readinessTracker.getStatus();
      void saveReadinessStatePg(status.overallCompletionPct, state as unknown as Record<string, unknown>).catch(
        (err) => {
          console.error('[CloudSQL] Readiness state write-through error:', err);
        }
      );
    }
  });

  const syncAllRuntimeStateToPostgres = async (updatedByUserId?: number): Promise<{
    auditsSaved: number;
    samplesSaved: number;
    eventsSaved: number;
    archivesSaved: number;
    regimesSaved: number;
  }> => {
    if (!isSqlConfigured()) {
      return { auditsSaved: 0, samplesSaved: 0, eventsSaved: 0, archivesSaved: 0, regimesSaved: 0 };
    }
    const todayIst = getIstDateString();
    const freshVetoSummary = await loadShadowVetoSummaryPg(todayIst).catch(() => null);
    if (freshVetoSummary) {
      executionEngine.setShadowVetoSummary(freshVetoSummary);
    }
    const ledgerSnap = executionEngine.exportDailyLedgerSnapshot(todayIst);
    const audits = executionEngine.getAuditRecords();
    const regimeDocs = buildRegimePerformanceDocs(audits);
    const archives = marketRecorder.exportArchivesForCloud(15);
    const events = autonomousDaemon.getDecisionEventsSnapshot().slice(0, 50);
    const readinessStatus = readinessTracker.getStatus();
    const readinessPersisted = readinessTracker.exportPersistedState();
    const persistenceTelemetry = astraqStateStore.getTelemetry(activeBrainModel.version);

    const lifecycle = tokenLifecycle.getStatus();
    const safeLifecycleMeta = {
      tokenStatus: lifecycle.tokenStatus,
      hasActiveToken: lifecycle.hasActiveToken,
      tokenSource: lifecycle.tokenSource,
      tokenMasked: lifecycle.tokenMasked,
      issuedIstDate: lifecycle.issuedIstDate,
      expiresAtIso: lifecycle.expiresAtIso,
      scheduledRequestTimeIst: lifecycle.scheduledRequestTimeIst,
      triggered401Count: lifecycle.watchdog401.triggeredCount,
      lastWebhookReceivedAtIso: lifecycle.lastWebhookReceivedAtIso,
    };

    const effectiveRealCount = Math.max(realPgCorpusRef.length, liveMicroSamplesRef.length);
    const trainingSource =
      effectiveRealCount >= 30 && activeBrainModel.specialistA.trainedSamples >= 30
        ? 'REAL_STREAM_TRAINED'
        : 'FROZEN_BASE_UNTIL_REAL_DATA';

    const [, samplesSaved, eventsSaved, archivesSaved, regimesSaved] = await Promise.all([
      saveDailyLedgerSnapshotPg({
        schemaVersion: 1,
        ...ledgerSnap,
        updatedAtIso: new Date().toISOString(),
      }),
      saveLiveSamplesPg(liveMicroSamplesRef),
      saveDecisionEventsPg(events),
      saveMarketArchivesPg(archives),
      saveRegimeStatsPg(regimeDocs),
      saveModelSnapshotPg(
        {
          schemaVersion: 1,
          champion: activeBrainModel,
          previousChampion: previousChampionModel,
          ...eodMetaState,
          predictionFingerprint: persistenceTelemetry.selfTest?.predictionFingerprint ?? null,
          updatedAtIso: new Date().toISOString(),
        },
        trainingSource,
        effectiveRealCount
      ),
      saveReadinessStatePg(
        readinessStatus.overallCompletionPct,
        readinessPersisted as unknown as Record<string, unknown>
      ),
      saveSettingsSnapshotPg(
        'risk_settings',
        executionEngine.getRiskSettings() as unknown as Record<string, unknown>,
        updatedByUserId
      ),
      saveSettingsSnapshotPg('upstox_lifecycle_meta', safeLifecycleMeta, updatedByUserId),
    ]);

    return {
      auditsSaved: ledgerSnap.audits.length,
      samplesSaved,
      eventsSaved,
      archivesSaved,
      regimesSaved,
    };
  };

  const ensurePostgresHydratedAndSyncedOnce = async (): Promise<void> => {
    if (!isSqlConfigured()) {
      autonomousDaemon.markPostgresHydrated();
      return;
    }
    if (pgInitialHydrationPromise) {
      await pgInitialHydrationPromise;
      return;
    }
    pgInitialHydrationPromise = (async () => {
      try {
        const todayIst = getIstDateString();
        // 0. Ensure explicit default rows exist (`user_preferences` system_default + active frozen `model_registry`)
        await ensureDefaultRecordsPg(activeBrainModel);

        const [
          pgModel,
          pgSamples,
          pgLedger,
          pgEvents,
          pgArchives,
          pgReadiness,
          lastCloseQuotes,
          pgVetoSummary,
        ] = await Promise.all([
          loadModelSnapshotPg().catch(() => null),
          loadLiveSamplesPg(2000).catch(() => []),
          loadLatestDailyLedgerSnapshotPg(todayIst).catch(() => null),
          loadDecisionEventsPg(50, todayIst).catch(() => []),
          loadMarketArchivesPg(15).catch(() => []),
          loadReadinessStatePg().catch(() => null),
          loadLastClosingPricesPg().catch(() => []),
          loadShadowVetoSummaryPg(todayIst).catch(() => null),
        ]);

        if (pgVetoSummary) {
          executionEngine.setShadowVetoSummary(pgVetoSummary);
        }

        // Hydrate real last closing quotes for off-hours paused UI display (zero dummy ticks)
        if (lastCloseQuotes.length > 0) {
          wsFeed.hydrateLastRealClosingQuotes(lastCloseQuotes);
        }

        // Record active Upstox broker token in append-only `broker_token_sessions` if present
        const activeToken = tokenLifecycle.getActiveToken();
        if (activeToken) {
          const lc = tokenLifecycle.getStatus();
          await upsertOrRotateBrokerTokenSessionPg({
            provider: 'UPSTOX_V3',
            tokenRaw: activeToken,
            tokenMasked: lc.tokenMasked || `${activeToken.slice(0, 6)}…${activeToken.slice(-4)}`,
            source: lc.tokenSource || 'ENV_OR_VAULT',
            issuedIstDate: lc.issuedIstDate || todayIst,
            expiresAtIso: lc.expiresAtIso || new Date(Date.now() + 18 * 60 * 60 * 1000).toISOString(),
            rotationReason: 'INITIAL_RUNTIME_SYNC',
          });
        }

        // 1. Non-destructively merge persisted PostgreSQL records into live runtime
        if (pgLedger) {
          executionEngine.mergeCloudDailyLedger({
            dateIst: pgLedger.dateIst,
            audits: pgLedger.audits,
            dailyCounters: pgLedger.dailyCounters,
            todayIst,
          });
          autonomousDaemon.reconcileOpenPositionsFromLedger();
        }
        if (pgSamples.length > 0) {
          autonomousDaemon.mergeCloudLiveSamples(pgSamples);
        }
        if (pgEvents.length > 0) {
          autonomousDaemon.mergeDecisionEvents(pgEvents);
        }
        if (pgReadiness) {
          readinessTracker.mergeCloudState(
            pgReadiness as Parameters<typeof readinessTracker.mergeCloudState>[0]
          );
        }
        if (pgModel && validateBrainModelStructure(pgModel.champion).valid) {
          if (
            pgModel.champion.version > activeBrainModel.version ||
            (pgModel.champion.version === activeBrainModel.version &&
              (pgModel.champion.specialistB.totalMicrostructureSamples >
                activeBrainModel.specialistB.totalMicrostructureSamples ||
                pgModel.champion.updatedAt > activeBrainModel.updatedAt))
          ) {
            const check = verifyRetainedBrainModel({
              model: pgModel.champion,
              corpus: getRealCorpusV2(),
              // Authoritative higher-version PostgreSQL model migrates cleanly even if stored
              // under an older corpus-dependent fingerprint; canonical fixed-probe fingerprint
              // is re-saved immediately below.
              expectedFingerprint: null,
            });
            if (check.passed) {
              const clampedChampion = {
                ...pgModel.champion,
                specialistB: {
                  ...pgModel.champion.specialistB,
                  activeBlendWeight: Math.min(
                    pgModel.champion.specialistB.activeBlendWeight,
                    computeSpecialistBBlendWeight(pgModel.champion.specialistB.liveSamplesCount)
                  ),
                },
              };
              previousChampionModel = pgModel.previousChampion ?? previousChampionModel;
              commitAndPersistActiveModel(clampedChampion, {
                lastAutoTrainIstDate: pgModel.lastAutoTrainIstDate,
                lastMlTrainIso: pgModel.lastMlTrainIso,
                lastMlTrainOutcome: pgModel.lastMlTrainOutcome,
                latestGeminiReflection: pgModel.latestGeminiReflection,
              });
            }
          }
        }

        // 2. Enable continuous write-through & unlock autonomous daemon immediately after
        // essential ledger + model + samples are hydrated (keeps /api/v3/overview < 1s on cold boot).
        pgWriteThroughActive = true;
        astraqStateStore.enablePostgresWriteThrough();
        autonomousDaemon.markPostgresHydrated();
        livePulseWsRef?.broadcastNow('PULSE_UPDATE');

        // 3. Run heavy analytics (walk-forward GBDT benchmark, option-chain replay, full PG writeback)
        // asynchronously in the background so HTTP requests never block or time out.
        void (async () => {
          try {
            const realPgBundle = await loadRealStreamTrainingCorpusPg().catch(() => null);
            if (realPgBundle && realPgBundle.corpus.length > 0) {
              realPgCorpusRef = realPgBundle.corpus;
              if (realPgBundle.microSamples.length > 0) {
                autonomousDaemon.mergeCloudLiveSamples(realPgBundle.microSamples);
              }
              latestWalkForwardReport = runRollingWalkForwardBenchmark({
                corpus: realPgCorpusRef,
                approvalThresholdPct: 58,
                capitalInr: executionEngine.getKillSwitchState().capitalInr,
              });
            }
            if (pgArchives.length > 0) {
              const merged = marketRecorder.mergeCloudArchives(pgArchives);
              if (merged.mergedBars > 0) {
                latestReplayReport = runRealOptionChainReplay({
                  archives: marketRecorder.getAllArchivesChronological(),
                  lots: 1,
                });
              }
            }
            await syncAllRuntimeStateToPostgres();
            livePulseWsRef?.broadcastNow('PULSE_UPDATE');
          } catch (bgErr) {
            console.error('[CloudSQL] Background analytics hydration error:', bgErr);
          }
        })();
      } catch (err) {
        console.error('[CloudSQL] Initial hydration failed (trading remains gated until retry succeeds):', err);
        pgInitialHydrationPromise = null;
      }
    })();
    await pgInitialHydrationPromise;
  };
  pgHydrateTriggerRef = ensurePostgresHydratedAndSyncedOnce;

  const getSecretsPresence = () => ({
    geminiApiKey: Boolean(process.env.GEMINI_API_KEY?.trim() && !process.env.GEMINI_API_KEY.startsWith('MY_')),
    upstoxApiKey: Boolean((process.env.UPSTOX_API_KEY || process.env.UPSTOX_CLIENT_ID || '').trim()),
    upstoxApiSecret: Boolean((process.env.UPSTOX_API_SECRET || process.env.UPSTOX_CLIENT_SECRET || '').trim()),
    upstoxAccessToken: Boolean(tokenLifecycle.hasActiveToken() || hasConfiguredUpstoxToken()),
    upstoxNotifierSecret: Boolean(process.env.UPSTOX_NOTIFIER_SECRET?.trim()),
    telegramBotToken: Boolean(process.env.TELEGRAM_BOT_TOKEN?.trim()),
    telegramChatId: Boolean(process.env.TELEGRAM_CHAT_ID?.trim()),
    cloudSqlPostgres: isSqlConfigured(),
  });

  // --- Cloud SQL PostgreSQL User Sync, Live Connectivity Status & Settings Data Utility ---
  app.post('/api/users/sync', requireAuth, async (req: AuthRequest, res) => {
    try {
      const decoded = req.user!;
      const email = (decoded.email || '').toLowerCase();
      if (!email) {
        res.status(400).json({ ok: false, error: 'Verified email is required for SSO sync.' });
        return;
      }
      const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
      const role: 'OWNER' | 'VIEWER' = isOwnerToken(decoded) ? 'OWNER' : 'VIEWER';
      const deviceHint =
        typeof body.lastDeviceHint === 'string' ? body.lastDeviceHint : 'Web Session';
      const synced = await upsertSsoUserPg({
        uid: decoded.uid,
        email,
        displayName:
          typeof body.displayName === 'string' && body.displayName.trim()
            ? body.displayName.trim()
            : typeof decoded.name === 'string'
            ? decoded.name
            : email.split('@')[0],
        photoUrl:
          typeof body.photoURL === 'string'
            ? body.photoURL
            : typeof decoded.picture === 'string'
            ? decoded.picture
            : '',
        role,
        lastDeviceHint: deviceHint,
        incrementLoginCount: body.incrementLoginCount !== false,
      });

      // Append-only `is_active` SSO session tracking + usage event logging
      const rawBearer = req.headers.authorization?.slice(7).trim() || `${decoded.uid}:${decoded.auth_time ?? Date.now()}`;
      const expIso =
        typeof decoded.exp === 'number'
          ? new Date(decoded.exp * 1000).toISOString()
          : new Date(Date.now() + 60 * 60 * 1000).toISOString();
      if (synced?.id) {
        await upsertOrRotateSsoSessionPg({
          userId: synced.id,
          sessionTokenRaw: rawBearer,
          expiresAtIso: expIso,
          deviceHint,
        });
        await logUserUsageEventPg({
          userId: synced.id,
          sessionId: decoded.uid.slice(0, 24),
          eventType: 'SIGN_IN',
          tabName: 'auth',
          deviceHint,
          metadata: { role },
        });
      }

      void ensurePostgresHydratedAndSyncedOnce();

      res.json({
        ok: true,
        user: {
          id: synced.id,
          userId: synced.uid,
          email: synced.email,
          displayName: synced.displayName,
          photoURL: synced.photoUrl,
          providerId: 'google.com' as const,
          role: synced.role === 'OWNER' ? ('OWNER' as const) : ('VIEWER' as const),
          loginCount: synced.loginCount,
          lastDeviceHint: synced.lastDeviceHint,
        },
      });
    } catch (error) {
      console.error('Failed to sync SSO user to Cloud SQL:', error);
      res.status(500).json({ ok: false, error: 'Unable to sync user profile to database.' });
    }
  });

  app.post('/api/usage/event', async (req, res) => {
    try {
      if (!isSqlConfigured()) {
        res.json({ ok: true, skipped: true });
        return;
      }
      const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
      const eventType = typeof body.eventType === 'string' ? body.eventType.slice(0, 40) : 'TAB_VISIT';
      const tabName = typeof body.tabName === 'string' ? body.tabName.slice(0, 40) : null;
      const deviceHint = typeof body.deviceHint === 'string' ? body.deviceHint.slice(0, 120) : 'Web Session';
      const sessionId = typeof body.sessionId === 'string' ? body.sessionId.slice(0, 64) : 'web';
      await logUserUsageEventPg({
        eventType,
        tabName,
        deviceHint,
        sessionId,
      });
      res.json({ ok: true });
    } catch (error) {
      console.error('Failed to log usage event:', error);
      res.status(500).json({ ok: false, error: 'Unable to record usage event.' });
    }
  });

  app.get('/api/db/status', async (_req, res) => {
    try {
      await ensurePostgresHydratedAndSyncedOnce();
      const report = await getPostgresConnectivityAndUtilityReport();
      res.json({
        ok: true,
        postgres: report,
        upstoxFeedPause: getUpstoxFeedPauseState(),
      });
    } catch (error) {
      console.error('Failed to query Cloud SQL status:', error);
      res.status(500).json({ ok: false, error: 'Unable to check PostgreSQL status.' });
    }
  });

  app.get('/api/db/failover-backup', requireOwnerAuth, async (_req: AuthRequest, res) => {
    try {
      await ensurePostgresHydratedAndSyncedOnce();
      const snapshot = await exportNineFailoverBackupTablesPg(getIstDateString());
      res.json({ ok: true, failoverBackup: snapshot });
    } catch (error) {
      console.error('Failed to export 9-table failover backup:', error);
      res.status(500).json({ ok: false, error: 'Unable to prepare failover backup snapshot.' });
    }
  });

  app.post('/api/db/cleanup-pre-today', requireOwnerAuth, async (_req: AuthRequest, res) => {
    try {
      await ensurePostgresHydratedAndSyncedOnce();
      const todayIst = getIstDateString();
      const cleaned = await cleanPreTodayRecordsPg(todayIst);
      const report = await getPostgresConnectivityAndUtilityReport();
      res.json({ ok: true, todayIst, cleaned, postgres: report });
    } catch (error) {
      console.error('Failed to clean pre-today records:', error);
      res.status(500).json({ ok: false, error: 'Unable to clean historical records.' });
    }
  });

  app.post('/api/db/sync', requireOwnerAuth, async (req: AuthRequest, res) => {
    try {
      await ensurePostgresHydratedAndSyncedOnce();
      let ownerDbUserId: number | undefined;
      if (req.user?.uid && req.user?.email) {
        const syncedOwner = await upsertSsoUserPg({
          uid: req.user.uid,
          email: req.user.email,
          displayName: typeof req.user.name === 'string' ? req.user.name : undefined,
          photoUrl: typeof req.user.picture === 'string' ? req.user.picture : undefined,
          role: 'OWNER',
          incrementLoginCount: false,
        });
        ownerDbUserId = syncedOwner?.id;
      }
      const syncedCounts = await syncAllRuntimeStateToPostgres(ownerDbUserId);
      const report = await getPostgresConnectivityAndUtilityReport();
      res.json({
        ok: true,
        synced: syncedCounts,
        postgres: report,
        upstoxFeedPause: getUpstoxFeedPauseState(),
      });
    } catch (error) {
      console.error('Failed to run full PostgreSQL sync:', error);
      res.status(500).json({ ok: false, error: 'Unable to complete full database sync.' });
    }
  });

  app.get('/api/db/inspect', requireAuth, async (req: AuthRequest, res) => {
    try {
      const requestedTable = String(req.query.table ?? 'orders_audit') as PostgresTableName;
      if (!ALLOWED_POSTGRES_TABLES.includes(requestedTable)) {
        res.status(400).json({ ok: false, error: 'Invalid table name requested.' });
        return;
      }
      if (
        (requestedTable === 'users' ||
          requestedTable === 'sso_sessions' ||
          requestedTable === 'broker_token_sessions') &&
        !isOwnerToken(req.user)
      ) {
        res.status(403).json({
          ok: false,
          error: 'Owner Google SSO session required to inspect identity/session tables.',
        });
        return;
      }
      const limitRaw = Number(req.query.limit ?? 15);
      const safeLimit = Number.isFinite(limitRaw) ? Math.max(1, Math.min(50, Math.round(limitRaw))) : 15;
      const preview = await inspectPostgresTablePreview(requestedTable, safeLimit);
      res.json({ ok: true, ...preview });
    } catch (error) {
      console.error('Failed to inspect PostgreSQL table:', error);
      res.status(500).json({ ok: false, error: 'Unable to inspect database table.' });
    }
  });

  app.get('/api/db/export', requireOwnerAuth, async (_req: AuthRequest, res) => {
    try {
      await ensurePostgresHydratedAndSyncedOnce();
      const snapshot = await exportAllPostgresSnapshot();
      res.setHeader('Content-Type', 'application/json');
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="pulseoptimus-postgres-backup-${getIstDateString()}.json"`
      );
      res.json(snapshot);
    } catch (error) {
      console.error('Failed to export PostgreSQL snapshot:', error);
      res.status(500).json({ ok: false, error: 'Unable to export database snapshot.' });
    }
  });

  // --- Shared Health Check ---
  app.get('/api/health', (_req, res) => {
    res.json({
      ok: true,
      app: 'PulseOptimus_Gemini_v3',
      executionMode: executionEngine.getExecutionMode(),
      upstoxTokenConfigured: tokenLifecycle.hasActiveToken() || hasConfiguredUpstoxToken(),
      upstoxLifecycle: tokenLifecycle.getStatus(),
      autonomousRunning: autonomousDaemon.getStatus().running,
      wsFeed: wsFeed.getStatus(),
      modelVersion: activeBrainModel.version,
      modelPersistence: astraqStateStore.getTelemetry(activeBrainModel.version),
      timestamp: new Date().toISOString(),
    });
  });

  // --- Upstox V3 Auto-Token Routes (Notifier Webhook + 08:30 IST Request + 401 Watchdog Status) ---
  app.get('/api/v2/broker/upstox/lifecycle', (_req, res) => {
    res.json({
      ok: true,
      lifecycle: tokenLifecycle.getStatus(),
      secretsConfigured: getSecretsPresence(),
    });
  });

  app.post('/api/v2/broker/upstox/request-token', (_req, res) => {
    res.status(403).json({
      ok: false,
      readOnlyLocked: true,
      message: SETTINGS_READ_ONLY_MESSAGE,
      lifecycle: tokenLifecycle.getStatus(),
    });
  });

  app.post('/api/v2/broker/upstox/notifier-webhook', async (req, res) => {
    const headerSecret =
      typeof req.headers['x-upstox-webhook-secret'] === 'string'
        ? req.headers['x-upstox-webhook-secret']
        : typeof req.headers['x-notifier-secret'] === 'string'
        ? req.headers['x-notifier-secret']
        : typeof req.query?.secret === 'string'
        ? req.query.secret
        : null;

    const result = await tokenLifecycle.handleNotifierWebhook({
      body: (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>,
      providedSecret: headerSecret,
    });

    res.status(result.statusCode).json({
      ok: result.ok,
      message: result.message,
      expiresAtIso: result.expiresAtIso,
      firestorePersisted: result.firestorePersisted,
      wsReconnected: result.wsReconnected,
      telegramSent: result.telegramSent,
    });
  });

  // --- Live Risk & Mode Settings API (Strictly Read-Only Locked for Multi-Device Safety) ---
  app.get('/api/settings', (_req, res) => {
    res.json({
      ok: true,
      readOnlyLocked: true,
      settings: executionEngine.getRiskSettings(),
      upstoxLifecycle: tokenLifecycle.getStatus(),
      secretsConfigured: getSecretsPresence(),
    });
  });

  app.post('/api/settings', (_req, res) => {
    res.status(403).json({
      ok: false,
      readOnlyLocked: true,
      message: SETTINGS_READ_ONLY_MESSAGE,
      settings: executionEngine.getRiskSettings(),
      upstoxLifecycle: tokenLifecycle.getStatus(),
      secretsConfigured: getSecretsPresence(),
    });
  });

  // --- Verified Google SSO Cloud Vault Backup & Bi-Directional Hydration Bridge ---
  app.get('/api/state/cloud-backup', async (req, res) => {
    const auth = await verifyFirebaseSsoBearer(req.headers.authorization);
    if (!auth.ok) {
      res.status(401).json({ ok: false, error: auth.error });
      return;
    }
    if (!auth.isOwner) {
      res.status(403).json({ ok: false, error: 'Read-only viewer session; owner SSO required for vault backup.' });
      return;
    }
    const todayIst = getIstDateString();
    const ledger = executionEngine.exportDailyLedgerSnapshot(todayIst);
    const persistence = astraqStateStore.getTelemetry(activeBrainModel.version);
    res.json({
      ok: true,
      generatedAtIso: new Date().toISOString(),
      modelMeta: {
        modelId: activeBrainModel.modelId,
        version: activeBrainModel.version,
        specialistBWeights: activeBrainModel.specialistB.weights,
        specialistBBias: activeBrainModel.specialistB.bias,
        specialistBSamples: activeBrainModel.specialistB.totalMicrostructureSamples,
        specialistBBlendWeight: activeBrainModel.specialistB.activeBlendWeight,
        plattA: activeBrainModel.platt.a,
        plattB: activeBrainModel.platt.b,
        oosProfitFactor: activeBrainModel.guardrail.oosProfitFactor,
        oosRocAuc: activeBrainModel.guardrail.oosRocAuc,
        oosBrierScore: activeBrainModel.guardrail.oosBrierScore,
        lastAutoTrainIstDate: eodMetaState.lastAutoTrainIstDate,
        lastMlTrainIso: eodMetaState.lastMlTrainIso,
        lastMlTrainOutcome: eodMetaState.lastMlTrainOutcome,
        latestGeminiReflection: eodMetaState.latestGeminiReflection,
        predictionFingerprint: persistence.selfTest?.predictionFingerprint ?? null,
      },
      liveSamples: liveMicroSamplesRef.slice(-200),
      dailyLedger: ledger,
      decisionEvents: autonomousDaemon.getDecisionEventsSnapshot().slice(0, 30),
      marketArchives: marketRecorder.exportArchivesForCloud(5),
      readinessState: readinessTracker.exportPersistedState(),
    });
  });

  app.post('/api/state/cloud-hydrate', async (req, res) => {
    const auth = await verifyFirebaseSsoBearer(req.headers.authorization);
    if (!auth.ok) {
      res.status(401).json({ ok: false, error: auth.error });
      return;
    }
    if (!auth.isOwner) {
      res.status(403).json({ ok: false, error: 'Read-only viewer session; owner SSO required for vault hydration.' });
      return;
    }

    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const todayIst = getIstDateString();
    let mergedAudits = 0;
    let mergedSamples = 0;
    let mergedEvents = 0;
    let mergedArchiveBars = 0;
    let mergedReadiness = false;
    let upgradedModelVersion = activeBrainModel.version;

    // 1. Merge Daily Ledger & Execution Audits
    if (body.dailyLedger && typeof body.dailyLedger === 'object') {
      const dl = body.dailyLedger as {
        dateIst?: string;
        audits?: ReturnType<typeof executionEngine.getAuditRecords>;
        dailyCounters?: Record<string, unknown>;
      };
      const merged = executionEngine.mergeCloudDailyLedger({
        dateIst: typeof dl.dateIst === 'string' ? dl.dateIst : undefined,
        audits: Array.isArray(dl.audits) ? dl.audits : undefined,
        dailyCounters: dl.dailyCounters as Parameters<typeof executionEngine.mergeCloudDailyLedger>[0]['dailyCounters'],
        todayIst,
      });
      mergedAudits = merged.mergedAudits;
    }

    // 2. Merge Specialist B Live Samples
    if (Array.isArray(body.liveSamples)) {
      mergedSamples = autonomousDaemon.mergeCloudLiveSamples(
        body.liveSamples as LiveMicroSampleRecord[]
      );
    }

    // 3. Merge Decision Events
    if (Array.isArray(body.decisionEvents)) {
      mergedEvents = autonomousDaemon.mergeDecisionEvents(
        body.decisionEvents as Parameters<typeof autonomousDaemon.mergeDecisionEvents>[0]
      );
    }

    // 4. Merge 5-Minute Market Option-Chain Archives
    if (Array.isArray(body.marketArchives)) {
      const archRes = marketRecorder.mergeCloudArchives(
        body.marketArchives as Parameters<typeof marketRecorder.mergeCloudArchives>[0]
      );
      mergedArchiveBars = archRes.mergedBars;
      if (archRes.mergedBars > 0) {
        latestReplayReport = runRealOptionChainReplay({
          archives: marketRecorder.getAllArchivesChronological(),
          lots: 1,
        });
      }
    }

    // 5. Merge Readiness Tracker State
    if (body.readinessState && typeof body.readinessState === 'object') {
      mergedReadiness = readinessTracker.mergeCloudState(
        body.readinessState as Parameters<typeof readinessTracker.mergeCloudState>[0]
      );
    }

    // 6. Monotonically restore higher-version Champion Model if cloud metadata indicates container cold-booted behind
    if (body.modelMeta && typeof body.modelMeta === 'object') {
      const mm = body.modelMeta as {
        version?: number;
        lastAutoTrainIstDate?: string | null;
        lastMlTrainIso?: string | null;
        lastMlTrainOutcome?: string | null;
        latestGeminiReflection?: string | null;
      };
      const cloudVer = typeof mm.version === 'number' && Number.isInteger(mm.version) ? mm.version : 0;
      if (cloudVer > activeBrainModel.version && cloudVer <= 1000 && liveMicroSamplesRef.length >= 30) {
        const rebuilt = trainTwoSpecialistBrainV2({
          corpus: getRealCorpusV2(),
          liveMicrostructureSamples: liveMicroSamplesRef,
          version: cloudVer,
        });
        if (validateBrainModelStructure(rebuilt).valid) {
          rebuilt.guardrail = {
            ...rebuilt.guardrail,
            lastRunIstDate: mm.lastAutoTrainIstDate ?? todayIst,
            promoted: true,
            rolledBack: false,
            championVersion: cloudVer,
            challengerVersion: cloudVer,
          };
          commitAndPersistActiveModel(rebuilt, {
            lastAutoTrainIstDate: mm.lastAutoTrainIstDate ?? eodMetaState.lastAutoTrainIstDate,
            lastMlTrainIso: mm.lastMlTrainIso ?? eodMetaState.lastMlTrainIso,
            lastMlTrainOutcome:
              mm.lastMlTrainOutcome ??
              `Restored AstraQ Champion v${cloudVer} from Google SSO Cloud Vault`,
            latestGeminiReflection: mm.latestGeminiReflection ?? eodMetaState.latestGeminiReflection,
          });
          upgradedModelVersion = rebuilt.version;
        }
      }
    }

    astraqStateStore.markCloudVaultSynced(
      mergedAudits > 0 || mergedSamples > 0 || mergedArchiveBars > 0 || upgradedModelVersion > 10
        ? 'RESTORED'
        : 'PERSISTED'
    );
    livePulseWsRef?.broadcastNow('PULSE_UPDATE');

    res.json({
      ok: true,
      hydrated: {
        mergedAudits,
        mergedSamples,
        mergedEvents,
        mergedArchiveBars,
        mergedReadiness,
        activeModelVersion: upgradedModelVersion,
      },
      persistence: astraqStateStore.getTelemetry(activeBrainModel.version),
    });
  });

  app.post('/api/state/cloud-sync-ack', async (req, res) => {
    const auth = await verifyFirebaseSsoBearer(req.headers.authorization);
    if (!auth.ok) {
      res.status(401).json({ ok: false, error: auth.error });
      return;
    }
    if (auth.isOwner) {
      astraqStateStore.markCloudVaultSynced('PERSISTED');
    }
    res.json({
      ok: true,
      role: auth.isOwner ? 'OWNER' : 'VIEWER',
      persistence: astraqStateStore.getTelemetry(activeBrainModel.version),
    });
  });

  // --- Mount Proven PulseOptimus V2 Multi-Asset Cockpit Routes ---
  app.use('/api/v2', createV2Router(orchestrator));

  // Memoized analytics cache keyed by audit signature so polling stays O(1)
  let cachedAnalyticsSig = '';
  let cachedForensicSl = computeForensicSlCalibration([]);
  let cachedRegimeStats = buildRegimePerformanceDocs([]);

  const getCachedAnalytics = (audits: ReturnType<typeof executionEngine.getAuditRecords>) => {
    const sig = `${audits.length}|${audits[0]?.auditId ?? ''}|${audits[0]?.status ?? ''}|${audits[0]?.exitPrice ?? ''}`;
    if (sig !== cachedAnalyticsSig) {
      cachedAnalyticsSig = sig;
      cachedForensicSl = computeForensicSlCalibration(audits);
      cachedRegimeStats = buildRegimePerformanceDocs(audits);
    }
    return { forensicSl: cachedForensicSl, regimeStats: cachedRegimeStats };
  };

  const buildLivePulsePayload = () => {
    const execution = executionEngine.getExecutionAuditSummary();
    const { regimeStats } = getCachedAnalytics(execution.audits);
    return {
      autonomous: autonomousDaemon.getStatus(),
      settings: executionEngine.getRiskSettings(),
      upstoxLifecycle: tokenLifecycle.getStatus(),
      secretsConfigured: getSecretsPresence(),
      wsFeed: wsFeed.getStatus(),
      tickBook: wsFeed.getAllTicks(),
      execution,
      regimeStats,
      recorder: marketRecorder.getRecorderSummary(),
      mlLive: {
        modelId: activeBrainModel.modelId,
        version: activeBrainModel.version,
        walkForwardRunId: latestWalkForwardReport.runId,
        specialistB: activeBrainModel.specialistB,
        guardrail: activeBrainModel.guardrail,
        persistence: astraqStateStore.getTelemetry(activeBrainModel.version),
      },
      replaySummary: {
        daysReplayed: latestReplayReport.daysReplayed,
        tradesTaken: latestReplayReport.tradesTaken,
        winRatePct: latestReplayReport.winRatePct,
        netProfitFactor: latestReplayReport.netProfitFactor,
        totalNetPnlInr: latestReplayReport.totalNetPnlInr,
        totalChargesInr: latestReplayReport.totalChargesInr,
      },
      readinessBadge: (() => {
        const rs = readinessTracker.getStatus();
        return {
          overallCompletionPct: rs.overallCompletionPct,
          remainingPct: rs.remainingPct,
          goalReached: rs.goalReached,
          pendingEodEmailIstDate: rs.pendingEodEmailIstDate,
        };
      })(),
    };
  };

  // --- Real-Time Server-Sent Events (SSE) Push Stream (50ms Upstox tick deltas over standard HTTP) ---
  app.get('/api/v3/stream', (req, res) => {
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders();
    livePulseWsRef?.addSseClient(res);
    req.on('close', () => {
      try {
        res.end();
      } catch {
        // Ignore close error
      }
    });
  });

  // --- Lightweight High-Frequency Live Pulse Endpoint (last-resort fallback if both WS & SSE disconnect) ---
  app.get('/api/v3/live-pulse', (_req, res) => {
    try {
      res.json(buildLivePulsePayload());
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to build live pulse' });
    }
  });

  // --- PulseOptimus_Gemini_v3 Unified Overview (full initial hydration) ---
  app.get('/api/v3/overview', async (_req, res) => {
    try {
      await ensurePostgresHydratedAndSyncedOnce();
      const execution = executionEngine.getExecutionAuditSummary();
      const wsStatus = wsFeed.getStatus();
      const recorder = marketRecorder.getRecorderSummary();
      const { forensicSl, regimeStats } = getCachedAnalytics(execution.audits);

      res.json({
        app: 'PulseOptimus_Gemini_v3',
        autonomous: autonomousDaemon.getStatus(),
        settings: executionEngine.getRiskSettings(),
        upstoxLifecycle: tokenLifecycle.getStatus(),
        secretsConfigured: getSecretsPresence(),
        wsFeed: wsStatus,
        tickBook: wsFeed.getAllTicks(),
        execution,
        forensicSl,
        regimeStats,
        playbookTable: REGIME_PLAYBOOK_TABLE,
        recorder,
        mlSummary: {
          modelId: activeBrainModel.modelId,
          version: activeBrainModel.version,
          specialistA: {
            numTrees: activeBrainModel.specialistA.numTrees,
            maxDepth: activeBrainModel.specialistA.maxDepth,
            learningRate: activeBrainModel.specialistA.learningRate,
            l2Lambda: activeBrainModel.specialistA.l2Lambda,
            minChildWeight: activeBrainModel.specialistA.minChildWeight,
            trainedSamples: activeBrainModel.specialistA.trainedSamples,
            effectiveRecencyWeightSum: activeBrainModel.specialistA.effectiveRecencyWeightSum,
            serializedBytes: activeBrainModel.specialistA.serializedBytes,
            topFeatures: activeBrainModel.specialistA.featureImportance.slice(0, 12),
          },
          specialistB: activeBrainModel.specialistB,
          platt: activeBrainModel.platt,
          guardrail: activeBrainModel.guardrail,
          persistence: astraqStateStore.getTelemetry(activeBrainModel.version),
          walkForward: latestWalkForwardReport,
        },
        replaySummary: {
          daysReplayed: latestReplayReport.daysReplayed,
          tradesTaken: latestReplayReport.tradesTaken,
          winRatePct: latestReplayReport.winRatePct,
          netProfitFactor: latestReplayReport.netProfitFactor,
          totalNetPnlInr: latestReplayReport.totalNetPnlInr,
          totalChargesInr: latestReplayReport.totalChargesInr,
        },
      });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to build v3 overview' });
    }
  });

  // --- Upgrade 1: Execution Router, Smart Limit-Chase, Broker SL & Kill-Switches ---
  app.get('/api/execution/status', (_req, res) => {
    res.json({
      ...executionEngine.getExecutionAuditSummary(),
      upstoxTokenConfigured: hasConfiguredUpstoxToken(),
      autonomous: autonomousDaemon.getStatus(),
      wsFeed: wsFeed.getStatus(),
      tickBook: wsFeed.getAllTicks(),
      forensicSl: computeForensicSlCalibration(executionEngine.getAuditRecords()),
      regimeStats: buildRegimePerformanceDocs(executionEngine.getAuditRecords()),
    });
  });

  app.post('/api/execution/mode', (_req, res) => {
    res.status(403).json({
      ok: false,
      readOnlyLocked: true,
      mode: executionEngine.getExecutionMode(),
      liveBrokerDispatchEnabled: executionEngine.isLiveBrokerDispatchEnabled(),
      message: SETTINGS_READ_ONLY_MESSAGE,
      upstoxTokenConfigured: tokenLifecycle.hasActiveToken() || hasConfiguredUpstoxToken(),
    });
  });

  app.post('/api/execution/order', async (req, res) => {
    try {
      const body = req.body ?? {};
      const direction = body.direction === 'BUY_PUT' ? 'BUY_PUT' : 'BUY_CALL';
      const optionType = direction === 'BUY_CALL' ? 'CE' : 'PE';
      const spotTick = wsFeed.getTick('NSE_INDEX|Nifty 50');
      const vixTick = wsFeed.getTick('NSE_INDEX|India VIX');
      const spot = Number(body.spotPrice ?? spotTick?.ltp ?? 25184);
      const vix = Number(body.indiaVix ?? vixTick?.ltp ?? 14.5);
      const strike = Number(body.strike ?? Math.round(spot / 50) * 50);
      const signalPrice = Number(body.signalPrice ?? 148.5);
      const spreadPct = Number(body.spreadPct ?? 0.34);
      const halfSpread = Number(((signalPrice * spreadPct) / 200).toFixed(2));
      const bid = Number(body.bid ?? Math.max(0.05, signalPrice - halfSpread));
      const ask = Number(body.ask ?? signalPrice + halfSpread);
      const regime = (body.marketRegime ?? 'TRENDING_EXPANSION') as MarketRegimeTag;
      const gatesPassed = Math.min(5, Math.max(0, Number(body.gatesPassed ?? 5)));
      const calibratedProbPct = Math.min(99, Math.max(1, Number(body.calibratedProbPct ?? 76.5)));

      const playbook = evaluateRegimePlaybook({
        regime,
        gatesPassed,
        calibratedProbPct,
        indiaVix: vix,
        futuresRvol: Number(body.futuresRvol ?? 1.48),
        adx14: Number(body.adx14 ?? 27.5),
        waveLegNumber: Number(body.waveLegNumber ?? 1),
      });

      if (!playbook.approved && !body.forcePlaybookBypassForTest) {
        res.status(200).json({
          accepted: false,
          duplicateBlocked: false,
          playbookRejected: true,
          playbook,
          killSwitch: executionEngine.getKillSwitchState(),
        });
        return;
      }

      const result = await executionEngine.executeSignalOrder({
        signalId: String(body.signalId ?? `SIG-${Date.now()}`),
        dateIst: String(body.dateIst ?? getIstDateString()),
        symbol: String(body.symbol ?? 'NIFTY').slice(0, 20),
        instrumentKey: String(body.instrumentKey ?? `NSE_FO|NIFTY_${strike}${optionType}`),
        direction,
        strategyMode: playbook.approved ? playbook.strategyMode : 'NAKED_BUYING',
        marketRegime: regime,
        gatesPassed,
        calibratedProbPct,
        strike,
        optionType,
        signalPrice,
        bid,
        ask,
        stopLossPts: Math.max(5, Number(body.stopLossPts ?? round2(signalPrice * 0.2))),
        targetPts: Math.max(10, Number(body.targetPts ?? round2(signalPrice * 0.38))),
        regimeMultiplier: Math.max(0.5, playbook.effectiveSizeMultiplier || 1),
        indiaVix: vix,
        spreadOffsetPts: playbook.spreadShortLegOffsetPts,
      });

      res.json({ ...result, playbook });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Execution error' });
    }
  });

  app.post('/api/execution/settle', (req, res) => {
    const auditId = String(req.body?.auditId ?? '');
    const exitPrice = Number(req.body?.exitPrice ?? 0);
    const exitStatus = (req.body?.exitStatus ?? 'TARGET_HIT') as
      | 'TARGET_HIT'
      | 'SL_HIT'
      | 'TRAIL_PROFIT'
      | 'EOD_FLAT';
    if (!auditId || !Number.isFinite(exitPrice) || exitPrice <= 0) {
      res.status(400).json({ error: 'Valid auditId and positive exitPrice required.' });
      return;
    }
    const updated = executionEngine.settleAuditPosition({
      auditId,
      exitPrice,
      exitStatus,
      forensicTag: req.body?.forensicTag,
    });
    if (!updated) {
      res.status(404).json({ error: 'Open audit position not found.' });
      return;
    }
    res.json({ audit: updated, killSwitch: executionEngine.getKillSwitchState() });
  });

  app.post('/api/execution/kill-switch/reset', (_req, res) => {
    res.status(403).json({
      ok: false,
      readOnlyLocked: true,
      message: SETTINGS_READ_ONLY_MESSAGE,
      killSwitch: executionEngine.getKillSwitchState(),
    });
  });

  app.post('/api/execution/kill-switch/trip', (_req, res) => {
    res.status(403).json({
      ok: false,
      readOnlyLocked: true,
      message: SETTINGS_READ_ONLY_MESSAGE,
      killSwitch: executionEngine.getKillSwitchState(),
    });
  });

  app.post('/api/execution/ws/reconnect', async (req, res) => {
    const token = typeof req.body?.accessToken === 'string' ? req.body.accessToken.trim() : '';
    if (!token) {
      res.status(400).json({
        error: 'Valid Upstox accessToken required (simulated mode disabled).',
        wsFeed: wsFeed.getStatus(),
      });
      return;
    }
    const status = await wsFeed.connectLiveUpstoxV3(token);
    res.json({ wsFeed: status, killSwitch: executionEngine.getKillSwitchState() });
  });

  // --- Upgrade 2 & 5: Two-Specialist GBDT ML Engine & Rolling Walk-Forward Benchmark ---
  app.get('/api/ml/model', (_req, res) => {
    res.json({
      model: activeBrainModel,
      walkForward: latestWalkForwardReport,
      persistence: astraqStateStore.getTelemetry(activeBrainModel.version),
    });
  });

  app.post('/api/ml/predict', async (req, res) => {
    try {
      const b = req.body ?? {};
      const liveNiftyLtp = wsFeed.getTick('NSE_INDEX|Nifty 50')?.ltp ?? 0;
      const spot = Number(b.spotPrice ?? liveNiftyLtp);
      if (!Number.isFinite(spot) || spot <= 0) {
        res.status(400).json({ error: 'Live NIFTY 50 spot price unavailable — refusing synthetic fallback.' });
        return;
      }
      const direction = b.direction === 'BUY_PUT' ? 'BUY_PUT' : 'BUY_CALL';
      const x35 = extractFeatureVector35({
        direction,
        spotPrice: spot,
        bars5m: [],
        adx14: Number(b.adx14 ?? 27.5),
        adxSlope: Number(b.adxSlope ?? 1.8),
        diPlus: Number(b.diPlus ?? 29),
        diMinus: Number(b.diMinus ?? 14),
        rsi14: Number(b.rsi14 ?? 62),
        macdHist: Number(b.macdHist ?? 11.5),
        atr14: Number(b.atr14 ?? 24),
        bbPercentB: Number(b.bbPercentB ?? 0.68),
        ema9: Number(b.ema9 ?? spot - 14),
        vwap: Number(b.vwap ?? spot - 22),
        breadthPct: Number(b.breadthPct ?? 48),
        nearPcr: Number(b.nearPcr ?? 1.18),
        oiVelocityScore: Number(b.oiVelocityScore ?? 0.52),
        oiWallRoomAtr: Number(b.oiWallRoomAtr ?? 2.6),
        gammaAccelFlag: Number(b.gammaAccelFlag ?? 1),
        futuresRvol: Number(b.futuresRvol ?? 1.45),
        futuresVwapDistPts: Number(b.futuresVwapDistPts ?? 18),
        orderbookRatio: Number(b.orderbookRatio ?? 1.32),
        bidAskSpreadPct: Number(b.bidAskSpreadPct ?? 0.32),
        waveLegNumber: Number(b.waveLegNumber ?? 1),
        minsSinceLastSl: Number(b.minsSinceLastSl ?? 140),
        minutesOfDayIst: Number(b.minutesOfDayIst ?? 605),
        indiaVix: Number(b.indiaVix ?? 14.5),
        gatesPassed: Number(b.gatesPassed ?? 5),
        dte: Number(b.dte ?? 2),
        vix5dChangePct: Number(b.vix5dChangePct ?? 3.5),
      });

      const pred = predictTwoSpecialistBrainV2(activeBrainModel, x35, true);
      let geminiDecisionError: string | null = null;
      if (b.includeGeminiDecision === true) {
        const gem = await runServerGeminiDecisionCheck(
          {
            symbol: typeof b.symbol === 'string' ? b.symbol : 'NIFTY',
            direction,
            spotPrice: spot,
            calibratedProbPct: pred.calibratedProbPct,
            specialistAProb: pred.specialistAProb,
            specialistBProb: pred.specialistBProb,
            waveLegNumber: Number(b.waveLegNumber ?? 1),
            minsSinceLastSl: Number(b.minsSinceLastSl ?? 140),
            minutesOfDayIst: Number(b.minutesOfDayIst ?? 605),
            indiaVix: Number(b.indiaVix ?? 14.5),
            vixChangePct: Number(b.vix5dChangePct ?? 0),
            bidAskSpreadPct: Number(b.bidAskSpreadPct ?? 0.32),
            gatesPassed: Number(b.gatesPassed ?? 5),
            dte: Number(b.dte ?? 2),
            topContributors: pred.topContributors,
          },
          {
            symbol: typeof b.symbol === 'string' ? b.symbol : undefined,
            bypassCooldown: true,
          }
        );
        if (gem.ok) {
          pred.geminiDecisionProbPct = gem.approveProbPct;
          pred.geminiApproveConfidence = gem.approveConfidence;
          pred.geminiRiskTag = gem.riskTag;
          pred.geminiQualityScore = gem.qualityScore;
          pred.geminiQualityLabel = gem.qualityLabel;
          pred.geminiQualityConfidence = gem.qualityConfidence;
          pred.geminiShadowStatus = 'OK';
        } else {
          pred.geminiShadowStatus = gem.skippedReason ?? 'ERROR';
          geminiDecisionError = gem.error ?? null;
        }
      }
      res.json({
        prediction: pred,
        featureVector35: x35,
        ...(geminiDecisionError ? { geminiDecisionError } : {}),
        geminiDecisionShadow: getGeminiDecisionShadowStatus(),
      });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'ML prediction failed' });
    }
  });

  app.get('/api/ml/decision-shadow/status', (_req, res) => {
    res.json({
      ok: true,
      ...getGeminiDecisionShadowStatus(),
    });
  });

  app.post('/api/ml/benchmark/walk-forward', (req, res) => {
    try {
      const threshold = Math.min(85, Math.max(45, Number(req.body?.approvalThresholdPct ?? 58)));
      latestWalkForwardReport = runRollingWalkForwardBenchmark({
        corpus: getRealCorpusV2(),
        approvalThresholdPct: threshold,
        capitalInr: executionEngine.getKillSwitchState().capitalInr,
      });
      res.json({ walkForward: latestWalkForwardReport });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Walk-forward benchmark failed' });
    }
  });

  app.post('/api/ml/train-eod', async (req, res) => {
    try {
      await ensurePostgresHydratedAndSyncedOnce();
      const todayIst = getIstDateString();
      const forceRetrain = Boolean(req.body?.forceRetrain);
      const forcePersistTrained = Boolean(req.body?.forcePersistTrained);
      const requestedVersion =
        typeof req.body?.targetVersion === 'number' &&
        Number.isInteger(req.body.targetVersion) &&
        req.body.targetVersion >= activeBrainModel.version
          ? req.body.targetVersion
          : null;

      // Refresh real PostgreSQL stream training corpus (zero synthetic data)
      const pgBundle = await loadRealStreamTrainingCorpusPg();
      if (pgBundle.corpus.length > 0) {
        realPgCorpusRef = pgBundle.corpus;
      }
      if (pgBundle.microSamples.length > 0) {
        autonomousDaemon.mergeCloudLiveSamples(pgBundle.microSamples);
      }

      const realCorpus = getRealCorpusV2();
      if (realCorpus.length < 30) {
        res.json({
          smartSkipped: true,
          reason: `Base model v${activeBrainModel.version} frozen (${realCorpus.length}/30 real PostgreSQL samples collected) — zero synthetic retraining.`,
          model: activeBrainModel,
          walkForward: latestWalkForwardReport,
          realCorpusStats: pgBundle.stats,
        });
        return;
      }
      if (!forceRetrain && activeBrainModel.guardrail.lastRunIstDate === todayIst) {
        res.json({
          smartSkipped: true,
          reason: `15:31 IST Smart Skip: Champion v${activeBrainModel.version} already validated for ${todayIst}.`,
          model: activeBrainModel,
          walkForward: latestWalkForwardReport,
          realCorpusStats: pgBundle.stats,
        });
        return;
      }

      const trainVersion =
        requestedVersion ?? astraqStateStore.getNextMonotonicVersion(activeBrainModel.version);
      const challenger = trainTwoSpecialistBrainV2({
        corpus: realCorpus,
        liveMicrostructureSamples: liveMicroSamplesRef,
        version: trainVersion,
      });

      const wf = runRollingWalkForwardBenchmark({
        corpus: realCorpus,
        approvalThresholdPct: 58,
        capitalInr: executionEngine.getKillSwitchState().capitalInr,
      });
      latestWalkForwardReport = wf;

      const promoted = wf.promotionGate.passed || forcePersistTrained;
      const nowIso = new Date().toISOString();
      const outcomeLabel = wf.promotionGate.passed
        ? `AstraQ Promoted Real-Stream v${challenger.version} on ${realCorpus.length} PG samples (Net PF ${wf.aggregateGbdt.netProfitFactor.toFixed(
            2
          )}, AUC ${wf.aggregateGbdt.rocAuc.toFixed(3)}, Brier ${wf.aggregateGbdt.brierScore.toFixed(4)})`
        : forcePersistTrained
          ? `AstraQ Trained & Persisted Real-Stream v${challenger.version} on ${realCorpus.length} PG samples (OOS AUC ${wf.aggregateGbdt.rocAuc.toFixed(
              3
            )}, Brier ${wf.aggregateGbdt.brierScore.toFixed(4)}, Net PF ${wf.aggregateGbdt.netProfitFactor.toFixed(2)})`
          : `AstraQ Rollback kept Champion v${activeBrainModel.version}`;

      if (promoted) {
        challenger.guardrail = {
          lastRunIstDate: todayIst,
          smartSkipped: false,
          skipReason: null,
          promoted: wf.promotionGate.passed,
          rolledBack: false,
          rollbackReason: wf.promotionGate.passed ? null : wf.promotionGate.reasons.join(' | '),
          championVersion: challenger.version,
          challengerVersion: challenger.version,
          oosProfitFactor: wf.aggregateGbdt.netProfitFactor,
          oosRocAuc: wf.aggregateGbdt.rocAuc,
          oosBrierScore: wf.aggregateGbdt.brierScore,
          oosApprovals: wf.aggregateGbdt.approvals,
        };
        const selfTest = commitAndPersistActiveModel(
          challenger,
          {
            lastAutoTrainIstDate: todayIst,
            lastMlTrainIso: nowIso,
            lastMlTrainOutcome: outcomeLabel,
          },
          {
            trainingDataSource: 'REAL_STREAM_TRAINED',
            realSampleCount: realCorpus.length,
          }
        );
        // Await explicit PostgreSQL persistence before returning response
        await Promise.all([
          saveLiveSamplesPg(liveMicroSamplesRef),
          saveModelSnapshotPg(
            {
              schemaVersion: 1,
              champion: activeBrainModel,
              previousChampion: previousChampionModel,
              ...eodMetaState,
              predictionFingerprint: selfTest.predictionFingerprint,
              updatedAtIso: nowIso,
            },
            'REAL_STREAM_TRAINED',
            realCorpus.length
          ),
        ]);
      } else {
        activeBrainModel.guardrail = {
          ...activeBrainModel.guardrail,
          lastRunIstDate: todayIst,
          smartSkipped: false,
          promoted: false,
          rolledBack: true,
          rollbackReason: wf.promotionGate.reasons.join(' | '),
          challengerVersion: challenger.version,
        };
        commitAndPersistActiveModel(activeBrainModel, {
          lastAutoTrainIstDate: todayIst,
          lastMlTrainIso: nowIso,
          lastMlTrainOutcome: outcomeLabel,
        });
      }

      const geminiReflection = await runServerGeminiEodReflection({
        dateIst: todayIst,
        promoted,
        oosNetPf: wf.aggregateGbdt.netProfitFactor,
        oosRocAuc: wf.aggregateGbdt.rocAuc,
        oosBrier: wf.aggregateGbdt.brierScore,
        netPnlInr: wf.aggregateGbdt.totalNetPnlInr,
        p95DrawdownInr: wf.monteCarlo.p95MaxDrawdownInr,
      });
      if (geminiReflection.ok && geminiReflection.reflection) {
        commitAndPersistActiveModel(
          activeBrainModel,
          {
            latestGeminiReflection: geminiReflection.reflection,
          },
          {
            trainingDataSource: 'REAL_STREAM_TRAINED',
            realSampleCount: realCorpus.length,
          }
        );
      }

      res.json({
        smartSkipped: false,
        promoted,
        walkForwardGatePassed: wf.promotionGate.passed,
        rolledBack: !promoted,
        realCorpusStats: pgBundle.stats,
        model: activeBrainModel,
        walkForward: wf,
        persistence: astraqStateStore.getTelemetry(activeBrainModel.version),
        geminiReflection: geminiReflection.ok ? geminiReflection.reflection : null,
      });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Auto-EOD training failed' });
    }
  });

  // --- Feature-Importance Correlation Matrix & Hyperparameter Tuning Debugger ---
  app.get('/api/ml/correlation-matrix', (req, res) => {
    try {
      const rawGroup = String(req.query?.group ?? 'top12');
      const group: CorrelationFeatureGroup =
        rawGroup === 'structural10' || rawGroup === 'top16' ? rawGroup : 'top12';
      const report = computeFeatureCorrelationMatrix({
        corpus: getRealCorpusV2(),
        specialistA: activeBrainModel.specialistA,
        group,
      });
      res.json(report);
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Correlation computation failed' });
    }
  });

  app.post('/api/ml/tune/evaluate', (req, res) => {
    try {
      const config = sanitizeTunedGbdtConfig(req.body ?? {});
      const result = runHyperparameterDebugExperiment({
        corpus: getRealCorpusV2(),
        config,
        championRef: {
          oosRocAuc: latestWalkForwardReport.aggregateGbdt.rocAuc,
          oosNetProfitFactor: latestWalkForwardReport.aggregateGbdt.netProfitFactor,
          calibratedBrier: latestWalkForwardReport.aggregateGbdt.brierScore,
          serializedBytes: activeBrainModel.specialistA.serializedBytes,
        },
      });
      res.json(result);
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Hyperparameter evaluation failed' });
    }
  });

  app.post('/api/ml/tune/sweep', (req, res) => {
    try {
      const rawKey = String(req.body?.paramKey ?? 'learningRate');
      const validKeys: SweepParamKey[] = [
        'numTrees',
        'maxDepth',
        'learningRate',
        'l2Lambda',
        'minChildWeight',
      ];
      const paramKey: SweepParamKey = validKeys.includes(rawKey as SweepParamKey)
        ? (rawKey as SweepParamKey)
        : 'learningRate';
      const baseConfig = sanitizeTunedGbdtConfig(req.body?.baseConfig ?? {});
      const sweep = runHyperparameterSensitivitySweep({
        corpus: getRealCorpusV2(),
        baseConfig,
        paramKey,
      });
      res.json(sweep);
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Hyperparameter sweep failed' });
    }
  });

  app.post('/api/ml/tune/promote', (req, res) => {
    try {
      const realCorpus = getRealCorpusV2();
      if (realCorpus.length < 120) {
        res.status(400).json({
          promoted: false,
          error: `Awaiting real PostgreSQL samples (${realCorpus.length}/120 collected) — zero synthetic model promotion.`,
        });
        return;
      }
      const config = sanitizeTunedGbdtConfig(req.body ?? {});
      const gbdtParams = {
        numTrees: config.numTrees,
        maxDepth: config.maxDepth,
        learningRate: config.learningRate,
        l2Lambda: config.l2Lambda,
        minChildWeight: config.minChildWeight,
        quantileBins: config.quantileBins,
      };
      const nextVersion = astraqStateStore.getNextMonotonicVersion(activeBrainModel.version);
      const challenger = trainTwoSpecialistBrainV2({
        corpus: realCorpus,
        liveMicrostructureSamples: liveMicroSamplesRef,
        version: nextVersion,
        gbdtParams,
      });

      const wf = runRollingWalkForwardBenchmark({
        corpus: realCorpus,
        approvalThresholdPct: config.approvalThresholdPct,
        capitalInr: executionEngine.getKillSwitchState().capitalInr,
        gbdtParams,
      });

      const withinCap = challenger.specialistA.serializedBytes <= 61_440;
      const promoted = wf.promotionGate.passed && withinCap;
      const todayIst = getIstDateString();

      if (promoted) {
        challenger.guardrail = {
          lastRunIstDate: todayIst,
          smartSkipped: false,
          skipReason: null,
          promoted: true,
          rolledBack: false,
          rollbackReason: null,
          championVersion: challenger.version,
          challengerVersion: challenger.version,
          oosProfitFactor: wf.aggregateGbdt.netProfitFactor,
          oosRocAuc: wf.aggregateGbdt.rocAuc,
          oosBrierScore: wf.aggregateGbdt.brierScore,
          oosApprovals: wf.aggregateGbdt.approvals,
        };
        latestWalkForwardReport = wf;
        commitAndPersistActiveModel(challenger, {
          lastAutoTrainIstDate: todayIst,
          lastMlTrainIso: new Date().toISOString(),
          lastMlTrainOutcome: `Promoted tuned Specialist A GBDT v${challenger.version} (${config.numTrees} trees, depth ${config.maxDepth})`,
        });
      }

      res.json({
        promoted,
        withinFirestoreCap: withinCap,
        serializedBytes: challenger.specialistA.serializedBytes,
        config,
        modelVersion: activeBrainModel.version,
        walkForward: wf,
        persistence: astraqStateStore.getTelemetry(activeBrainModel.version),
        reason: promoted
          ? `Promoted tuned Specialist A GBDT v${challenger.version} (${config.numTrees} depth-${config.maxDepth} trees, lr=${config.learningRate}, L2=${config.l2Lambda}) after clearing all 12-fold OOS gates.`
          : !withinCap
          ? `Rejected: Serialized GBDT (${(challenger.specialistA.serializedBytes / 1024).toFixed(1)} KB) exceeds 60 KB Firestore cap.`
          : `Rollback preserved Champion v${activeBrainModel.version}: ${wf.promotionGate.reasons.join(' | ')}`,
      });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Tuned promotion failed' });
    }
  });

  // --- Upgrade 3: 5-Minute Live Option-Chain Recorder & Real Option-Chain Replay ---
  app.get('/api/recorder/status', (_req, res) => {
    res.json({
      recorder: marketRecorder.getRecorderSummary(),
      latestReplay: latestReplayReport,
    });
  });

  app.get('/api/recorder/archive/:dateIst', (req, res) => {
    const archive = marketRecorder.getArchive(req.params.dateIst);
    if (!archive) {
      res.status(404).json({ error: `No recorded option-chain archive for ${req.params.dateIst}` });
      return;
    }
    res.json(archive);
  });

  app.post('/api/recorder/capture-now', async (_req, res) => {
    const niftyTick = wsFeed.getTick('NSE_INDEX|Nifty 50');
    if (!niftyTick || (niftyTick.liveSource !== 'LIVE_WS' && niftyTick.liveSource !== 'LIVE_REST') || niftyTick.ltp <= 0) {
      res.status(400).json({
        error: 'Live Upstox NIFTY 50 quote unavailable. Refusing to record synthetic snapshot.',
      });
      return;
    }
    const token = tokenLifecycleRef?.getActiveToken() ?? null;
    const liveChainRes = token
      ? await fetchUpstoxLiveOptionChain(token, 'WEEKLY').catch(() => null)
      : null;
    if (!liveChainRes || !liveChainRes.ok || liveChainRes.strikes.length === 0) {
      res.status(503).json({
        error: 'Live Upstox NIFTY option chain unavailable. Refusing to fabricate Black-Scholes strikes.',
      });
      return;
    }
    const todayIst = getIstDateString();
    const nowIst = new Date(Date.now() + 330 * 60 * 1000);
    const timeIst = `${String(nowIst.getUTCHours()).padStart(2, '0')}:${String(
      Math.floor(nowIst.getUTCMinutes() / 5) * 5
    ).padStart(2, '0')}`;
    const spot = niftyTick.ltp;
    const vix = wsFeed.getTick('NSE_INDEX|India VIX')?.ltp ?? 0;
    const fut = wsFeed.getTick('NSE_FO|NIFTY_FUT_ACTIVE')?.ltp ?? spot;

    const snap = buildCompactOptionChainSnapshot({
      dateIst: todayIst,
      timeIst,
      spotOpen: niftyTick.prevClose && niftyTick.prevClose > 0 ? niftyTick.prevClose : spot,
      spotHigh: spot,
      spotLow: spot,
      spotClose: spot,
      indiaVix: vix,
      dte: 0,
      futuresBasis: fut - spot,
      futuresVwap: fut,
      futuresRvol: 1.0,
      breadthPct: 0,
      liveStrikes: liveChainRes.strikes,
    });
    const meta = marketRecorder.recordBar(snap);
    res.json({ captured: snap, meta, recorder: marketRecorder.getRecorderSummary() });
  });

  app.post('/api/backtest/real-chain', (req, res) => {
    try {
      const lots = Math.min(10, Math.max(1, Number(req.body?.lots ?? 1)));
      const maxSpreadPct = Math.min(3, Math.max(0.3, Number(req.body?.maxSpreadPct ?? 1.5)));
      const stopLossPct = Math.min(40, Math.max(8, Number(req.body?.stopLossPct ?? 20)));
      const targetPct = Math.min(80, Math.max(15, Number(req.body?.targetPct ?? 36)));

      latestReplayReport = runRealOptionChainReplay({
        archives: marketRecorder.getAllArchivesChronological(),
        lots,
        maxSpreadPct,
        stopLossPct,
        targetPct,
      });
      res.json({ replay: latestReplayReport });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Replay backtest failed' });
    }
  });

  // --- Upgrade 4: Regime Playbook, Dynamic Volatility Sizing & Debit Spread Calculator ---
  app.post('/api/playbook/size', (req, res) => {
    const b = req.body ?? {};
    const regime = (b.regime ?? 'TRENDING_EXPANSION') as MarketRegimeTag;
    const gatesPassed = Math.min(5, Math.max(0, Number(b.gatesPassed ?? 5)));
    const calibratedProbPct = Math.min(99, Math.max(1, Number(b.calibratedProbPct ?? 74)));
    const indiaVix = Math.max(8, Number(b.indiaVix ?? 14.5));
    const futuresRvol = Math.max(0.2, Number(b.futuresRvol ?? 1.42));
    const adx14 = Math.max(5, Number(b.adx14 ?? 26));
    const waveLegNumber = Math.max(1, Number(b.waveLegNumber ?? 1));
    const capitalInr = Math.max(50_000, Number(b.capitalInr ?? 500_000));
    const riskPctPerTrade = Math.min(5, Math.max(0.25, Number(b.riskPctPerTrade ?? 1.0)));
    const rolling5dDrawdownPct = Number(b.rolling5dDrawdownPct ?? -1.2);
    const stopLossPts = Math.max(5, Number(b.stopLossPts ?? 28));
    const atmStrike = Number(b.atmStrike ?? 25200);
    const optionType: 'CE' | 'PE' = b.optionType === 'PE' ? 'PE' : 'CE';
    const longAskPrice = Math.max(10, Number(b.longAskPrice ?? 145));

    const decision = evaluateRegimePlaybook({
      regime,
      gatesPassed,
      calibratedProbPct,
      indiaVix,
      futuresRvol,
      adx14,
      waveLegNumber,
    });

    const sizing = computeDynamicPositionSize({
      capitalInr,
      riskPctPerTrade,
      regimeMultiplier: decision.effectiveSizeMultiplier,
      rolling5dDrawdownPct,
      stopLossPts,
      lotSize: NIFTY_LOT_SIZE,
    });

    const debitSpread =
      decision.strategyMode === 'DEBIT_SPREAD'
        ? buildVerticalDebitSpreadPlan({
            longStrike: atmStrike,
            optionType,
            longAskPrice,
            offsetPts: decision.spreadShortLegOffsetPts ?? 200,
          })
        : null;

    res.json({ decision, sizing, debitSpread });
  });

  // --- Reused NiftyPulse Option Chain Matrix & Indian F&O Tax Report ---
  app.get('/api/v3/option-chain', (_req, res) => {
    const spotTick = wsFeed.getTick('NSE_INDEX|Nifty 50');
    const isLive = Boolean(
      spotTick &&
        spotTick.ltp > 0 &&
        (spotTick.liveSource === 'LIVE_WS' || spotTick.liveSource === 'LIVE_REST')
    );
    if (!isLive || !spotTick) {
      res.json({
        liveAvailable: false,
        spotPrice: 0,
        indiaVix: 0,
        atmStrike: 0,
        pcr: 0,
        maxPain: 0,
        expiryLabel: 'Awaiting live Upstox NIFTY 50 quote',
        rows: [],
        updatedAt: new Date().toISOString(),
      });
      return;
    }
    const spot = spotTick.ltp;
    const vixTick = wsFeed.getTick('NSE_INDEX|India VIX');
    const vix = vixTick && vixTick.ltp > 0 ? vixTick.ltp : 14.0;
    const chain = buildOptionChain(spot, Math.max(8, vix), 'WEEKLY');
    res.json({
      liveAvailable: true,
      spotPrice: spot,
      indiaVix: vix,
      atmStrike: chain.atmStrike,
      pcr: chain.pcr,
      maxPain: chain.maxPain,
      expiryLabel: chain.expiryLabel,
      rows: chain.rows,
      updatedAt: new Date().toISOString(),
    });
  });

  app.get('/api/v3/tax-report', (_req, res) => {
    const resolved = executionEngine
      .getAuditRecords()
      .filter((a) => a.fillPrice > 0 && a.exitPrice !== null)
      .map((a) => ({
        id: a.auditId,
        symbol: `NIFTY ${a.strike} ${a.optionType}`,
        optionType: a.optionType,
        strike: a.strike,
        expiry: a.dateIst,
        lots: a.lots,
        lotSize: Math.max(1, Math.round(a.quantity / Math.max(1, a.lots))),
        entryPremium: a.fillPrice,
        exitPremium: a.exitPrice!,
        entrySpot: a.strike,
        stopLoss: Number((a.fillPrice * 0.8).toFixed(2)),
        target: Number((a.fillPrice * 1.38).toFixed(2)),
        openedAt: a.timestamp,
        closedAt: a.timestamp,
        status: 'CLOSED' as const,
        strategyNote: `${a.marketRegime} / ${a.strategyMode}`,
      }));
    const report = computeFnOTaxReport(resolved, 'FY 2026-27');
    res.json({ report, tradesCount: resolved.length });
  });

  // --- EOD Excel Export with Net-After-Charges, Slippage & Kill-Switch Columns ---
  app.get('/api/reports/eod-v3.xlsx', async (_req, res) => {
    try {
      const cockpit = await orchestrator.getCockpitState();
      const ks = executionEngine.getKillSwitchState();
      const workbook = await reporter.generateEodWorkbook({
        istDate: getIstDateString(),
        kpis: cockpit.kpis,
        liveTrades: [...cockpit.activeTrades, ...cockpit.resolvedTrades],
        blockedNearMisses: cockpit.blockedNearMisses,
        calibration: cockpit.latestCalibration,
        killSwitchSummary: ks.paused
          ? `PAUSED: ${ks.triggeredReasons.join('; ')}`
          : `NOMINAL (${executionEngine.getExecutionMode()} MODE)`,
      });
      res.setHeader('Content-Type', workbook.mimeType);
      res.setHeader('Content-Disposition', `attachment; filename="${workbook.fileName}"`);
      res.send(Buffer.from(workbook.buffer));
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'EOD Excel generation failed' });
    }
  });

  // --- Daily 15% Production-Readiness Tracker + Gemini Briefing + Google Tasks & Gmail ---
  app.get('/api/readiness/status', (_req, res) => {
    res.json({
      ok: true,
      readiness: readinessTracker.getStatus(),
    });
  });

  app.post('/api/readiness/config', (_req, res) => {
    res.status(403).json({
      ok: false,
      readOnlyLocked: true,
      message: SETTINGS_READ_ONLY_MESSAGE,
      readiness: readinessTracker.getStatus(),
    });
  });

  app.post('/api/readiness/milestone/:id', (req, res) => {
    const id = String(req.params.id ?? '') as ReadinessMilestoneId;
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const result = readinessTracker.updateMilestone(id, {
      manualVerified: typeof body.manualVerified === 'boolean' ? body.manualVerified : undefined,
      operatorNote: typeof body.operatorNote === 'string' ? body.operatorNote : undefined,
    });
    res.status(result.ok ? 200 : 400).json({
      ok: result.ok,
      message: result.message,
      readiness: result.status,
    });
  });

  app.post('/api/readiness/gemini-brief', async (_req, res) => {
    const result = await readinessTracker.generateGeminiDailyBriefing();
    if (!result.ok) {
      res.status(502).json({
        ok: false,
        error: result.error || 'Unable to generate Gemini readiness briefing.',
        readiness: result.status,
      });
      return;
    }
    res.json({
      ok: true,
      briefing: result.briefing,
      readiness: result.status,
    });
  });

  app.get('/api/workspace/tasks/list', async (req, res) => {
    const bearer = getValidatedBearerToken(req.headers.authorization);
    if (!bearer) {
      res.status(401).json({
        ok: false,
        unauthorized: true,
        error: 'Google Workspace access token missing. Please sign in with Google.',
      });
      return;
    }
    const status = readinessTracker.getStatus();
    const result = await listGoogleTasksForTracker(
      bearer,
      status.googleTaskListId,
      status.googleTaskListTitle
    );
    if (!result.ok) {
      res.status(result.statusCode).json(result);
      return;
    }
    res.json({
      ok: true,
      taskListId: result.taskListId,
      taskListTitle: result.taskListTitle,
      tasks: result.tasks,
    });
  });

  app.post('/api/workspace/tasks/sync', async (req, res) => {
    const bearer = getValidatedBearerToken(req.headers.authorization);
    if (!bearer) {
      res.status(401).json({
        ok: false,
        unauthorized: true,
        error: 'Google Workspace access token missing. Please sign in with Google.',
      });
      return;
    }
    const currentStatus = readinessTracker.getStatus();
    const result = await syncMilestonesToGoogleTasks(bearer, currentStatus);
    if (!result.ok) {
      res.status(result.statusCode).json(result);
      return;
    }
    const updatedStatus = readinessTracker.recordGoogleTasksSync({
      taskListId: result.taskListId,
      taskListTitle: result.taskListTitle,
      syncedTasks: result.syncedTasks,
    });
    res.json({
      ok: true,
      taskListId: result.taskListId,
      taskListTitle: result.taskListTitle,
      syncedCount: result.syncedTasks.length,
      tasks: result.liveTasks,
      readiness: updatedStatus,
    });
  });

  app.post('/api/workspace/gmail/send', async (req, res) => {
    const bearer = getValidatedBearerToken(req.headers.authorization);
    if (!bearer) {
      res.status(401).json({
        ok: false,
        unauthorized: true,
        error: 'Google Workspace access token missing. Please sign in with Google.',
      });
      return;
    }
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const currentStatus = readinessTracker.getStatus();
    const to =
      typeof body.to === 'string' && body.to.trim()
        ? body.to.trim()
        : currentStatus.recipientEmail;
    const subject =
      typeof body.subject === 'string' && body.subject.trim()
        ? body.subject.trim()
        : currentStatus.latestGeminiBriefing?.emailSubject ?? '';
    const bodyText =
      typeof body.bodyText === 'string' && body.bodyText.trim()
        ? body.bodyText.trim()
        : currentStatus.latestGeminiBriefing?.emailBodyText ?? '';

    const result = await sendGmailReadinessReport(bearer, { to, subject, bodyText });
    if (!result.ok) {
      res.status(result.statusCode).json(result);
      return;
    }
    const updatedStatus = readinessTracker.recordEmailSent({
      gmailMessageId: result.messageId,
      recipientEmail: to,
      subject,
    });
    res.json({
      ok: true,
      messageId: result.messageId,
      threadId: result.threadId,
      to,
      subject,
      readiness: updatedStatus,
    });
  });

  // 3. Create HTTP Server + Attach Both WebSocket Servers (/ws and /ws/v3) via Unified Upgrade Router
  const server = http.createServer(app);
  const wsServer = new CockpitWsServer(orchestrator);
  const livePulseWs = new LivePulseWsServer(buildLivePulsePayload);
  livePulseWsRef = livePulseWs;

  server.on('upgrade', (request, socket, head) => {
    const pathname = new URL(request.url || '/', `http://${request.headers.host || 'localhost'}`).pathname;
    if (pathname === '/ws/v3') {
      livePulseWs.handleUpgrade(request, socket, head);
    } else if (pathname === '/ws') {
      wsServer.handleUpgrade(request, socket, head);
    } else {
      socket.destroy();
    }
  });

  // 4. Mount Vite dev middlewares (or production dist bundle)
  if (!IS_PROD) {
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        hmr: false,
      },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      const indexFile = path.join(distDir, 'index.html');
      if (fs.existsSync(indexFile)) {
        res.sendFile(indexFile);
      } else {
        res.status(404).send('Build artifacts not found.');
      }
    });
  }

  server.listen(PORT, '0.0.0.0', () => {
    console.log(
      `[PulseOptimus_Gemini_v3] Listening on http://0.0.0.0:${PORT} | Mode=${executionEngine.getExecutionMode()} | SettingsLocked=READ_ONLY | WS=/ws/v3 | EngineReady=${Boolean(engine)}`
    );
    // Eagerly hydrate PostgreSQL + Upstox token/feed right after binding port 3000
    // (trading stays gated until PostgreSQL hydration completes).
    void ensurePostgresHydratedAndSyncedOnce();
    void startTokenLifecycleAndFeedOnBoot();
  });

  const shutdown = async () => {
    readinessTracker.stop();
    tokenLifecycle.stop();
    autonomousDaemon.stop();
    wsFeed.dispose();
    await livePulseWs.close();
    await wsServer.close();
    await orchestrator.close();
    server.close();
  };
  process.once('SIGINT', () => void shutdown());
  process.once('SIGTERM', () => void shutdown());
}

function round2(v: number): number {
  return Number(v.toFixed(2));
}

const recordFatalTrace = (tag: string, err: unknown): void => {
  const ts = new Date().toISOString();
  const detail = err instanceof Error ? `${err.name}: ${err.message}\n${err.stack ?? ''}` : String(err);
  console.error(`[${tag}] ${ts} ${detail}`);
  try {
    const dir = path.resolve(process.cwd(), '.data');
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(path.join(dir, 'last-crash.log'), `\n--- ${ts} [${tag}] ---\n${detail}\n`);
  } catch {
    // ignore disk log errors
  }
};

process.on('unhandledRejection', (reason) => {
  recordFatalTrace('UNHANDLED_REJECTION', reason);
});

process.on('uncaughtException', (err) => {
  recordFatalTrace('UNCAUGHT_EXCEPTION', err);
});

startServer().catch((err) => {
  recordFatalTrace('START_SERVER_FAILED', err);
  process.exit(1);
});
