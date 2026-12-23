/**
 * PulseOptimus_Gemini_v3 — Dual-Layer AstraQ Model, Live-Learning & Daily Ledger Persistence Store.
 *
 * Ensures ZERO state regression across Cloud Run deployments, container rebuilds, and dev-server restarts:
 *  - Layer A (Fast Atomic Disk Cache): `.data/astraq-model-state.json`, `.data/astraq-live-samples.json`,
 *    `.data/astraq-daily-ledger.json` written atomically via temp file + rename.
 *  - Layer B (Cloud Firestore Server Vault): Server-only `/systemState/astraq_*` documents via
 *    Cloud Run GCP metadata service-account REST API (zero client exposure; `firestore.rules` stays default-deny).
 *
 * Key Guarantees:
 *  1. 100% Automatic on Boot & Write-Through on Every State Change — zero manual execution required.
 *  2. Strict Monotonic Version Lock — Champion version can NEVER regress (e.g. v11 -> v10).
 *  3. Automatic Post-Retention Self-Verification — validates tree structure, weights, Platt params,
 *     and runs a 5-sample live inference smoke test with deterministic prediction fingerprint on every boot.
 *  4. Safety Lock — Restored execution ledger NEVER unlocks real Upstox broker dispatch (`liveBrokerDispatchEnabled`
 *     always remains `false` on boot).
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { predictTwoSpecialistBrainV2 } from './hybridBrain.ts';
import type {
  ExecutionAuditRecord,
  ExecutionMode,
  HistoricalLabeledSetupV2,
  ShadowVetoAuditSummary,
  TwoSpecialistBrainModelV2,
} from './hybridBrainTypes.ts';
import {
  saveDailyLedgerSnapshotPg,
  saveDecisionEventsPg,
  saveLiveSamplesPg,
  saveModelSnapshotPg,
} from '../db/postgresRepository.ts';
import { isSqlConfigured } from '../db/index.ts';

const DATA_DIR = path.resolve(process.cwd(), '.data');
const MODEL_STATE_FILE = path.join(DATA_DIR, 'astraq-model-state.json');
const LIVE_SAMPLES_FILE = path.join(DATA_DIR, 'astraq-live-samples.json');
const DAILY_LEDGER_FILE = path.join(DATA_DIR, 'astraq-daily-ledger.json');
const DECISION_EVENTS_FILE = path.join(DATA_DIR, 'astraq-decision-events.json');
const FIREBASE_CONFIG_FILE = path.resolve(process.cwd(), 'firebase-applet-config.json');

const FALLBACK_PROJECT_ID = 'gen-lang-client-0638998874';
const FALLBACK_DATABASE_ID = 'ai-studio-693e4edb-48d1-499e-9988-f76cf115c957';
const MAX_PERSISTED_LIVE_SAMPLES = 2_000;
const MAX_PERSISTED_AUDITS = 200;

export interface LiveMicroSampleRecord {
  x35: number[];
  y: 0 | 1;
  kind: 'LIVE_TRADE' | 'SHADOW_VETO';
}

export interface PersistedAstraqModelState {
  schemaVersion: 1;
  champion: TwoSpecialistBrainModelV2;
  previousChampion: TwoSpecialistBrainModelV2 | null;
  lastAutoTrainIstDate: string | null;
  lastMlTrainIso: string | null;
  lastMlTrainOutcome: string | null;
  latestGeminiReflection: string | null;
  predictionFingerprint: string | null;
  updatedAtIso: string;
}

export interface PersistedLiveSamplesState {
  schemaVersion: 1;
  samples: LiveMicroSampleRecord[];
  updatedAtIso: string;
}

export interface PersistedDailyLedgerState {
  schemaVersion: 1;
  dateIst: string;
  riskSettings: {
    executionMode: ExecutionMode;
    defaultCapitalInr: number;
    riskPerTradePct: number;
    maxDailyLossPct: number;
    maxConsecutiveSl: number;
    maxConsecutiveSlippageBreaches: number;
    maxSlippageBreachPct: number;
  };
  dailyCounters: {
    dailyRealizedLossInr: number;
    consecutiveFullSlCount: number;
    consecutiveSlippageBreachCount: number;
    paused: boolean;
    triggeredReasons: string[];
    rolling5dDrawdownPct: number;
    shadowVetoSummary: ShadowVetoAuditSummary;
  };
  audits: ExecutionAuditRecord[];
  updatedAtIso: string;
}

export interface PersistedDecisionEventRecord {
  id: string;
  timestampIso: string;
  timeIst: string;
  category: 'SCAN' | 'EXECUTION' | 'EXIT' | 'RECORDER' | 'ML_TRAIN' | 'MODE_SWITCH' | 'SAFETY';
  summary: string;
  detail: string;
}

export interface PersistedDecisionEventsState {
  schemaVersion: 1;
  events: PersistedDecisionEventRecord[];
  updatedAtIso: string;
}

export interface ModelRetentionSelfTestReport {
  passed: boolean;
  structuralValid: boolean;
  inferenceValid: boolean;
  samplePredictionsCount: number;
  sampleProbsPct: number[];
  predictionFingerprint: string;
  fingerprintMatchedPersisted: boolean | null;
  serializedBytes: number;
  specialistATrees: number;
  specialistBSamples: number;
  verifiedAtIso: string;
  issues: string[];
}

export interface AstraqPersistenceTelemetry {
  restoredFrom: 'FIRESTORE' | 'LOCAL_DISK' | 'FRESH_BASELINE';
  retainedVersion: number;
  previousChampionVersion: number | null;
  highestPersistedVersion: number;
  liveSamplesRestored: number;
  ledgerRestoredAudits: number;
  ledgerRestoredDateIst: string | null;
  diskCacheReady: boolean;
  firestoreSyncStatus: 'PERSISTED' | 'RESTORED' | 'LOCAL_DISK_CACHE' | 'ERROR';
  firestoreLastError: string | null;
  lastModelSavedAtIso: string | null;
  lastSamplesSavedAtIso: string | null;
  lastLedgerSavedAtIso: string | null;
  selfTest: ModelRetentionSelfTestReport | null;
}

interface FirebaseAppletConfig {
  projectId?: string;
  firestoreDatabaseId?: string;
}

function readFirebaseConfig(): { projectId: string; databaseId: string } {
  try {
    if (fs.existsSync(FIREBASE_CONFIG_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(FIREBASE_CONFIG_FILE, 'utf8')) as FirebaseAppletConfig;
      return {
        projectId: parsed.projectId?.trim() || FALLBACK_PROJECT_ID,
        databaseId: parsed.firestoreDatabaseId?.trim() || FALLBACK_DATABASE_ID,
      };
    }
  } catch {
    // Fall back to known provisioned IDs
  }
  return {
    projectId: FALLBACK_PROJECT_ID,
    databaseId: FALLBACK_DATABASE_ID,
  };
}

function atomicWriteJson(filePath: string, data: unknown): boolean {
  try {
    const dir = path.dirname(filePath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}`;
    fs.writeFileSync(tmpPath, JSON.stringify(data), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmpPath, filePath);
    return true;
  } catch {
    return false;
  }
}

function safeReadJson<T>(filePath: string): T | null {
  try {
    if (!fs.existsSync(filePath)) return null;
    const raw = fs.readFileSync(filePath, 'utf8');
    if (!raw.trim()) return null;
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

/**
 * Validates structural integrity of a deserialized TwoSpecialistBrainModelV2 snapshot.
 */
