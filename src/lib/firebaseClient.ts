/**
 * PulseOptimus_Gemini_v3 — Client-Side Firebase SDK, Auth & Firestore V2 Vault Sync.
 *
 * Uses the provisioned isolated Firestore database ID from firebase-applet-config.json,
 * performs startup getDocFromServer connectivity verification, respects immutable createdAt
 * & terminal-state-locked audit rules via getDoc + setDoc/updateDoc upsert logic, and routes
 * all Firestore errors through structured handleFirestoreError telemetry.
 */

import { initializeApp } from 'firebase/app';
import {
  getAuth,
  GoogleAuthProvider,
  onAuthStateChanged,
  signInWithPopup,
  signOut,
  type User,
} from 'firebase/auth';
import {
  collection,
  doc,
  getDoc,
  getDocFromServer,
  getDocs,
  getFirestore,
  limit,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
} from 'firebase/firestore';
import firebaseConfig from '../../firebase-applet-config.json';
import type {
  ExecutionAuditRecord,
  MarketArchiveMeta,
  RegimePerformanceDoc,
  TwoSpecialistBrainModelV2,
} from './hybridBrainTypes.ts';

export enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

export interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId?: string | null;
    email?: string | null;
    emailVerified?: boolean | null;
    isAnonymous?: boolean | null;
    tenantId?: string | null;
    providerInfo?: Array<{
      providerId?: string | null;
      email?: string | null;
    }>;
  };
}

const app = initializeApp(firebaseConfig);
const firestoreDatabaseId =
  (firebaseConfig as { firestoreDatabaseId?: string }).firestoreDatabaseId ||
  'ai-studio-693e4edb-48d1-499e-9988-f76cf115c957';
export const db = getFirestore(app, firestoreDatabaseId);
export const auth = getAuth(app);

export const WORKSPACE_SCOPES = [
  'https://www.googleapis.com/auth/tasks',
  'https://www.googleapis.com/auth/gmail.send',
] as const;

const googleProvider = new GoogleAuthProvider();
for (const scope of WORKSPACE_SCOPES) {
  googleProvider.addScope(scope);
}

// Strict in-memory cache for Google Workspace OAuth access token (never stored in localStorage/sessionStorage)
let cachedWorkspaceAccessToken: string | null = null;
const workspaceTokenListeners = new Set<(token: string | null) => void>();

function notifyWorkspaceTokenChange(token: string | null): void {
  cachedWorkspaceAccessToken = token;
  for (const listener of workspaceTokenListeners) {
    listener(token);
  }
}

const VALID_DATE_IST_RE = /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/;
const VALID_REGIMES = new Set([
  'OPENING_DRIVE',
  'TRENDING_EXPANSION',
  'MEAN_REVERSION',
  'HIGH_VOL_SHOCK',
  'LUNCH_CHOP',
  'EXHAUSTION_REVERSAL',
]);

// Session-level skip cache to prevent redundant reads/writes on already-persisted terminal docs
const syncedTerminalAuditIds = new Set<string>();

function clampNum(value: number, min: number, max: number, fallback = min): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, value));
}

function finiteNum(value: number, fallback = 0): number {
  return Number.isFinite(value) ? value : fallback;
}

export function handleFirestoreError(
  error: unknown,
  operationType: OperationType,
  path: string | null
): never {
  const errInfo: FirestoreErrorInfo = {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: auth.currentUser?.uid,
      email: auth.currentUser?.email,
      emailVerified: auth.currentUser?.emailVerified,
      isAnonymous: auth.currentUser?.isAnonymous,
      tenantId: auth.currentUser?.tenantId,
      providerInfo:
        auth.currentUser?.providerData?.map((provider) => ({
          providerId: provider.providerId,
          email: provider.email,
        })) ?? [],
    },
    operationType,
    path,
  };
  console.error('Firestore Error: ', JSON.stringify(errInfo));
  throw new Error(JSON.stringify(errInfo));
}

async function testConnection(): Promise<void> {
  try {
    await getDocFromServer(doc(db, 'test', 'connection'));
  } catch (error) {
    if (error instanceof Error && error.message.includes('the client is offline')) {
      console.error('Please check your Firebase configuration.');
    }
  }
}

