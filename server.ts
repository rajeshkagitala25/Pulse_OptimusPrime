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
import { getIstDateString, getIstTimeHHMM, isTradingDay } from './src/core/sessionClock.ts';
import { UpstoxV3FeedAdapter } from './src/feeds/marketFeedAdapter.ts';
import { MultiAssetOrchestrator } from './src/runtime/multiAssetOrchestrator.ts';
import { createStateRepositoryFromEnv } from './src/runtime/stateRepository.ts';
import { TelegramReporter } from './src/runtime/telegramReporter.ts';
import { createV2Router } from './src/server/v2Routes.ts';
import { CockpitWsServer } from './src/server/wsServer.ts';

import { buildOptionChain, computeFnOTaxReport, NIFTY_LOT_SIZE } from './src/lib/quant.ts';
import { getOrBuildHistoricalCorpusV2, extractFeatureVector35 } from './src/lib/historicalMlCorpus.ts';
import {
  predictTwoSpecialistBrainV2,
  runServerGeminiDecisionCheck,
  runServerGeminiEodReflection,
  trainTwoSpecialistBrainV2,
} from './src/lib/hybridBrain.ts';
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

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PORT = Number(process.env.PORT || 3000);
const IS_PROD = process.env.NODE_ENV === 'production';

async function startServer(): Promise<void> {
  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json({ limit: '512kb' }));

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
  executionEngine.setStateChangeListener(() => {
    astraqStateStore.scheduleSaveDailyLedger(
      executionEngine.exportDailyLedgerSnapshot(getIstDateString())
    );
  });

  const corpusV2 = getOrBuildHistoricalCorpusV2();
  let liveMicroSamplesRef: LiveMicroSampleRecord[] = [...bootHydrated.liveSamples];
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
        corpus: corpusV2,
        expectedFingerprint: bootHydrated.modelState.predictionFingerprint,
      })
    : null;

  if (bootHydrated.modelState && bootSelfTest?.passed) {
    activeBrainModel = bootHydrated.modelState.champion;
  } else if (bootHydrated.modelState?.previousChampion) {
    const prevSelfTest = verifyRetainedBrainModel({
      model: bootHydrated.modelState.previousChampion,
      corpus: corpusV2,
    });
    if (prevSelfTest.passed) {
      activeBrainModel = bootHydrated.modelState.previousChampion;
      bootSelfTest = prevSelfTest;
      previousChampionModel = null;
    } else {
      activeBrainModel = trainTwoSpecialistBrainV2({
        corpus: corpusV2,
        liveMicrostructureSamples: liveMicroSamplesRef,
        version: 10,
      });
      bootSelfTest = verifyRetainedBrainModel({ model: activeBrainModel, corpus: corpusV2 });
    }
  } else {
    activeBrainModel = trainTwoSpecialistBrainV2({
      corpus: corpusV2,
      liveMicrostructureSamples: liveMicroSamplesRef,
      version: 10,
    });
    bootSelfTest = verifyRetainedBrainModel({ model: activeBrainModel, corpus: corpusV2 });
  }

  // Compute initial rolling walk-forward benchmark once at boot so ML Workbench loads instantly
  let latestWalkForwardReport: WalkForwardBenchmarkReport = runRollingWalkForwardBenchmark({
    corpus: corpusV2,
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
    bootSelfTest = verifyRetainedBrainModel({ model: activeBrainModel, corpus: corpusV2 });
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
    metaPatch?: Partial<typeof eodMetaState>
  ) => {
    if (nextModel.version > activeBrainModel.version) {
      previousChampionModel = activeBrainModel;
    }
    activeBrainModel = nextModel;
    if (metaPatch) {
      eodMetaState = { ...eodMetaState, ...metaPatch };
    }
    const selfTest = verifyRetainedBrainModel({
      model: activeBrainModel,
      corpus: corpusV2,
    });
    astraqStateStore.recordSelfTestReport(selfTest);
    astraqStateStore.saveModelState({
      champion: activeBrainModel,
      previousChampion: previousChampionModel,
      ...eodMetaState,
      predictionFingerprint: selfTest.predictionFingerprint,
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
    corpusV2,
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
    onEodMetadataChanged: (meta) => {
      eodMetaState = { ...meta };
      astraqStateStore.saveModelState({
        champion: activeBrainModel,
        previousChampion: previousChampionModel,
        ...eodMetaState,
        predictionFingerprint:
          astraqStateStore.getTelemetry(activeBrainModel.version).selfTest?.predictionFingerprint ??
          null,
      });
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
  });
  autonomousDaemon.start();

  // 4. Upstox V3 Auto-Token Lifecycle (08:30 IST Request + Notifier Webhook + Firestore Persistence + 401 Watchdog)
  const tokenLifecycle = new UpstoxTokenLifecycleManager({
    onApplyHotReloadToken: async (token) => {
      const wsStatus = await wsFeed.connectLiveUpstoxV3(token);
      autonomousDaemon.onLiveTokenReady();
      return {
        wsConnected:
          wsStatus.connected ||
          wsStatus.mode === 'LIVE_UPSTOX_V3' ||
          wsStatus.mode === 'LIVE_UPSTOX_REST',
      };
    },
    onTokenInvalidated: (reason) => {
      wsFeed.disconnectOnTokenExpired(reason);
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

  // Restore persisted Firestore token (if any) & start 08:30 IST scheduler
  await tokenLifecycle.start();

  // Immediately stream real live Upstox market data on boot — even while in Paper Trading mode!
  const bootUpstoxToken = tokenLifecycle.getActiveToken();
  if (bootUpstoxToken && wsFeed.getStatus().mode === 'SIMULATED_TICKBOOK') {
    const feedStatus = await wsFeed.connectLiveUpstoxV3(bootUpstoxToken);
    autonomousDaemon.recordSystemEvent(
      feedStatus.liveDataActive ? 'Live Upstox Market Stream Active' : 'Upstox Live Stream Initializing',
      feedStatus.transportNotice ||
        `Mode=${feedStatus.mode} · ${feedStatus.liveInstrumentsCount} live instruments hydrated`
    );
    if (feedStatus.liveDataActive) {
      autonomousDaemon.triggerScanNow();
    }
  }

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

  const getSecretsPresence = () => ({
    geminiApiKey: Boolean(process.env.GEMINI_API_KEY?.trim() && !process.env.GEMINI_API_KEY.startsWith('MY_')),
    upstoxApiKey: Boolean((process.env.UPSTOX_API_KEY || process.env.UPSTOX_CLIENT_ID || '').trim()),
    upstoxApiSecret: Boolean((process.env.UPSTOX_API_SECRET || process.env.UPSTOX_CLIENT_SECRET || '').trim()),
    upstoxAccessToken: Boolean(tokenLifecycle.hasActiveToken() || hasConfiguredUpstoxToken()),
    upstoxNotifierSecret: Boolean(process.env.UPSTOX_NOTIFIER_SECRET?.trim()),
    telegramBotToken: Boolean(process.env.TELEGRAM_BOT_TOKEN?.trim()),
    telegramChatId: Boolean(process.env.TELEGRAM_CHAT_ID?.trim()),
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

  app.post('/api/v2/broker/upstox/request-token', async (req, res) => {
    const force = Boolean(req.body?.force);
    const result = await tokenLifecycle.requestDailyTokenApproval('MANUAL', { force });
    res.status(result.ok ? 200 : 400).json({
      ...result,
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

  // --- Live Risk & Mode Settings API ---
  app.get('/api/settings', (_req, res) => {
    res.json({
      ok: true,
      settings: executionEngine.getRiskSettings(),
      upstoxLifecycle: tokenLifecycle.getStatus(),
      secretsConfigured: getSecretsPresence(),
    });
  });

  app.post('/api/settings', async (req, res) => {
    const b = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const rawMode =
      typeof b.executionMode === 'string' ? b.executionMode.trim().toUpperCase() : undefined;
    if (rawMode !== undefined && rawMode !== 'PAPER' && rawMode !== 'SEMI_AUTO' && rawMode !== 'LIVE') {
      res.status(400).json({
        ok: false,
        message: 'EXECUTION_MODE must be PAPER, SEMI_AUTO, or LIVE.',
        settings: executionEngine.getRiskSettings(),
      });
      return;
    }

    const prevMode = executionEngine.getExecutionMode();
    const prevBrokerDispatch = executionEngine.isLiveBrokerDispatchEnabled();
    const result = executionEngine.updateRiskSettings({
      executionMode: rawMode as ExecutionMode | undefined,
      paperMode: typeof b.paperMode === 'boolean' ? b.paperMode : undefined,
      confirmNonPaper: Boolean(b.confirmNonPaper),
      liveBrokerDispatchEnabled:
        typeof b.liveBrokerDispatchEnabled === 'boolean' ? b.liveBrokerDispatchEnabled : undefined,
      confirmBrokerDispatch: Boolean(b.confirmBrokerDispatch),
      defaultCapitalInr: b.defaultCapitalInr !== undefined ? Number(b.defaultCapitalInr) : undefined,
      riskPerTradePct: b.riskPerTradePct !== undefined ? Number(b.riskPerTradePct) : undefined,
      maxDailyLossPct: b.maxDailyLossPct !== undefined ? Number(b.maxDailyLossPct) : undefined,
      maxConsecutiveSl: b.maxConsecutiveSl !== undefined ? Number(b.maxConsecutiveSl) : undefined,
    });

    if (result.ok) {
      if (
        result.settings.executionMode !== prevMode ||
        result.settings.liveBrokerDispatchEnabled !== prevBrokerDispatch
      ) {
        autonomousDaemon.recordModeSwitch(
          result.settings.executionMode,
          result.settings.liveBrokerDispatchEnabled
        );
        const liveToken = tokenLifecycle.getActiveToken();
        if (
          result.settings.executionMode !== 'PAPER' &&
          liveToken &&
          wsFeed.getStatus().mode !== 'LIVE_UPSTOX_V3'
        ) {
          await wsFeed.connectLiveUpstoxV3(liveToken);
        }
      }
      autonomousDaemon.recordSystemEvent('Risk & Mode Settings Updated', result.message);
    }

    res.status(result.ok ? 200 : 400).json({
      ...result,
      upstoxLifecycle: tokenLifecycle.getStatus(),
      secretsConfigured: getSecretsPresence(),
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

  // --- Lightweight High-Frequency Live Pulse Endpoint (used by 2s UI polling) ---
  app.get('/api/v3/live-pulse', (_req, res) => {
    try {
      const execution = executionEngine.getExecutionAuditSummary();
      const { regimeStats } = getCachedAnalytics(execution.audits);
      res.json({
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
      });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to build live pulse' });
    }
  });

  // --- PulseOptimus_Gemini_v3 Unified Overview (full initial hydration) ---
  app.get('/api/v3/overview', async (_req, res) => {
    try {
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

  app.post('/api/execution/mode', async (req, res) => {
    const mode = String(req.body?.mode ?? '').toUpperCase() as ExecutionMode;
    const confirmNonPaper = Boolean(req.body?.confirmNonPaper);
    const enableBrokerDispatch =
      typeof req.body?.enableBrokerDispatch === 'boolean'
        ? req.body.enableBrokerDispatch
        : false;
    const confirmBrokerDispatch = Boolean(req.body?.confirmBrokerDispatch);
    if (mode !== 'PAPER' && mode !== 'SEMI_AUTO' && mode !== 'LIVE') {
      res.status(400).json({ error: 'Invalid execution mode. Must be PAPER, SEMI_AUTO, or LIVE.' });
      return;
    }
    const result = executionEngine.setExecutionMode(mode, confirmNonPaper, {
      enableBrokerDispatch,
      confirmBrokerDispatch,
    });
    if (result.ok) {
      autonomousDaemon.recordModeSwitch(mode, result.liveBrokerDispatchEnabled);
      const activeToken = tokenLifecycle.getActiveToken();
      if (mode !== 'PAPER' && activeToken && wsFeed.getStatus().mode !== 'LIVE_UPSTOX_V3') {
        await wsFeed.connectLiveUpstoxV3(activeToken);
      }
    }
    res.status(result.ok ? 200 : 400).json({
      ...result,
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
        simulatedChaseDriftPct:
          body.simulatedChaseDriftPct !== undefined ? Number(body.simulatedChaseDriftPct) : undefined,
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
    res.json({ killSwitch: executionEngine.resetKillSwitch() });
  });

  app.post('/api/execution/kill-switch/trip', (req, res) => {
    const reason = String(req.body?.reason ?? 'Operator manual emergency kill-switch engagement.').slice(0, 180);
    res.json({ killSwitch: executionEngine.triggerManualKillSwitch(reason) });
  });

  app.post('/api/execution/ws/simulate-stale', (_req, res) => {
    wsFeed.simulateStaleFeedForTest(6);
    res.json({ wsFeed: wsFeed.getStatus(), killSwitch: executionEngine.getKillSwitchState() });
  });

  app.post('/api/execution/ws/reconnect', async (req, res) => {
    const token = typeof req.body?.accessToken === 'string' ? req.body.accessToken.trim() : '';
    const status = token ? await wsFeed.connectLiveUpstoxV3(token) : wsFeed.switchToSimulated();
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
      const spot = Number(b.spotPrice ?? wsFeed.getTick('NSE_INDEX|Nifty 50')?.ltp ?? 25184);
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
      if (b.includeGeminiDecision === true) {
        const gem = await runServerGeminiDecisionCheck({
          direction,
          spotPrice: spot,
          calibratedProbPct: pred.calibratedProbPct,
          specialistAProb: pred.specialistAProb,
          specialistBProb: pred.specialistBProb,
          topContributors: pred.topContributors,
        });
        if (gem.ok) {
          pred.geminiDecisionProbPct = gem.approveProbPct;
          pred.geminiRiskTag = gem.riskTag;
        }
      }
      res.json({ prediction: pred, featureVector35: x35 });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'ML prediction failed' });
    }
  });

  app.post('/api/ml/benchmark/walk-forward', (req, res) => {
    try {
      const threshold = Math.min(85, Math.max(45, Number(req.body?.approvalThresholdPct ?? 58)));
      latestWalkForwardReport = runRollingWalkForwardBenchmark({
        corpus: corpusV2,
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
      const todayIst = getIstDateString();
      const forceRetrain = Boolean(req.body?.forceRetrain);
      if (!forceRetrain && activeBrainModel.guardrail.lastRunIstDate === todayIst) {
        res.json({
          smartSkipped: true,
          reason: `15:31 IST Smart Skip: Champion v${activeBrainModel.version} already validated for ${todayIst}.`,
          model: activeBrainModel,
          walkForward: latestWalkForwardReport,
        });
        return;
      }

      const nextVersion = astraqStateStore.getNextMonotonicVersion(activeBrainModel.version);
      const challenger = trainTwoSpecialistBrainV2({
        corpus: corpusV2,
        liveMicrostructureSamples: liveMicroSamplesRef,
        version: nextVersion,
      });

      const wf = runRollingWalkForwardBenchmark({
        corpus: corpusV2,
        approvalThresholdPct: 58,
        capitalInr: executionEngine.getKillSwitchState().capitalInr,
      });
      latestWalkForwardReport = wf;

      const promoted = wf.promotionGate.passed;
      const nowIso = new Date().toISOString();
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
        commitAndPersistActiveModel(challenger, {
          lastAutoTrainIstDate: todayIst,
          lastMlTrainIso: nowIso,
          lastMlTrainOutcome: `AstraQ Promoted Champion v${challenger.version} (Net PF ${wf.aggregateGbdt.netProfitFactor.toFixed(
            2
          )}, AUC ${wf.aggregateGbdt.rocAuc.toFixed(3)})`,
        });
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
          lastMlTrainOutcome: `AstraQ Rollback kept Champion v${activeBrainModel.version}`,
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
        commitAndPersistActiveModel(activeBrainModel, {
          latestGeminiReflection: geminiReflection.reflection,
        });
      }

      res.json({
        smartSkipped: false,
        promoted,
        rolledBack: !promoted,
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
        corpus: corpusV2,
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
        corpus: corpusV2,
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
        corpus: corpusV2,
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
        corpus: corpusV2,
        liveMicrostructureSamples: liveMicroSamplesRef,
        version: nextVersion,
        gbdtParams,
      });

      const wf = runRollingWalkForwardBenchmark({
        corpus: corpusV2,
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

  app.post('/api/recorder/capture-now', (_req, res) => {
    const niftyTick = wsFeed.getTick('NSE_INDEX|Nifty 50');
    if (!niftyTick || (niftyTick.liveSource !== 'LIVE_WS' && niftyTick.liveSource !== 'LIVE_REST') || niftyTick.ltp <= 0) {
      res.status(400).json({
        error: 'Live Upstox NIFTY 50 quote unavailable. Refusing to record synthetic snapshot.',
      });
      return;
    }
    const todayIst = getIstDateString();
    const nowIst = new Date(Date.now() + 330 * 60 * 1000);
    const timeIst = `${String(nowIst.getUTCHours()).padStart(2, '0')}:${String(
      Math.floor(nowIst.getUTCMinutes() / 5) * 5
    ).padStart(2, '0')}`;
    const spot = niftyTick.ltp;
    const vix = wsFeed.getTick('NSE_INDEX|India VIX')?.ltp ?? 14.0;
    const fut = wsFeed.getTick('NSE_FO|NIFTY_FUT_ACTIVE')?.ltp ?? spot;

    const snap = buildCompactOptionChainSnapshot({
      dateIst: todayIst,
      timeIst,
      spotOpen: niftyTick.prevClose && niftyTick.prevClose > 0 ? niftyTick.prevClose : spot,
      spotHigh: spot,
      spotLow: spot,
      spotClose: spot,
      indiaVix: vix,
      dte: 2.5,
      futuresBasis: fut - spot,
      futuresVwap: fut,
      futuresRvol: 1.0,
      breadthPct: 0,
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

  app.post('/api/readiness/config', (req, res) => {
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const result = readinessTracker.updateConfig({
      recipientEmail: typeof body.recipientEmail === 'string' ? body.recipientEmail : undefined,
      autoScheduleEnabled:
        typeof body.autoScheduleEnabled === 'boolean' ? body.autoScheduleEnabled : undefined,
    });
    res.status(result.ok ? 200 : 400).json({
      ok: result.ok,
      message: result.message,
      readiness: result.status,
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

  // 3. Create HTTP Server + Attach PulseOptimus Live Cockpit WebSocket Server
  const server = http.createServer(app);
  const wsServer = new CockpitWsServer(server, orchestrator);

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
      `[PulseOptimus_Gemini_v3] Listening on http://0.0.0.0:${PORT} | Mode=${executionEngine.getExecutionMode()} | EngineReady=${Boolean(engine)}`
    );
  });

  const shutdown = async () => {
    readinessTracker.stop();
    tokenLifecycle.stop();
    autonomousDaemon.stop();
    wsFeed.dispose();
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

void startServer();