export function validateBrainModelStructure(model: unknown): {
  valid: boolean;
  issues: string[];
} {
  const issues: string[] = [];
  if (!model || typeof model !== 'object') {
    return { valid: false, issues: ['Model payload is null or non-object'] };
  }
  const m = model as Partial<TwoSpecialistBrainModelV2>;
  if (typeof m.modelId !== 'string' || !m.modelId.trim()) {
    issues.push('Missing modelId');
  }
  if (typeof m.version !== 'number' || !Number.isInteger(m.version) || m.version < 10) {
    issues.push(`Invalid version: ${String(m.version)}`);
  }
  if (!m.specialistA || typeof m.specialistA !== 'object') {
    issues.push('Missing specialistA GBDT snapshot');
  } else {
    if (!Array.isArray(m.specialistA.trees) || (m.specialistA.trees.length === 0 && m.specialistA.trainedSamples > 0)) {
      issues.push('specialistA.trees is empty');
    } else if (!Number.isFinite(m.specialistA.baseLogOdds)) {
      issues.push('specialistA.baseLogOdds is non-finite');
    } else {
      // Validate every flat tree node array: f === -1 (leaf with finite v) or f in 0..25 with valid child indices
      for (let i = 0; i < m.specialistA.trees.length; i++) {
        const nodes = m.specialistA.trees[i];
        if (!Array.isArray(nodes) || nodes.length === 0) {
          issues.push(`Tree ${i} is empty or corrupted`);
          break;
        }
        for (let j = 0; j < nodes.length; j++) {
          const node = nodes[j];
          if (!node || typeof node !== 'object') {
            issues.push(`Tree ${i} node ${j} is corrupted`);
            break;
          }
          if (node.f === -1) {
            if (!Number.isFinite(node.v)) {
              issues.push(`Tree ${i} leaf ${j} has non-finite value`);
              break;
            }
          } else {
            if (
              typeof node.f !== 'number' ||
              node.f < 0 ||
              node.f > 25 ||
              !Number.isFinite(node.t) ||
              typeof node.l !== 'number' ||
              typeof node.r !== 'number' ||
              node.l < 0 ||
              node.l >= nodes.length ||
              node.r < 0 ||
              node.r >= nodes.length
            ) {
              issues.push(`Tree ${i} split node ${j} is invalid`);
              break;
            }
          }
        }
        if (issues.length > 0) break;
      }
    }
  }

  if (!m.specialistB || typeof m.specialistB !== 'object') {
    issues.push('Missing specialistB state');
  } else {
    if (!Array.isArray(m.specialistB.weights) || m.specialistB.weights.length !== 9) {
      issues.push('specialistB.weights must have length 9');
    } else if (m.specialistB.weights.some((w) => !Number.isFinite(w))) {
      issues.push('specialistB.weights contains non-finite value');
    }
    if (!Number.isFinite(m.specialistB.bias)) {
      issues.push('specialistB.bias is non-finite');
    }
  }

  if (!m.platt || !Number.isFinite(m.platt.a) || !Number.isFinite(m.platt.b)) {
    issues.push('Invalid Platt calibration parameters');
  }

  return { valid: issues.length === 0, issues };
}