void testConnection();

export function subscribeAuthState(callback: (user: User | null) => void): () => void {
  return onAuthStateChanged(auth, (user) => {
    if (!user) {
      notifyWorkspaceTokenChange(null);
    }
    callback(user);
  });
}

export function subscribeWorkspaceToken(callback: (token: string | null) => void): () => void {
  workspaceTokenListeners.add(callback);
  callback(cachedWorkspaceAccessToken);
  return () => {
    workspaceTokenListeners.delete(callback);
  };
}

export function getWorkspaceAccessToken(): string | null {
  return cachedWorkspaceAccessToken;
}

export function clearWorkspaceAccessToken(): void {
  notifyWorkspaceTokenChange(null);
}

export async function signInWithGooglePopup(): Promise<User> {
  const res = await signInWithPopup(auth, googleProvider);
  const credential = GoogleAuthProvider.credentialFromResult(res);
  if (credential?.accessToken) {
    notifyWorkspaceTokenChange(credential.accessToken);
  }
  return res.user;
}

export async function signInWithWorkspacePopup(): Promise<{ user: User; accessToken: string }> {
  const res = await signInWithPopup(auth, googleProvider);
  const credential = GoogleAuthProvider.credentialFromResult(res);
  if (!credential?.accessToken) {
    throw new Error('Google sign-in succeeded without a Workspace access token. Please allow Google Tasks and Gmail permissions.');
  }
  notifyWorkspaceTokenChange(credential.accessToken);
  return { user: res.user, accessToken: credential.accessToken };
}

export async function signOutFirebase(): Promise<void> {
  syncedTerminalAuditIds.clear();
  notifyWorkspaceTokenChange(null);
  await signOut(auth);
}

export async function syncModelVaultV2ToFirestore(
  userId: string,
  model: TwoSpecialistBrainModelV2
): Promise<void> {
  const safeModelId = (model.modelId || `model_v${model.version || 1}`).replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 120) || 'model_v1';
  const path = `users/${userId}/mlModelsV2/${safeModelId}`;
  const ref = doc(db, 'users', userId, 'mlModelsV2', safeModelId);

  const mutableFields = {
    version: clampNum(model.version, 1, 10000, 1),
    serializedBytes: clampNum(model.specialistA?.serializedBytes ?? 0, 0, 61440, 0),
    oosProfitFactor: clampNum(model.guardrail?.oosProfitFactor ?? 0, 0, 100, 0),
    oosRocAuc: clampNum(model.guardrail?.oosRocAuc ?? 0.5, 0, 1, 0.5),
    oosBrierScore: clampNum(model.guardrail?.oosBrierScore ?? 0.25, 0, 1, 0.25),
    specialistASummary: {
      numTrees: finiteNum(model.specialistA?.numTrees ?? 40, 40),
      maxDepth: finiteNum(model.specialistA?.maxDepth ?? 3, 3),
      learningRate: finiteNum(model.specialistA?.learningRate ?? 0.08, 0.08),
      trainedSamples: finiteNum(model.specialistA?.trainedSamples ?? 0, 0),
    },
    specialistBSummary: {
      totalMicrostructureSamples: finiteNum(model.specialistB?.totalMicrostructureSamples ?? 0, 0),
      activeBlendWeight: finiteNum(model.specialistB?.activeBlendWeight ?? 0, 0),
      brierScore: finiteNum(model.specialistB?.brierScore ?? 0.25, 0.25),
    },
    plattParams: {
      a: finiteNum(model.platt?.a ?? 1, 1),
      b: finiteNum(model.platt?.b ?? 0, 0),
    },
    guardrail: {
      promoted: Boolean(model.guardrail?.promoted),
      rolledBack: Boolean(model.guardrail?.rolledBack),
      championVersion: finiteNum(model.guardrail?.championVersion ?? model.version, model.version),
    },
    updatedAt: serverTimestamp(),
  };

  let op: OperationType = OperationType.GET;
  try {
    const existingSnap = await getDoc(ref);
    if (!existingSnap.exists()) {
      op = OperationType.CREATE;
      await setDoc(ref, {
        userId,
        modelId: safeModelId,
        schemaVersion: 2,
        ...mutableFields,
        createdAt: serverTimestamp(),
      });
    } else {
      const prev = existingSnap.data();
      if (
        prev?.version === mutableFields.version &&
        prev?.serializedBytes === mutableFields.serializedBytes &&
        prev?.oosProfitFactor === mutableFields.oosProfitFactor &&
        prev?.specialistBSummary?.totalMicrostructureSamples ===
          mutableFields.specialistBSummary.totalMicrostructureSamples
      ) {
        return;
      }
      op = OperationType.UPDATE;
      await updateDoc(ref, mutableFields);
    }
  } catch (error) {
    handleFirestoreError(error, op, path);
  }
}

