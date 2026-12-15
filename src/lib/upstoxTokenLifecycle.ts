/**
 * PulseOptimus Prime (AstraQ Engine) — Upstox V3 Automated Token Lifecycle Manager.
 *
 * Whole-Day Persistence & Zero-Spam Approval Architecture:
 *  1. Persists every active daily Upstox token (with exact JWT `exp` / IST daily expiry,
 *     `status: 'ACTIVE' | 'INACTIVE'`, `tokenFingerprint`, and `lastRequestedIstDate`) to
 *     server-only Firestore (`/systemBrokerTokens/upstox_v3`) PLUS an atomic local disk
 *     cache (`.data/upstox-token-state.json`) so restarts/cold starts never lose the day's
 *     token or resend duplicate WhatsApp approval prompts.
 *  2. Reuses the persisted ACTIVE token for the entire trading day without requesting again.
 *  3. When a token expires (passes `expiresAtIso`) or fails a confirmed `/v2/user/profile`
 *     401 check, marks the persisted record `INACTIVE`, stops dead WS/REST loops cleanly,
 *     and dispatches AT MOST ONE new V3 approval request for that trading day.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getIstDateString, getIstTimeHHMM, isTradingDay } from '../core/sessionClock.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const UPSTOX_V3_TOKEN_REQUEST_BASE = 'https://api.upstox.com/v3/login/auth/token/request';
const UPSTOX_PROFILE_VERIFY_URL = 'https://api.upstox.com/v2/user/profile';
const DEFAULT_METADATA_TOKEN_URL =
  'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token';
const DEFAULT_FIRESTORE_API_BASE = 'https://firestore.googleapis.com/v1';

const SCHEDULE_CHECK_INTERVAL_MS = 60_000; // 60 seconds (low overhead)
const TOKEN_REQUEST_IST_MINUTES = 8 * 60 + 30; // 08:30 IST
const MARKET_CLOSE_IST_MINUTES = 15 * 60 + 30; // 15:30 IST
const EXPIRY_BUFFER_MS = 2 * 60 * 1000; // 2-minute safety buffer before expiry
const LOCAL_STATE_FILE = path.resolve(process.cwd(), '.data', 'upstox-token-state.json');

export type UpstoxTokenSource =
  | 'NONE'
  | 'ENV'
  | 'FIRESTORE_RESTORE'
  | 'DISK_RESTORE'
  | 'NOTIFIER_WEBHOOK'
  | 'MANUAL_HOT_RELOAD';

export type UpstoxTokenRecordStatus = 'ACTIVE' | 'INACTIVE' | 'NONE';

export interface UpstoxTokenRequestResult {
  ok: boolean;
  statusCode: number | null;
  message: string;
  requestedAtIso: string;
  authorizationExpiryIso: string | null;
  trigger: 'SCHEDULED_0830_IST' | 'WATCHDOG_401' | 'EXPIRY_ROLLOVER' | 'MANUAL';
  skippedReason?: string | null;
}

export interface UpstoxNotifierWebhookResult {
  ok: boolean;
  statusCode: number;
  message: string;
  expiresAtIso: string | null;
  firestorePersisted: boolean;
  wsReconnected: boolean;
  telegramSent: boolean;
}

export interface UpstoxLifecycleStatus {
  hasActiveToken: boolean;
  tokenStatus: UpstoxTokenRecordStatus;
  tokenSource: UpstoxTokenSource;
  tokenMasked: string | null;
  issuedIstDate: string | null;
  expiresAtIso: string | null;
  inactivatedAtIso: string | null;
  inactivatedReason: string | null;
  clientIdConfigured: boolean;
  clientSecretConfigured: boolean;
  notifierSecretConfigured: boolean;
  scheduledRequestTimeIst: string;
  lastRequestedIstDate: string | null;
  lastRequestedAtIso: string | null;
  pendingAuthorizationExpiryIso: string | null;
  lastRequestResult: UpstoxTokenRequestResult | null;
  lastWebhookReceivedAtIso: string | null;
  firestorePersistence: {
    projectId: string | null;
    databaseId: string;
    documentPath: string;
    lastPersistedAtIso: string | null;
    lastRestoredAtIso: string | null;
    status: 'READY' | 'PERSISTED' | 'RESTORED' | 'LOCAL_DISK_CACHE' | 'ERROR';
    detail: string;
  };
  watchdog401: {
    armed: boolean;
    cooldownMinutes: number;
    triggeredCount: number;
    last401AtIso: string | null;
    last401Source: string | null;
    last401Detail: string | null;
  };
}

export interface UpstoxTokenLifecycleDeps {
  onApplyHotReloadToken: (token: string, source: UpstoxTokenSource) => Promise<{ wsConnected: boolean }>;
  onTokenInvalidated?: (reason: string) => void;
  onNotifyTelegram: (args: {
    severity: 'INFO' | 'WARN' | 'CRITICAL';
    title: string;
    body: string;
  }) => Promise<boolean>;
  onRecordEvent?: (summary: string, detail: string) => void;
}

interface FirestoreConfigFile {
  projectId?: string;
  firestoreDatabaseId?: string;
}

interface PersistedTokenRecord {
  provider: 'UPSTOX_V3';
  status: UpstoxTokenRecordStatus;
  accessToken: string;
  tokenFingerprint: string;
  issuedIstDate: string;
  expiresAtIso: string;
  source: UpstoxTokenSource;
  inactivatedAtIso: string;
  inactivatedReason: string;
  lastRequestedIstDate: string;
  lastRequestedAtIso: string;
  pendingAuthorizationExpiryIso: string;
  updatedAtIso: string;
}

function loadFirebaseAppletConfig(): FirestoreConfigFile {
  try {
    const configPath = path.resolve(__dirname, '../../firebase-applet-config.json');
    if (fs.existsSync(configPath)) {
      return JSON.parse(fs.readFileSync(configPath, 'utf8')) as FirestoreConfigFile;
    }
  } catch {
    // Fallback to env vars
  }
  return {};
}

function maskToken(token: string | null): string | null {
  if (!token || token.length < 10) return null;
  return `${token.slice(0, 6)}…${token.slice(-4)}`;
}

function fingerprintToken(token: string | null): string | null {
  if (!token) return null;
  return crypto.createHash('sha256').update(token).digest('hex').slice(0, 16);
}

function normalizeValidToken(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.trim().replace(/^Bearer\s+/i, '').trim();
  if (cleaned.length < 16 || cleaned.length > 4096) return null;
  if (cleaned.startsWith('MY_') || /[\s\x00-\x1f\x7f]/.test(cleaned)) return null;
  return cleaned;
}

function parseExpiresAtIso(raw: unknown): string | null {
  if (raw === null || raw === undefined || raw === '') return null;
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    const ms = raw > 1e12 ? raw : raw * 1000;
    const dt = new Date(ms);
    return Number.isNaN(dt.getTime()) ? null : dt.toISOString();
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (/^\d{10,13}$/.test(trimmed)) {
      const num = Number(trimmed);
      const ms = trimmed.length >= 13 ? num : num * 1000;
      const dt = new Date(ms);
      return Number.isNaN(dt.getTime()) ? null : dt.toISOString();
    }
    const dt = new Date(trimmed);
    return Number.isNaN(dt.getTime()) ? null : dt.toISOString();
  }
  return null;
}

/**
 * Decodes JWT `exp` claim from Upstox access token without external dependencies.
 * Upstox tokens expire daily at 03:30 IST (encoded in the JWT `exp` field).
 */