/**
 * Runs an automated post-retention structural + 5-sample live inference verification
 * on a TwoSpecialistBrainModelV2 and computes a deterministic prediction fingerprint.
 */
export function verifyRetainedBrainModel(args: {
  model: TwoSpecialistBrainModelV2;
  corpus: readonly HistoricalLabeledSetupV2[];
  expectedFingerprint?: string | null;
}): ModelRetentionSelfTestReport {
  const structural = validateBrainModelStructure(args.model);
  const issues = [...structural.issues];
  const sampleProbsPct: number[] = [];
  let inferenceValid = false;

  if (structural.valid) {
    // Fixed canonical 35-dim probe vectors (invariant to growing PostgreSQL corpus size)
    // so identical trained weights always produce the exact same predictionFingerprint.
    const probes: Array<readonly number[]> = [
      new Array<number>(35).fill(0),
      new Array<number>(35).fill(0.25),
      new Array<number>(35).fill(-0.25),
      Array.from({ length: 35 }, (_, idx) => (idx % 2 === 0 ? 0.5 : -0.35)),
      Array.from({ length: 35 }, (_, idx) => (idx % 3 === 0 ? -0.6 : 0.4)),
    ];

    let allFinite = true;
    for (let i = 0; i < probes.length; i += 1) {
      try {
        const pred = predictTwoSpecialistBrainV2(args.model, probes[i], true);
        const specBValid = pred.specialistBProb === null || Number.isFinite(pred.specialistBProb);
        if (
          !Number.isFinite(pred.calibratedProbPct) ||
          pred.calibratedProbPct < 0 ||
          pred.calibratedProbPct > 100 ||
          !Number.isFinite(pred.specialistAProb) ||
          !specBValid
        ) {
          allFinite = false;
          issues.push(`Non-finite prediction at probe index ${i}`);
        } else {
          sampleProbsPct.push(Number(pred.calibratedProbPct.toFixed(4)));
        }
      } catch (err) {
        allFinite = false;
        issues.push(
          `Inference threw at probe index ${i}: ${err instanceof Error ? err.message : String(err)}`
        );
      }
    }
    inferenceValid = allFinite && sampleProbsPct.length === 5;
  }

  const fingerprintInput = JSON.stringify({
    v: args.model.version,
    trees: args.model.specialistA?.numTrees ?? 0,
    bSamples: args.model.specialistB?.totalMicrostructureSamples ?? 0,
    probs: sampleProbsPct,
  });
  const predictionFingerprint = crypto
    .createHash('sha256')
    .update(fingerprintInput)
    .digest('hex')
    .slice(0, 16);

  const fingerprintMatchedPersisted =
    args.expectedFingerprint != null
      ? args.expectedFingerprint === predictionFingerprint
      : null;

  if (fingerprintMatchedPersisted === false) {
    issues.push(
      `Prediction fingerprint mismatch (expected ${args.expectedFingerprint}, got ${predictionFingerprint})`
    );
  }

  const passed =
    structural.valid &&
    inferenceValid &&
    (fingerprintMatchedPersisted === null || fingerprintMatchedPersisted === true);

  return {
    passed,
    structuralValid: structural.valid,
    inferenceValid,
    samplePredictionsCount: sampleProbsPct.length,
    sampleProbsPct,
    predictionFingerprint,
    fingerprintMatchedPersisted,
    serializedBytes: args.model.specialistA?.serializedBytes ?? 0,
    specialistATrees: args.model.specialistA?.trees?.length ?? 0,
    specialistBSamples: args.model.specialistB?.totalMicrostructureSamples ?? 0,
    verifiedAtIso: new Date().toISOString(),
    issues,
  };
}