export async function syncExecutionAuditToFirestore(
  userId: string,
  audit: ExecutionAuditRecord
): Promise<void> {
  const safeId = audit.auditId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 120);
  if (!safeId || !VALID_DATE_IST_RE.test(audit.dateIst)) return;

  const cacheKey = `${userId}:${safeId}`;
  if (syncedTerminalAuditIds.has(cacheKey)) return;

  const path = `users/${userId}/executionAudits/${safeId}`;
  const ref = doc(db, 'users', userId, 'executionAudits', safeId);

  const safeStatus = (audit.status || 'OPEN').slice(0, 40);
  const safeCharges = Math.max(0, finiteNum(audit.chargesBreakdown?.totalCharges ?? 0, 0));
  const safeGross = finiteNum(audit.grossPnlInr, 0);
  const safeNet = finiteNum(audit.netPnlInr, 0);

  let op: OperationType = OperationType.GET;
  try {
    const existingSnap = await getDoc(ref);
    if (!existingSnap.exists()) {
      op = OperationType.CREATE;
      const safeMode =
        audit.mode === 'LIVE' || audit.mode === 'SEMI_AUTO' || audit.mode === 'PAPER'
          ? audit.mode
          : 'PAPER';
      const safeDir = audit.direction === 'BUY_PUT' ? 'BUY_PUT' : 'BUY_CALL';
      await setDoc(ref, {
        userId,
        auditId: safeId,
        clientOrderId: (audit.clientOrderId || safeId).slice(0, 128),
        brokerOrderId: (audit.brokerOrderId || 'PAPER-ORD').slice(0, 128),
        ...(audit.slOrderId ? { slOrderId: audit.slOrderId.slice(0, 128) } : {}),
        mode: safeMode,
        dateIst: audit.dateIst,
        symbol: (audit.symbol || 'NIFTY').slice(0, 32),
        direction: safeDir,
        strategyMode: (audit.strategyMode || 'NAKED_BUYING').slice(0, 32),
        marketRegime: (audit.marketRegime || 'TRENDING_EXPANSION').slice(0, 32),
        strike: clampNum(audit.strike, 0, 200000, 0),
        lots: clampNum(audit.lots, 0, 500, 1),
        signalPrice: clampNum(audit.signalPrice, 0, 100000, 0),
        fillPrice: clampNum(audit.fillPrice, 0, 100000, 0),
        slippagePts: finiteNum(audit.slippagePts, 0),
        slippagePct: finiteNum(audit.slippagePct, 0),
        totalChargesInr: safeCharges,
        grossPnlInr: safeGross,
        netPnlInr: safeNet,
        status: safeStatus,
        createdAt: serverTimestamp(),
      });
      if (safeStatus !== 'OPEN') {
        syncedTerminalAuditIds.add(cacheKey);
      }
      return;
    }

    const existingStatus = String(existingSnap.data()?.status ?? '');
    if (existingStatus === 'OPEN' && safeStatus !== 'OPEN') {
      op = OperationType.UPDATE;
      await updateDoc(ref, {
        status: safeStatus,
        totalChargesInr: safeCharges,
        grossPnlInr: safeGross,
        netPnlInr: safeNet,
      });
      syncedTerminalAuditIds.add(cacheKey);
    } else if (existingStatus !== 'OPEN') {
      syncedTerminalAuditIds.add(cacheKey);
    }
  } catch (error) {
    handleFirestoreError(error, op, path);
  }
}