function decodeJwtExpiryIso(token: string): string | null {
  try {
    const parts = token.split('.');
    if (parts.length !== 3) return null;
    const payloadJson = Buffer.from(parts[1], 'base64url').toString('utf8');
    const payload = JSON.parse(payloadJson) as { exp?: number };
    if (typeof payload.exp === 'number' && Number.isFinite(payload.exp) && payload.exp > 1_600_000_000) {
      return new Date(payload.exp * 1000).toISOString();
    }
  } catch {
    // Non-JWT token format; fall back to IST daily cutoff
  }
  return null;
}

/**
 * Computes Upstox's standard 1-day token expiry (next 03:30 IST = 22:00 UTC).
 */
function computeNextUpstoxDailyExpiryIso(now = new Date()): string {
  const candidate = new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 22, 0, 0, 0)
  );
  if (candidate.getTime() <= now.getTime() + 5 * 60 * 1000) {
    candidate.setUTCDate(candidate.getUTCDate() + 1);
  }
  return candidate.toISOString();
}

function resolveTokenExpiryIso(token: string, explicitRaw?: unknown): string {
  const explicit = parseExpiresAtIso(explicitRaw);
  if (explicit) return explicit;
  const jwtExp = decodeJwtExpiryIso(token);
  if (jwtExp) return jwtExp;
  return computeNextUpstoxDailyExpiryIso();
}

function isFutureIso(iso: string | null, bufferMs = 0): boolean {
  if (!iso) return false;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) && ms > Date.now() + bufferMs;
}