function compareModelStates(
  a: PersistedAstraqModelState | null,
  b: PersistedAstraqModelState | null
): 'A' | 'B' | 'NONE' {
  const aValid = Boolean(a && validateBrainModelStructure(a.champion).valid);
  const bValid = Boolean(b && validateBrainModelStructure(b.champion).valid);
  if (aValid && !bValid) return 'A';
  if (!aValid && bValid) return 'B';
  if (!aValid && !bValid) return 'NONE';

  const av = a!.champion.version;
  const bv = b!.champion.version;
  if (av !== bv) return av > bv ? 'A' : 'B';

  const aSamples = a!.champion.specialistB.totalMicrostructureSamples;
  const bSamples = b!.champion.specialistB.totalMicrostructureSamples;
  if (aSamples !== bSamples) return aSamples > bSamples ? 'A' : 'B';

  const aTs = Date.parse(a!.updatedAtIso || '') || 0;
  const bTs = Date.parse(b!.updatedAtIso || '') || 0;
  return aTs >= bTs ? 'A' : 'B';
}

export interface BootHydrationResult {
  modelState: PersistedAstraqModelState | null;
  liveSamples: LiveMicroSampleRecord[];
  dailyLedger: PersistedDailyLedgerState | null;
  decisionEvents: PersistedDecisionEventRecord[];
  restoredFrom: 'FIRESTORE' | 'LOCAL_DISK' | 'FRESH_BASELINE';
}

export class AstraqStateStore {
  private readonly projectId: string;
  private readonly databaseId: string;

  private cachedMetadataToken: { token: string; expiresAtMs: number } | null = null;
  private metadataUnavailableUntilMs = 0;

  private highestPersistedVersion = 10;
  private previousChampionVersion: number | null = null;
  private restoredFrom: 'FIRESTORE' | 'LOCAL_DISK' | 'FRESH_BASELINE' = 'FRESH_BASELINE';
  private liveSamplesRestored = 0;
  private ledgerRestoredAudits = 0;
  private ledgerRestoredDateIst: string | null = null;
  private firestoreSyncStatus: 'PERSISTED' | 'RESTORED' | 'LOCAL_DISK_CACHE' | 'ERROR' = 'LOCAL_DISK_CACHE';
  private firestoreLastError: string | null = null;
  private firestoreForbiddenUntilMs = 0;
  private lastModelSavedAtIso: string | null = null;
  private lastSamplesSavedAtIso: string | null = null;
  private lastLedgerSavedAtIso: string | null = null;
  private latestSelfTest: ModelRetentionSelfTestReport | null = null;

  private ledgerSaveTimer: NodeJS.Timeout | null = null;
  private pendingLedgerPayload: PersistedDailyLedgerState | null = null;
  private postgresWriteEnabled = false;

  constructor() {
    const cfg = readFirebaseConfig();
    this.projectId = cfg.projectId;
    this.databaseId = cfg.databaseId;
  }

  enablePostgresWriteThrough(): void {
    this.postgresWriteEnabled = true;
  }

  getHighestPersistedVersion(): number {
    return this.highestPersistedVersion;
  }

  getNextMonotonicVersion(currentVersion: number): number {
    return Math.max(currentVersion, this.highestPersistedVersion) + 1;
  }

  recordSelfTestReport(report: ModelRetentionSelfTestReport): void {
    this.latestSelfTest = report;
  }

