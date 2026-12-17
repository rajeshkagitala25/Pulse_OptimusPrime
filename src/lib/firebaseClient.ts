import { initializeApp, getApps } from 'firebase/app';
import {
  browserLocalPersistence,
  getAuth,
  GoogleAuthProvider,
  onAuthStateChanged,
  setPersistence,
  signInWithPopup,
  signOut,
  type User,
} from 'firebase/auth';
import {
  collection,
  doc,
  getDoc,
  getDocs,
  initializeFirestore,
  limit,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
  type Firestore,
} from 'firebase/firestore';
import firebaseConfig from '../../firebase-applet-config.json';
import type {
  ExecutionAuditRecord,
  MarketArchiveMeta,
  RegimePerformanceDoc,
} from './hybridBrainTypes';

export const OWNER_EMAIL = 'rajeshkagitala@gmail.com';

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
    userId?: string;
    email?: string | null;
    emailVerified?: boolean;
    isAnonymous?: boolean;
    tenantId?: string | null;
    providerInfo: Array<{
      providerId: string;
      displayName: string | null;
      email: string | null;
      photoUrl: string | null;
    }>;
  };
}

export interface UserSsoProfileRecord {
  userId: string;
  email: string;
  displayName: string;
  photoURL: string;
  providerId: 'google.com';
  role: 'OWNER' | 'VIEWER';
  loginCount: number;
  lastDeviceHint: string;
}

export type RuntimeSnapshotId =
  | 'daily_ledger'
  | 'live_samples'
  | 'decision_events'
  | 'readiness_state'
  | 'model_meta';

const app = getApps().length > 0 ? getApps()[0] : initializeApp(firebaseConfig);
export const auth = getAuth(app);
void setPersistence(auth, browserLocalPersistence).catch(() => {
  // Fallback to default persistence if restricted by browser storage policy
});

export const db: Firestore = initializeFirestore(
  app,
  { experimentalForceLongPolling: true },
  firebaseConfig.firestoreDatabaseId
);

const googleProvider = new GoogleAuthProvider();
googleProvider.addScope('https://www.googleapis.com/auth/tasks');
googleProvider.addScope('https://www.googleapis.com/auth/gmail.send');
googleProvider.setCustomParameters({ prompt: 'select_account' });

// In-memory Google Workspace OAuth access token (Gmail + Google Tasks) — never persisted to localStorage
let activeWorkspaceAccessToken: string | null = null;
const workspaceTokenListeners = new Set<(token: string | null) => void>();

function setWorkspaceAccessToken(token: string | null): void {
  activeWorkspaceAccessToken = token;
  for (const fn of workspaceTokenListeners) {
    try {
      fn(token);
    } catch {
      // Ignore subscriber errors
    }
  }
}

export function subscribeWorkspaceToken(callback: (token: string | null) => void): () => void {
  workspaceTokenListeners.add(callback);
  callback(activeWorkspaceAccessToken);
  return () => {
    workspaceTokenListeners.delete(callback);
  };
}

export function clearWorkspaceAccessToken(): void {
  setWorkspaceAccessToken(null);
}

export function isOwnerGoogleUser(user: User | null | undefined): boolean {
  return Boolean(user?.emailVerified && user.email?.toLowerCase() === OWNER_EMAIL);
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
        auth.currentUser?.providerData.map((provider) => ({
          providerId: provider.providerId,
          displayName: provider.displayName,
          email: provider.email,
          photoUrl: provider.photoURL,
        })) || [],
    },
    operationType,
    path,
  };
  console.error('Firestore Error:', JSON.stringify(errInfo));
  throw new Error(JSON.stringify(errInfo));
}

export function subscribeAuthState(callback: (user: User | null) => void): () => void {
  return onAuthStateChanged(auth, (u) => {
    if (!u) {
      clearWorkspaceAccessToken();
    }
    callback(u);
  });
}

/**
 * Single unified Google SSO login covering Firebase Auth, Firestore Cloud Vault,
 * Google Tasks, and Gmail Send in one sign-in popup.
 * The Workspace OAuth access token is held strictly in memory (never localStorage).
 */
export async function signInWithGoogleSso(): Promise<{ user: User; accessToken: string | null }> {
  await setPersistence(auth, browserLocalPersistence).catch(() => undefined);
  const result = await signInWithPopup(auth, googleProvider);
  const credential = GoogleAuthProvider.credentialFromResult(result);
  const accessToken = credential?.accessToken ?? null;
  if (accessToken) {
    setWorkspaceAccessToken(accessToken);
  }
  return { user: result.user, accessToken };
}

// Backwards-compatible export alias
export const signInWithGooglePopup = signInWithGoogleSso;

export async function signOutFirebase(): Promise<void> {
  clearWorkspaceAccessToken();
  await signOut(auth);
}

function getDeviceHint(): string {
  if (typeof navigator === 'undefined') return 'Web Browser';
  const ua = navigator.userAgent || '';
  const isMobile = /Android|iPhone|iPad|Mobile/i.test(ua);
  const os = /iPhone|iPad/i.test(ua)
    ? 'iOS'
    : /Android/i.test(ua)
    ? 'Android'
    : /Mac/i.test(ua)
    ? 'macOS'
    : /Windows/i.test(ua)
    ? 'Windows'
    : 'Linux/Web';
  return `${isMobile ? 'Mobile' : 'Desktop'} · ${os}`.slice(0, 120);
}

