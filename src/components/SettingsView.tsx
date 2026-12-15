import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  BellRing,
  Check,
  CheckCircle2,
  Clock,
  Copy,
  Database,
  Lock,
  RotateCcw,
  Save,
  ShieldAlert,
  ShieldCheck,
  Smartphone,
  Webhook,
} from 'lucide-react';
import type { ExecutionMode } from '../lib/hybridBrainTypes.ts';
import type { RiskSettingsConfig } from '../lib/executionEngine.ts';
import type { UpstoxLifecycleStatus } from '../lib/upstoxTokenLifecycle.ts';

interface SecretsPresence {
  geminiApiKey: boolean;
  upstoxApiKey: boolean;
  upstoxApiSecret: boolean;
  upstoxAccessToken: boolean;
  upstoxNotifierSecret: boolean;
  telegramBotToken: boolean;
  telegramChatId: boolean;
}

interface SettingsViewProps {
  settings: RiskSettingsConfig | null;
  upstoxLifecycle: UpstoxLifecycleStatus | null;
  secretsConfigured: SecretsPresence | null;
  onUpdated: () => Promise<void> | void;
}

const CAPITAL_OPTIONS = [
  { value: 200000, label: '₹2L', raw: '200000' },
  { value: 500000, label: '₹5L (Default)', raw: '500000' },
  { value: 1000000, label: '₹10L', raw: '1000000' },
  { value: 2500000, label: '₹25L', raw: '2500000' },
];

const RISK_PCT_OPTIONS = [0.5, 1.0, 1.5, 2.0];
const DAILY_LOSS_OPTIONS = [1.0, 2.0, 3.0, 5.0];
const CONSECUTIVE_SL_OPTIONS = [2, 3, 4, 5];

function formatInr(amount: number): string {
  if (!Number.isFinite(amount)) return '₹0';
  return `₹${Math.round(amount).toLocaleString('en-IN')}`;
}