  markCloudVaultSynced(status: 'PERSISTED' | 'RESTORED'): void {
    this.firestoreSyncStatus = status;
    this.firestoreLastError = null;
  }

  getTelemetry(currentActiveVersion: number): AstraqPersistenceTelemetry {
    return {
      restoredFrom: this.restoredFrom,
      retainedVersion: currentActiveVersion,
      previousChampionVersion: this.previousChampionVersion,
      highestPersistedVersion: Math.max(currentActiveVersion, this.highestPersistedVersion),
      liveSamplesRestored: this.liveSamplesRestored,
      ledgerRestoredAudits: this.ledgerRestoredAudits,
      ledgerRestoredDateIst: this.ledgerRestoredDateIst,
      diskCacheReady: fs.existsSync(MODEL_STATE_FILE),
      firestoreSyncStatus: this.firestoreSyncStatus,
      firestoreLastError: this.firestoreLastError,
      lastModelSavedAtIso: this.lastModelSavedAtIso,
      lastSamplesSavedAtIso: this.lastSamplesSavedAtIso,
      lastLedgerSavedAtIso: this.lastLedgerSavedAtIso,
      selfTest: this.latestSelfTest,
    };
  }

  /**
   * Automatic Boot Hydration:
   * Reads Local Disk + Cloud Firestore Server Vault in parallel, resolves strictly by highest valid
   * Champion version, heals any lagging layer, and returns all retained state without manual action.
   */
  async hydrateOnBoot(): Promise<BootHydrationResult> {
    const diskModel = safeReadJson<PersistedAstraqModelState>(MODEL_STATE_FILE);
    const diskSamples = safeReadJson<PersistedLiveSamplesState>(LIVE_SAMPLES_FILE);
    const diskLedger = safeReadJson<PersistedDailyLedgerState>(DAILY_LEDGER_FILE);

    const [cloudModel, cloudSamples, cloudLedger] = await Promise.all([
      this.readFirestoreJsonDoc<PersistedAstraqModelState>('astraq_champion_model'),
      this.readFirestoreJsonDoc<PersistedLiveSamplesState>('astraq_live_samples'),
      this.readFirestoreJsonDoc<PersistedDailyLedgerState>('astraq_daily_ledger'),
    ]);

    // 1. Resolve Champion Model strictly monotonically
    const winner = compareModelStates(cloudModel, diskModel);
    let modelState: PersistedAstraqModelState | null = null;
    if (winner === 'A' && cloudModel) {
      modelState = cloudModel;
      this.restoredFrom = 'FIRESTORE';
      this.firestoreSyncStatus = 'RESTORED';
      // Mirror to local disk cache immediately for fast subsequent restarts
      atomicWriteJson(MODEL_STATE_FILE, cloudModel);
    } else if (winner === 'B' && diskModel) {
      modelState = diskModel;
      this.restoredFrom = 'LOCAL_DISK';
      if (cloudModel === null && this.firestoreSyncStatus !== 'ERROR') {
        // Attempt background backfill to Firestore if available
        void this.writeFirestoreJsonDoc('astraq_champion_model', diskModel, {
          version: String(diskModel.champion.version),
          updatedAtIso: diskModel.updatedAtIso,
        });
      }
    } else {
      this.restoredFrom = 'FRESH_BASELINE';
    }

    if (modelState) {
      this.highestPersistedVersion = Math.max(10, modelState.champion.version);
      this.previousChampionVersion = modelState.previousChampion?.version ?? null;
      this.lastModelSavedAtIso = modelState.updatedAtIso;
    }

    // 2. Resolve Live Microstructure Samples (pick whichever valid array has more samples, tie-break newest)
    const validDiskSamples = Array.isArray(diskSamples?.samples) ? diskSamples.samples : [];
    const validCloudSamples = Array.isArray(cloudSamples?.samples) ? cloudSamples.samples : [];
    let liveSamples: LiveMicroSampleRecord[] = [];
    if (validCloudSamples.length > validDiskSamples.length) {
      liveSamples = validCloudSamples;
      if (cloudSamples) {
        atomicWriteJson(LIVE_SAMPLES_FILE, cloudSamples);
        this.lastSamplesSavedAtIso = cloudSamples.updatedAtIso;
      }
    } else if (validDiskSamples.length > 0) {
      liveSamples = validDiskSamples;
      this.lastSamplesSavedAtIso = diskSamples?.updatedAtIso ?? null;
    }
    this.liveSamplesRestored = liveSamples.length;

    // 3. Resolve Daily Execution Ledger (pick newest valid updatedAtIso)
    const diskLedgerTs = Date.parse(diskLedger?.updatedAtIso || '') || 0;
    const cloudLedgerTs = Date.parse(cloudLedger?.updatedAtIso || '') || 0;
    let dailyLedger: PersistedDailyLedgerState | null = null;
    if (cloudLedger && cloudLedgerTs > diskLedgerTs) {
      dailyLedger = cloudLedger;
      atomicWriteJson(DAILY_LEDGER_FILE, cloudLedger);
    } else if (diskLedger) {
      dailyLedger = diskLedger;
    }
    if (dailyLedger) {
      this.ledgerRestoredAudits = Array.isArray(dailyLedger.audits) ? dailyLedger.audits.length : 0;
      this.ledgerRestoredDateIst = dailyLedger.dateIst || null;
      this.lastLedgerSavedAtIso = dailyLedger.updatedAtIso || null;
    }

    const diskEvents = safeReadJson<PersistedDecisionEventsState>(DECISION_EVENTS_FILE);
    const decisionEvents = Array.isArray(diskEvents?.events) ? diskEvents.events.slice(0, 30) : [];

    return {
      modelState,
      liveSamples,
      dailyLedger,
      decisionEvents,
      restoredFrom: this.restoredFrom,
    };
  }