function timingSafeEqualStr(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export class UpstoxTokenLifecycleManager {
  private readonly deps: UpstoxTokenLifecycleDeps;
  private readonly projectId: string | null;
  private readonly databaseId: string;
  private readonly firestoreDocPath = 'systemBrokerTokens/upstox_v3';

  private activeToken: string | null = null;
  private tokenStatus: UpstoxTokenRecordStatus = 'NONE';
  private tokenSource: UpstoxTokenSource = 'NONE';
  private tokenFingerprint: string | null = null;
  private issuedIstDate: string | null = null;
  private expiresAtIso: string | null = null;
  private inactivatedAtIso: string | null = null;
  private inactivatedReason: string | null = null;
  private lastInactivatedFingerprint: string | null = null;

  private lastRequestedIstDate: string | null = null;
  private lastRequestedAtIso: string | null = null;
  private pendingAuthorizationExpiryIso: string | null = null;
  private lastRequestResult: UpstoxTokenRequestResult | null = null;
  private lastWebhookReceivedAtIso: string | null = null;
  private requestInFlight: Promise<UpstoxTokenRequestResult> | null = null;
  private verify401InFlight: Promise<boolean> | null = null;

  private lastPersistedAtIso: string | null = null;
  private lastRestoredAtIso: string | null = null;
  private firestoreStatus: UpstoxLifecycleStatus['firestorePersistence']['status'] = 'READY';
  private firestoreDetail = 'Initializing daily token vault';

  private watchdog401Count = 0;
  private last401AtIso: string | null = null;
  private last401Source: string | null = null;
  private last401Detail: string | null = null;

  private scheduleTimer: NodeJS.Timeout | null = null;
  private cachedAdcToken: { token: string; expiresAtMs: number } | null = null;

  constructor(deps: UpstoxTokenLifecycleDeps) {
    this.deps = deps;
    const fbCfg = loadFirebaseAppletConfig();
    this.projectId =
      (
        process.env.FIRESTORE_PROJECT_ID ||
        process.env.GOOGLE_CLOUD_PROJECT ||
        process.env.GCLOUD_PROJECT ||
        fbCfg.projectId ||
        ''
      ).trim() || null;
    this.databaseId =
      (
        process.env.FIRESTORE_DATABASE_ID ||
        fbCfg.firestoreDatabaseId ||
        'ai-studio-693e4edb-48d1-499e-9988-f76cf115c957'
      ).trim() || 'ai-studio-693e4edb-48d1-499e-9988-f76cf115c957';
  }

  private getClientId(): string {
    return (process.env.UPSTOX_API_KEY || process.env.UPSTOX_CLIENT_ID || '').trim();
  }

  private getClientSecret(): string {
    return (process.env.UPSTOX_API_SECRET || process.env.UPSTOX_CLIENT_SECRET || '').trim();
  }

  private getNotifierSecret(): string {
    return (process.env.UPSTOX_NOTIFIER_SECRET || '').trim();
  }

  /**
   * Returns the active token ONLY if it is still marked ACTIVE and not expired.
   */
  getActiveToken(): string | null {
    if (!this.activeToken || this.tokenStatus !== 'ACTIVE') return null;
    if (this.expiresAtIso && !isFutureIso(this.expiresAtIso, 5_000)) {
      return null;
    }
    return this.activeToken;
  }

  hasActiveToken(): boolean {
    return Boolean(this.getActiveToken());
  }

  private hasValidWholeDayToken(): boolean {
    return (
      Boolean(this.activeToken) &&
      this.tokenStatus === 'ACTIVE' &&
      isFutureIso(this.expiresAtIso, EXPIRY_BUFFER_MS)
    );
  }

  private hasPendingOrTodaysRequest(todayIst: string): boolean {
    if (this.lastRequestedIstDate === todayIst) return true;
    if (isFutureIso(this.pendingAuthorizationExpiryIso, 60_000)) return true;
    return false;
  }

  /**
   * Restores persisted token & daily request lock from Firestore / disk on boot,
   * validates ENV fallback against JWT expiry, marks expired tokens INACTIVE,
   * and starts the 60s expiry + 08:30 IST scheduler.
   */
  async start(): Promise<void> {
    await this.hydratePersistedStateOnBoot();

    if (!this.scheduleTimer) {
      this.scheduleTimer = setInterval(() => {
        void this.checkExpiryAndScheduledRequest();
      }, SCHEDULE_CHECK_INTERVAL_MS);
      this.scheduleTimer.unref();
    }

    // Immediate non-spam check on boot
    void this.checkExpiryAndScheduledRequest();
  }

  stop(): void {
    if (this.scheduleTimer) {
      clearInterval(this.scheduleTimer);
      this.scheduleTimer = null;
    }
  }

  /**
   * Marks the currently stored token INACTIVE across memory, Firestore, and local disk,
   * and disconnects dead Upstox streams so no 401 retry loops occur.
   */
  async markCurrentTokenInactive(reason: string): Promise<void> {
    const nowIso = new Date().toISOString();
    const prevFp = this.tokenFingerprint ?? fingerprintToken(this.activeToken);
    if (prevFp) {
      this.lastInactivatedFingerprint = prevFp;
    }

    this.activeToken = null;
    this.tokenStatus = 'INACTIVE';
    this.inactivatedAtIso = nowIso;
    this.inactivatedReason = reason;

    // Disconnect WS / REST pollers using the expired token immediately
    try {
      this.deps.onTokenInvalidated?.(reason);
    } catch {
      // ignore
    }

    await this.persistCurrentState();
    this.deps.onRecordEvent?.(
      'Upstox Token Marked Inactive',
      `Previous daily token expired/invalidated (${reason}). Waiting for a single new daily approval.`
    );
  }

  /**
   * Checks daily token expiry first (marking expired records INACTIVE), then ensures
   * AT MOST ONE approval request is ever triggered per trading day when no valid token exists.
   */
  private async checkExpiryAndScheduledRequest(): Promise<void> {
    // 1. If we hold an active token whose TTL has elapsed, mark it INACTIVE first
    if (this.tokenStatus === 'ACTIVE' && this.expiresAtIso && !isFutureIso(this.expiresAtIso, EXPIRY_BUFFER_MS)) {
      await this.markCurrentTokenInactive('EXPIRED_DAILY_TTL');
    }

    // 2. If we already have a valid whole-day token, NEVER send an approval request
    if (this.hasValidWholeDayToken()) {
      return;
    }

    const now = new Date();
    if (!isTradingDay(now)) return;
    const istDate = getIstDateString(now);
    const timeIst = getIstTimeHHMM(now);
    const [hh, mm] = timeIst.split(':').map(Number);
    const minsOfDay = hh * 60 + mm;

    if (minsOfDay < TOKEN_REQUEST_IST_MINUTES || minsOfDay >= MARKET_CLOSE_IST_MINUTES) {
      return;
    }

    // 3. Deduplicate: NEVER send a second automatic approval request on the same IST day
    if (this.hasPendingOrTodaysRequest(istDate)) {
      return;
    }

    if (!this.getClientId() || !this.getClientSecret()) {
      return;
    }

    await this.requestDailyTokenApproval('SCHEDULED_0830_IST');
  }

  async requestDailyTokenApproval(
    trigger: 'SCHEDULED_0830_IST' | 'WATCHDOG_401' | 'EXPIRY_ROLLOVER' | 'MANUAL',
    options?: { force?: boolean }
  ): Promise<UpstoxTokenRequestResult> {
    if (this.requestInFlight) {
      return this.requestInFlight;
    }

    const force = Boolean(options?.force);
    const todayIst = getIstDateString();

    // Automatic triggers NEVER spam if a valid token already exists OR a prompt was already sent today
    if (!force && trigger !== 'MANUAL') {
      if (this.hasValidWholeDayToken()) {
        return {
          ok: true,
          statusCode: 200,
          message: `Active Upstox token already valid until ${this.expiresAtIso} — skipped duplicate approval request.`,
          requestedAtIso: new Date().toISOString(),
          authorizationExpiryIso: this.pendingAuthorizationExpiryIso,
          trigger,
          skippedReason: 'ACTIVE_TOKEN_VALID',
        };
      }
      if (this.hasPendingOrTodaysRequest(todayIst)) {
        return {
          ok: true,
          statusCode: 200,
          message: `Approval request already sent for ${todayIst} — skipping duplicate WhatsApp prompt.`,
          requestedAtIso: this.lastRequestedAtIso ?? new Date().toISOString(),
          authorizationExpiryIso: this.pendingAuthorizationExpiryIso,
          trigger,
          skippedReason: 'ALREADY_REQUESTED_TODAY',
        };
      }
    }

    // Even for MANUAL clicks, prevent accidental spam if a valid whole-day token is active unless force=true
    if (trigger === 'MANUAL' && !force && this.hasValidWholeDayToken()) {
      const skipped: UpstoxTokenRequestResult = {
        ok: true,
        statusCode: 200,
        message: `Today's Upstox token (${maskToken(this.activeToken)}) is already ACTIVE until ${this.expiresAtIso}. No new WhatsApp prompt needed.`,
        requestedAtIso: new Date().toISOString(),
        authorizationExpiryIso: this.pendingAuthorizationExpiryIso,
        trigger,
        skippedReason: 'ACTIVE_TOKEN_VALID',
      };
      this.lastRequestResult = skipped;
      return skipped;
    }

    const work = (async (): Promise<UpstoxTokenRequestResult> => {
      const requestedAtIso = new Date().toISOString();
      const clientId = this.getClientId();
      const clientSecret = this.getClientSecret();

      if (!clientId || !clientSecret) {
        const result: UpstoxTokenRequestResult = {
          ok: false,
          statusCode: null,
          message:
            'UPSTOX_API_KEY and UPSTOX_API_SECRET must be configured in server Secrets to send a v3 approval request.',
          requestedAtIso,
          authorizationExpiryIso: null,
          trigger,
        };
        this.lastRequestResult = result;
        return result;
      }

      // Lock today's request date BEFORE calling Upstox and persist it so even concurrent cold starts never double-send
      this.lastRequestedIstDate = todayIst;
      this.lastRequestedAtIso = requestedAtIso;
      await this.persistCurrentState();

      const url = `${UPSTOX_V3_TOKEN_REQUEST_BASE}/${encodeURIComponent(clientId)}`;
      try {
        const res = await fetch(url, {
          method: 'POST',
          headers: {
            Accept: 'application/json',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ client_secret: clientSecret }),
          signal: AbortSignal.timeout(10_000),
        });

        const payload = (await res.json().catch(() => ({}))) as {
          status?: string;
          data?: {
            authorization_expiry?: string | number;
            notifier_url?: string;
          };
          errors?: Array<{ message?: string }>;
          message?: string;
        };

        const authExpiry =
          parseExpiresAtIso(payload?.data?.authorization_expiry) ??
          computeNextUpstoxDailyExpiryIso();
        const ok = res.ok && (payload?.status === 'success' || res.status === 200 || res.status === 201);
        const message = ok
          ? `Single daily Upstox V3 approval prompt sent (valid until ${authExpiry}).`
          : payload?.errors?.[0]?.message || payload?.message || `Upstox V3 token request returned HTTP ${res.status}`;

        const result: UpstoxTokenRequestResult = {
          ok,
          statusCode: res.status,
          message,
          requestedAtIso,
          authorizationExpiryIso: ok ? authExpiry : null,
          trigger,
        };
        this.lastRequestResult = result;
        if (ok) {
          this.pendingAuthorizationExpiryIso = authExpiry;
          await this.persistCurrentState();
        }

        this.deps.onRecordEvent?.(
          ok ? 'Upstox V3 Daily Approval Requested' : 'Upstox V3 Request Failed',
          `${trigger}: ${message}`
        );

        await this.deps.onNotifyTelegram({
          severity: ok ? 'INFO' : 'WARN',
          title:
            trigger === 'WATCHDOG_401'
              ? 'Upstox Token Expired — Approve Once on Phone'
              : 'Daily Upstox Token Approval Requested',
          body: message,
        });

        return result;
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Network error calling Upstox V3 token request';
        const result: UpstoxTokenRequestResult = {
          ok: false,
          statusCode: null,
          message: msg,
          requestedAtIso,
          authorizationExpiryIso: null,
          trigger,
        };
        this.lastRequestResult = result;
        this.deps.onRecordEvent?.('Upstox V3 Request Error', `${trigger}: ${msg}`);
        return result;
      }
    })();

    this.requestInFlight = work;
    try {
      return await work;
    } finally {
      this.requestInFlight = null;
    }
  }

  /**
   * Component 2: Upstox Notifier Webhook Handler.
   * Persists the approved daily token as ACTIVE for the whole trading day and hot-reloads live streams.
   */
  async handleNotifierWebhook(args: {
    body: Record<string, unknown>;
    providedSecret?: string | null;
  }): Promise<UpstoxNotifierWebhookResult> {
    const expectedSecret = this.getNotifierSecret();
    if (expectedSecret) {
      const supplied = (args.providedSecret ?? '').trim();
      if (!supplied || !timingSafeEqualStr(supplied, expectedSecret)) {
        return {
          ok: false,
          statusCode: 401,
          message: 'Invalid or missing Upstox notifier webhook secret.',
          expiresAtIso: null,
          firestorePersisted: false,
          wsReconnected: false,
          telegramSent: false,
        };
      }
    }

    const body = args.body ?? {};
    const configuredClientId = this.getClientId();
    const payloadClientId =
      typeof body.client_id === 'string'
        ? body.client_id.trim()
        : typeof body.clientId === 'string'
        ? body.clientId.trim()
        : '';

    if (configuredClientId && payloadClientId && payloadClientId !== configuredClientId) {
      return {
        ok: false,
        statusCode: 403,
        message: 'Webhook client_id does not match configured UPSTOX_API_KEY.',
        expiresAtIso: null,
        firestorePersisted: false,
        wsReconnected: false,
        telegramSent: false,
      };
    }

    const token = normalizeValidToken(body.access_token ?? body.accessToken);
    if (!token) {
      return {
        ok: false,
        statusCode: 400,
        message: 'Webhook payload must include a valid access_token string.',
        expiresAtIso: null,
        firestorePersisted: false,
        wsReconnected: false,
        telegramSent: false,
      };
    }

    const expiresAtIso = resolveTokenExpiryIso(token, body.expires_at ?? body.expiresAt);

    this.lastWebhookReceivedAtIso = new Date().toISOString();
    return this.applyAndPersistToken({
      token,
      expiresAtIso,
      source: 'NOTIFIER_WEBHOOK',
      sendTelegram: true,
    });
  }

  /**
   * Atomic hot-reload + whole-day ACTIVE token persistence (Firestore + local disk cache).
   */
  async applyAndPersistToken(args: {
    token: string;
    expiresAtIso?: string | null;
    source: UpstoxTokenSource;
    sendTelegram?: boolean;
  }): Promise<UpstoxNotifierWebhookResult> {
    const cleanToken = normalizeValidToken(args.token);
    if (!cleanToken) {
      return {
        ok: false,
        statusCode: 400,
        message: 'Invalid Upstox access token format.',
        expiresAtIso: null,
        firestorePersisted: false,
        wsReconnected: false,
        telegramSent: false,
      };
    }

    const expiresAtIso = resolveTokenExpiryIso(cleanToken, args.expiresAtIso);
    const todayIst = getIstDateString();

    this.activeToken = cleanToken;
    this.tokenStatus = 'ACTIVE';
    this.tokenSource = args.source;
    this.tokenFingerprint = fingerprintToken(cleanToken);
    this.issuedIstDate = todayIst;
    this.expiresAtIso = expiresAtIso;
    this.inactivatedAtIso = null;
    this.inactivatedReason = null;
    this.lastRequestedIstDate = todayIst;
    this.pendingAuthorizationExpiryIso = null;
    process.env.UPSTOX_ACCESS_TOKEN = cleanToken;

    let wsReconnected = false;
    try {
      const reloadRes = await this.deps.onApplyHotReloadToken(cleanToken, args.source);
      wsReconnected = reloadRes.wsConnected;
    } catch {
      wsReconnected = false;
    }

    const firestorePersisted = await this.persistCurrentState();

    this.deps.onRecordEvent?.(
      'Upstox Daily Token Active',
      `Persisted ACTIVE for ${todayIst} (${args.source}) · WS ${
        wsReconnected ? 'Live' : 'Armed'
      } · Valid until ${expiresAtIso}`
    );

    let telegramSent = false;
    if (args.sendTelegram !== false) {
      telegramSent = await this.deps.onNotifyTelegram({
        severity: 'INFO',
        title: 'Upstox Daily Token Persisted & Active',
        body: `AstraQ loaded active Upstox token (${maskToken(cleanToken)}) for the full day. Valid until: ${expiresAtIso} · Persisted: ${
          firestorePersisted ? 'Firestore + Disk' : 'Local Disk Cache'
        }.`,
      });
    }

    return {
      ok: true,
      statusCode: 200,
      message: `Upstox daily token persisted ACTIVE until ${expiresAtIso}.`,
      expiresAtIso,
      firestorePersisted,
      wsReconnected,
      telegramSent,
    };
  }

  /**
   * Verifies via Upstox `/v2/user/profile` whether the token is genuinely expired/revoked
   * before marking it INACTIVE — preventing transient endpoint 401s from causing WhatsApp spam.
   */
  private async confirmTokenIsUnauthorized(token: string): Promise<boolean> {
    if (this.verify401InFlight) {
      return this.verify401InFlight;
    }
    const check = (async (): Promise<boolean> => {
      try {
        const res = await fetch(UPSTOX_PROFILE_VERIFY_URL, {
          method: 'GET',
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: 'application/json',
          },
          signal: AbortSignal.timeout(5_000),
        });
        if (res.status === 401) return true;
        if (res.ok) return false;
        // On non-401 (e.g. 5xx/429), do not falsely kill a valid daily token
        return false;
      } catch {
        // Network hiccup — do not falsely invalidate active token
        return false;
      }
    })();

    this.verify401InFlight = check;
    try {
      return await check;
    } finally {
      this.verify401InFlight = null;
    }
  }

  /**
   * Component 3: Non-Spam 401 Unauthorized Watchdog.
   * Confirms expiry, marks the persisted token record INACTIVE, stops dead polling loops,
   * and triggers AT MOST ONE replacement approval request for the day.
   */
  async reportUnauthorized401(
    source: string,
    detail: string,
    failedToken?: string | null
  ): Promise<{
    acted: boolean;
    cooldownSkipped: boolean;
    retriggerResult: UpstoxTokenRequestResult | null;
  }> {
    const nowIso = new Date().toISOString();
    this.watchdog401Count += 1;
    this.last401AtIso = nowIso;
    this.last401Source = source;
    this.last401Detail = detail.slice(0, 240);

    // 1. Ignore stale 401 from an older token that has already been replaced
    if (failedToken && this.activeToken && failedToken !== this.activeToken) {
      return { acted: false, cooldownSkipped: true, retriggerResult: null };
    }

    // 2. If token is already marked INACTIVE and today's prompt was already sent, do NOT re-spam
    const todayIst = getIstDateString();
    if (this.tokenStatus === 'INACTIVE' && this.hasPendingOrTodaysRequest(todayIst)) {
      return { acted: false, cooldownSkipped: true, retriggerResult: null };
    }

    // 3. Double-check active token against /v2/user/profile so transient errors never trigger WhatsApp spam
    const tokenToCheck = failedToken ?? this.activeToken;
    if (tokenToCheck) {
      const confirmedDead = await this.confirmTokenIsUnauthorized(tokenToCheck);
      if (!confirmedDead) {
        return { acted: false, cooldownSkipped: true, retriggerResult: null };
      }
    }

    // 4. Mark expired token INACTIVE and stop dead Upstox polling loops immediately
    await this.markCurrentTokenInactive(`UPSTOX_401_${source}`);

    // 5. Only request a fresh approval if we haven't already requested one today
    if (this.hasPendingOrTodaysRequest(todayIst)) {
      this.deps.onRecordEvent?.(
        '401 Watchdog — Prompt Already Pending',
        `${source}: Token marked INACTIVE. Skipping duplicate WhatsApp prompt (already requested for ${todayIst}).`
      );
      return { acted: true, cooldownSkipped: true, retriggerResult: null };
    }

    await this.deps.onNotifyTelegram({
      severity: 'CRITICAL',
      title: `Upstox Token Expired (${source})`,
      body: `Token marked INACTIVE after confirmed 401. Sending a single Upstox V3 phone approval request now.`,
    });

    const retriggerResult = await this.requestDailyTokenApproval('WATCHDOG_401');
    return { acted: true, cooldownSkipped: false, retriggerResult };
  }

  // --- Persistence Layer (Firestore Primary + Atomic Local Disk Fallback) ---

  private buildPersistedPayload(): PersistedTokenRecord {
    return {
      provider: 'UPSTOX_V3',
      status: this.tokenStatus,
      accessToken: this.tokenStatus === 'ACTIVE' && this.activeToken ? this.activeToken : '',
      tokenFingerprint: this.tokenFingerprint ?? this.lastInactivatedFingerprint ?? '',
      issuedIstDate: this.issuedIstDate ?? '',
      expiresAtIso: this.expiresAtIso ?? '',
      source: this.tokenSource,
      inactivatedAtIso: this.inactivatedAtIso ?? '',
      inactivatedReason: this.inactivatedReason ?? '',
      lastRequestedIstDate: this.lastRequestedIstDate ?? '',
      lastRequestedAtIso: this.lastRequestedAtIso ?? '',
      pendingAuthorizationExpiryIso: this.pendingAuthorizationExpiryIso ?? '',
      updatedAtIso: new Date().toISOString(),
    };
  }

  private writeLocalDiskState(rec: PersistedTokenRecord): boolean {
    try {
      const dir = path.dirname(LOCAL_STATE_FILE);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
      const tmp = `${LOCAL_STATE_FILE}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(rec, null, 2), { encoding: 'utf8', mode: 0o600 });
      fs.renameSync(tmp, LOCAL_STATE_FILE);
      return true;
    } catch {
      return false;
    }
  }

  private readLocalDiskState(): PersistedTokenRecord | null {
    try {
      if (!fs.existsSync(LOCAL_STATE_FILE)) return null;
      const parsed = JSON.parse(fs.readFileSync(LOCAL_STATE_FILE, 'utf8')) as Partial<PersistedTokenRecord>;
      if (!parsed || typeof parsed !== 'object') return null;
      return {
        provider: 'UPSTOX_V3',
        status:
          parsed.status === 'ACTIVE' || parsed.status === 'INACTIVE' ? parsed.status : 'NONE',
        accessToken: typeof parsed.accessToken === 'string' ? parsed.accessToken : '',
        tokenFingerprint: typeof parsed.tokenFingerprint === 'string' ? parsed.tokenFingerprint : '',
        issuedIstDate: typeof parsed.issuedIstDate === 'string' ? parsed.issuedIstDate : '',
        expiresAtIso: typeof parsed.expiresAtIso === 'string' ? parsed.expiresAtIso : '',
        source: (parsed.source as UpstoxTokenSource) || 'NONE',
        inactivatedAtIso: typeof parsed.inactivatedAtIso === 'string' ? parsed.inactivatedAtIso : '',
        inactivatedReason: typeof parsed.inactivatedReason === 'string' ? parsed.inactivatedReason : '',
        lastRequestedIstDate:
          typeof parsed.lastRequestedIstDate === 'string' ? parsed.lastRequestedIstDate : '',
        lastRequestedAtIso:
          typeof parsed.lastRequestedAtIso === 'string' ? parsed.lastRequestedAtIso : '',
        pendingAuthorizationExpiryIso:
          typeof parsed.pendingAuthorizationExpiryIso === 'string'
            ? parsed.pendingAuthorizationExpiryIso
            : '',
        updatedAtIso: typeof parsed.updatedAtIso === 'string' ? parsed.updatedAtIso : '',
      };
    } catch {
      return null;
    }
  }

  private async resolveCloudRunAdcToken(): Promise<string | null> {
    if (this.cachedAdcToken && Date.now() < this.cachedAdcToken.expiresAtMs) {
      return this.cachedAdcToken.token;
    }
    try {
      const res = await fetch(DEFAULT_METADATA_TOKEN_URL, {
        method: 'GET',
        headers: { 'Metadata-Flavor': 'Google' },
        signal: AbortSignal.timeout(1_500),
      });
      if (!res.ok) return null;
      const body = (await res.json()) as { access_token?: string; expires_in?: number };
      if (!body.access_token) return null;
      const ttlMs = Math.max(60_000, Number(body.expires_in ?? 300) * 1000 - 60_000);
      this.cachedAdcToken = { token: body.access_token, expiresAtMs: Date.now() + ttlMs };
      return body.access_token;
    } catch {
      return null;
    }
  }

  private getFirestoreDocumentUrl(): string | null {
    if (!this.projectId) return null;
    return `${DEFAULT_FIRESTORE_API_BASE}/projects/${encodeURIComponent(
      this.projectId
    )}/databases/${encodeURIComponent(this.databaseId)}/documents/${this.firestoreDocPath}`;
  }

  private async persistCurrentState(): Promise<boolean> {
    const payload = this.buildPersistedPayload();
    const diskOk = this.writeLocalDiskState(payload);

    const docUrl = this.getFirestoreDocumentUrl();
    const adc = docUrl ? await this.resolveCloudRunAdcToken() : null;
    if (!docUrl || !adc) {
      this.lastPersistedAtIso = payload.updatedAtIso;
      this.firestoreStatus = 'LOCAL_DISK_CACHE';
      this.firestoreDetail = diskOk
        ? `Persisted ${payload.status} state to local cache (Firestore auto-activates on Cloud Run)`
        : 'Held in server memory';
      return false;
    }

    try {
      const res = await fetch(docUrl, {
        method: 'PATCH',
        headers: {
          Authorization: `Bearer ${adc}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          fields: {
            provider: { stringValue: payload.provider },
            status: { stringValue: payload.status },
            accessToken: { stringValue: payload.accessToken },
            tokenFingerprint: { stringValue: payload.tokenFingerprint },
            issuedIstDate: { stringValue: payload.issuedIstDate },
            expiresAtIso: { stringValue: payload.expiresAtIso },
            source: { stringValue: payload.source },
            inactivatedAtIso: { stringValue: payload.inactivatedAtIso },
            inactivatedReason: { stringValue: payload.inactivatedReason },
            lastRequestedIstDate: { stringValue: payload.lastRequestedIstDate },
            lastRequestedAtIso: { stringValue: payload.lastRequestedAtIso },
            pendingAuthorizationExpiryIso: { stringValue: payload.pendingAuthorizationExpiryIso },
            updatedAtIso: { stringValue: payload.updatedAtIso },
          },
        }),
        signal: AbortSignal.timeout(5_000),
      });
      if (!res.ok) {
        this.firestoreStatus = diskOk ? 'LOCAL_DISK_CACHE' : 'ERROR';
        this.firestoreDetail = `Firestore HTTP ${res.status} — saved safely to local cache`;
        return false;
      }
      this.lastPersistedAtIso = payload.updatedAtIso;
      this.firestoreStatus = 'PERSISTED';
      this.firestoreDetail = `Saved ${payload.status} token record to ${this.firestoreDocPath}`;
      return true;
    } catch (err) {
      this.firestoreStatus = diskOk ? 'LOCAL_DISK_CACHE' : 'ERROR';
      this.firestoreDetail = err instanceof Error ? err.message : 'Firestore persist failed';
      return false;
    }
  }

  private async readFirestoreRecord(): Promise<PersistedTokenRecord | null> {
    const docUrl = this.getFirestoreDocumentUrl();
    if (!docUrl) return null;
    const adc = await this.resolveCloudRunAdcToken();
    if (!adc) return null;

    try {
      const res = await fetch(docUrl, {
        method: 'GET',
        headers: { Authorization: `Bearer ${adc}` },
        signal: AbortSignal.timeout(4_000),
      });
      if (res.status === 404 || !res.ok) return null;

      const doc = (await res.json()) as {
        fields?: Record<string, { stringValue?: string }>;
      };
      const f = doc?.fields ?? {};
      const statusRaw = f.status?.stringValue;
      const accessToken = f.accessToken?.stringValue ?? '';
      return {
        provider: 'UPSTOX_V3',
        status:
          statusRaw === 'ACTIVE' || statusRaw === 'INACTIVE'
            ? statusRaw
            : accessToken
            ? 'ACTIVE'
            : 'NONE',
        accessToken,
        tokenFingerprint: f.tokenFingerprint?.stringValue ?? '',
        issuedIstDate: f.issuedIstDate?.stringValue ?? f.istDate?.stringValue ?? '',
        expiresAtIso: f.expiresAtIso?.stringValue ?? '',
        source: (f.source?.stringValue as UpstoxTokenSource) || 'FIRESTORE_RESTORE',
        inactivatedAtIso: f.inactivatedAtIso?.stringValue ?? '',
        inactivatedReason: f.inactivatedReason?.stringValue ?? '',
        lastRequestedIstDate: f.lastRequestedIstDate?.stringValue ?? '',
        lastRequestedAtIso: f.lastRequestedAtIso?.stringValue ?? '',
        pendingAuthorizationExpiryIso: f.pendingAuthorizationExpiryIso?.stringValue ?? '',
        updatedAtIso: f.updatedAtIso?.stringValue ?? '',
      };
    } catch {
      return null;
    }
  }

  private async hydratePersistedStateOnBoot(): Promise<void> {
    const fsRecord = await this.readFirestoreRecord();
    const diskRecord = this.readLocalDiskState();

    // Pick whichever persisted record is fresher
    let persisted: PersistedTokenRecord | null = null;
    let restoredFrom: 'FIRESTORE_RESTORE' | 'DISK_RESTORE' = 'FIRESTORE_RESTORE';
    if (fsRecord && diskRecord) {
      const fsMs = Date.parse(fsRecord.updatedAtIso || '') || 0;
      const diskMs = Date.parse(diskRecord.updatedAtIso || '') || 0;
      if (diskMs > fsMs) {
        persisted = diskRecord;
        restoredFrom = 'DISK_RESTORE';
      } else {
        persisted = fsRecord;
        restoredFrom = 'FIRESTORE_RESTORE';
      }
    } else if (fsRecord) {
      persisted = fsRecord;
      restoredFrom = 'FIRESTORE_RESTORE';
    } else if (diskRecord) {
      persisted = diskRecord;
      restoredFrom = 'DISK_RESTORE';
    }

    // 1. Always restore daily request deduplication state & inactive fingerprint first
    if (persisted) {
      this.lastRequestedIstDate = persisted.lastRequestedIstDate || null;
      this.lastRequestedAtIso = persisted.lastRequestedAtIso || null;
      this.pendingAuthorizationExpiryIso = parseExpiresAtIso(persisted.pendingAuthorizationExpiryIso);
      if (persisted.status === 'INACTIVE' && persisted.tokenFingerprint) {
        this.lastInactivatedFingerprint = persisted.tokenFingerprint;
        this.tokenStatus = 'INACTIVE';
        this.inactivatedAtIso = persisted.inactivatedAtIso || null;
        this.inactivatedReason = persisted.inactivatedReason || 'EXPIRED';
      }

      const storedToken = normalizeValidToken(persisted.accessToken);
      if (persisted.status === 'ACTIVE' && storedToken) {
        const storedExpiry = resolveTokenExpiryIso(storedToken, persisted.expiresAtIso);
        if (isFutureIso(storedExpiry, EXPIRY_BUFFER_MS)) {
          this.activeToken = storedToken;
          this.tokenStatus = 'ACTIVE';
          this.tokenSource = restoredFrom;
          this.tokenFingerprint = persisted.tokenFingerprint || fingerprintToken(storedToken);
          this.issuedIstDate = persisted.issuedIstDate || getIstDateString();
          this.expiresAtIso = storedExpiry;
          this.inactivatedAtIso = null;
          this.inactivatedReason = null;
          this.lastRestoredAtIso = new Date().toISOString();
          this.firestoreStatus =
            restoredFrom === 'FIRESTORE_RESTORE' ? 'RESTORED' : 'LOCAL_DISK_CACHE';
          this.firestoreDetail =
            restoredFrom === 'FIRESTORE_RESTORE'
              ? `Restored ACTIVE daily token from ${this.firestoreDocPath}`
              : 'Restored ACTIVE daily token from local cache';
          process.env.UPSTOX_ACCESS_TOKEN = storedToken;
          return;
        }

        // Persisted ACTIVE token has now expired — mark it INACTIVE immediately
        this.tokenFingerprint = persisted.tokenFingerprint || fingerprintToken(storedToken);
        this.expiresAtIso = storedExpiry;
        await this.markCurrentTokenInactive('EXPIRED_DAILY_TTL');
      }
    }

    // 2. Check ENV token (UPSTOX_ACCESS_TOKEN) — adopt ONLY if not expired and not already marked INACTIVE
    const envToken = normalizeValidToken(process.env.UPSTOX_ACCESS_TOKEN);
    if (envToken) {
      const envFp = fingerprintToken(envToken);
      const envExpiry = resolveTokenExpiryIso(envToken);

      if (envFp && envFp === this.lastInactivatedFingerprint) {
        this.firestoreDetail = 'ENV token matches previously expired/inactive record — waiting for fresh daily token';
        return;
      }

      if (!isFutureIso(envExpiry, EXPIRY_BUFFER_MS)) {
        this.tokenFingerprint = envFp;
        this.expiresAtIso = envExpiry;
        await this.markCurrentTokenInactive('ENV_TOKEN_EXPIRED');
        return;
      }

      // Valid fresh ENV token -> persist as ACTIVE for the entire trading day so zero WhatsApp requests fire!
      const todayIst = getIstDateString();
      this.activeToken = envToken;
      this.tokenStatus = 'ACTIVE';
      this.tokenSource = 'ENV';
      this.tokenFingerprint = envFp;
      this.issuedIstDate = todayIst;
      this.expiresAtIso = envExpiry;
      this.inactivatedAtIso = null;
      this.inactivatedReason = null;
      this.lastRequestedIstDate = todayIst;
      await this.persistCurrentState();
    } else if (!persisted) {
      this.firestoreStatus = 'READY';
      this.firestoreDetail = 'Ready — persists first daily Upstox token for the entire session';
    }
  }

  getStatus(): UpstoxLifecycleStatus {
    const active = this.getActiveToken();
    return {
      hasActiveToken: Boolean(active),
      tokenStatus: active ? 'ACTIVE' : this.tokenStatus,
      tokenSource: this.tokenSource,
      tokenMasked: maskToken(active),
      issuedIstDate: this.issuedIstDate,
      expiresAtIso: this.expiresAtIso,
      inactivatedAtIso: this.inactivatedAtIso,
      inactivatedReason: this.inactivatedReason,
      clientIdConfigured: Boolean(this.getClientId()),
      clientSecretConfigured: Boolean(this.getClientSecret()),
      notifierSecretConfigured: Boolean(this.getNotifierSecret()),
      scheduledRequestTimeIst: '08:30 IST (Max 1/Day)',
      lastRequestedIstDate: this.lastRequestedIstDate,
      lastRequestedAtIso: this.lastRequestedAtIso,
      pendingAuthorizationExpiryIso: this.pendingAuthorizationExpiryIso,
      lastRequestResult: this.lastRequestResult,
      lastWebhookReceivedAtIso: this.lastWebhookReceivedAtIso,
      firestorePersistence: {
        projectId: this.projectId,
        databaseId: this.databaseId,
        documentPath: this.firestoreDocPath,
        lastPersistedAtIso: this.lastPersistedAtIso,
        lastRestoredAtIso: this.lastRestoredAtIso,
        status: this.firestoreStatus,
        detail: this.firestoreDetail,
      },
      watchdog401: {
        armed: true,
        cooldownMinutes: 1440, // Strict once-per-day non-spam guarantee
        triggeredCount: this.watchdog401Count,
        last401AtIso: this.last401AtIso,
        last401Source: this.last401Source,
        last401Detail: this.last401Detail,
      },
    };
  }
}
