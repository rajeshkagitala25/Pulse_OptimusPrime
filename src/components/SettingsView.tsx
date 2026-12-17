import React, { useCallback, useEffect, useMemo, useState } from 'react';
import type { User } from 'firebase/auth';
import {
  Activity,
  CheckCircle2,
  Clock,
  CloudUpload,
  Copy,
  Database,
  Download,
  Eye,
  HardDrive,
  KeyRound,
  Lock,
  PauseCircle,
  Radio,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Table2,
  UserCheck,
  XCircle,
} from 'lucide-react';
import type { ExecutionMode } from '../lib/hybridBrainTypes.ts';
import {
  authFetch,
  FAILOVER_BACKUP_TABLES,
  isOwnerGoogleUser,
  type FailoverBackupHealthSummary,
  type UserSsoProfileRecord,
} from '../lib/firebaseClient.ts';

export interface LiveRiskSettingsPayload {
  executionMode: ExecutionMode;
  paperMode: boolean;
  liveBrokerDispatchEnabled: boolean;
  defaultCapitalInr: number;
  riskPerTradePct: number;
  maxDailyLossPct: number;
  maxConsecutiveSl: number;
  maxConsecutiveSlippageBreaches: number;
  maxSlippageBreachPct: number;
  bootLockedToPaper: boolean;
  readOnlyLocked?: boolean;
}

export interface UpstoxLifecyclePayload {
  tokenStatus: 'ACTIVE' | 'EXPIRED' | 'PENDING_APPROVAL' | 'UNCONFIGURED';
  hasActiveToken: boolean;
  tokenSource: 'NONE' | 'ENV_SECRET' | 'FIRESTORE_PERSISTED' | 'NOTIFIER_WEBHOOK';
  maskedTokenPreview: string | null;
  lastUpdatedAtIso: string | null;
  expiresAtIso: string | null;
  expiryIstLabel: string | null;
  lastRequestAttemptAtIso: string | null;
  lastRequestTrigger: 'SCHEDULER_0830' | 'MANUAL' | 'WATCHDOG_401' | null;
  lastRequestStatus: 'IDLE' | 'REQUESTED' | 'ERROR' | 'SKIPPED_ACTIVE';
  lastRequestMessage: string;
  lastWebhookReceivedAtIso: string | null;
  notifierWebhookPath: string;
  webhookSecretConfigured: boolean;
  upstoxApiKeyConfigured: boolean;
  upstoxApiSecretConfigured: boolean;
  autoScheduleIst: string;
  nextScheduledRequestIst: string;
  last401DetectedAtIso: string | null;
  consecutive401Count: number;
  firestorePersistence: {
    projectId: string;
    databaseId: string;
    status: 'PERSISTED' | 'RESTORED' | 'UNAVAILABLE_LOCAL_ONLY' | 'ERROR';
    lastError: string | null;
  };
}

export interface SecretsPresencePayload {
  geminiApiKey: boolean;
  upstoxApiKey: boolean;
  upstoxApiSecret: boolean;
  upstoxAccessToken: boolean;
  upstoxNotifierSecret: boolean;
  telegramBotToken: boolean;
  telegramChatId: boolean;
  cloudSqlPostgres?: boolean;
}

interface PostgresTableMetric {
  tableName: string;
  label: string;
  category?: 'CANONICAL' | 'LIFECYCLE' | 'OPERATIONAL';
  rowCount: number;
  activeCount?: number | null;
  staleCount?: number | null;
  totalBytes: number;
  prettySize: string;
  lastUpdatedIso: string | null;
}

interface UpstoxFeedPauseInfo {
  open: boolean;
  isWeekend?: boolean;
  isHoliday?: boolean;
  reason: string;
  pauseWindowLabel?: string;
  nextResumeIstLabel: string | null;
  currentDateIst?: string;
  currentTimeIst?: string;
}