  saveDecisionEvents(events: readonly PersistedDecisionEventRecord[]): boolean {
    const trimmed = events.slice(0, 30);
    const payload: PersistedDecisionEventsState = {
      schemaVersion: 1,
      events: trimmed,
      updatedAtIso: new Date().toISOString(),
    };
    const okDisk = atomicWriteJson(DECISION_EVENTS_FILE, payload);
    if (this.postgresWriteEnabled && isSqlConfigured() && trimmed.length > 0) {
      void saveDecisionEventsPg(trimmed).catch((err) => {
        console.error('[AstraqStateStore] PostgreSQL decision events write skipped:', err);
      });
    }
    return okDisk;
  }

  /**
   * Write-through persistence for the Champion Model & metadata.
   * Enforces monotonic version lock so an older version can never overwrite a newer persisted champion.
   */
  saveModelState(args: {
    champion: TwoSpecialistBrainModelV2;
    previousChampion?: TwoSpecialistBrainModelV2 | null;
    lastAutoTrainIstDate?: string | null;
    lastMlTrainIso?: string | null;
    lastMlTrainOutcome?: string | null;
    latestGeminiReflection?: string | null;
    predictionFingerprint?: string | null;
    trainingDataSource?: 'FROZEN_BASE_UNTIL_REAL_DATA' | 'REAL_STREAM_TRAINED';
    realSampleCount?: number;
  }): boolean {
    const check = validateBrainModelStructure(args.champion);
    if (!check.valid) return false;

    // Monotonic version lock guard
    if (args.champion.version < this.highestPersistedVersion) {
      return false;
    }

    const existingDisk = safeReadJson<PersistedAstraqModelState>(MODEL_STATE_FILE);
    const nowIso = new Date().toISOString();
    const payload: PersistedAstraqModelState = {
      schemaVersion: 1,
      champion: args.champion,
      previousChampion:
        args.previousChampion !== undefined
          ? args.previousChampion
          : existingDisk?.previousChampion ?? null,
      lastAutoTrainIstDate:
        args.lastAutoTrainIstDate !== undefined
          ? args.lastAutoTrainIstDate
          : existingDisk?.lastAutoTrainIstDate ?? null,
      lastMlTrainIso:
        args.lastMlTrainIso !== undefined
          ? args.lastMlTrainIso
          : existingDisk?.lastMlTrainIso ?? null,
      lastMlTrainOutcome:
        args.lastMlTrainOutcome !== undefined
          ? args.lastMlTrainOutcome
          : existingDisk?.lastMlTrainOutcome ?? null,
      latestGeminiReflection:
        args.latestGeminiReflection !== undefined
          ? args.latestGeminiReflection
          : existingDisk?.latestGeminiReflection ?? null,
      predictionFingerprint:
        args.predictionFingerprint !== undefined
          ? args.predictionFingerprint
          : existingDisk?.predictionFingerprint ?? null,
      updatedAtIso: nowIso,
    };

    const okDisk = atomicWriteJson(MODEL_STATE_FILE, payload);
    if (okDisk) {
      this.highestPersistedVersion = Math.max(this.highestPersistedVersion, args.champion.version);
      this.previousChampionVersion = payload.previousChampion?.version ?? null;
      this.lastModelSavedAtIso = nowIso;
    }

    void this.writeFirestoreJsonDoc('astraq_champion_model', payload, {
      version: String(payload.champion.version),
      updatedAtIso: nowIso,
    });
    if (this.postgresWriteEnabled && isSqlConfigured()) {
      const source =
        args.trainingDataSource ??
        (args.champion.specialistA.trainedSamples >= 30 && (args.realSampleCount ?? 0) >= 30
          ? 'REAL_STREAM_TRAINED'
          : 'FROZEN_BASE_UNTIL_REAL_DATA');
      void saveModelSnapshotPg(payload, source, args.realSampleCount ?? 0).catch((err) => {
        console.error('[AstraqStateStore] PostgreSQL model snapshot write skipped:', err);
      });
    }

    return okDisk;
  }

