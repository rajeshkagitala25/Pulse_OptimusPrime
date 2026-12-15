import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Cloud,
  LogOut,
  RefreshCw,
  ShieldCheck,
} from 'lucide-react';
import type { User } from 'firebase/auth';
import { OrchestratorCanvas } from './components/OrchestratorCanvas.tsx';
import { SimpleMarketsView } from './components/SimpleMarketsView.tsx';
import { SimpleMlBrainView } from './components/SimpleMlBrainView.tsx';
import { SettingsView } from './components/SettingsView.tsx';
import { ReadinessTrackerView } from './components/ReadinessTrackerView.tsx';
import {
  fetchUserCloudVaultCounts,
  signInWithGooglePopup,
  signOutFirebase,
  subscribeAuthState,
  subscribeWorkspaceToken,
  syncExecutionAuditToFirestore,
  syncMarketArchiveMetaToFirestore,
  syncModelVaultV2ToFirestore,
  syncRegimeStatsToFirestore,
} from './lib/firebaseClient.ts';
import type {
  ExecutionAuditRecord,
  ExecutionMode,
  MarketArchiveMeta,
} from './lib/hybridBrainTypes.ts';

type WorkspaceTab = 'orchestrator' | 'markets' | 'brain' | 'readiness' | 'settings';

const NAV_TABS: Array<{ id: WorkspaceTab; label: string }> = [
  { id: 'orchestrator', label: 'Orchestrator' },
  { id: 'markets', label: 'Markets' },
  { id: 'brain', label: 'AstraQ AI' },
  { id: 'readiness', label: 'Go-Live 15%' },
  { id: 'settings', label: 'Settings' },
];