export async function authFetch(input: string, init: RequestInit = {}): Promise<Response> {
  await auth.authStateReady();
  const user = auth.currentUser;
  if (!user) {
    throw new Error('Sign in with Google SSO first.');
  }
  const token = await user.getIdToken();
  const headers = new Headers(init.headers);
  headers.set('Authorization', `Bearer ${token}`);
  if (typeof init.body === 'string' && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  return fetch(input, { ...init, headers });
}

export async function syncUserSsoToPostgres(
  user: User,
  incrementLoginCount = true
): Promise<UserSsoProfileRecord | null> {
  if (!user.uid || !user.email) return null;
  try {
    const token = await user.getIdToken();
    const res = await fetch('/api/users/sync', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        displayName: user.displayName || user.email.split('@')[0] || 'Google User',
        photoURL: user.photoURL || '',
        lastDeviceHint: getDeviceHint(),
        incrementLoginCount,
      }),
    });
    if (!res.ok) return null;
    const json = (await res.json()) as { ok?: boolean; user?: UserSsoProfileRecord };
    return json.ok && json.user ? json.user : null;
  } catch {
    return null;
  }
}

/**
 * Persists authenticated Google SSO user details (`email`, `displayName`, `photoURL`,
 * `role`, monotonic `loginCount`, `lastDeviceHint`, server timestamps) strictly under
 * `/users/{uid}/profile/sso`.
 */
export async function syncUserSsoProfile(
  user: User,
  incrementLoginCount = true
): Promise<UserSsoProfileRecord | null> {
  if (!user.uid || !user.email || !user.emailVerified) return null;
  const docPath = `users/${user.uid}/profile/sso`;
  const ref = doc(db, 'users', user.uid, 'profile', 'sso');
  const role: 'OWNER' | 'VIEWER' = isOwnerGoogleUser(user) ? 'OWNER' : 'VIEWER';
  const displayName = (user.displayName || user.email.split('@')[0] || 'Google User').slice(0, 120);
  const photoURL = (user.photoURL || '').slice(0, 512);
  const lastDeviceHint = getDeviceHint();

  try {
    const existingSnap = await getDoc(ref);
    if (existingSnap.exists()) {
      const data = existingSnap.data() as Partial<UserSsoProfileRecord>;
      const prevCount = typeof data.loginCount === 'number' && data.loginCount >= 1 ? Math.floor(data.loginCount) : 1;
      if (!incrementLoginCount) {
        return {
          userId: user.uid,
          email: user.email,
          displayName: data.displayName || displayName,
          photoURL: data.photoURL || photoURL,
          providerId: 'google.com',
          role: data.role === 'OWNER' ? 'OWNER' : role,
          loginCount: prevCount,
          lastDeviceHint: data.lastDeviceHint || lastDeviceHint,
        };
      }
      const nextCount = prevCount + 1;
      const patch: Record<string, unknown> = {
        displayName,
        loginCount: nextCount,
        lastDeviceHint,
        lastLoginAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      };
      if (photoURL) patch.photoURL = photoURL;
      await updateDoc(ref, patch);
      return {
        userId: user.uid,
        email: user.email,
        displayName,
        photoURL,
        providerId: 'google.com',
        role,
        loginCount: nextCount,
        lastDeviceHint,
      };
    }

    const createPayload: Record<string, unknown> = {
      userId: user.uid,
      email: user.email,
      displayName,
      providerId: 'google.com',
      role,
      loginCount: 1,
      lastDeviceHint,
      createdAt: serverTimestamp(),
      lastLoginAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    };
    if (photoURL) createPayload.photoURL = photoURL;
    await setDoc(ref, createPayload);
    return {
      userId: user.uid,
      email: user.email,
      displayName,
      photoURL,
      providerId: 'google.com',
      role,
      loginCount: 1,
      lastDeviceHint,
    };
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, docPath);
  }
}

function sanitizeId(raw: string): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 120);
  return cleaned.length > 0 ? cleaned : `id_${Date.now()}`;
}

function getTodayIstStringClient(): string {
  const nowIst = new Date(Date.now() + 330 * 60 * 1000);
  return nowIst.toISOString().slice(0, 10);
}

function safeNum(value: unknown, fallback = 0): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

/**
 * Strips `undefined` values recursively and guards against `NaN`/`Infinity`
 * so Firestore native Maps/Lists never reject writes, while preserving
 * Firestore FieldValue / Timestamp / Date instances untouched.
 */
function stripUndefinedDeep<T>(value: T): T {
  if (value === null) return value;
  if (typeof value === 'number') {
    return (Number.isFinite(value) ? value : 0) as unknown as T;
  }
  if (typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    return value
      .filter((item) => item !== undefined)
      .map((item) => stripUndefinedDeep(item)) as unknown as T;
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) {
    return value;
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (v !== undefined) {
      out[k] = stripUndefinedDeep(v);
    }
  }
  return out as T;
}