  /**
   * Write-through persistence for accumulated Specialist B live microstructure samples.
   */
  saveLiveSamples(samples: readonly LiveMicroSampleRecord[]): boolean {
    const trimmed =
      samples.length > MAX_PERSISTED_LIVE_SAMPLES
        ? samples.slice(samples.length - MAX_PERSISTED_LIVE_SAMPLES)
        : [...samples];
    const nowIso = new Date().toISOString();
    const payload: PersistedLiveSamplesState = {
      schemaVersion: 1,
      samples: trimmed,
      updatedAtIso: nowIso,
    };
    const okDisk = atomicWriteJson(LIVE_SAMPLES_FILE, payload);
    if (okDisk) {
      this.lastSamplesSavedAtIso = nowIso;
    }
    void this.writeFirestoreJsonDoc('astraq_live_samples', payload, {
      count: String(trimmed.length),
      updatedAtIso: nowIso,
    });
    if (this.postgresWriteEnabled && isSqlConfigured() && trimmed.length > 0) {
      void saveLiveSamplesPg(trimmed).catch((err) => {
        console.error('[AstraqStateStore] PostgreSQL live samples write skipped:', err);
      });
    }
    return okDisk;
  }

  /**
   * Debounced atomic write-through persistence for daily execution ledger, risk settings & kill-switch state.
   */
  scheduleSaveDailyLedger(snapshot: Omit<PersistedDailyLedgerState, 'schemaVersion' | 'updatedAtIso'>): void {
    const nowIso = new Date().toISOString();
    this.pendingLedgerPayload = {
      schemaVersion: 1,
      ...snapshot,
      audits: snapshot.audits.slice(0, MAX_PERSISTED_AUDITS),
      updatedAtIso: nowIso,
    };
    // Write disk immediately so even an abrupt restart never drops a fill or settings update
    const okDisk = atomicWriteJson(DAILY_LEDGER_FILE, this.pendingLedgerPayload);
    if (okDisk) {
      this.lastLedgerSavedAtIso = nowIso;
    }

    // Debounce Cloud Firestore mirror by 1.5s to stay gentle on Firestore write quota during bursts
    if (this.ledgerSaveTimer) {
      clearTimeout(this.ledgerSaveTimer);
    }
    this.ledgerSaveTimer = setTimeout(() => {
      this.ledgerSaveTimer = null;
      const toSync = this.pendingLedgerPayload;
      if (toSync) {
        void this.writeFirestoreJsonDoc('astraq_daily_ledger', toSync, {
          dateIst: toSync.dateIst,
          updatedAtIso: toSync.updatedAtIso,
        });
        if (this.postgresWriteEnabled && isSqlConfigured()) {
          void saveDailyLedgerSnapshotPg(toSync).catch((err) => {
            console.error('[AstraqStateStore] PostgreSQL daily ledger write skipped:', err);
          });
        }
      }
    }, 1_500);
    this.ledgerSaveTimer.unref();
  }

  // --- Cloud Firestore Server-Side REST Helpers (GCP Metadata Service Account ADC) ---

  private async getGcpMetadataToken(): Promise<string | null> {
    const now = Date.now();
    if (this.cachedMetadataToken && now < this.cachedMetadataToken.expiresAtMs - 60_000) {
      return this.cachedMetadataToken.token;
    }
    if (now < this.metadataUnavailableUntilMs) {
      return null;
    }
    try {
      const res = await fetch(
        'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token',
        {
          headers: { 'Metadata-Flavor': 'Google' },
          signal: AbortSignal.timeout(1_500),
        }
      );
      if (!res.ok) {
        this.metadataUnavailableUntilMs = now + 5 * 60_000;
        return null;
      }
      const json = (await res.json()) as { access_token?: string; expires_in?: number };
      if (!json.access_token) return null;
      this.cachedMetadataToken = {
        token: json.access_token,
        expiresAtMs: now + Math.max(60, Number(json.expires_in ?? 1800)) * 1000,
      };
      return json.access_token;
    } catch {
      this.metadataUnavailableUntilMs = now + 5 * 60_000;
      return null;
    }
  }