export default function App() {
  const [activeTab, setActiveTab] = useState<WorkspaceTab>('orchestrator');
  const [overview, setOverview] = useState<any | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  // ONLY manual operational control: Paper Trading <-> Direct Upstox Live mode toggle
  const [showLiveConfirm, setShowLiveConfirm] = useState<boolean>(false);
  const [switchingMode, setSwitchingMode] = useState<boolean>(false);
  const [modeFeedback, setModeFeedback] = useState<{ tone: 'info' | 'warn'; text: string } | null>(
    null
  );

  // Firebase Auth & automatic background Cloud Vault sync + in-memory Google Workspace OAuth token
  const [user, setUser] = useState<User | null>(null);
  const [workspaceToken, setWorkspaceToken] = useState<string | null>(null);
  const [connectingVault, setConnectingVault] = useState<boolean>(false);
  const lastSyncedModelSigRef = useRef<string>('');
  const lastSyncedAuditsSigRef = useRef<string>('');
  const lastSyncedArchivesSigRef = useRef<string>('');
  const lastSyncedRegimesSigRef = useRef<string>('');

  const pulseInFlightRef = useRef<boolean>(false);
  const loadedModelVersionRef = useRef<number | null>(null);

  const loadOverview = useCallback(async (silent = false) => {
    try {
      if (!silent) setLoadError(null);
      const res = await fetch('/api/v3/overview');
      if (!res.ok) {
        throw new Error(`Overview API returned ${res.status}`);
      }
      const data = await res.json();
      loadedModelVersionRef.current = data?.mlSummary?.version ?? null;
      setOverview(data);
      setLoadError(null);
    } catch (err) {
      if (!silent) {
        setLoadError(err instanceof Error ? err.message : 'Unable to reach PulseOptimus backend');
      }
    } finally {
      setLoading(false);
    }
  }, []);

  const loadLivePulse = useCallback(async () => {
    if (pulseInFlightRef.current) return;
    if (typeof document !== 'undefined' && document.hidden) return;
    pulseInFlightRef.current = true;
    try {
      const res = await fetch('/api/v3/live-pulse');
      if (!res.ok) return;
      const pulse = await res.json();
      const nextModelVersion: number | null = pulse?.mlLive?.version ?? null;

      // If a brand-new champion model was promoted at 15:31 IST, pull full overview once
      if (
        loadedModelVersionRef.current !== null &&
        nextModelVersion !== null &&
        nextModelVersion !== loadedModelVersionRef.current
      ) {
        void loadOverview(true);
        return;
      }

      setOverview((prev: any) => {
        if (!prev) return prev;
        return {
          ...prev,
          autonomous: pulse.autonomous ?? prev.autonomous,
          settings: pulse.settings ?? prev.settings,
          upstoxLifecycle: pulse.upstoxLifecycle ?? prev.upstoxLifecycle,
          secretsConfigured: pulse.secretsConfigured ?? prev.secretsConfigured,
          wsFeed: pulse.wsFeed ?? prev.wsFeed,
          tickBook: pulse.tickBook ?? prev.tickBook,
          execution: pulse.execution ?? prev.execution,
          regimeStats: pulse.regimeStats ?? prev.regimeStats,
          recorder: pulse.recorder ?? prev.recorder,
          replaySummary: pulse.replaySummary ?? prev.replaySummary,
          mlSummary: prev.mlSummary
            ? {
                ...prev.mlSummary,
                version: pulse.mlLive?.version ?? prev.mlSummary.version,
                specialistB: pulse.mlLive?.specialistB ?? prev.mlSummary.specialistB,
                guardrail: pulse.mlLive?.guardrail ?? prev.mlSummary.guardrail,
              }
            : prev.mlSummary,
        };
      });
    } catch {
      // Transient poll miss ignored; next visible tick recovers cleanly
    } finally {
      pulseInFlightRef.current = false;
    }
  }, [loadOverview]);

  // Initial full hydration + lightweight 2-second live-pulse polling (paused when browser tab is hidden)
  useEffect(() => {
    void loadOverview(false);
    const interval = setInterval(() => {
      void loadLivePulse();
    }, 2000);
    const handleVisibility = () => {
      if (typeof document !== 'undefined' && !document.hidden) {
        void loadLivePulse();
      }
    };
    document.addEventListener('visibilitychange', handleVisibility);
    return () => {
      clearInterval(interval);
      document.removeEventListener('visibilitychange', handleVisibility);
    };
  }, [loadOverview, loadLivePulse]);

  useEffect(() => {
    const unsubAuth = subscribeAuthState((u) => {
      setUser(u);
      if (!u) {
        lastSyncedModelSigRef.current = '';
        lastSyncedAuditsSigRef.current = '';
        lastSyncedArchivesSigRef.current = '';
        lastSyncedRegimesSigRef.current = '';
      }
    });
    const unsubToken = subscribeWorkspaceToken((tok) => {
      setWorkspaceToken(tok);
    });
    return () => {
      unsubAuth();
      unsubToken();
    };
  }, []);

  // Automatically sync only changed Cloud Vault collections in the background
  useEffect(() => {
    if (!user || !overview) return;
    const audits: ExecutionAuditRecord[] = overview.execution?.audits ?? [];
    const archives: MarketArchiveMeta[] = overview.recorder?.archives ?? [];

    const modelSig = `${user.uid}|${overview.mlSummary?.modelId ?? ''}|${
      overview.mlSummary?.version ?? 0
    }|${overview.mlSummary?.specialistB?.totalMicrostructureSamples ?? 0}`;
    const auditsSig = `${user.uid}|${audits
      .slice(0, 4)
      .map((a) => `${a.auditId}:${a.status}`)
      .join(',')}`;
    const archivesSig = `${user.uid}|${archives[0]?.dateIst ?? ''}:${
      archives[0]?.barsRecorded ?? 0
    }`;
    const regimesSig = `${user.uid}|${audits.length}|${overview.execution?.totals?.resolvedCount ?? 0}`;

    const shouldSyncModel = modelSig !== lastSyncedModelSigRef.current;
    const shouldSyncAudits = auditsSig !== lastSyncedAuditsSigRef.current;
    const shouldSyncArchives = archivesSig !== lastSyncedArchivesSigRef.current;
    const shouldSyncRegimes = regimesSig !== lastSyncedRegimesSigRef.current;

    if (!shouldSyncModel && !shouldSyncAudits && !shouldSyncArchives && !shouldSyncRegimes) {
      return;
    }

    if (shouldSyncModel) lastSyncedModelSigRef.current = modelSig;
    if (shouldSyncAudits) lastSyncedAuditsSigRef.current = auditsSig;
    if (shouldSyncArchives) lastSyncedArchivesSigRef.current = archivesSig;
    if (shouldSyncRegimes) lastSyncedRegimesSigRef.current = regimesSig;

    void (async () => {
      if (shouldSyncModel) {
        try {
          const modelRes = await fetch('/api/ml/model');
          if (modelRes.ok) {
            const modelData = await modelRes.json();
            if (modelData.model) {
              await syncModelVaultV2ToFirestore(user.uid, modelData.model);
            }
          }
        } catch {
          // Silent background cloud persistence retry on next state change
        }
      }
      if (shouldSyncAudits) {
        for (const audit of audits.slice(0, 4)) {
          try {
            await syncExecutionAuditToFirestore(user.uid, audit);
          } catch {
            // Silent background cloud persistence retry on next state change
          }
        }
      }
      if (shouldSyncArchives && archives[0]) {
        try {
          await syncMarketArchiveMetaToFirestore(user.uid, archives[0]);
        } catch {
          // Silent background cloud persistence retry on next state change
        }
      }
      if (shouldSyncRegimes && Array.isArray(overview.regimeStats) && overview.regimeStats.length > 0) {
        try {
          await syncRegimeStatsToFirestore(user.uid, overview.regimeStats);
        } catch {
          // Silent background cloud persistence retry on next state change
        }
      }
    })();
  }, [user, overview]);

  const handleSignIn = async () => {
    setConnectingVault(true);
    try {
      const signedUser = await signInWithGooglePopup();
      const counts = await fetchUserCloudVaultCounts(signedUser.uid);
      setModeFeedback({
        tone: 'info',
        text: `Cloud Vault connected (${counts.modelsCount} models · ${counts.auditsCount} audits). Automatic background sync is active.`,
      });
    } catch (err) {
      setModeFeedback({
        tone: 'warn',
        text: err instanceof Error ? `Cloud sign-in cancelled: ${err.message}` : 'Cloud sign-in cancelled.',
      });
    } finally {
      setConnectingVault(false);
    }
  };

  const handleSwitchExecutionMode = async (targetMode: 'PAPER' | 'LIVE', confirmed = false) => {
    if (targetMode === 'LIVE' && !confirmed) {
      setShowLiveConfirm(true);
      return;
    }

    setSwitchingMode(true);
    setModeFeedback(null);
    try {
      const res = await fetch('/api/execution/mode', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mode: targetMode,
          confirmNonPaper: targetMode === 'LIVE' && confirmed,
          enableBrokerDispatch: false,
          confirmBrokerDispatch: false,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        setModeFeedback({
          tone: 'warn',
          text: data?.message || data?.error || 'Could not switch execution mode.',
        });
      } else {
        setShowLiveConfirm(false);
        setModeFeedback({
          tone: 'info',
          text:
            data?.message ||
            (targetMode === 'LIVE'
              ? 'Live Execution enabled in Shadow Paper Mode (zero real Upstox orders).'
              : 'Switched back to isolated Paper Trading.'),
        });
        await loadOverview(true);
      }
    } catch (err) {
      setModeFeedback({
        tone: 'warn',
        text: err instanceof Error ? err.message : 'Mode switch request failed.',
      });
    } finally {
      setSwitchingMode(false);
    }
  };

  const executionMode: ExecutionMode = overview?.execution?.mode ?? 'LIVE';
  const liveBrokerDispatchEnabled = Boolean(
    overview?.execution?.liveBrokerDispatchEnabled ?? overview?.settings?.liveBrokerDispatchEnabled
  );
  const isLiveMode = executionMode !== 'PAPER';
  const autonomous = overview?.autonomous ?? null;
  const wsFeed = overview?.wsFeed ?? null;
  const tickBook: Array<{
    instrumentKey: string;
    symbol?: string;
    ltp: number;
    changePct?: number;
    liveSource?: string;
  }> = overview?.tickBook ?? [];
  const upstoxTokenConfigured = Boolean(
    overview?.upstoxLifecycle?.hasActiveToken || autonomous?.upstoxTokenConfigured
  );

  const liveBannerQuotes = [
    { key: 'NSE_INDEX|Nifty 50', label: 'NIFTY 50' },
    { key: 'NSE_INDEX|Nifty Bank', label: 'BANK NIFTY' },
    { key: 'BSE_INDEX|SENSEX', label: 'SENSEX' },
    { key: 'NSE_INDEX|India VIX', label: 'INDIA VIX' },
  ].map((item) => {
    const tick = tickBook.find((t) => t.instrumentKey === item.key);
    return {
      label: item.label,
      ltp: tick?.ltp ?? 0,
      changePct: tick?.changePct ?? 0,
      isLive: tick?.liveSource === 'LIVE_WS' || tick?.liveSource === 'LIVE_REST',
    };
  });

  const feedModeLabel =
    wsFeed?.mode === 'LIVE_UPSTOX_V3'
      ? 'Upstox V3 WebSocket'
      : wsFeed?.mode === 'LIVE_UPSTOX_REST'
      ? 'Upstox Live Stream'
      : 'Awaiting Upstox Token';
  const watchdogHealthy = Boolean(wsFeed && !wsFeed.staleBlocked && wsFeed.connected);
  const watchdogAwaitingFeed = Boolean(
    wsFeed && !wsFeed.connected && !wsFeed.liveDataActive && !wsFeed.staleBlocked
  );

  return (
    <div className="min-h-screen bg-[#090B10] text-slate-100 flex flex-col">
      {/* Strict 3-Zone Top Bar: Wordmark | 3 Plain-Text Nav Links | 1 Primary Action */}
      <header className="sticky top-0 z-30 h-16 bg-[#090B10]/95 backdrop-blur border-b border-slate-800/80">
        <div className="max-w-[1320px] mx-auto h-full px-4 sm:px-6 flex items-center justify-between gap-6">
          {/* Left: Brand Wordmark */}
          <div className="flex items-center gap-2.5 shrink-0">
            <div className="w-7 h-7 rounded-md bg-blue-600 flex items-center justify-center text-white font-bold text-xs tracking-tight">
              PO
            </div>
            <div className="flex items-center gap-2 whitespace-nowrap">
              <span className="text-base font-semibold text-white tracking-tight">
                PulseOptimus
              </span>
              <span className="text-[10px] font-bold uppercase tracking-[0.14em] text-[#FACC15] border border-[#FACC15]/85 rounded-[4px] px-1.5 py-[2px] leading-none">
                prime
              </span>
            </div>
          </div>

          {/* Center: 3 Clean Text Nav Links with Subtle Active Underline */}
          <nav aria-label="Primary views" className="hidden md:flex items-center gap-7 h-full">
            {NAV_TABS.map((tab) => {
              const active = activeTab === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setActiveTab(tab.id)}
                  className={`relative h-full inline-flex items-center text-sm font-medium transition-colors whitespace-nowrap shrink-0 ${
                    active ? 'text-white' : 'text-slate-400 hover:text-slate-100'
                  }`}
                >
                  {tab.label}
                  {active && (
                    <span className="absolute bottom-0 left-0 right-0 h-0.5 bg-blue-500 rounded-full" />
                  )}
                </button>
              );
            })}
          </nav>

          {/* Right: 1 Clean Account Action */}
          <div className="flex items-center shrink-0">
            {user ? (
              <button
                type="button"
                onClick={() => void signOutFirebase()}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium bg-[#141A28] hover:bg-slate-800 text-slate-200 border border-slate-800 rounded-lg transition-colors whitespace-nowrap"
              >
                <LogOut className="w-3.5 h-3.5 text-slate-400" />
                Cloud Auto-Sync On
              </button>
            ) : (
              <button
                type="button"
                disabled={connectingVault}
                onClick={() => void handleSignIn()}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium bg-blue-600 hover:bg-blue-500 text-white rounded-lg transition-colors whitespace-nowrap disabled:opacity-50"
              >
                <Cloud className="w-3.5 h-3.5" />
                {connectingVault ? 'Connecting…' : 'Enable Cloud Sync'}
              </button>
            )}
          </div>
        </div>
      </header>

      {/* Mobile Tab Bar */}
      <div className="md:hidden border-b border-slate-800/80 bg-[#090B10] px-4 flex items-center gap-6">
        {NAV_TABS.map((tab) => {
          const active = activeTab === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              onClick={() => setActiveTab(tab.id)}
              className={`relative py-3 text-xs font-medium whitespace-nowrap ${
                active ? 'text-white' : 'text-slate-400'
              }`}
            >
              {tab.label}
              {active && (
                <span className="absolute bottom-0 left-0 right-0 h-0.5 bg-blue-500 rounded-full" />
              )}
            </button>
          );
        })}
      </div>

      {/* Main Content Container */}
      <main className="flex-1 w-full max-w-[1320px] mx-auto px-4 sm:px-6 py-7 space-y-7">
        {/* ONLY Manual Operational Control: Paper Trading <-> Direct Upstox Live */}
        {overview && (
          <section
            aria-label="Execution Routing Switch"
            className="bg-[#10141E] border border-slate-800/80 rounded-xl px-5 py-3.5 space-y-3"
          >
            <div className="flex flex-wrap items-center justify-between gap-4">
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
                <span className="font-semibold text-white">AstraQ Engine</span>
                <span className="text-slate-700">·</span>
                <span className="text-slate-400 font-mono-num">
                  13 Assets · Cycle #{autonomous?.cycleCount ?? 0} · {autonomous?.istTime ?? '—'} IST
                </span>
              </div>

              <div className="flex items-center gap-3">
                <span className="text-xs text-slate-500 hidden sm:inline">Execution</span>
                <div className="inline-flex items-center p-1 bg-[#090B10] border border-slate-800 rounded-lg">
                  <button
                    type="button"
                    disabled={switchingMode}
                    onClick={() => {
                      setShowLiveConfirm(false);
                      if (isLiveMode) void handleSwitchExecutionMode('PAPER', false);
                    }}
                    className={`px-3.5 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap ${
                      !isLiveMode
                        ? 'bg-blue-600 text-white'
                        : 'text-slate-400 hover:text-slate-100'
                    }`}
                  >
                    Paper Trading
                  </button>
                  <button
                    type="button"
                    disabled={switchingMode}
                    onClick={() => {
                      if (!isLiveMode) void handleSwitchExecutionMode('LIVE', false);
                    }}
                    className={`px-3.5 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap ${
                      isLiveMode
                        ? liveBrokerDispatchEnabled
                          ? 'bg-emerald-600 text-white'
                          : 'bg-amber-600 text-white'
                        : 'text-slate-400 hover:text-slate-100'
                    }`}
                  >
                    {!isLiveMode
                      ? 'Live Execution'
                      : executionMode === 'SEMI_AUTO'
                      ? 'Semi-Auto (Shadow)'
                      : liveBrokerDispatchEnabled
                      ? 'Upstox Live (Real Orders)'
                      : 'Live Shadow (Paper)'}
                  </button>
                </div>
              </div>
            </div>

            {/* Live Market Stream Ticker & Watchdog Strip (active in both Paper & Live modes) */}
            <div className="pt-2.5 border-t border-slate-800/70 flex flex-wrap items-center justify-between gap-x-6 gap-y-2 text-xs">
              <div className="flex flex-wrap items-center gap-x-5 gap-y-1.5 font-mono-num">
                {liveBannerQuotes.map((q) => (
                  <div key={q.label} className="flex items-baseline gap-1.5 whitespace-nowrap">
                    <span className="text-[11px] text-slate-500">{q.label}</span>
                    <span className="font-semibold text-white">
                      {q.ltp > 0
                        ? q.ltp.toLocaleString('en-IN', {
                            minimumFractionDigits: q.label === 'INDIA VIX' ? 2 : 1,
                            maximumFractionDigits: q.label === 'INDIA VIX' ? 2 : 1,
                          })
                        : '—'}
                    </span>
                    {q.ltp > 0 && q.label !== 'INDIA VIX' && (
                      <span
                        className={`text-[11px] ${
                          q.changePct > 0
                            ? 'text-emerald-400'
                            : q.changePct < 0
                            ? 'text-rose-400'
                            : 'text-slate-500'
                        }`}
                      >
                        {q.changePct > 0 ? '+' : ''}
                        {q.changePct.toFixed(2)}%
                      </span>
                    )}
                  </div>
                ))}
              </div>

              <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] font-mono-num">
                <span
                  className={
                    wsFeed?.liveDataActive
                      ? 'text-emerald-400 font-medium'
                      : 'text-slate-400'
                  }
                >
                  {feedModeLabel}
                </span>
                <span className="text-slate-700">·</span>
                <span
                  className={
                    watchdogHealthy
                      ? 'text-emerald-400'
                      : watchdogAwaitingFeed
                      ? 'text-amber-400'
                      : 'text-rose-400 font-medium'
                  }
                >
                  {watchdogHealthy
                    ? `Watchdog OK (${Math.max(0, Math.round((wsFeed?.lastTickAgeMs ?? 0) / 100) / 10).toFixed(1)}s)`
                    : watchdogAwaitingFeed
                    ? 'Awaiting Live Feed'
                    : 'Watchdog Stale Blocked'}
                </span>
                <span className="text-slate-700">·</span>
                <span className="text-slate-400">
                  {(wsFeed?.liveTickCount || wsFeed?.tickCount || 0).toLocaleString('en-IN')} ticks
                </span>
              </div>
            </div>

            {showLiveConfirm && !isLiveMode && (
              <div className="bg-[#090B10] border border-slate-700/80 rounded-lg p-4 flex flex-wrap items-center justify-between gap-4 text-xs">
                <div className="space-y-1 max-w-2xl">
                  <div className="font-semibold text-white flex items-center gap-1.5">
                    {upstoxTokenConfigured ? (
                      <ShieldCheck className="w-4 h-4 text-emerald-400" />
                    ) : (
                      <AlertTriangle className="w-4 h-4 text-amber-400" />
                    )}
                    Enable Live Execution in Shadow Paper Mode (No Upstox Orders)
                  </div>
                  <p className="text-slate-400 leading-relaxed">
                    Runs the full Live NSE execution pipeline (live Upstox V3 market stream, 09:25–14:45 IST live entry window, Smart Limit-Chase, exact F&amp;O charges &amp; kill-switches) using virtual paper fills. <span className="text-slate-200 font-medium">Zero real orders will be placed into your Upstox account</span> until you explicitly unlock Upstox Broker Order Dispatch in Settings.
                  </p>
                </div>

                <div className="flex items-center gap-2 shrink-0">
                  <button
                    type="button"
                    onClick={() => setShowLiveConfirm(false)}
                    className="px-3 py-1.5 text-xs font-medium text-slate-300 hover:text-white bg-[#141A28] border border-slate-700 rounded-md"
                  >
                    Stay in Paper
                  </button>
                  <button
                    type="button"
                    disabled={switchingMode}
                    onClick={() => void handleSwitchExecutionMode('LIVE', true)}
                    className="inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-medium bg-amber-600 hover:bg-amber-500 text-white rounded-md disabled:opacity-40"
                  >
                    <CheckCircle2 className="w-3.5 h-3.5" />
                    {switchingMode ? 'Enabling…' : 'Enable Live Shadow (Paper)'}
                  </button>
                </div>
              </div>
            )}

            {modeFeedback && (
              <div
                className={`rounded-lg px-3.5 py-2 text-xs flex items-center justify-between gap-4 border ${
                  modeFeedback.tone === 'warn'
                    ? 'bg-amber-950/20 border-amber-800/60 text-amber-200'
                    : 'bg-[#090B10] border-slate-800 text-slate-200'
                }`}
              >
                <span>{modeFeedback.text}</span>
                <button
                  type="button"
                  onClick={() => setModeFeedback(null)}
                  className="text-slate-400 hover:text-white text-xs whitespace-nowrap"
                >
                  Dismiss
                </button>
              </div>
            )}
          </section>
        )}

        {loading && !overview ? (
          <div className="py-24 flex flex-col items-center justify-center text-center space-y-3">
            <RefreshCw className="w-6 h-6 text-blue-500 animate-spin" />
            <div className="text-sm font-medium text-slate-200">
              Starting AstraQ Engine…
            </div>
            <p className="text-xs text-slate-500">
              Connecting NIFTY, BANKNIFTY, SENSEX, and Top 10 NSE stocks in isolated Paper mode.
            </p>
          </div>
        ) : loadError && !overview ? (
          <div className="max-w-lg mx-auto my-20 bg-[#10141E] border border-slate-800 rounded-xl p-6 text-center space-y-3">
            <div className="text-base font-semibold text-white">Connecting to Backend</div>
            <p className="text-xs text-slate-400">{loadError}</p>
          </div>
        ) : overview ? (
          <>
            {activeTab === 'orchestrator' && (
              <OrchestratorCanvas
                autonomous={overview.autonomous}
                executionMode={overview.execution?.mode ?? 'LIVE'}
                liveBrokerDispatchEnabled={liveBrokerDispatchEnabled}
                killSwitch={overview.execution.killSwitch}
                totals={{
                  totalOrders: overview.execution?.totals?.totalExecutions ?? 0,
                  filledOrders:
                    (overview.execution?.totals?.openCount ?? 0) +
                    (overview.execution?.totals?.resolvedCount ?? 0),
                  openPositions: overview.execution?.totals?.openCount ?? 0,
                  closedPositions: overview.execution?.totals?.resolvedCount ?? 0,
                  abortedSlippageOrders: overview.execution?.totals?.abortedCount ?? 0,
                  avgSlippagePct: overview.execution?.totals?.avgSlippagePct ?? 0,
                  grossPnlInr: overview.execution?.totals?.grossPnlInr ?? 0,
                  totalChargesInr: overview.execution?.totals?.totalChargesInr ?? 0,
                  netPnlInr: overview.execution?.totals?.netPnlInr ?? 0,
                  winRatePct: overview.execution?.totals?.winRatePct ?? 0,
                }}
                mlVersion={overview.mlSummary?.version ?? 10}
                oosNetPf={overview.mlSummary?.walkForward?.aggregateGbdt?.netProfitFactor ?? 1.45}
                oosRocAuc={overview.mlSummary?.walkForward?.aggregateGbdt?.rocAuc ?? 0.68}
                liveMicroWeightPct={(overview.mlSummary?.specialistB?.activeBlendWeight ?? 0) * 100}
              />
            )}

            {activeTab === 'markets' && (
              <SimpleMarketsView
                universe={overview.autonomous?.universe ?? []}
                recorderBarsToday={overview.recorder?.todayBarsRecorded ?? 0}
                recorderQualifiedDays={overview.recorder?.consecutiveQualifiedDays ?? 0}
                wsFeed={overview.wsFeed ?? null}
              />
            )}

            {activeTab === 'brain' && (
              <SimpleMlBrainView
                mlSummary={overview.mlSummary}
                autonomous={overview.autonomous}
              />
            )}

            {activeTab === 'readiness' && (
              <ReadinessTrackerView
                user={user}
                workspaceToken={workspaceToken}
              />
            )}

            {activeTab === 'settings' && (
              <SettingsView
                settings={overview.settings ?? null}
                upstoxLifecycle={overview.upstoxLifecycle ?? null}
                secretsConfigured={overview.secretsConfigured ?? null}
                onUpdated={() => loadOverview(true)}
              />
            )}
          </>
        ) : null}
      </main>
    </div>
  );
}