export async function syncModelVaultToFirestore(
  userId: string,
  mlSummary: {
    modelId: string;
    version: number;
    specialistA?: {
      numTrees?: number;
      maxDepth?: number;
      learningRate?: number;
      l2Lambda?: number;
      trainedSamples?: number;
      serializedBytes?: number;
    };
    specialistB?: {
      totalMicrostructureSamples?: number;
      activeBlendWeight?: number;
      liveWinRatePct?: number;
      inSampleAccuracyPct?: number;
      brierScore?: number;
    };
    platt?: {
      a?: number;
      b?: number;
      brierBefore?: number;
      brierAfter?: number;
      rawBrierBefore?: number;
      calibratedBrierAfter?: number;
    };
    guardrail?: {
      oosProfitFactor?: number;
      oosRocAuc?: number;
      oosBrierScore?: number;
      promoted?: boolean;
      rolledBack?: boolean;
      lastRunIstDate?: string | null;
    };
  }
): Promise<void> {
  const modelId = sanitizeId(mlSummary.modelId || 'astraq-gbdt');
  const docPath = `users/${userId}/mlModelsV2/${modelId}`;
  const ref = doc(db, 'users', userId, 'mlModelsV2', modelId);
  try {
    const existingSnap = await getDoc(ref);
    const specA = mlSummary.specialistA ?? {};
    const specB = mlSummary.specialistB ?? {};
    const platt = mlSummary.platt ?? {};
    const guard = mlSummary.guardrail ?? {};

    const mutableFields = {
      version: Math.max(1, Math.min(10000, Math.round(safeNum(mlSummary.version, 1)))),
      serializedBytes: Math.max(0, Math.min(61440, Math.round(safeNum(specA.serializedBytes, 0)))),
      oosProfitFactor: Math.max(0, Math.min(100, safeNum(guard.oosProfitFactor, 0))),
      oosRocAuc: Math.max(0, Math.min(1, safeNum(guard.oosRocAuc, 0.5))),
      oosBrierScore: Math.max(0, Math.min(1, safeNum(guard.oosBrierScore, 0.25))),
      specialistASummary: stripUndefinedDeep({
        numTrees: safeNum(specA.numTrees, 0),
        maxDepth: safeNum(specA.maxDepth, 0),
        learningRate: safeNum(specA.learningRate, 0),
        l2Lambda: safeNum(specA.l2Lambda, 0),
        trainedSamples: safeNum(specA.trainedSamples, 0),
      }),
      specialistBSummary: stripUndefinedDeep({
        totalMicrostructureSamples: safeNum(specB.totalMicrostructureSamples, 0),
        activeBlendWeight: safeNum(specB.activeBlendWeight, 0),
        liveWinRatePct: safeNum(specB.liveWinRatePct ?? specB.inSampleAccuracyPct, 0),
      }),
      plattParams: stripUndefinedDeep({
        a: safeNum(platt.a, 1),
        b: safeNum(platt.b, 0),
        brierBefore: safeNum(platt.brierBefore ?? platt.rawBrierBefore, 0.25),
        brierAfter: safeNum(platt.brierAfter ?? platt.calibratedBrierAfter, 0.25),
      }),
      guardrail: stripUndefinedDeep({
        promoted: Boolean(guard.promoted),
        rolledBack: Boolean(guard.rolledBack),
        lastRunIstDate: String(guard.lastRunIstDate ?? ''),
      }),
      updatedAt: serverTimestamp(),
    };

    if (existingSnap.exists()) {
      await updateDoc(ref, mutableFields);
    } else {
      await setDoc(ref, {
        userId,
        modelId,
        schemaVersion: 2,
        ...mutableFields,
        createdAt: serverTimestamp(),
      });
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, docPath);
  }
}