function formatExpiryIst(iso: string | null | undefined): string {
  if (!iso) return '—';
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return '—';
  try {
    return new Intl.DateTimeFormat('en-IN', {
      timeZone: 'Asia/Kolkata',
      day: '2-digit',
      month: 'short',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).format(new Date(ms)) + ' IST';
  } catch {
    return iso.slice(0, 16).replace('T', ' ') + ' UTC';
  }
}

export const SettingsView: React.FC<SettingsViewProps> = ({
  settings,
  upstoxLifecycle,
  secretsConfigured,
  onUpdated,
}) => {
  const [executionMode, setExecutionMode] = useState<ExecutionMode>(
    settings?.executionMode ?? 'LIVE'
  );
  const [paperMode, setPaperMode] = useState<boolean>(settings?.paperMode ?? true);
  const [liveBrokerDispatchEnabled, setLiveBrokerDispatchEnabled] = useState<boolean>(
    settings?.liveBrokerDispatchEnabled ?? false
  );
  const [defaultCapitalInr, setDefaultCapitalInr] = useState<string>(
    String(settings?.defaultCapitalInr ?? 500000)
  );
  const [riskPerTradePct, setRiskPerTradePct] = useState<string>(
    String(settings?.riskPerTradePct ?? 1.0)
  );
  const [maxDailyLossPct, setMaxDailyLossPct] = useState<string>(
    String(settings?.maxDailyLossPct ?? 2.0)
  );
  const [maxConsecutiveSl, setMaxConsecutiveSl] = useState<string>(
    String(settings?.maxConsecutiveSl ?? 3)
  );
  const [confirmNonPaper, setConfirmNonPaper] = useState<boolean>(false);
  const [confirmBrokerDispatch, setConfirmBrokerDispatch] = useState<boolean>(false);

  const [saving, setSaving] = useState<boolean>(false);
  const [saveFeedback, setSaveFeedback] = useState<{ tone: 'ok' | 'warn'; text: string } | null>(
    null
  );

  const [requestingToken, setRequestingToken] = useState<boolean>(false);
  const [tokenFeedback, setTokenFeedback] = useState<{ tone: 'ok' | 'warn'; text: string } | null>(
    null
  );
  const [copiedWebhook, setCopiedWebhook] = useState<boolean>(false);

  // Sync local form with server settings when server settings change externally (e.g. top-bar mode switch)
  const settingsSig = settings
    ? `${settings.executionMode}|${settings.paperMode}|${settings.liveBrokerDispatchEnabled}|${settings.defaultCapitalInr}|${settings.riskPerTradePct}|${settings.maxDailyLossPct}|${settings.maxConsecutiveSl}`
    : '';

  useEffect(() => {
    if (!settings) return;
    setExecutionMode(settings.executionMode);
    setPaperMode(settings.paperMode);
    setLiveBrokerDispatchEnabled(Boolean(settings.liveBrokerDispatchEnabled));
    setDefaultCapitalInr(String(settings.defaultCapitalInr));
    setRiskPerTradePct(String(settings.riskPerTradePct));
    setMaxDailyLossPct(String(settings.maxDailyLossPct));
    setMaxConsecutiveSl(String(settings.maxConsecutiveSl));
    if (settings.executionMode === 'PAPER') {
      setConfirmNonPaper(false);
    }
    if (!settings.liveBrokerDispatchEnabled) {
      setConfirmBrokerDispatch(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [settingsSig]);

  const webhookUrl = useMemo(() => {
    if (typeof window === 'undefined') {
      return '/api/v2/broker/upstox/notifier-webhook';
    }
    return `${window.location.origin}/api/v2/broker/upstox/notifier-webhook`;
  }, []);

  const parsedCapital = Number(defaultCapitalInr) || 0;
  const parsedRiskPct = Number(riskPerTradePct) || 0;
  const parsedDailyLossPct = Number(maxDailyLossPct) || 0;
  const parsedConsecutiveSl = Math.round(Number(maxConsecutiveSl) || 0);

  const riskPerTradeInr = (parsedCapital * parsedRiskPct) / 100;
  const dailyLossLimitInr = (parsedCapital * parsedDailyLossPct) / 100;
  const hasActiveToken = Boolean(upstoxLifecycle?.hasActiveToken);
  const needsNonPaperConfirmation =
    executionMode !== 'PAPER' && executionMode !== (settings?.executionMode ?? 'PAPER');
  const wantsRealBrokerOrders = executionMode === 'LIVE' && liveBrokerDispatchEnabled;
  const needsBrokerDispatchConfirmation =
    wantsRealBrokerOrders && !Boolean(settings?.liveBrokerDispatchEnabled);

  const handleSelectExecutionMode = (mode: ExecutionMode) => {
    setExecutionMode(mode);
    setPaperMode(mode === 'PAPER');
    if (mode !== 'LIVE') {
      setLiveBrokerDispatchEnabled(false);
      setConfirmBrokerDispatch(false);
    }
    if (mode === 'PAPER') {
      setConfirmNonPaper(false);
    }
    setSaveFeedback(null);
  };

  const handleTogglePaperMode = (nextPaperMode: boolean) => {
    setPaperMode(nextPaperMode);
    if (nextPaperMode) {
      setExecutionMode('PAPER');
      setLiveBrokerDispatchEnabled(false);
      setConfirmNonPaper(false);
      setConfirmBrokerDispatch(false);
    } else if (executionMode === 'PAPER') {
      setExecutionMode('LIVE');
      setLiveBrokerDispatchEnabled(false);
      setConfirmBrokerDispatch(false);
    }
    setSaveFeedback(null);
  };

  const handleToggleBrokerDispatch = (nextEnabled: boolean) => {
    setLiveBrokerDispatchEnabled(nextEnabled);
    if (nextEnabled && executionMode !== 'LIVE') {
      setExecutionMode('LIVE');
      setPaperMode(false);
    }
    if (!nextEnabled) {
      setConfirmBrokerDispatch(false);
    }
    setSaveFeedback(null);
  };

  const handleResetDefaults = () => {
    setExecutionMode('PAPER');
    setPaperMode(true);
    setLiveBrokerDispatchEnabled(false);
    setDefaultCapitalInr('500000');
    setRiskPerTradePct('1');
    setMaxDailyLossPct('2');
    setMaxConsecutiveSl('3');
    setConfirmNonPaper(false);
    setConfirmBrokerDispatch(false);
    setSaveFeedback(null);
  };

  const handleSaveSettings = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setSaveFeedback(null);
    try {
      const res = await fetch('/api/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          executionMode,
          paperMode,
          confirmNonPaper:
            executionMode !== 'PAPER' &&
            (confirmNonPaper || executionMode === (settings?.executionMode ?? 'PAPER')),
          liveBrokerDispatchEnabled: wantsRealBrokerOrders,
          confirmBrokerDispatch:
            wantsRealBrokerOrders &&
            (confirmBrokerDispatch || Boolean(settings?.liveBrokerDispatchEnabled)),
          defaultCapitalInr: Number(defaultCapitalInr),
          riskPerTradePct: Number(riskPerTradePct),
          maxDailyLossPct: Number(maxDailyLossPct),
          maxConsecutiveSl: Math.round(Number(maxConsecutiveSl)),
        }),
      });
      const data = await res.json();
      if (!res.ok || !data?.ok) {
        setSaveFeedback({
          tone: 'warn',
          text: data?.message || 'Unable to save settings. Check the field bounds and try again.',
        });
      } else {
        setSaveFeedback({
          tone: 'ok',
          text: data.message || 'Risk and execution settings updated live.',
        });
        await onUpdated();
      }
    } catch (err) {
      setSaveFeedback({
        tone: 'warn',
        text: err instanceof Error ? err.message : 'Network error saving settings.',
      });
    } finally {
      setSaving(false);
    }
  };

  const handleTriggerTokenRequest = async () => {
    setRequestingToken(true);
    setTokenFeedback(null);
    try {
      const res = await fetch('/api/v2/broker/upstox/request-token', {
        method: 'POST',
      });
      const data = await res.json();
      setTokenFeedback({
        tone: data?.ok ? 'ok' : 'warn',
        text: data?.message || (data?.ok ? 'Upstox V3 approval prompt dispatched.' : 'Request failed.'),
      });
      await onUpdated();
    } catch (err) {
      setTokenFeedback({
        tone: 'warn',
        text: err instanceof Error ? err.message : 'Unable to send Upstox V3 approval request.',
      });
    } finally {
      setRequestingToken(false);
    }
  };

  const handleCopyWebhook = async () => {
    try {
      await navigator.clipboard.writeText(webhookUrl);
      setCopiedWebhook(true);
      setTimeout(() => setCopiedWebhook(false), 2000);
    } catch {
      setCopiedWebhook(false);
    }
  };

  const secretItems = [
    { key: 'UPSTOX_API_KEY', configured: Boolean(secretsConfigured?.upstoxApiKey), required: 'Upstox V3 Auto-Token' },
    { key: 'UPSTOX_API_SECRET', configured: Boolean(secretsConfigured?.upstoxApiSecret), required: 'Upstox V3 Auto-Token' },
    { key: 'UPSTOX_ACCESS_TOKEN', configured: Boolean(secretsConfigured?.upstoxAccessToken), required: 'Live Orders & WS' },
    { key: 'UPSTOX_NOTIFIER_SECRET', configured: Boolean(secretsConfigured?.upstoxNotifierSecret), required: 'Webhook Auth (Optional)' },
    { key: 'TELEGRAM_BOT_TOKEN', configured: Boolean(secretsConfigured?.telegramBotToken), required: 'Alerts & 401 Watchdog' },
    { key: 'TELEGRAM_CHAT_ID', configured: Boolean(secretsConfigured?.telegramChatId), required: 'Alerts & 401 Watchdog' },
    { key: 'GEMINI_API_KEY', configured: Boolean(secretsConfigured?.geminiApiKey), required: 'AstraQ Diagnostics' },
  ];

  return (
    <div className="space-y-6">
      {/* Section 1: Risk & Execution Mode Settings */}
      <form
        onSubmit={handleSaveSettings}
        className="bg-[#10141E] border border-slate-800/80 rounded-xl p-6 space-y-6"
      >
        <div className="flex flex-wrap items-start justify-between gap-4 border-b border-slate-800/80 pb-4">
          <div className="space-y-1">
            <h1 className="text-lg font-semibold text-white tracking-tight">
              Risk &amp; Execution Settings
            </h1>
            <p className="text-xs text-slate-400">
              Live configuration for AstraQ Engine execution routing, capital allocation, and hard kill-switches.
            </p>
          </div>
          <div className="flex items-center gap-2 text-xs text-slate-400 bg-[#090B10] border border-slate-800 rounded-lg px-3 py-1.5">
            <Lock className="w-3.5 h-3.5 text-blue-400" />
            <span>Boot safety lock: starts in PAPER on every restart</span>
          </div>
        </div>

        {/* Row 1: EXECUTION_MODE & PAPER_MODE */}
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
          <div className="lg:col-span-8 bg-[#0B0F17] border border-slate-800/80 rounded-xl p-4 space-y-3">
            <div className="flex items-center justify-between gap-2">
              <label className="text-xs font-semibold text-white font-mono-num">
                EXECUTION_MODE
              </label>
              <span className="text-[11px] text-slate-500">Default: PAPER</span>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
              {(
                [
                  {
                    id: 'PAPER' as ExecutionMode,
                    title: 'PAPER',
                    desc: 'Isolated virtual fills. Default safe mode on every boot.',
                  },
                  {
                    id: 'SEMI_AUTO' as ExecutionMode,
                    title: 'SEMI_AUTO',
                    desc: '1-lot shadow verification with simulated resting SL.',
                  },
                  {
                    id: 'LIVE' as ExecutionMode,
                    title: 'LIVE',
                    desc: 'Full live NSE pipeline & sizing. Defaults to Paper Shadow until broker dispatch is unlocked below.',
                  },
                ] as const
              ).map((opt) => {
                const selected = executionMode === opt.id;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    onClick={() => handleSelectExecutionMode(opt.id)}
                    className={`text-left p-3 rounded-lg border transition-colors space-y-1 ${
                      selected
                        ? opt.id === 'PAPER'
                          ? 'bg-blue-600/15 border-blue-500/80 text-white'
                          : 'bg-amber-600/15 border-amber-500/80 text-white'
                        : 'bg-[#090B10] border-slate-800 text-slate-300 hover:border-slate-700'
                    }`}
                  >
                    <div className="flex items-center justify-between">
                      <span className="text-xs font-semibold font-mono-num">{opt.title}</span>
                      {selected && <Check className="w-3.5 h-3.5 text-blue-400" />}
                    </div>
                    <p className="text-[11px] text-slate-400 leading-snug">{opt.desc}</p>
                  </button>
                );
              })}
            </div>
          </div>

          <div className="lg:col-span-4 bg-[#0B0F17] border border-slate-800/80 rounded-xl p-4 flex flex-col justify-between space-y-3">
            <div className="space-y-1">
              <div className="flex items-center justify-between gap-2">
                <label className="text-xs font-semibold text-white font-mono-num">
                  PAPER_MODE
                </label>
                <span className="text-[11px] text-slate-500">Default: true</span>
              </div>
              <p className="text-[11px] text-slate-400 leading-relaxed">
                Boolean safety lock. Forced to <span className="font-mono-num text-slate-200">true</span> on server boot to prevent accidental live orders after a restart.
              </p>
            </div>
            <div className="grid grid-cols-2 gap-2">
              <button
                type="button"
                onClick={() => handleTogglePaperMode(true)}
                className={`py-2 px-3 rounded-lg text-xs font-mono-num font-medium border transition-colors ${
                  paperMode
                    ? 'bg-blue-600 border-blue-500 text-white'
                    : 'bg-[#090B10] border-slate-800 text-slate-400 hover:text-slate-200'
                }`}
              >
                true (Paper)
              </button>
              <button
                type="button"
                onClick={() => handleTogglePaperMode(false)}
                className={`py-2 px-3 rounded-lg text-xs font-mono-num font-medium border transition-colors ${
                  !paperMode
                    ? 'bg-amber-600 border-amber-500 text-white'
                    : 'bg-[#090B10] border-slate-800 text-slate-400 hover:text-slate-200'
                }`}
              >
                false (Live Shadow)
              </button>
            </div>
          </div>
        </div>

        {/* Row 1B: Upstox Broker Order Dispatch Safety Gate */}
        <div className="bg-[#0B0F17] border border-slate-800/80 rounded-xl p-4 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="space-y-1 max-w-2xl">
              <div className="flex items-center gap-2 text-xs font-semibold text-white">
                <Lock className="w-3.5 h-3.5 text-amber-400" />
                Upstox Broker Order Dispatch Gate
                <span className="text-[11px] font-mono-num text-slate-400 font-normal">
                  (Default: Locked · Shadow Paper Only)
                </span>
              </div>
              <p className="text-[11px] text-slate-400 leading-relaxed">
                Keep this <span className="text-slate-200 font-medium">Locked (Shadow Paper)</span> to run the full Live NSE execution pipeline without placing orders in your Upstox account. Unlock real Upstox account dispatch only once AstraQ model confidence is proven.
              </p>
            </div>
            <div className="grid grid-cols-2 gap-2 shrink-0">
              <button
                type="button"
                onClick={() => handleToggleBrokerDispatch(false)}
                className={`py-2 px-3 rounded-lg text-xs font-medium border transition-colors whitespace-nowrap ${
                  !wantsRealBrokerOrders
                    ? 'bg-amber-600/20 border-amber-500 text-amber-200'
                    : 'bg-[#090B10] border-slate-800 text-slate-400 hover:text-slate-200'
                }`}
              >
                Locked · Paper Shadow
              </button>
              <button
                type="button"
                onClick={() => handleToggleBrokerDispatch(true)}
                className={`py-2 px-3 rounded-lg text-xs font-medium border transition-colors whitespace-nowrap ${
                  wantsRealBrokerOrders
                    ? 'bg-emerald-600 border-emerald-500 text-white'
                    : 'bg-[#090B10] border-slate-800 text-slate-400 hover:text-slate-200'
                }`}
              >
                Real Upstox Orders
              </button>
            </div>
          </div>

          {needsNonPaperConfirmation && !wantsRealBrokerOrders && (
            <div className="pt-3 border-t border-slate-800/80 flex flex-wrap items-center justify-between gap-4">
              <div className="flex items-center gap-2 text-xs text-slate-300">
                <ShieldCheck className="w-4 h-4 text-amber-400 shrink-0" />
                <span>
                  Switching to <span className="font-mono-num text-white">{executionMode}</span> in Shadow Paper mode (live NSE rules, zero real Upstox orders).
                </span>
              </div>
              <label className="inline-flex items-center gap-2 text-xs text-slate-200 cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={confirmNonPaper}
                  onChange={(e) => setConfirmNonPaper(e.target.checked)}
                  className="w-4 h-4 rounded border-slate-700 bg-[#10141E] text-amber-500 focus:ring-0"
                />
                <span>Confirm Live Shadow (Paper) mode</span>
              </label>
            </div>
          )}

          {wantsRealBrokerOrders && (
            <div className="pt-3 border-t border-amber-700/50 flex flex-wrap items-center justify-between gap-4">
              <div className="space-y-1 max-w-2xl">
                <div className="flex items-center gap-2 text-xs font-semibold text-amber-200">
                  {hasActiveToken ? (
                    <ShieldCheck className="w-4 h-4 text-emerald-400" />
                  ) : (
                    <AlertTriangle className="w-4 h-4 text-amber-400" />
                  )}
                  Explicit Confirmation Required for Real Upstox Account Orders
                </div>
                <p className="text-xs text-slate-400 leading-relaxed">
                  {hasActiveToken
                    ? `Active Upstox token detected (${upstoxLifecycle?.tokenMasked}). Confirm below to authorize actual order placement into your Upstox account with ${parsedRiskPct}% risk/trade and ${parsedDailyLossPct}% daily kill-switch.`
                    : 'No active Upstox access token is loaded yet. Approve the Upstox V3 phone prompt below or set UPSTOX_ACCESS_TOKEN in server Secrets before unlocking real Upstox order placement.'}
                </p>
              </div>
              <label className="inline-flex items-center gap-2 text-xs text-slate-200 cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={confirmBrokerDispatch}
                  disabled={!hasActiveToken}
                  onChange={(e) => {
                    setConfirmBrokerDispatch(e.target.checked);
                    if (e.target.checked) setConfirmNonPaper(true);
                  }}
                  className="w-4 h-4 rounded border-slate-700 bg-[#10141E] text-emerald-500 focus:ring-0 disabled:opacity-40"
                />
                <span>I confirm real orders in my Upstox account</span>
              </label>
            </div>
          )}
        </div>

        {/* Row 2: Numeric Risk Variables */}
        <div className="grid grid-cols-1 md:grid-cols-2 gap-5">
          {/* DEFAULT_CAPITAL_INR */}
          <div className="bg-[#0B0F17] border border-slate-800/80 rounded-xl p-4 space-y-3">
            <div className="flex items-center justify-between">
              <label
                htmlFor="defaultCapitalInr"
                className="text-xs font-semibold text-white font-mono-num"
              >
                DEFAULT_CAPITAL_INR
              </label>
              <span className="text-xs font-mono-num text-blue-400">{formatInr(parsedCapital)}</span>
            </div>
            <input
              id="defaultCapitalInr"
              type="number"
              min={10000}
              max={100000000}
              step={10000}
              value={defaultCapitalInr}
              onChange={(e) => setDefaultCapitalInr(e.target.value)}
              className="w-full bg-[#090B10] border border-slate-800 focus:border-blue-500 rounded-lg px-3 py-2 text-sm font-mono-num text-white outline-none"
            />
            <div className="flex flex-wrap gap-1.5">
              {CAPITAL_OPTIONS.map((opt) => (
                <button
                  key={opt.value}
                  type="button"
                  onClick={() => setDefaultCapitalInr(opt.raw)}
                  className={`px-2.5 py-1 rounded-md text-[11px] font-mono-num border transition-colors ${
                    parsedCapital === opt.value
                      ? 'bg-blue-600/20 border-blue-500 text-blue-200'
                      : 'bg-[#090B10] border-slate-800 text-slate-400 hover:text-slate-200'
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </div>
            <p className="text-[11px] text-slate-500">
              Plain number in INR with no commas (default 500000 for ₹5,00,000; range 10000–100000000).
            </p>
          </div>

          {/* RISK_PER_TRADE_PCT */}
          <div className="bg-[#0B0F17] border border-slate-800/80 rounded-xl p-4 space-y-3">
            <div className="flex items-center justify-between">
              <label
                htmlFor="riskPerTradePct"
                className="text-xs font-semibold text-white font-mono-num"
              >
                RISK_PER_TRADE_PCT
              </label>
              <span className="text-xs font-mono-num text-emerald-400">
                {formatInr(riskPerTradeInr)} / trade
              </span>
            </div>
            <input
              id="riskPerTradePct"
              type="number"
              min={0.1}
              max={10}
              step={0.1}
              value={riskPerTradePct}
              onChange={(e) => setRiskPerTradePct(e.target.value)}
              className="w-full bg-[#090B10] border border-slate-800 focus:border-blue-500 rounded-lg px-3 py-2 text-sm font-mono-num text-white outline-none"
            />
            <div className="flex flex-wrap gap-1.5">
              {RISK_PCT_OPTIONS.map((opt) => (
                <button
                  key={opt}
                  type="button"
                  onClick={() => setRiskPerTradePct(String(opt))}
                  className={`px-2.5 py-1 rounded-md text-[11px] font-mono-num border transition-colors ${
                    Math.abs(parsedRiskPct - opt) < 0.001
                      ? 'bg-blue-600/20 border-blue-500 text-blue-200'
                      : 'bg-[#090B10] border-slate-800 text-slate-400 hover:text-slate-200'
                  }`}
                >
                  {opt.toFixed(1)}%{opt === 1.0 ? ' (Default)' : ''}
                </button>
              ))}
            </div>
            <p className="text-[11px] text-slate-500">
              Plain decimal % of capital risked per trade (default 1.0; typical range 0.5–2.0).
            </p>
          </div>

          {/* MAX_DAILY_LOSS_PCT */}
          <div className="bg-[#0B0F17] border border-slate-800/80 rounded-xl p-4 space-y-3">
            <div className="flex items-center justify-between">
              <label
                htmlFor="maxDailyLossPct"
                className="text-xs font-semibold text-white font-mono-num"
              >
                MAX_DAILY_LOSS_PCT
              </label>
              <span className="text-xs font-mono-num text-amber-400">
                Auto-pause at -{formatInr(dailyLossLimitInr)}
              </span>
            </div>
            <input
              id="maxDailyLossPct"
              type="number"
              min={0.5}
              max={20}
              step={0.5}
              value={maxDailyLossPct}
              onChange={(e) => setMaxDailyLossPct(e.target.value)}
              className="w-full bg-[#090B10] border border-slate-800 focus:border-blue-500 rounded-lg px-3 py-2 text-sm font-mono-num text-white outline-none"
            />
            <div className="flex flex-wrap gap-1.5">
              {DAILY_LOSS_OPTIONS.map((opt) => (
                <button
                  key={opt}
                  type="button"
                  onClick={() => setMaxDailyLossPct(String(opt))}
                  className={`px-2.5 py-1 rounded-md text-[11px] font-mono-num border transition-colors ${
                    Math.abs(parsedDailyLossPct - opt) < 0.001
                      ? 'bg-blue-600/20 border-blue-500 text-blue-200'
                      : 'bg-[#090B10] border-slate-800 text-slate-400 hover:text-slate-200'
                  }`}
                >
                  {opt.toFixed(1)}%{opt === 2.0 ? ' (Default)' : ''}
                </button>
              ))}
            </div>
            <p className="text-[11px] text-slate-500">
              Plain decimal % of capital that trips the daily realized loss kill-switch (default 2.0).
            </p>
          </div>

          {/* MAX_CONSECUTIVE_SL */}
          <div className="bg-[#0B0F17] border border-slate-800/80 rounded-xl p-4 space-y-3">
            <div className="flex items-center justify-between">
              <label
                htmlFor="maxConsecutiveSl"
                className="text-xs font-semibold text-white font-mono-num"
              >
                MAX_CONSECUTIVE_SL
              </label>
              <span className="text-xs font-mono-num text-amber-400">
                Pause after {parsedConsecutiveSl} full SLs
              </span>
            </div>
            <input
              id="maxConsecutiveSl"
              type="number"
              min={1}
              max={20}
              step={1}
              value={maxConsecutiveSl}
              onChange={(e) => setMaxConsecutiveSl(e.target.value)}
              className="w-full bg-[#090B10] border border-slate-800 focus:border-blue-500 rounded-lg px-3 py-2 text-sm font-mono-num text-white outline-none"
            />
            <div className="flex flex-wrap gap-1.5">
              {CONSECUTIVE_SL_OPTIONS.map((opt) => (
                <button
                  key={opt}
                  type="button"
                  onClick={() => setMaxConsecutiveSl(String(opt))}
                  className={`px-2.5 py-1 rounded-md text-[11px] font-mono-num border transition-colors ${
                    parsedConsecutiveSl === opt
                      ? 'bg-blue-600/20 border-blue-500 text-blue-200'
                      : 'bg-[#090B10] border-slate-800 text-slate-400 hover:text-slate-200'
                  }`}
                >
                  {opt} SLs{opt === 3 ? ' (Default)' : ''}
                </button>
              ))}
            </div>
            <p className="text-[11px] text-slate-500">
              Whole integer count of consecutive full stop-losses before AstraQ auto-pauses (default 3).
            </p>
          </div>
        </div>

        {/* Save Bar */}
        <div className="flex flex-wrap items-center justify-between gap-4 pt-2 border-t border-slate-800/80">
          <div className="text-xs">
            {saveFeedback ? (
              <span
                className={
                  saveFeedback.tone === 'ok' ? 'text-emerald-400' : 'text-amber-300'
                }
              >
                {saveFeedback.text}
              </span>
            ) : (
              <span className="text-slate-500">
                Changes apply immediately to position sizing and kill-switch checks.
              </span>
            )}
          </div>
          <div className="flex items-center gap-2.5">
            <button
              type="button"
              onClick={handleResetDefaults}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-slate-300 hover:text-white bg-[#090B10] border border-slate-800 rounded-lg transition-colors"
            >
              <RotateCcw className="w-3.5 h-3.5" />
              Reset Defaults
            </button>
            <button
              type="submit"
              disabled={
                saving ||
                (needsNonPaperConfirmation && !wantsRealBrokerOrders && !confirmNonPaper) ||
                (needsBrokerDispatchConfirmation && (!confirmBrokerDispatch || !hasActiveToken))
              }
              className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium bg-blue-600 hover:bg-blue-500 text-white rounded-lg transition-colors disabled:opacity-45"
            >
              <Save className="w-3.5 h-3.5" />
              {saving ? 'Applying…' : 'Save Risk & Mode Settings'}
            </button>
          </div>
        </div>
      </form>

      {/* Section 2: Upstox V3 Auto-Token Lifecycle & 401 Watchdog */}
      <section className="bg-[#10141E] border border-slate-800/80 rounded-xl p-6 space-y-5">
        <div className="flex flex-wrap items-start justify-between gap-4 border-b border-slate-800/80 pb-4">
          <div className="space-y-1">
            <h2 className="text-base font-semibold text-white tracking-tight">
              Upstox V3 Auto-Token Lifecycle &amp; 401 Watchdog
            </h2>
            <p className="text-xs text-slate-400">
              Unattended 08:30 IST approval requests, Notifier Webhook atomic hot-reload, server Firestore backup, and 401 auto-recovery.
            </p>
          </div>
          <button
            type="button"
            disabled={requestingToken}
            onClick={() => void handleTriggerTokenRequest()}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium bg-[#141A28] hover:bg-slate-800 text-white border border-slate-700 rounded-lg transition-colors disabled:opacity-50"
          >
            <Smartphone className="w-3.5 h-3.5 text-blue-400" />
            {requestingToken ? 'Sending Prompt…' : 'Request Phone Approval Now'}
          </button>
        </div>

        {tokenFeedback && (
          <div
            className={`rounded-lg px-3.5 py-2.5 text-xs border ${
              tokenFeedback.tone === 'ok'
                ? 'bg-emerald-950/20 border-emerald-800/60 text-emerald-200'
                : 'bg-amber-950/20 border-amber-800/60 text-amber-200'
            }`}
          >
            {tokenFeedback.text}
          </div>
        )}

        <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
          {/* Card 1: 08:30 IST Scheduler */}
          <div className="bg-[#0B0F17] border border-slate-800/80 rounded-xl p-4 space-y-2.5">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2 text-xs font-semibold text-white">
                <Clock className="w-4 h-4 text-blue-400" />
                Whole-Day Token Policy
              </div>
              <span className="text-[11px] font-mono-num text-emerald-400">1 / day max</span>
            </div>
            <p className="text-[11px] text-slate-400 leading-relaxed">
              Persists today&apos;s Upstox token across restarts and reuses it all day. Requests a new WhatsApp approval at 08:30 IST only when no valid ACTIVE token exists for today.
            </p>
            <div className="pt-1 border-t border-slate-800/70 space-y-1 text-[11px]">
              <div className="flex justify-between gap-2">
                <span className="text-slate-500">Schedule</span>
                <span className="font-mono-num text-slate-200">
                  {upstoxLifecycle?.scheduledRequestTimeIst ?? '08:30 IST'}
                </span>
              </div>
              <div className="flex justify-between gap-2">
                <span className="text-slate-500">Last Requested Date</span>
                <span className="font-mono-num text-slate-200">
                  {upstoxLifecycle?.lastRequestedIstDate ?? 'None today'}
                </span>
              </div>
              {upstoxLifecycle?.lastRequestResult && (
                <div className="text-slate-400 truncate" title={upstoxLifecycle.lastRequestResult.message}>
                  {upstoxLifecycle.lastRequestResult.message}
                </div>
              )}
            </div>
          </div>

          {/* Card 2: Notifier Webhook + Firestore Persistence */}
          <div className="bg-[#0B0F17] border border-slate-800/80 rounded-xl p-4 space-y-2.5">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2 text-xs font-semibold text-white">
                <Webhook className="w-4 h-4 text-emerald-400" />
                Token Vault &amp; Webhook
              </div>
              <span
                className={`text-[11px] font-mono-num font-semibold ${
                  upstoxLifecycle?.tokenStatus === 'ACTIVE'
                    ? 'text-emerald-400'
                    : upstoxLifecycle?.tokenStatus === 'INACTIVE'
                    ? 'text-rose-400'
                    : 'text-amber-400'
                }`}
              >
                {upstoxLifecycle?.tokenStatus ?? (hasActiveToken ? 'ACTIVE' : 'NONE')}
              </span>
            </div>
            <div className="flex items-center gap-1.5 bg-[#090B10] border border-slate-800 rounded-lg px-2.5 py-1.5">
              <code className="text-[11px] font-mono-num text-slate-300 truncate flex-1">
                {webhookUrl}
              </code>
              <button
                type="button"
                onClick={() => void handleCopyWebhook()}
                className="text-slate-400 hover:text-white p-1 shrink-0"
                title="Copy Notifier Webhook URL"
              >
                {copiedWebhook ? (
                  <Check className="w-3.5 h-3.5 text-emerald-400" />
                ) : (
                  <Copy className="w-3.5 h-3.5" />
                )}
              </button>
            </div>
            <div className="pt-1 border-t border-slate-800/70 space-y-1 text-[11px]">
              <div className="flex justify-between gap-2">
                <span className="text-slate-500">Token ({upstoxLifecycle?.tokenSource ?? 'NONE'})</span>
                <span className="font-mono-num text-slate-200">
                  {upstoxLifecycle?.tokenMasked ?? 'Not Loaded'}
                </span>
              </div>
              <div className="flex justify-between gap-2">
                <span className="text-slate-500">Valid Until</span>
                <span className="font-mono-num text-slate-200">
                  {formatExpiryIst(upstoxLifecycle?.expiresAtIso)}
                </span>
              </div>
              <div className="flex justify-between gap-2">
                <span className="text-slate-500 flex items-center gap-1">
                  <Database className="w-3 h-3" />
                  Persistence
                </span>
                <span className="font-mono-num text-slate-200">
                  {upstoxLifecycle?.firestorePersistence.status ?? 'READY'}
                </span>
              </div>
              {upstoxLifecycle?.tokenStatus === 'INACTIVE' && upstoxLifecycle?.inactivatedReason ? (
                <div className="text-rose-400 truncate" title={upstoxLifecycle.inactivatedReason}>
                  Inactive: {upstoxLifecycle.inactivatedReason}
                </div>
              ) : (
                <div className="text-slate-500 truncate" title={upstoxLifecycle?.firestorePersistence.detail}>
                  {upstoxLifecycle?.firestorePersistence.detail ?? 'Server vault ready'}
                </div>
              )}
            </div>
          </div>

          {/* Card 3: 401 Unauthorized Watchdog */}
          <div className="bg-[#0B0F17] border border-slate-800/80 rounded-xl p-4 space-y-2.5">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2 text-xs font-semibold text-white">
                <ShieldAlert className="w-4 h-4 text-amber-400" />
                Expiry &amp; 401 Watchdog
              </div>
              <span className="text-[11px] font-mono-num text-emerald-400">
                {upstoxLifecycle?.watchdog401.armed ? 'Armed' : 'Standby'}
              </span>
            </div>
            <p className="text-[11px] text-slate-400 leading-relaxed">
              Verifies 401s against Upstox profile, marks expired tokens INACTIVE, halts dead polling loops, and dispatches at most one daily renewal prompt.
            </p>
            <div className="pt-1 border-t border-slate-800/70 space-y-1 text-[11px]">
              <div className="flex justify-between gap-2">
                <span className="text-slate-500">401 Events Caught</span>
                <span className="font-mono-num text-slate-200">
                  {upstoxLifecycle?.watchdog401.triggeredCount ?? 0}
                </span>
              </div>
              <div className="flex justify-between gap-2">
                <span className="text-slate-500">Dedup Guard</span>
                <span className="font-mono-num text-slate-200">
                  Once per IST day
                </span>
              </div>
              <div className="flex justify-between gap-2">
                <span className="text-slate-500 flex items-center gap-1">
                  <BellRing className="w-3 h-3" />
                  Last Source
                </span>
                <span className="font-mono-num text-slate-300">
                  {upstoxLifecycle?.watchdog401.last401Source ?? 'None'}
                </span>
              </div>
            </div>
          </div>
        </div>

        {/* Read-only Server Secrets Presence Checklist */}
        <div className="bg-[#0B0F17] border border-slate-800/80 rounded-xl p-4 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="text-xs font-semibold text-white">
              Server Environment Secrets (Read-Only Status)
            </div>
            <span className="text-[11px] text-slate-500">
              Manage secret values strictly in AI Studio Secrets / Cloud Run Env Vars
            </span>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2.5">
            {secretItems.map((item) => (
              <div
                key={item.key}
                className="bg-[#090B10] border border-slate-800/80 rounded-lg px-3 py-2 flex items-center justify-between gap-2"
              >
                <div className="min-w-0">
                  <div className="text-[11px] font-mono-num text-slate-200 truncate">{item.key}</div>
                  <div className="text-[10px] text-slate-500 truncate">{item.required}</div>
                </div>
                {item.configured ? (
                  <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
                ) : (
                  <span className="text-[10px] font-mono-num text-amber-400 shrink-0">Missing</span>
                )}
              </div>
            ))}
          </div>
        </div>
      </section>
    </div>
  );
};