interface PostgresConnectivityReport {
  configured: boolean;
  connected: boolean;
  status: 'CONNECTED' | 'DISCONNECTED' | 'UNCONFIGURED';
  edition: string;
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

interface SettingsViewProps {
  settings: LiveRiskSettingsPayload | null;
  upstoxLifecycle: UpstoxLifecyclePayload | null;
  secretsConfigured: SecretsPresencePayload | null;
  ssoProfile: UserSsoProfileRecord | null;
  user?: User | null;
  failoverHealth?: FailoverBackupHealthSummary | null;
  failoverActive?: boolean;
  onMirrorFailoverNow?: () => Promise<FailoverBackupHealthSummary | null>;
  onRequestSso?: () => Promise<void> | void;
  onUpdated?: () => Promise<void> | void;
}

type TableCategoryFilter = 'ALL' | 'CANONICAL' | 'LIFECYCLE' | 'OPERATIONAL';

function formatCellPreview(val: unknown): string {
  if (val === null || val === undefined) return '—';
  if (typeof val === 'number') {
    return Number.isInteger(val) ? String(val) : val.toFixed(2);
  }
  if (typeof val === 'boolean') return val ? 'true' : 'false';
  if (typeof val === 'string') return val.length > 64 ? `${val.slice(0, 61)}…` : val;
  try {
    const s = JSON.stringify(val);
    return s.length > 64 ? `${s.slice(0, 61)}…` : s;
  } catch {
    return '[object]';
  }
}

export const SettingsView: React.FC<SettingsViewProps> = ({
  settings,
  upstoxLifecycle,
  secretsConfigured,
  ssoProfile,
  user = null,
  failoverHealth = null,
  failoverActive = false,
  onMirrorFailoverNow,
  onRequestSso,
}) => {
  const [copiedWebhook, setCopiedWebhook] = useState<boolean>(false);

  // Real live Cloud SQL PostgreSQL Connectivity & Data Utility State
  const [pgReport, setPgReport] = useState<PostgresConnectivityReport | null>(null);
  const [upstoxPause, setUpstoxPause] = useState<UpstoxFeedPauseInfo | null>(null);
  const [pgLoading, setPgLoading] = useState<boolean>(true);
  const [pgSyncing, setPgSyncing] = useState<boolean>(false);
  const [pgExporting, setPgExporting] = useState<boolean>(false);
  const [failoverMirroring, setFailoverMirroring] = useState<boolean>(false);
  const [pgNotice, setPgNotice] = useState<{ tone: 'ok' | 'warn'; text: string } | null>(null);
  const [tableCategory, setTableCategory] = useState<TableCategoryFilter>('ALL');

  // Table Inspector State
  const [inspectTable, setInspectTable] = useState<string | null>(null);
  const [inspectRows, setInspectRows] = useState<Array<Record<string, unknown>>>([]);
  const [inspectLoading, setInspectLoading] = useState<boolean>(false);
  const [inspectError, setInspectError] = useState<string | null>(null);

  const isOwner = isOwnerGoogleUser(user);

  const fetchPgStatus = useCallback(async (showSpinner = true) => {
    if (showSpinner) setPgLoading(true);
    try {
      const res = await fetch('/api/db/status');
      const json = (await res.json()) as {
        ok?: boolean;
        postgres?: PostgresConnectivityReport;
        upstoxFeedPause?: UpstoxFeedPauseInfo;
        error?: string;
      };
      if (json.ok && json.postgres) {
        setPgReport(json.postgres);
        if (json.upstoxFeedPause) {
          setUpstoxPause(json.upstoxFeedPause);
        }
      } else {
        setPgNotice({
          tone: 'warn',
          text: json.error || 'Unable to fetch PostgreSQL connectivity telemetry.',
        });
      }
    } catch {
      setPgNotice({
        tone: 'warn',
        text: 'Network error while querying PostgreSQL status endpoint.',
      });
    } finally {
      setPgLoading(false);
    }
  }, []);

  useEffect(() => {
    void fetchPgStatus(true);
  }, [fetchPgStatus]);

  const handleForcePgSync = async () => {
    if (!user || !isOwner) {
      setPgNotice({
        tone: 'warn',
        text: 'Sign in with the Owner Google SSO account to trigger a full write-through sync.',
      });
      return;
    }
    setPgSyncing(true);
    setPgNotice(null);
    try {
      const res = await authFetch('/api/db/sync', { method: 'POST' });
      const json = (await res.json()) as {
        ok?: boolean;
        synced?: {
          auditsSaved: number;
          samplesSaved: number;
          eventsSaved: number;
          archivesSaved: number;
          regimesSaved: number;
        };
        postgres?: PostgresConnectivityReport;
        upstoxFeedPause?: UpstoxFeedPauseInfo;
        error?: string;
      };
      if (!res.ok || !json.ok) {
        setPgNotice({ tone: 'warn', text: json.error || 'Full PostgreSQL sync failed.' });
        return;
      }
      if (json.postgres) {
        setPgReport(json.postgres);
      }
      if (json.upstoxFeedPause) {
        setUpstoxPause(json.upstoxFeedPause);
      }
      const s = json.synced;
      setPgNotice({
        tone: 'ok',
        text: s
          ? `Full sync verified: ${s.auditsSaved} orders_audit · ${s.samplesSaved} ML samples · ${s.eventsSaved} events · ${s.archivesSaved} market_bars_5m · ${s.regimesSaved} regimes written to PostgreSQL.`
          : 'All application state synced to PostgreSQL.',
      });
    } catch (err) {
      setPgNotice({
        tone: 'warn',
        text: err instanceof Error ? err.message : 'Unable to sync to PostgreSQL.',
      });
    } finally {
      setPgSyncing(false);
    }
  };

  const handleMirrorFailover = async () => {
    if (!user || !isOwner || !onMirrorFailoverNow) {
      setPgNotice({
        tone: 'warn',
        text: 'Sign in with the Owner Google SSO account to mirror all 9 PostgreSQL tables into Firebase failover backups.',
      });
      return;
    }
    setFailoverMirroring(true);
    setPgNotice(null);
    try {
      const summary = await onMirrorFailoverNow();
      if (summary && summary.mirroredTablesCount > 0) {
        setPgNotice({
          tone: 'ok',
          text: `Mirrored ${summary.mirroredTablesCount}/${summary.totalTables} PostgreSQL tables (${summary.totalBackedUpRows.toLocaleString('en-IN')} rows) to Firebase failover backups at ${summary.lastMirroredAtIst ?? 'now'}.`,
        });
      } else {
        setPgNotice({
          tone: 'warn',
          text: 'Unable to mirror failover backup tables to Firebase.',
        });
      }
    } catch (err) {
      setPgNotice({
        tone: 'warn',
        text: err instanceof Error ? err.message : 'Failover backup mirror failed.',
      });
    } finally {
      setFailoverMirroring(false);
    }
  };

  const handleInspectTable = async (tableName: string) => {
    setInspectTable(tableName);
    setInspectError(null);
    setInspectRows([]);
    if (!user) {
      setInspectError('Sign in with Google SSO in the top bar to inspect live PostgreSQL table rows.');
      return;
    }
    setInspectLoading(true);
    try {
      const res = await authFetch(
        `/api/db/inspect?table=${encodeURIComponent(tableName)}&limit=15`
      );
      const json = (await res.json()) as {
        ok?: boolean;
        rows?: Array<Record<string, unknown>>;
        error?: string;
      };
      if (!res.ok || !json.ok) {
        setInspectError(json.error || `Unable to inspect ${tableName}.`);
        return;
      }
      setInspectRows(Array.isArray(json.rows) ? json.rows : []);
    } catch (err) {
      setInspectError(err instanceof Error ? err.message : 'Unable to query table rows.');
    } finally {
      setInspectLoading(false);
    }
  };

  const handleExportSnapshot = async () => {
    if (!user || !isOwner) {
      setPgNotice({
        tone: 'warn',
        text: 'Sign in with the Owner Google SSO account to download a full PostgreSQL JSON backup.',
      });
      return;
    }
    setPgExporting(true);
    setPgNotice(null);
    try {
      const res = await authFetch('/api/db/export');
      if (!res.ok) {
        const errJson = (await res.json().catch(() => ({}))) as { error?: string };
        setPgNotice({ tone: 'warn', text: errJson.error || 'Snapshot export failed.' });
        return;
      }
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `pulseoptimus-postgres-backup-${new Date().toISOString().slice(0, 10)}.json`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      setPgNotice({
        tone: 'ok',
        text: 'Downloaded full PostgreSQL JSON snapshot backup.',
      });
    } catch (err) {
      setPgNotice({
        tone: 'warn',
        text: err instanceof Error ? err.message : 'Unable to export PostgreSQL snapshot.',
      });
    } finally {
      setPgExporting(false);
    }
  };

  const capitalInr = settings?.defaultCapitalInr ?? 500_000;
  const riskPerTradePct = settings?.riskPerTradePct ?? 1.0;
  const maxDailyLossPct = settings?.maxDailyLossPct ?? 2.0;
  const maxConsecutiveSl = settings?.maxConsecutiveSl ?? 3;
  const maxSlippageBreachPct = settings?.maxSlippageBreachPct ?? 2.0;
  const executionMode: ExecutionMode = settings?.executionMode ?? 'LIVE';
  const liveBrokerDispatchEnabled = Boolean(settings?.liveBrokerDispatchEnabled);

  const webhookFullUrl = useMemo(() => {
    const path = upstoxLifecycle?.notifierWebhookPath || '/api/v2/broker/upstox/notifier-webhook';
    if (typeof window !== 'undefined' && window.location?.origin) {
      return `${window.location.origin}${path}`;
    }
    return path;
  }, [upstoxLifecycle?.notifierWebhookPath]);

  const computedPreview = useMemo(() => {
    const perTradeRiskInr = Math.round((capitalInr * riskPerTradePct) / 100);
    const maxDailyLossInr = Math.round((capitalInr * maxDailyLossPct) / 100);
    return { perTradeRiskInr, maxDailyLossInr };
  }, [capitalInr, riskPerTradePct, maxDailyLossPct]);

  const handleCopyWebhookUrl = async () => {
    try {
      await navigator.clipboard.writeText(webhookFullUrl);
      setCopiedWebhook(true);
      setTimeout(() => setCopiedWebhook(false), 2000);
    } catch {
      setCopiedWebhook(false);
    }
  };

  const tokenStatusColor =
    upstoxLifecycle?.tokenStatus === 'ACTIVE'
      ? 'text-emerald-400'
      : upstoxLifecycle?.tokenStatus === 'PENDING_APPROVAL'
      ? 'text-amber-400'
      : 'text-rose-400';

  const tokenStatusLabel =
    upstoxLifecycle?.tokenStatus === 'ACTIVE'
      ? 'Active'
      : upstoxLifecycle?.tokenStatus === 'PENDING_APPROVAL'
      ? 'Awaiting Phone Approval'
      : upstoxLifecycle?.tokenStatus === 'EXPIRED'
      ? 'Expired (401)'
      : 'Not Configured';

  const modeLabel =
    executionMode === 'PAPER'
      ? 'PAPER TRADING (Isolated)'
      : executionMode === 'SEMI_AUTO'
      ? 'SEMI-AUTO (1-Lot Shadow)'
      : liveBrokerDispatchEnabled
      ? 'DIRECT UPSTOX LIVE (Real Orders)'
      : 'LIVE SHADOW (Paper Fills · Zero Upstox Orders)';

  const pgConnected = Boolean(pgReport?.connected);
  const pgStatusTone = pgLoading
    ? 'border-slate-700 bg-[#090B10] text-slate-300'
    : pgConnected
    ? 'border-emerald-800/70 bg-emerald-950/20 text-emerald-300'
    : 'border-rose-800/70 bg-rose-950/20 text-rose-300';

  const filteredTables = useMemo(() => {
    const all = pgReport?.tables ?? [];
    if (tableCategory === 'ALL') return all;
    return all.filter((t) => (t.category ?? 'OPERATIONAL') === tableCategory);
  }, [pgReport?.tables, tableCategory]);

  const inspectColumns = useMemo(() => {
    if (inspectRows.length === 0) return [];
    return Object.keys(inspectRows[0]);
  }, [inspectRows]);

  return (
    <div className="space-y-6">
      {/* Cloud SQL PostgreSQL Connectivity Status Bar + Live Data Utility */}
      <section className="bg-[#10141E] border border-slate-800/80 rounded-xl p-5 sm:p-6 space-y-5">
        {/* Live Connectivity Status Bar */}
        <div
          className={`rounded-lg border px-4 py-3 flex flex-wrap items-center justify-between gap-3 ${pgStatusTone}`}
        >
          <div className="flex items-center gap-3 min-w-0">
            <div className="w-8 h-8 rounded-lg bg-[#090B10] border border-slate-800 flex items-center justify-center shrink-0">
              {pgLoading ? (
                <RefreshCw className="w-4 h-4 text-blue-400 animate-spin" />
              ) : pgConnected ? (
                <Database className="w-4 h-4 text-emerald-400" />
              ) : (
                <XCircle className="w-4 h-4 text-rose-400" />
              )}
            </div>
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2 text-xs font-semibold">
                <span className="inline-flex items-center gap-1.5">
                  <span
                    className={`w-2 h-2 rounded-full ${
                      pgLoading
                        ? 'bg-blue-400 animate-pulse'
                        : pgConnected
                        ? 'bg-emerald-400'
                        : 'bg-rose-400'
                    }`}
                  />
                  {pgLoading
                    ? 'Checking Cloud SQL PostgreSQL…'
                    : pgConnected
                    ? 'Cloud SQL PostgreSQL Connected (Primary Source of Truth)'
                    : pgReport?.status === 'UNCONFIGURED'
                    ? 'Cloud SQL PostgreSQL Unconfigured'
                    : 'Cloud SQL PostgreSQL Disconnected'}
                </span>
                <span className="text-slate-600">·</span>
                <span className="font-mono-num text-[11px] opacity-90">
                  {pgReport?.postgresVersion ?? 'Developer Edition'}
                </span>
              </div>
              <div className="text-[11px] font-mono-num text-slate-400 truncate mt-0.5">
                DB: {pgReport?.databaseName ?? '—'} · Latency:{' '}
                {pgReport?.latencyMs != null ? `${pgReport.latencyMs} ms` : '—'} · Pool:{' '}
                {pgReport
                  ? `${pgReport.pool.idleCount} idle / ${pgReport.pool.totalCount} active / ${pgReport.pool.maxConnections} max`
                  : '—'}{' '}
                · Checked: {pgReport?.checkedAtIst ?? '—'} IST
              </div>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={pgLoading}
              onClick={() => void fetchPgStatus(true)}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md bg-[#090B10] hover:bg-slate-900 border border-slate-700 text-xs text-slate-200 disabled:opacity-50"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${pgLoading ? 'animate-spin' : ''}`} />
              Verify Connection
            </button>
            <button
              type="button"
              disabled={pgSyncing || !pgConnected}
              onClick={() => void handleForcePgSync()}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md bg-blue-600 hover:bg-blue-500 text-xs font-medium text-white disabled:opacity-50"
              title={
                isOwner
                  ? 'Write-through all live application state to Cloud SQL PostgreSQL'
                  : 'Requires Owner Google SSO sign-in'
              }
            >
              <Activity className={`w-3.5 h-3.5 ${pgSyncing ? 'animate-spin' : ''}`} />
              {pgSyncing ? 'Syncing…' : 'Sync All Now'}
            </button>
            <button
              type="button"
              disabled={pgExporting || !pgConnected}
              onClick={() => void handleExportSnapshot()}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md bg-[#141A28] hover:bg-slate-800 border border-slate-700 text-xs text-slate-200 disabled:opacity-50"
              title={
                isOwner
                  ? 'Download complete sanitized PostgreSQL JSON snapshot'
                  : 'Requires Owner Google SSO sign-in'
              }
            >
              <Download className="w-3.5 h-3.5" />
              {pgExporting ? 'Exporting…' : 'Export JSON'}
            </button>
          </div>
        </div>

        {pgReport?.errorMessage && (
          <div className="rounded-lg border border-rose-800/70 bg-rose-950/20 px-3.5 py-2.5 text-xs text-rose-200">
            {pgReport.errorMessage}
          </div>
        )}

        {pgNotice && (
          <div
            className={`rounded-lg border px-3.5 py-2.5 text-xs flex items-center justify-between gap-3 ${
              pgNotice.tone === 'ok'
                ? 'border-emerald-800/60 bg-emerald-950/20 text-emerald-200'
                : 'border-amber-800/60 bg-amber-950/20 text-amber-200'
            }`}
          >
            <span>{pgNotice.text}</span>
            <button
              type="button"
              onClick={() => setPgNotice(null)}
              className="text-slate-400 hover:text-white shrink-0"
            >
              Dismiss
            </button>
          </div>
        )}

        {/* Storage & Persistence Telemetry Summary */}
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-3.5 text-xs">
          <div className="bg-[#090B10] border border-slate-800/80 rounded-lg p-3.5 space-y-1.5">
            <div className="flex items-center justify-between text-[11px] text-slate-500">
              <span>Database Storage Used</span>
              <HardDrive className="w-3.5 h-3.5 text-blue-400" />
            </div>
            <div className="text-base font-semibold font-mono-num text-white">
              {pgReport?.totalDatabasePretty ?? '—'}
            </div>
            <div className="space-y-1">
              <div className="h-1.5 w-full rounded-full bg-slate-800 overflow-hidden">
                <div
                  className={`h-full bg-blue-500 rounded-full transition-all ${
                    (pgReport?.storageUtilizationPct ?? 0) >= 80
                      ? 'w-4/5'
                      : (pgReport?.storageUtilizationPct ?? 0) >= 50
                      ? 'w-1/2'
                      : (pgReport?.storageUtilizationPct ?? 0) >= 25
                      ? 'w-1/4'
                      : (pgReport?.storageUtilizationPct ?? 0) >= 10
                      ? 'w-1/12'
                      : 'w-2'
                  }`}
                />
              </div>
              <div className="text-[11px] font-mono-num text-slate-500">
                {pgReport ? `${pgReport.storageUtilizationPct.toFixed(3)}% of 10 GB Dev Quota` : '—'}
              </div>
            </div>
          </div>

          <div className="bg-[#090B10] border border-slate-800/80 rounded-lg p-3.5 space-y-1">
            <div className="text-[11px] text-slate-500">Persisted Rows (All Tables)</div>
            <div className="text-base font-semibold font-mono-num text-white">
              {pgReport ? pgReport.totalPersistedRows.toLocaleString('en-IN') : '—'}
            </div>
            <div className="text-[11px] text-slate-500 font-mono-num">
              Across {pgReport?.tables.length ?? 17} relational tables
            </div>
          </div>

          <div className="bg-[#090B10] border border-slate-800/80 rounded-lg p-3.5 space-y-1">
            <div className="text-[11px] text-slate-500">Query Latency &amp; Pool</div>
            <div className="text-base font-semibold font-mono-num text-emerald-400">
              {pgReport?.latencyMs != null ? `${pgReport.latencyMs} ms` : '—'}
            </div>
            <div className="text-[11px] text-slate-500 font-mono-num">
              {pgReport
                ? `Active: ${pgReport.pool.totalCount} · Waiting: ${pgReport.pool.waitingCount}`
                : 'Lazy pg.Pool'}
            </div>
          </div>

          <div className="bg-[#090B10] border border-slate-800/80 rounded-lg p-3.5 space-y-1">
            <div className="text-[11px] text-slate-500">Last Write-Through (IST)</div>
            <div className="text-base font-semibold font-mono-num text-white">
              {pgReport?.lastWriteTimeIst ? `${pgReport.lastWriteTimeIst} IST` : 'Ready'}
            </div>
            <div className="text-[11px] text-slate-400 truncate">
              {pgReport?.lastSyncSummary || 'Auto write-through enabled'}
            </div>
          </div>
        </div>

        {/* Upstox Market-Hours Pause Policy & Live Feed Gate */}
        <div className="rounded-lg border border-slate-800/80 bg-[#090B10] p-4 flex flex-wrap items-center justify-between gap-4 text-xs">
          <div className="flex items-start gap-3 min-w-0">
            <div className="w-8 h-8 rounded-lg bg-[#10141E] border border-slate-800 flex items-center justify-center shrink-0 mt-0.5">
              {upstoxPause && !upstoxPause.open ? (
                <PauseCircle className="w-4 h-4 text-amber-400" />
              ) : (
                <Clock className="w-4 h-4 text-emerald-400" />
              )}
            </div>
            <div className="space-y-0.5 min-w-0">
              <div className="flex flex-wrap items-center gap-2 font-semibold text-white">
                <span>Upstox Stream Schedule Gate</span>
                <span
                  className={`font-mono-num text-[11px] px-2 py-0.5 rounded border ${
                    upstoxPause && !upstoxPause.open
                      ? 'border-amber-800/70 bg-amber-950/30 text-amber-300'
                      : 'border-emerald-800/70 bg-emerald-950/30 text-emerald-300'
                  }`}
                >
                  {upstoxPause && !upstoxPause.open ? 'PAUSED (0 API CALLS)' : 'ACTIVE WINDOW'}
                </span>
              </div>
              <p className="text-slate-400">
                {upstoxPause?.reason ||
                  'Streams real Upstox WebSocket & REST quotes from 08:30 to 15:50 IST on NSE trading days; pauses 15:50–08:30 IST, weekends, and NSE holidays.'}
              </p>
            </div>
          </div>
          <div className="text-right font-mono-num shrink-0 space-y-0.5">
            <div className="text-[11px] text-slate-500">
              Window: 08:30–15:50 IST (NSE Days)
            </div>
            <div className="text-[11px] text-slate-300">
              {upstoxPause && !upstoxPause.open && upstoxPause.nextResumeIstLabel
                ? `Next Resume: ${upstoxPause.nextResumeIstLabel}`
                : `IST Clock: ${upstoxPause?.currentTimeIst ?? pgReport?.checkedAtIst ?? '—'}`}
            </div>
          </div>
        </div>

        {/* PostgreSQL Data Utility — Live Table Inventory & Read-Only Inspector */}
        <div className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2">
              <Table2 className="w-4 h-4 text-blue-400" />
              <h2 className="text-sm font-semibold text-white">
                PostgreSQL Data Utility — Live Table Inventory
              </h2>
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              {(
                [
                  { id: 'ALL', label: `All (${pgReport?.tables.length ?? 17})` },
                  { id: 'CANONICAL', label: '9 Canonical' },
                  { id: 'LIFECYCLE', label: 'is_active Sessions' },
                  { id: 'OPERATIONAL', label: 'Operational' },
                ] as const
              ).map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setTableCategory(tab.id)}
                  className={`px-2.5 py-1 rounded text-[11px] font-medium border transition-colors ${
                    tableCategory === tab.id
                      ? 'bg-[#1B2336] border-blue-500/60 text-white'
                      : 'bg-[#090B10] border-slate-800 text-slate-400 hover:text-slate-200'
                  }`}
                >
                  {tab.label}
                </button>
              ))}
              <button
                type="button"
                onClick={() => void handleInspectTable('orders_audit')}
                className="px-2.5 py-1 rounded text-[11px] font-medium bg-[#141A28] hover:bg-slate-800 border border-slate-700 text-blue-300"
              >
                Inspect orders_audit
              </button>
            </div>
          </div>

          <div className="overflow-x-auto rounded-lg border border-slate-800/80 bg-[#090B10]">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-slate-800/80 text-[11px] text-slate-400 bg-[#0D111A]">
                <tr>
                  <th className="py-2.5 px-3.5 font-medium">Table</th>
                  <th className="py-2.5 px-3.5 font-medium">Domain</th>
                  <th className="py-2.5 px-3.5 font-medium">Lifecycle (is_active)</th>
                  <th className="py-2.5 px-3.5 font-medium text-right">Rows</th>
                  <th className="py-2.5 px-3.5 font-medium text-right">Disk Size</th>
                  <th className="py-2.5 px-3.5 font-medium text-right">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/60">
                {filteredTables.map((t) => {
                  const selected = inspectTable === t.tableName;
                  const hasLifecycle =
                    t.activeCount !== null &&
                    t.activeCount !== undefined &&
                    t.staleCount !== null &&
                    t.staleCount !== undefined;
                  return (
                    <tr
                      key={t.tableName}
                      className={selected ? 'bg-blue-950/20' : 'hover:bg-slate-900/40'}
                    >
                      <td className="py-2.5 px-3.5 font-mono-num text-slate-200 whitespace-nowrap">
                        <div className="flex items-center gap-2">
                          <span>{t.tableName}</span>
                          {t.category === 'CANONICAL' && (
                            <span className="text-[10px] px-1.5 py-0.5 rounded bg-blue-950/40 border border-blue-800/60 text-blue-300">
                              core
                            </span>
                          )}
                          {t.category === 'LIFECYCLE' && (
                            <span className="text-[10px] px-1.5 py-0.5 rounded bg-emerald-950/40 border border-emerald-800/60 text-emerald-300">
                              append-only
                            </span>
                          )}
                        </div>
                      </td>
                      <td className="py-2.5 px-3.5 text-slate-400">{t.label}</td>
                      <td className="py-2.5 px-3.5 font-mono-num text-[11px] whitespace-nowrap">
                        {hasLifecycle ? (
                          <span className="inline-flex items-center gap-2">
                            <span className="text-emerald-400">{t.activeCount} active</span>
                            <span className="text-slate-600">/</span>
                            <span className="text-slate-400">{t.staleCount} stale</span>
                          </span>
                        ) : (
                          <span className="text-slate-600">—</span>
                        )}
                      </td>
                      <td className="py-2.5 px-3.5 font-mono-num text-right text-white font-medium">
                        {t.rowCount.toLocaleString('en-IN')}
                      </td>
                      <td className="py-2.5 px-3.5 font-mono-num text-right text-slate-400">
                        {t.prettySize}
                      </td>
                      <td className="py-2.5 px-3.5 text-right">
                        <button
                          type="button"
                          onClick={() => void handleInspectTable(t.tableName)}
                          className="inline-flex items-center gap-1 px-2.5 py-1 rounded bg-[#141A28] hover:bg-slate-800 border border-slate-700 text-[11px] text-slate-200"
                        >
                          <Eye className="w-3 h-3 text-blue-400" />
                          Inspect
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          {/* Read-Only Live Table Row Inspector */}
          {inspectTable && (
            <div className="rounded-lg border border-slate-800 bg-[#090B10] p-4 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="text-xs font-semibold text-white font-mono-num">
                  Live Table Preview: <span className="text-blue-400">{inspectTable}</span>{' '}
                  <span className="text-slate-500 font-normal">(latest 15 rows, read-only)</span>
                </div>
                <button
                  type="button"
                  onClick={() => {
                    setInspectTable(null);
                    setInspectRows([]);
                    setInspectError(null);
                  }}
                  className="text-xs text-slate-400 hover:text-white"
                >
                  Close
                </button>
              </div>

              {inspectLoading ? (
                <div className="py-6 flex items-center justify-center gap-2 text-xs text-slate-400">
                  <RefreshCw className="w-3.5 h-3.5 animate-spin text-blue-400" />
                  Querying PostgreSQL…
                </div>
              ) : inspectError ? (
                <div className="rounded border border-amber-800/60 bg-amber-950/20 px-3 py-2.5 text-xs text-amber-200 flex flex-wrap items-center justify-between gap-3">
                  <span>{inspectError}</span>
                  {!user && onRequestSso && (
                    <button
                      type="button"
                      onClick={() => void onRequestSso()}
                      className="px-2.5 py-1 rounded bg-white text-[#1f1f1f] text-[11px] font-medium"
                    >
                      Sign in with Google
                    </button>
                  )}
                </div>
              ) : inspectRows.length === 0 ? (
                <div className="py-4 text-xs text-slate-500">
                  No rows currently stored in <span className="font-mono-num">{inspectTable}</span>.
                </div>
              ) : (
                <div className="overflow-x-auto max-h-72 overflow-y-auto rounded border border-slate-800/80">
                  <table className="w-full text-left text-[11px] font-mono-num">
                    <thead className="sticky top-0 bg-[#10141E] border-b border-slate-800 text-slate-400">
                      <tr>
                        {inspectColumns.map((col) => (
                          <th key={col} className="py-2 px-2.5 font-medium whitespace-nowrap">
                            {col}
                          </th>
                        ))}
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-800/60 text-slate-300">
                      {inspectRows.map((row, idx) => (
                        <tr key={idx} className="hover:bg-slate-900/50">
                          {inspectColumns.map((col) => (
                            <td key={col} className="py-1.5 px-2.5 whitespace-nowrap">
                              {formatCellPreview(row[col])}
                            </td>
                          ))}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          )}
        </div>

        {/* Firebase 9-Table Failover Backup Mirror Status */}
        <div className="rounded-lg border border-slate-800/80 bg-[#090B10] p-4 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="space-y-0.5">
              <div className="flex flex-wrap items-center gap-2 text-xs font-semibold text-white">
                <CloudUpload className="w-4 h-4 text-blue-400" />
                <span>Firebase 9-Table Failover Backup</span>
                <span
                  className={`font-mono-num text-[10px] px-2 py-0.5 rounded border ${
                    failoverActive
                      ? 'border-amber-700 bg-amber-950/40 text-amber-300'
                      : 'border-emerald-800/70 bg-emerald-950/30 text-emerald-300'
                  }`}
                >
                  {failoverActive
                    ? 'ACTIVE FAILOVER (READING FIREBASE)'
                    : 'STANDBY · READ ONLY IF POSTGRESQL UNREACHABLE'}
                </span>
              </div>
              <p className="text-[11px] text-slate-400">
                Asynchronously mirrors all 9 canonical PostgreSQL tables to Firestore failover collections.
                {failoverHealth?.lastMirroredAtIst
                  ? ` Last mirrored: ${failoverHealth.lastMirroredAtIst} (${failoverHealth.mirroredTablesCount}/${failoverHealth.totalTables} tables · ${failoverHealth.totalBackedUpRows.toLocaleString('en-IN')} rows).`
                  : ' Sign in with Owner Google SSO to mirror snapshots automatically.'}
              </p>
            </div>

            <button
              type="button"
              disabled={failoverMirroring || !pgConnected || !isOwner}
              onClick={() => void handleMirrorFailover()}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md bg-[#141A28] hover:bg-slate-800 border border-slate-700 text-xs text-slate-200 disabled:opacity-50 shrink-0"
              title={
                isOwner
                  ? 'Mirror all 9 canonical PostgreSQL tables into Firebase Firestore backup collections now'
                  : 'Requires Owner Google SSO sign-in'
              }
            >
              <CloudUpload className={`w-3.5 h-3.5 ${failoverMirroring ? 'animate-pulse text-blue-400' : 'text-blue-400'}`} />
              {failoverMirroring ? 'Mirroring 9 Tables…' : 'Mirror 9 Tables Now'}
            </button>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 text-[11px] font-mono-num">
            {FAILOVER_BACKUP_TABLES.map((tableName) => {
              const count = failoverHealth?.tableCounts?.[tableName] ?? null;
              return (
                <div
                  key={tableName}
                  className="bg-[#10141E] border border-slate-800/80 rounded px-3 py-2 flex items-center justify-between gap-2"
                >
                  <span className="text-slate-300 truncate">{tableName}</span>
                  <span className="text-slate-400 shrink-0">
                    {count !== null ? `${count} rows` : 'ready'}
                  </span>
                </div>
              );
            })}
          </div>
        </div>
      </section>

      {/* Header + Multi-Device Read-Only Lock Notice */}
      <section className="bg-[#10141E] border border-slate-800/80 rounded-xl p-5 sm:p-6 space-y-4">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="space-y-1">
            <div className="flex items-center gap-2">
              <Lock className="w-4 h-4 text-amber-400" />
              <h1 className="text-lg font-semibold text-white tracking-tight">
                System Configuration (Read-Only)
              </h1>
            </div>
            <p className="text-xs text-slate-400 max-w-2xl leading-relaxed">
              All execution, capital, risk, and broker controls are locked read-only on both the
              server and UI so multiple users viewing this application across devices can never
              alter trading parameters or trigger broker actions.
            </p>
          </div>
          <span className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-amber-950/30 border border-amber-800/60 text-amber-300 text-xs font-medium shrink-0">
            <Lock className="w-3.5 h-3.5" />
            Read-Only Locked
          </span>
        </div>

        {/* Google SSO Identity Summary */}
        <div className="pt-4 border-t border-slate-800/70 flex flex-wrap items-center justify-between gap-4 text-xs">
          <div className="flex items-center gap-3">
            <div className="w-8 h-8 rounded-full bg-[#141A28] border border-slate-700 flex items-center justify-center overflow-hidden shrink-0">
              {ssoProfile?.photoURL ? (
                <img
                  src={ssoProfile.photoURL}
                  alt={ssoProfile.displayName}
                  referrerPolicy="no-referrer"
                  className="w-full h-full object-cover"
                />
              ) : (
                <UserCheck className="w-4 h-4 text-blue-400" />
              )}
            </div>
            <div>
              <div className="text-white font-medium">
                {ssoProfile ? ssoProfile.displayName : 'Not Signed In (Google SSO)'}
              </div>
              <div className="text-slate-400">
                {ssoProfile
                  ? `${ssoProfile.email} · ${ssoProfile.role === 'OWNER' ? 'Owner Cloud Sync' : 'Read-Only Viewer'} · Sign-in #${ssoProfile.loginCount}`
                  : 'Sign in with Google SSO in the top bar to persist your account profile in PostgreSQL and unlock owner data utilities.'}
              </div>
            </div>
          </div>
          <span className="font-mono-num text-[11px] text-slate-400">
            {ssoProfile ? ssoProfile.lastDeviceHint : 'Guest Session'}
          </span>
        </div>
      </section>

      {/* Section 1: Execution Mode & Broker Safety Gate (Read-Only) */}
      <section className="bg-[#10141E] border border-slate-800/80 rounded-xl p-5 sm:p-6 space-y-4">
        <div className="flex items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <ShieldCheck className="w-4 h-4 text-emerald-400" />
            <h2 className="text-sm font-semibold text-white">Execution &amp; Broker Gate</h2>
          </div>
          <span className="text-[11px] font-mono-num text-slate-500">
            Server-Enforced Read-Only
          </span>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <div className="bg-[#090B10] border border-slate-800/80 rounded-lg p-4 space-y-1.5">
            <div className="text-[11px] text-slate-500 uppercase tracking-wider">
              Active Execution Mode
            </div>
            <div className="text-sm font-semibold text-amber-300">{modeLabel}</div>
            <p className="text-xs text-slate-400 leading-relaxed">
              Full live Upstox V3 market feed, 13-worker parallel orchestrator, Smart Limit-Chase,
              and 0.15% STT accounting run automatically in Shadow Paper mode.
            </p>
          </div>

          <div className="bg-[#090B10] border border-slate-800/80 rounded-lg p-4 space-y-1.5">
            <div className="text-[11px] text-slate-500 uppercase tracking-wider">
              Upstox Live Order Dispatch
            </div>
            <div
              className={`text-sm font-semibold flex items-center gap-1.5 ${
                liveBrokerDispatchEnabled ? 'text-rose-400' : 'text-emerald-400'
              }`}
            >
              {liveBrokerDispatchEnabled ? (
                <ShieldAlert className="w-4 h-4" />
              ) : (
                <ShieldCheck className="w-4 h-4" />
              )}
              {liveBrokerDispatchEnabled
                ? 'UNLOCKED (Live Broker Orders)'
                : 'LOCKED OFF (Zero Real Orders Placed)'}
            </div>
            <p className="text-xs text-slate-400 leading-relaxed">
              Hard boot safety lock guarantees no real orders are dispatched to Upstox across
              restarts or deployments.
            </p>
          </div>
        </div>
      </section>

      {/* Section 2: Capital & Risk Guardrails (Read-Only) */}
      <section className="bg-[#10141E] border border-slate-800/80 rounded-xl p-5 sm:p-6 space-y-4">
        <div className="flex items-center justify-between gap-3">
          <h2 className="text-sm font-semibold text-white">Capital &amp; Risk Guardrails</h2>
          <span className="text-[11px] font-mono-num text-slate-500">Locked Parameters</span>
        </div>

        <div className="grid grid-cols-2 lg:grid-cols-4 gap-3.5">
          <div className="bg-[#090B10] border border-slate-800/80 rounded-lg p-4 space-y-1">
            <div className="text-[11px] text-slate-500">Trading Capital</div>
            <div className="text-base font-semibold font-mono-num text-white">
              ₹{capitalInr.toLocaleString('en-IN')}
            </div>
            <div className="text-[11px] text-slate-500">DEFAULT_CAPITAL_INR</div>
          </div>

          <div className="bg-[#090B10] border border-slate-800/80 rounded-lg p-4 space-y-1">
            <div className="text-[11px] text-slate-500">Risk Per Trade</div>
            <div className="text-base font-semibold font-mono-num text-white">
              {riskPerTradePct.toFixed(2)}%
            </div>
            <div className="text-[11px] text-slate-500 font-mono-num">
              ₹{computedPreview.perTradeRiskInr.toLocaleString('en-IN')} / trade
            </div>
          </div>

          <div className="bg-[#090B10] border border-slate-800/80 rounded-lg p-4 space-y-1">
            <div className="text-[11px] text-slate-500">Daily Loss Kill-Switch</div>
            <div className="text-base font-semibold font-mono-num text-white">
              {maxDailyLossPct.toFixed(2)}%
            </div>
            <div className="text-[11px] text-slate-500 font-mono-num">
              ₹{computedPreview.maxDailyLossInr.toLocaleString('en-IN')} daily cap
            </div>
          </div>

          <div className="bg-[#090B10] border border-slate-800/80 rounded-lg p-4 space-y-1">
            <div className="text-[11px] text-slate-500">SL &amp; Slippage Breakers</div>
            <div className="text-base font-semibold font-mono-num text-white">
              {maxConsecutiveSl} SL · {maxSlippageBreachPct.toFixed(1)}%
            </div>
            <div className="text-[11px] text-slate-500">Max Consec. SL · Max Slippage</div>
          </div>
        </div>
      </section>

      {/* Section 3: Upstox V3 Auto-Token Lifecycle (Read-Only Telemetry) */}
      <section className="bg-[#10141E] border border-slate-800/80 rounded-xl p-5 sm:p-6 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <Radio className="w-4 h-4 text-blue-400" />
            <h2 className="text-sm font-semibold text-white">
              Upstox V3 Auto-Token Lifecycle
            </h2>
          </div>
          <span className={`text-xs font-mono-num font-semibold ${tokenStatusColor}`}>
            {tokenStatusLabel}
          </span>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-3 gap-3.5 text-xs">
          <div className="bg-[#090B10] border border-slate-800/80 rounded-lg p-3.5 space-y-1">
            <div className="text-[11px] text-slate-500">Token Source &amp; Preview</div>
            <div className="font-mono-num text-white font-medium">
              {upstoxLifecycle?.tokenSource ?? 'NONE'}
            </div>
            <div className="font-mono-num text-[11px] text-slate-400 truncate">
              {upstoxLifecycle?.maskedTokenPreview ?? 'No active token'}
            </div>
          </div>

          <div className="bg-[#090B10] border border-slate-800/80 rounded-lg p-3.5 space-y-1">
            <div className="text-[11px] text-slate-500">Daily Auto-Schedule &amp; Expiry</div>
            <div className="font-mono-num text-white font-medium">
              {upstoxLifecycle?.autoScheduleIst ?? '08:30 IST'}
            </div>
            <div className="font-mono-num text-[11px] text-slate-400">
              Expires: {upstoxLifecycle?.expiryIstLabel ?? '03:30 IST next day'}
            </div>
          </div>

          <div className="bg-[#090B10] border border-slate-800/80 rounded-lg p-3.5 space-y-1">
            <div className="text-[11px] text-slate-500">401 Watchdog &amp; Persistence</div>
            <div className="font-mono-num text-white font-medium">
              401 Count: {upstoxLifecycle?.consecutive401Count ?? 0}
            </div>
            <div className="font-mono-num text-[11px] text-slate-400 truncate">
              Vault: {upstoxLifecycle?.firestorePersistence?.status ?? 'LOCAL'}
            </div>
          </div>
        </div>

        {/* Read-Only Notifier Webhook Endpoint (Copy Only) */}
        <div className="bg-[#090B10] border border-slate-800/80 rounded-lg p-3.5 flex flex-wrap items-center justify-between gap-3">
          <div className="min-w-0 space-y-0.5">
            <div className="text-[11px] text-slate-500">Upstox Notifier Webhook URL (Read-Only)</div>
            <div className="text-xs font-mono-num text-slate-200 truncate">{webhookFullUrl}</div>
          </div>
          <button
            type="button"
            onClick={() => void handleCopyWebhookUrl()}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md bg-[#141A28] hover:bg-slate-800 border border-slate-700 text-xs text-slate-200 shrink-0"
          >
            {copiedWebhook ? (
              <>
                <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400" />
                Copied
              </>
            ) : (
              <>
                <Copy className="w-3.5 h-3.5 text-slate-400" />
                Copy URL
              </>
            )}
          </button>
        </div>
      </section>

      {/* Section 4: Server Secrets Presence (Boolean Status Only — Never Values) */}
      <section className="bg-[#10141E] border border-slate-800/80 rounded-xl p-5 sm:p-6 space-y-4">
        <div className="flex items-center gap-2">
          <KeyRound className="w-4 h-4 text-slate-400" />
          <h2 className="text-sm font-semibold text-white">Server Secrets &amp; Services Status</h2>
        </div>

        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-3 text-xs">
          {[
            { label: 'CLOUD_SQL_POSTGRES', ok: Boolean(secretsConfigured?.cloudSqlPostgres ?? pgReport?.configured) },
            { label: 'GEMINI_API_KEY', ok: Boolean(secretsConfigured?.geminiApiKey) },
            { label: 'UPSTOX_API_KEY', ok: Boolean(secretsConfigured?.upstoxApiKey) },
            { label: 'UPSTOX_API_SECRET', ok: Boolean(secretsConfigured?.upstoxApiSecret) },
            { label: 'UPSTOX_ACCESS_TOKEN', ok: Boolean(secretsConfigured?.upstoxAccessToken) },
            { label: 'UPSTOX_NOTIFIER_SECRET', ok: Boolean(secretsConfigured?.upstoxNotifierSecret) },
            { label: 'TELEGRAM_BOT_TOKEN', ok: Boolean(secretsConfigured?.telegramBotToken) },
            { label: 'TELEGRAM_CHAT_ID', ok: Boolean(secretsConfigured?.telegramChatId) },
          ].map((item) => (
            <div
              key={item.label}
              className="bg-[#090B10] border border-slate-800/80 rounded-lg px-3.5 py-2.5 flex items-center justify-between gap-2"
            >
              <span className="font-mono-num text-[11px] text-slate-300 truncate">{item.label}</span>
              <span
                className={`text-[11px] font-semibold shrink-0 ${
                  item.ok ? 'text-emerald-400' : 'text-slate-500'
                }`}
              >
                {item.ok ? 'Set' : 'Missing'}
              </span>
            </div>
          ))}
        </div>
      </section>
    </div>
  );
};