export async function syncExecutionAuditToFirestore(
  userId: string,
  audit: ExecutionAuditRecord
): Promise<void> {
  const auditId = sanitizeId(audit.auditId);
  const docPath = `users/${userId}/executionAudits/${auditId}`;
  const ref = doc(db, 'users', userId, 'executionAudits', auditId);
  try {
    const existingSnap = await getDoc(ref);
    if (existingSnap.exists()) {
      const existingData = existingSnap.data() as {
        status?: string;
        notes?: string;
        exitPrice?: number;
        stopLossPrice?: number;
        endTimeIst?: string;
      };
      // Terminal-state locked: only update while Firestore doc is still OPEN
      if (existingData.status === 'OPEN') {
        const changed =
          audit.status !== 'OPEN' ||
          (typeof audit.exitPrice === 'number' && audit.exitPrice !== existingData.exitPrice) ||
          (typeof audit.stopLossPrice === 'number' && audit.stopLossPrice !== existingData.stopLossPrice) ||
          (typeof audit.endTimeIst === 'string' && audit.endTimeIst !== existingData.endTimeIst) ||
          (audit.notes || '').slice(0, 600) !== (existingData.notes || '');
        if (changed) {
          const patch: Record<string, unknown> = {
            status: String(audit.status || 'OPEN').slice(0, 40),
            totalChargesInr: Math.max(0, safeNum(audit.chargesBreakdown?.totalCharges, 0)),
            grossPnlInr: safeNum(audit.grossPnlInr, 0),
            netPnlInr: safeNum(audit.netPnlInr, 0),
            forensicTag: String(audit.forensicTag || 'MONITORING').slice(0, 40),
            notes: String(audit.notes || '').slice(0, 600),
          };
          if (typeof audit.exitPrice === 'number' && Number.isFinite(audit.exitPrice) && audit.exitPrice >= 0) {
            patch.exitPrice = audit.exitPrice;
          }
          if (typeof audit.stopLossPrice === 'number' && Number.isFinite(audit.stopLossPrice) && audit.stopLossPrice >= 0) {
            patch.stopLossPrice = Math.min(100000, audit.stopLossPrice);
          }
          if (typeof audit.exitTimestamp === 'string' && audit.exitTimestamp.length > 0) {
            patch.exitTimestampIso = audit.exitTimestamp.slice(0, 40);
          }
          if (typeof audit.endTimeIst === 'string' && audit.endTimeIst.length > 0) {
            patch.endTimeIst = audit.endTimeIst.slice(0, 16);
          }
          await updateDoc(ref, patch);
        }
      }
      return;
    }

    const createPayload: Record<string, unknown> = {
      userId,
      auditId,
      clientOrderId: String(audit.clientOrderId || auditId).slice(0, 128),
      brokerOrderId: String(audit.brokerOrderId || 'NONE').slice(0, 128),
      slOrderId: String(audit.slOrderId ?? 'NONE').slice(0, 128),
      mode: audit.mode,
      dateIst: audit.dateIst,
      timestampIso: String(audit.timestamp || new Date().toISOString()).slice(0, 40),
      symbol: String(audit.symbol || 'NIFTY').slice(0, 32),
      instrumentKey: String(audit.instrumentKey || '').slice(0, 64),
      direction: audit.direction,
      optionType: audit.optionType === 'PE' ? 'PE' : 'CE',
      strategyMode: String(audit.strategyMode || 'NAKED_BUYING').slice(0, 32),
      marketRegime: String(audit.marketRegime || 'TRENDING_EXPANSION').slice(0, 32),
      calibratedProbPct: Math.max(0, Math.min(100, safeNum(audit.calibratedProbPct, 0))),
      vixAtEntry: Math.max(0, Math.min(150, safeNum(audit.vixAtEntry, 14))),
      strike: Math.max(0, Math.min(200000, safeNum(audit.strike, 0))),
      lots: Math.max(0, Math.min(500, safeNum(audit.lots, 0))),
      quantity: Math.max(0, Math.min(50000, safeNum(audit.quantity, 0))),
      signalPrice: Math.max(0, Math.min(100000, safeNum(audit.signalPrice, 0))),
      fillPrice: Math.max(0, Math.min(100000, safeNum(audit.fillPrice, 0))),
      slippagePts: safeNum(audit.slippagePts, 0),
      slippagePct: safeNum(audit.slippagePct, 0),
      totalChargesInr: Math.max(0, safeNum(audit.chargesBreakdown?.totalCharges, 0)),
      grossPnlInr: safeNum(audit.grossPnlInr, 0),
      netPnlInr: safeNum(audit.netPnlInr, 0),
      status: String(audit.status || 'OPEN').slice(0, 40),
      forensicTag: String(audit.forensicTag || 'MONITORING').slice(0, 40),
      notes: String(audit.notes || '').slice(0, 600),
      createdAt: serverTimestamp(),
    };
    if (typeof audit.startTimeIst === 'string' && audit.startTimeIst.length > 0) {
      createPayload.startTimeIst = audit.startTimeIst.slice(0, 16);
    }
    if (typeof audit.exitTimestamp === 'string' && audit.exitTimestamp.length > 0) {
      createPayload.exitTimestampIso = audit.exitTimestamp.slice(0, 40);
    }
    if (typeof audit.endTimeIst === 'string' && audit.endTimeIst.length > 0) {
      createPayload.endTimeIst = audit.endTimeIst.slice(0, 16);
    }
    if (typeof audit.initialStopLoss === 'number' && Number.isFinite(audit.initialStopLoss) && audit.initialStopLoss >= 0) {
      createPayload.initialStopLoss = Math.min(100000, audit.initialStopLoss);
    }
    if (typeof audit.stopLossPrice === 'number' && Number.isFinite(audit.stopLossPrice) && audit.stopLossPrice >= 0) {
      createPayload.stopLossPrice = Math.min(100000, audit.stopLossPrice);
    }
    if (typeof audit.targetPrice === 'number' && Number.isFinite(audit.targetPrice) && audit.targetPrice >= 0) {
      createPayload.targetPrice = Math.min(100000, audit.targetPrice);
    }
    if (typeof audit.exitPrice === 'number' && Number.isFinite(audit.exitPrice) && audit.exitPrice >= 0) {
      createPayload.exitPrice = audit.exitPrice;
    }

    await setDoc(ref, createPayload);
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, docPath);
  }
}

export async function syncMarketArchiveToFirestore(
  userId: string,
  meta: MarketArchiveMeta,
  bars?: unknown[]
): Promise<void> {
  const dateIst = meta.dateIst;
  const docPath = `users/${userId}/marketArchives/${dateIst}`;
  const ref = doc(db, 'users', userId, 'marketArchives', dateIst);
  try {
    const existingSnap = await getDoc(ref);
    const mutableFields: Record<string, unknown> = {
      barsRecorded: Math.max(0, Math.min(300, Math.round(safeNum(meta.barsRecorded, 0)))),
      expectedBars: Math.max(1, Math.min(120, Math.round(safeNum(meta.expectedBars, 75)))),
      completenessPct: Math.max(0, Math.min(100, safeNum(meta.completenessPct, 0))),
      spotClose: Math.max(0, safeNum(meta.spotClose, 0)),
      avgVix: Math.max(0, Math.min(150, safeNum(meta.avgVix, 14))),
      approxBytes: Math.max(0, Math.min(2000000, Math.round(safeNum(meta.approxBytes, 0)))),
      storageKey: String(meta.storageKey || `marketArchives/${dateIst}`).slice(0, 160),
      updatedAt: serverTimestamp(),
    };
    if (Array.isArray(bars) && bars.length > 0) {
      mutableFields.bars = stripUndefinedDeep(bars.slice(-90));
    }

    if (existingSnap.exists()) {
      await updateDoc(ref, mutableFields);
    } else {
      await setDoc(ref, {
        userId,
        dateIst,
        ...mutableFields,
        createdAt: serverTimestamp(),
      });
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, docPath);
  }
}