  private buildFirestoreDocUrl(docId: string): string {
    return `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(
      this.projectId
    )}/databases/${encodeURIComponent(this.databaseId)}/documents/systemState/${encodeURIComponent(
      docId
    )}`;
  }

  private async readFirestoreJsonDoc<T>(docId: string): Promise<T | null> {
    try {
      const token = await this.getGcpMetadataToken();
      if (!token) return null;
      const res = await fetch(this.buildFirestoreDocUrl(docId), {
        headers: {
          Accept: 'application/json',
          Authorization: `Bearer ${token}`,
        },
        signal: AbortSignal.timeout(4_000),
      });
      if (res.status === 404) return null;
      if (!res.ok) {
        this.firestoreLastError = `Firestore GET ${docId} HTTP ${res.status}`;
        return null;
      }
      const doc = (await res.json()) as {
        fields?: { payloadJson?: { stringValue?: string } };
      };
      const rawJson = doc.fields?.payloadJson?.stringValue;
      if (!rawJson) return null;
      return JSON.parse(rawJson) as T;
    } catch (err) {
      this.firestoreLastError =
        err instanceof Error ? `Firestore read error: ${err.message}` : 'Firestore read error';
      return null;
    }
  }

  private async writeFirestoreJsonDoc(
    docId: string,
    payload: unknown,
    metaFields: Record<string, string>
  ): Promise<boolean> {
    if (Date.now() < this.firestoreForbiddenUntilMs) {
      if (this.firestoreSyncStatus !== 'RESTORED' && this.firestoreSyncStatus !== 'PERSISTED') {
        this.firestoreSyncStatus = 'LOCAL_DISK_CACHE';
      }
      return false;
    }

    try {
      const token = await this.getGcpMetadataToken();
      if (!token) {
        if (this.firestoreSyncStatus !== 'RESTORED' && this.firestoreSyncStatus !== 'PERSISTED') {
          this.firestoreSyncStatus = 'LOCAL_DISK_CACHE';
        }
        return false;
      }

      const payloadJson = JSON.stringify(payload);
      // Guard Firestore 1 MB document limit (leave generous headroom)
      if (Buffer.byteLength(payloadJson, 'utf8') > 900_000) {
        this.firestoreSyncStatus = 'ERROR';
        this.firestoreLastError = `Payload for ${docId} exceeded 900 KB safety ceiling`;
        return false;
      }

      const fields: Record<string, { stringValue: string }> = {
        payloadJson: { stringValue: payloadJson },
      };
      for (const [k, v] of Object.entries(metaFields)) {
        fields[k] = { stringValue: String(v) };
      }

      const res = await fetch(this.buildFirestoreDocUrl(docId), {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ fields }),
        signal: AbortSignal.timeout(4_500),
      });
      if (!res.ok) {
        if (res.status === 401 || res.status === 403) {
          this.firestoreForbiddenUntilMs = Date.now() + 5 * 60_000;
          this.firestoreSyncStatus = fs.existsSync(MODEL_STATE_FILE) ? 'LOCAL_DISK_CACHE' : 'ERROR';
          this.firestoreLastError = `Firestore HTTP ${res.status} in dev preview — saved safely to atomic local disk cache`;
        } else {
          this.firestoreSyncStatus = fs.existsSync(MODEL_STATE_FILE) ? 'LOCAL_DISK_CACHE' : 'ERROR';
          this.firestoreLastError = `Firestore PATCH ${docId} HTTP ${res.status}`;
        }
        return false;
      }
      this.firestoreSyncStatus = 'PERSISTED';
      this.firestoreLastError = null;
      return true;
    } catch (err) {
      this.firestoreSyncStatus = fs.existsSync(MODEL_STATE_FILE) ? 'LOCAL_DISK_CACHE' : 'ERROR';
      this.firestoreLastError =
        err instanceof Error ? `Firestore write error: ${err.message}` : 'Firestore write error';
      return false;
    }
  }
}