export async function syncMarketArchiveMetaToFirestore(
  userId: string,
  meta: MarketArchiveMeta
): Promise<void> {
  if (!VALID_DATE_IST_RE.test(meta.dateIst)) return;

  const path = `users/${userId}/marketArchives/${meta.dateIst}`;
  const ref = doc(db, 'users', userId, 'marketArchives', meta.dateIst);

  const mutableFields = {
    barsRecorded: clampNum(meta.barsRecorded, 0, 300, 0),
    expectedBars: clampNum(meta.expectedBars, 1, 120, 75),
    completenessPct: clampNum(meta.completenessPct, 0, 100, 0),
    spotClose: Math.max(0, finiteNum(meta.spotClose, 0)),
    avgVix: clampNum(meta.avgVix, 0, 150, 14),
    approxBytes: clampNum(meta.approxBytes, 0, 2000000, 0),
    storageKey: (meta.storageKey || `market-archives/${meta.dateIst}.json`).slice(0, 160),
    updatedAt: serverTimestamp(),
  };

  let op: OperationType = OperationType.GET;
  try {
    const existingSnap = await getDoc(ref);
    if (!existingSnap.exists()) {
      op = OperationType.CREATE;
      await setDoc(ref, {
        userId,
        dateIst: meta.dateIst,
        ...mutableFields,
        createdAt: serverTimestamp(),
      });
    } else {
      const prev = existingSnap.data();
      if (
        prev?.barsRecorded === mutableFields.barsRecorded &&
        prev?.spotClose === mutableFields.spotClose
      ) {
        return;
      }
      op = OperationType.UPDATE;
      await updateDoc(ref, mutableFields);
    }
  } catch (error) {
    handleFirestoreError(error, op, path);
  }
}

export async function syncRegimeStatsToFirestore(
  userId: string,
  docs: readonly RegimePerformanceDoc[]
): Promise<void> {
  for (const r of docs) {
    if (!VALID_REGIMES.has(r.regimeId)) continue;

    const path = `users/${userId}/regimeStats/${r.regimeId}`;
    const ref = doc(db, 'users', userId, 'regimeStats', r.regimeId);

    const mutableFields = {
      rolling30dTrades: clampNum(r.rolling30dTrades, 0, 100000, 0),
      winRatePct: clampNum(r.winRatePct, 0, 100, 0),
      netExpectancyInr: finiteNum(r.netExpectancyInr, 0),
      netProfitFactor: Math.max(0, finiteNum(r.netProfitFactor, 0)),
      slWickOutRatePct: clampNum(r.slWickOutRatePct, 0, 100, 0),
      activeRegimeMultiplier: clampNum(r.activeRegimeMultiplier, 0, 3, 1),
      slAtrWideningPct: clampNum(r.slAtrWideningPct, 0, 50, 0),
      updatedAt: serverTimestamp(),
    };

    let op: OperationType = OperationType.GET;
    try {
      const existingSnap = await getDoc(ref);
      if (!existingSnap.exists()) {
        op = OperationType.CREATE;
        await setDoc(ref, {
          userId,
          regimeId: r.regimeId,
          ...mutableFields,
          createdAt: serverTimestamp(),
        });
      } else {
        op = OperationType.UPDATE;
        await updateDoc(ref, mutableFields);
      }
    } catch (error) {
      handleFirestoreError(error, op, path);
    }
  }
}

export async function fetchUserCloudVaultCounts(userId: string): Promise<{
  modelsCount: number;
  auditsCount: number;
  archivesCount: number;
  regimesCount: number;
}> {
  const loadCount = async (colName: string) => {
    const path = `users/${userId}/${colName}`;
    try {
      const q = query(
        collection(db, 'users', userId, colName),
        where('userId', '==', userId),
        limit(50)
      );
      const snap = await getDocs(q);
      return snap.size;
    } catch (error) {
      handleFirestoreError(error, OperationType.LIST, path);
    }
  };
  const [modelsCount, auditsCount, archivesCount, regimesCount] = await Promise.all([
    loadCount('mlModelsV2'),
    loadCount('executionAudits'),
    loadCount('marketArchives'),
    loadCount('regimeStats'),
  ]);
  return { modelsCount, auditsCount, archivesCount, regimesCount };
}