export async function syncRegimeStatsToFirestore(
  userId: string,
  docs: RegimePerformanceDoc[]
): Promise<void> {
  for (const d of docs) {
    const docPath = `users/${userId}/regimeStats/${d.regimeId}`;
    const ref = doc(db, 'users', userId, 'regimeStats', d.regimeId);
    try {
      const existingSnap = await getDoc(ref);
      const mutableFields = {
        rolling30dTrades: Math.max(0, Math.min(100000, Math.round(safeNum(d.rolling30dTrades, 0)))),
        winRatePct: Math.max(0, Math.min(100, safeNum(d.winRatePct, 0))),
        netExpectancyInr: safeNum(d.netExpectancyInr, 0),
        netProfitFactor: Math.max(0, safeNum(d.netProfitFactor, 0)),
        slWickOutRatePct: Math.max(0, Math.min(100, safeNum(d.slWickOutRatePct, 0))),
        activeRegimeMultiplier: Math.max(0, Math.min(3, safeNum(d.activeRegimeMultiplier, 1))),
        slAtrWideningPct: Math.max(0, Math.min(50, safeNum(d.slAtrWideningPct, 0))),
        updatedAt: serverTimestamp(),
      };
      if (existingSnap.exists()) {
        await updateDoc(ref, mutableFields);
      } else {
        await setDoc(ref, {
          userId,
          regimeId: d.regimeId,
          ...mutableFields,
          createdAt: serverTimestamp(),
        });
      }
    } catch (err) {
      handleFirestoreError(err, OperationType.WRITE, docPath);
    }
  }
}

/**
 * Persists a native-map runtime state snapshot under `/users/{userId}/runtimeSnapshots/{snapshotId}`
 * (ZERO JSON string blobs — strictly native Firestore Maps/Lists validated by Eight Pillars rules).
 */
export async function syncRuntimeSnapshotToFirestore(
  userId: string,
  snapshotId: RuntimeSnapshotId,
  dateIst: string,
  itemCount: number,
  payload: Record<string, unknown>
): Promise<void> {
  const docPath = `users/${userId}/runtimeSnapshots/${snapshotId}`;
  const ref = doc(db, 'users', userId, 'runtimeSnapshots', snapshotId);
  const safeDate = /^\d{4}-\d{2}-\d{2}$/.test(dateIst) ? dateIst : getTodayIstStringClient();
  const safeCount = Math.max(0, Math.min(5000, Math.round(itemCount)));
  const cleanPayload = stripUndefinedDeep(payload);

  try {
    const existingSnap = await getDoc(ref);
    if (existingSnap.exists()) {
      await updateDoc(ref, {
        dateIst: safeDate,
        itemCount: safeCount,
        payload: cleanPayload,
        updatedAt: serverTimestamp(),
      });
    } else {
      await setDoc(ref, {
        userId,
        snapshotId,
        schemaVersion: 1,
        dateIst: safeDate,
        itemCount: safeCount,
        payload: cleanPayload,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, docPath);
  }
}

export async function fetchUserCloudVaultCounts(userId: string): Promise<{
  modelsCount: number;
  auditsCount: number;
  archivesCount: number;
  regimesCount: number;
  snapshotsCount: number;
}> {
  const basePath = `users/${userId}`;
  try {
    const [modelsSnap, auditsSnap, archivesSnap, regimesSnap, snapshotsSnap] = await Promise.all([
      getDocs(query(collection(db, 'users', userId, 'mlModelsV2'), where('userId', '==', userId), limit(25))),
      getDocs(query(collection(db, 'users', userId, 'executionAudits'), where('userId', '==', userId), limit(50))),
      getDocs(query(collection(db, 'users', userId, 'marketArchives'), where('userId', '==', userId), limit(30))),
      getDocs(query(collection(db, 'users', userId, 'regimeStats'), where('userId', '==', userId), limit(10))),
      getDocs(query(collection(db, 'users', userId, 'runtimeSnapshots'), where('userId', '==', userId), limit(10))),
    ]);
    return {
      modelsCount: modelsSnap.size,
      auditsCount: auditsSnap.size,
      archivesCount: archivesSnap.size,
      regimesCount: regimesSnap.size,
      snapshotsCount: snapshotsSnap.size,
    };
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, basePath);
  }
}

/**
 * Bi-Directional Automatic Cloud Vault Hydration (Runs automatically on Owner Google SSO Sign-In):
 * Reads persisted Firestore executionAudits, 5m marketArchives bars, and runtimeSnapshots, then
 * posts them with a verified Firebase ID token to `/api/state/cloud-hydrate` so any container sleep
 * or cold boot is healed automatically with zero manual action!
 */
export async function hydrateServerFromCloudVault(user: User): Promise<{
  ok: boolean;
  mergedAudits: number;
  mergedSamples: number;
  mergedEvents: number;
  mergedArchiveBars: number;
  activeModelVersion: number;
}> {
  if (!isOwnerGoogleUser(user)) {
    return {
      ok: false,
      mergedAudits: 0,
      mergedSamples: 0,
      mergedEvents: 0,
      mergedArchiveBars: 0,
      activeModelVersion: 0,
    };
  }

  const userId = user.uid;
  const [auditsSnap, archivesSnap, snapshotsSnap] = await Promise.all([
    getDocs(query(collection(db, 'users', userId, 'executionAudits'), where('userId', '==', userId), limit(50))),
    getDocs(query(collection(db, 'users', userId, 'marketArchives'), where('userId', '==', userId), limit(7))),
    getDocs(query(collection(db, 'users', userId, 'runtimeSnapshots'), where('userId', '==', userId), limit(10))),
  ]);

  const snapById = new Map<string, Record<string, unknown>>();
  for (const d of snapshotsSnap.docs) {
    const data = d.data() as { snapshotId?: string; dateIst?: string; payload?: Record<string, unknown> };
    if (data.snapshotId && data.payload) {
      snapById.set(data.snapshotId, { ...data.payload, _dateIst: data.dateIst });
    }
  }

  // Reconstruct ExecutionAuditRecord[] from Firestore docs
  const audits: ExecutionAuditRecord[] = auditsSnap.docs.map((d) => {
    const a = d.data() as Record<string, unknown>;
    const totalCh = Number(a.totalChargesInr ?? 0);
    return {
      auditId: String(a.auditId || d.id),
      clientOrderId: String(a.clientOrderId || d.id),
      brokerOrderId: String(a.brokerOrderId || 'NONE'),
      slOrderId: a.slOrderId && a.slOrderId !== 'NONE' ? String(a.slOrderId) : null,
      hedgeOrderId: null,
      mode: (a.mode as ExecutionAuditRecord['mode']) || 'LIVE',
      dateIst: String(a.dateIst || getTodayIstStringClient()),
      timestamp: String(a.timestampIso || new Date().toISOString()),
      startTimeIst: typeof a.startTimeIst === 'string' ? a.startTimeIst : undefined,
      exitTimestamp: typeof a.exitTimestampIso === 'string' ? a.exitTimestampIso : null,
      endTimeIst: typeof a.endTimeIst === 'string' ? a.endTimeIst : null,
      symbol: String(a.symbol || 'NIFTY'),
      instrumentKey: String(a.instrumentKey || ''),
      direction: a.direction === 'BUY_PUT' ? 'BUY_PUT' : 'BUY_CALL',
      strategyMode: (a.strategyMode as ExecutionAuditRecord['strategyMode']) || 'NAKED_BUYING',
      marketRegime: (a.marketRegime as ExecutionAuditRecord['marketRegime']) || 'TRENDING_EXPANSION',
      gatesPassed: 4,
      calibratedProbPct: Number(a.calibratedProbPct ?? 65),
      strike: Number(a.strike ?? 0),
      shortLegStrike: null,
      optionType: a.optionType === 'PE' ? 'PE' : 'CE',
      lots: Number(a.lots ?? 1),
      quantity: Number(a.quantity ?? Number(a.lots ?? 1) * 65),
      signalPrice: Number(a.signalPrice ?? 0),
      fillPrice: Number(a.fillPrice ?? 0),
      initialStopLoss: typeof a.initialStopLoss === 'number' ? a.initialStopLoss : null,
      stopLossPrice: typeof a.stopLossPrice === 'number' ? a.stopLossPrice : null,
      targetPrice: typeof a.targetPrice === 'number' ? a.targetPrice : null,
      exitPrice: typeof a.exitPrice === 'number' ? a.exitPrice : null,
      bidAskSpreadPct: 0.3,
      repriceAttempts: 0,
      slippagePts: Number(a.slippagePts ?? 0),
      slippagePct: Number(a.slippagePct ?? 0),
      chargesBreakdown: {
        brokerage: 40,
        stt: Math.max(0, Number((totalCh - 48).toFixed(2))),
        exchangeTxn: 4,
        sebiCharges: 0.5,
        stampDuty: 0.5,
        gst: 3,
        totalCharges: totalCh,
      },
      grossPnlInr: Number(a.grossPnlInr ?? 0),
      netPnlInr: Number(a.netPnlInr ?? 0),
      status: (a.status as ExecutionAuditRecord['status']) || 'OPEN',
      forensicTag: (a.forensicTag as ExecutionAuditRecord['forensicTag']) || 'MONITORING',
      vixAtEntry: Number(a.vixAtEntry ?? 14),
      notes: String(a.notes || ''),
    };
  });

  // Reconstruct marketArchives with bars
  const marketArchives = archivesSnap.docs
    .map((d) => {
      const m = d.data() as Record<string, unknown>;
      return {
        meta: {
          dateIst: String(m.dateIst || d.id),
          barsRecorded: Number(m.barsRecorded ?? 0),
          expectedBars: Number(m.expectedBars ?? 75),
          completenessPct: Number(m.completenessPct ?? 0),
          spotClose: Number(m.spotClose ?? 0),
          avgVix: Number(m.avgVix ?? 14),
          approxBytes: Number(m.approxBytes ?? 0),
          storageKey: String(m.storageKey || `marketArchives/${d.id}`),
        },
        bars: Array.isArray(m.bars) ? m.bars : [],
      };
    })
    .filter((a) => a.bars.length > 0);

  const ledgerSnap = snapById.get('daily_ledger');
  const samplesSnap = snapById.get('live_samples');
  const eventsSnap = snapById.get('decision_events');
  const readinessSnap = snapById.get('readiness_state');
  const modelMetaSnap = snapById.get('model_meta');

  const idToken = await user.getIdToken();
  const res = await fetch('/api/state/cloud-hydrate', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${idToken}`,
    },
    body: JSON.stringify({
      dailyLedger: {
        dateIst: ledgerSnap?._dateIst ?? getTodayIstStringClient(),
        dailyCounters: ledgerSnap?.dailyCounters ?? undefined,
        audits,
      },
      liveSamples: Array.isArray(samplesSnap?.samples) ? samplesSnap.samples : [],
      decisionEvents: Array.isArray(eventsSnap?.events) ? eventsSnap.events : [],
      marketArchives,
      readinessState: readinessSnap ?? undefined,
      modelMeta: modelMetaSnap ?? undefined,
    }),
  });

  if (!res.ok) {
    return {
      ok: false,
      mergedAudits: 0,
      mergedSamples: 0,
      mergedEvents: 0,
      mergedArchiveBars: 0,
      activeModelVersion: 0,
    };
  }
  const json = (await res.json()) as {
    ok?: boolean;
    hydrated?: {
      mergedAudits: number;
      mergedSamples: number;
      mergedEvents: number;
      mergedArchiveBars: number;
      activeModelVersion: number;
    };
  };
  return {
    ok: Boolean(json.ok),
    mergedAudits: json.hydrated?.mergedAudits ?? 0,
    mergedSamples: json.hydrated?.mergedSamples ?? 0,
    mergedEvents: json.hydrated?.mergedEvents ?? 0,
    mergedArchiveBars: json.hydrated?.mergedArchiveBars ?? 0,
    activeModelVersion: json.hydrated?.activeModelVersion ?? 0,
  };
}

/**
 * Full Owner Cloud Vault Backup:
 * Fetches the authoritative server state via verified Firebase ID token and persists every
 * component (all audits, 5m archive bars, daily counters, live samples, decision events,
 * readiness state, and Champion model metadata) natively to Firestore!
 */
export async function syncFullCloudVaultBackup(user: User): Promise<boolean> {
  if (!isOwnerGoogleUser(user)) return false;
  try {
    const idToken = await user.getIdToken();
    const res = await fetch('/api/state/cloud-backup', {
      headers: { Authorization: `Bearer ${idToken}` },
    });
    if (!res.ok) return false;
    const backup = (await res.json()) as {
      ok?: boolean;
      modelMeta?: Record<string, unknown>;
      liveSamples?: Array<{ x35: number[]; y: 0 | 1; kind: 'LIVE_TRADE' | 'SHADOW_VETO' }>;
      dailyLedger?: {
        dateIst: string;
        dailyCounters: Record<string, unknown>;
        audits: ExecutionAuditRecord[];
      };
      decisionEvents?: Array<Record<string, unknown>>;
      marketArchives?: Array<{ meta: MarketArchiveMeta; bars: unknown[] }>;
      readinessState?: Record<string, unknown>;
    };
    if (!backup.ok) return false;

    const uid = user.uid;
    const dateIst = backup.dailyLedger?.dateIst || getTodayIstStringClient();
    const ops: Array<Promise<unknown>> = [];

    if (backup.modelMeta) {
      ops.push(
        syncRuntimeSnapshotToFirestore(
          uid,
          'model_meta',
          dateIst,
          Number(backup.modelMeta.version ?? 10),
          backup.modelMeta
        )
      );
    }

    if (backup.dailyLedger) {
      ops.push(
        syncRuntimeSnapshotToFirestore(
          uid,
          'daily_ledger',
          dateIst,
          backup.dailyLedger.audits?.length ?? 0,
          { dailyCounters: backup.dailyLedger.dailyCounters ?? {} }
        )
      );
      for (const audit of (backup.dailyLedger.audits ?? []).slice(0, 50)) {
        ops.push(syncExecutionAuditToFirestore(uid, audit));
      }
    }

    if (Array.isArray(backup.liveSamples) && backup.liveSamples.length > 0) {
      // Keep native array compact (< 200 samples) to stay well within 1 MB doc ceiling
      const compactSamples = backup.liveSamples.slice(-150).map((s) => ({
        x35: s.x35.map((n) => Number(Number(n).toFixed(4))),
        y: s.y,
        kind: s.kind,
      }));
      ops.push(
        syncRuntimeSnapshotToFirestore(uid, 'live_samples', dateIst, compactSamples.length, {
          samples: compactSamples,
        })
      );
    }

    if (Array.isArray(backup.decisionEvents) && backup.decisionEvents.length > 0) {
      ops.push(
        syncRuntimeSnapshotToFirestore(
          uid,
          'decision_events',
          dateIst,
          backup.decisionEvents.length,
          { events: backup.decisionEvents.slice(0, 30) }
        )
      );
    }

    if (backup.readinessState) {
      ops.push(
        syncRuntimeSnapshotToFirestore(uid, 'readiness_state', dateIst, 5, backup.readinessState)
      );
    }

    if (Array.isArray(backup.marketArchives)) {
      for (const arch of backup.marketArchives.slice(-5)) {
        if (arch?.meta?.dateIst) {
          ops.push(syncMarketArchiveToFirestore(uid, arch.meta, arch.bars));
        }
      }
    }

    await Promise.allSettled(ops);

    await fetch('/api/state/cloud-sync-ack', {
      method: 'POST',
      headers: { Authorization: `Bearer ${idToken}` },
    }).catch(() => undefined);

    return true;
  } catch (err) {
    console.warn('Cloud Vault full backup skipped:', err);
    return false;
  }
}

export async function runAutoCloudVaultSync(
  userId: string,
  overview: {
    mlSummary?: Parameters<typeof syncModelVaultToFirestore>[1];
    execution?: { audits?: ExecutionAuditRecord[] };
    recorder?: { archives?: MarketArchiveMeta[] };
    regimeStats?: RegimePerformanceDoc[];
  }
): Promise<void> {
  const tasks: Array<Promise<unknown>> = [];
  if (overview.mlSummary) {
    tasks.push(syncModelVaultToFirestore(userId, overview.mlSummary));
  }
  const audits = overview.execution?.audits ?? [];
  for (const a of audits.slice(0, 25)) {
    tasks.push(syncExecutionAuditToFirestore(userId, a));
  }
  const archives = overview.recorder?.archives ?? [];
  for (const arch of archives.slice(0, 5)) {
    tasks.push(syncMarketArchiveToFirestore(userId, arch));
  }
  if (overview.regimeStats && overview.regimeStats.length > 0) {
    tasks.push(syncRegimeStatsToFirestore(userId, overview.regimeStats));
  }
  await Promise.allSettled(tasks);
}

export const syncModelVaultV2ToFirestore = syncModelVaultToFirestore;
export const syncMarketArchiveMetaToFirestore = syncMarketArchiveToFirestore;

export const FAILOVER_BACKUP_TABLES = [
  'backup_users',
  'backup_user_preferences',
  'backup_orders_audit',
  'backup_position_adjustments',
  'backup_ai_decisions',
  'backup_counterfactual_outcomes',
  'backup_model_registry',
  'backup_market_bars_5m',
  'backup_user_usage_events',
] as const;

export type FailoverBackupTableName = (typeof FAILOVER_BACKUP_TABLES)[number];

export interface FailoverBackupHealthSummary {
  mirroredTablesCount: number;
  totalTables: number;
  totalBackedUpRows: number;
  lastMirroredAtIso: string | null;
  lastMirroredAtIst: string | null;
  tableCounts: Record<FailoverBackupTableName, number>;
  failoverActive: boolean;
}

/**
 * Mirrors all 9 canonical PostgreSQL tables asynchronously to Firebase Firestore failover collections
 * (`/users/{uid}/backup_<tableName>/latest`). Never reads them during normal PostgreSQL operation.
 */
export async function syncNineFailoverTablesToFirestore(
  user: User
): Promise<FailoverBackupHealthSummary | null> {
  if (!isOwnerGoogleUser(user)) return null;
  try {
    const idToken = await user.getIdToken();
    const res = await fetch('/api/db/failover-backup', {
      headers: { Authorization: `Bearer ${idToken}` },
    });
    if (!res.ok) return null;
    const json = (await res.json()) as {
      ok?: boolean;
      failoverBackup?: {
        snapshotDateIst: string;
        mirroredAtIso: string;
        mirroredAtIst: string;
      } & Partial<Record<FailoverBackupTableName, unknown[]>>;
    };
    const snap = json.failoverBackup;
    if (!json.ok || !snap) return null;

    const uid = user.uid;
    const dateIst = /^\d{4}-\d{2}-\d{2}$/.test(snap.snapshotDateIst)
      ? snap.snapshotDateIst
      : getTodayIstStringClient();
    const mirroredAtIso = String(snap.mirroredAtIso || new Date().toISOString()).slice(0, 40);

    const tableCounts = {} as Record<FailoverBackupTableName, number>;
    let mirroredTablesCount = 0;
    let totalBackedUpRows = 0;

    await Promise.all(
      FAILOVER_BACKUP_TABLES.map(async (tableName) => {
        const rawRows = Array.isArray(snap[tableName]) ? snap[tableName]! : [];
        const cleanRows = stripUndefinedDeep(rawRows.slice(0, 100));
        tableCounts[tableName] = cleanRows.length;
        totalBackedUpRows += cleanRows.length;

        const ref = doc(db, 'users', uid, tableName, 'latest');
        const existingSnap = await getDoc(ref);
        if (existingSnap.exists()) {
          await updateDoc(ref, {
            dateIst,
            rowCount: cleanRows.length,
            rows: cleanRows,
            mirroredAtIso,
            updatedAt: serverTimestamp(),
          });
        } else {
          await setDoc(ref, {
            userId: uid,
            tableName,
            dateIst,
            rowCount: cleanRows.length,
            rows: cleanRows,
            mirroredAtIso,
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          });
        }
        mirroredTablesCount += 1;
      })
    );

    return {
      mirroredTablesCount,
      totalTables: FAILOVER_BACKUP_TABLES.length,
      totalBackedUpRows,
      lastMirroredAtIso: mirroredAtIso,
      lastMirroredAtIst: snap.mirroredAtIst || null,
      tableCounts,
      failoverActive: false,
    };
  } catch (err) {
    console.warn('9-table Firebase failover mirror skipped:', err);
    return null;
  }
}

/**
 * Automatic Failover Reader: called ONLY when PostgreSQL is unreachable / DISCONNECTED.
 * Reads the 9 mirrored Firestore failover backup collections so the operator retains full visibility.
 */
export async function readNineFailoverTablesFromFirestore(user: User): Promise<{
  health: FailoverBackupHealthSummary;
  tables: Record<FailoverBackupTableName, unknown[]>;
} | null> {
  if (!isOwnerGoogleUser(user)) return null;
  try {
    const uid = user.uid;
    const tableCounts = {} as Record<FailoverBackupTableName, number>;
    const tables = {} as Record<FailoverBackupTableName, unknown[]>;
    let mirroredTablesCount = 0;
    let totalBackedUpRows = 0;
    let lastMirroredAtIso: string | null = null;

    await Promise.all(
      FAILOVER_BACKUP_TABLES.map(async (tableName) => {
        const ref = doc(db, 'users', uid, tableName, 'latest');
        const snap = await getDoc(ref);
        if (snap.exists()) {
          const data = snap.data() as {
            rows?: unknown[];
            rowCount?: number;
            mirroredAtIso?: string;
          };
          const rows = Array.isArray(data.rows) ? data.rows : [];
          tables[tableName] = rows;
          tableCounts[tableName] = rows.length;
          totalBackedUpRows += rows.length;
          mirroredTablesCount += 1;
          if (data.mirroredAtIso && (!lastMirroredAtIso || data.mirroredAtIso > lastMirroredAtIso)) {
            lastMirroredAtIso = data.mirroredAtIso;
          }
        } else {
          tables[tableName] = [];
          tableCounts[tableName] = 0;
        }
      })
    );

    return {
      health: {
        mirroredTablesCount,
        totalTables: FAILOVER_BACKUP_TABLES.length,
        totalBackedUpRows,
        lastMirroredAtIso,
        lastMirroredAtIst: null,
        tableCounts,
        failoverActive: true,
      },
      tables,
    };
  } catch (err) {
    console.warn('Failover backup read failed:', err);
    return null;
  }
}

export function trackUserUsageEvent(eventType: string, tabName?: string): void {
  try {
    void fetch('/api/usage/event', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        eventType,
        tabName: tabName ?? null,
        deviceHint: getDeviceHint(),
        sessionId: auth.currentUser?.uid?.slice(0, 24) || 'web',
      }),
    }).catch(() => undefined);
  } catch {
    // Non-fatal
  }
}



