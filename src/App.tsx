import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Lock,
  LogOut,
  RefreshCw,
  ShieldCheck,
  Wifi,
} from 'lucide-react';
import type { User } from 'firebase/auth';
import { OrchestratorCanvas } from './components/OrchestratorCanvas.tsx';
import { SimpleMarketsView } from './components/SimpleMarketsView.tsx';
import { SimpleMlBrainView } from './components/SimpleMlBrainView.tsx';
import { SettingsView } from './components/SettingsView.tsx';
import { ReadinessTrackerView } from './components/ReadinessTrackerView.tsx';
import {
  hydrateServerFromCloudVault,
  isOwnerGoogleUser,
  readNineFailoverTablesFromFirestore,
  signInWithGoogleSso,
  signOutFirebase,
  subscribeAuthState,
  subscribeWorkspaceToken,
  syncFullCloudVaultBackup,
  syncModelVaultToFirestore,
  syncNineFailoverTablesToFirestore,
  syncRegimeStatsToFirestore,
  syncUserSsoProfile,
  syncUserSsoToPostgres,
  trackUserUsageEvent,
  type FailoverBackupHealthSummary,
  type UserSsoProfileRecord,
} from './lib/firebaseClient.ts';
import type { ExecutionAuditRecord, ExecutionMode, MarketArchiveMeta } from './lib/hybridBrainTypes.ts';

type WorkspaceTab = 'orchestrator' | 'markets' | 'brain' | 'readiness' | 'settings';

const NAV_TABS: Array<{ id: WorkspaceTab; label: string }> = [
  { id: 'orchestrator', label: 'Orchestrator' },
  { id: 'markets', label: 'Markets' },
  { id: 'brain', label: 'AstraQ AI' },
  { id: 'readiness', label: 'Go-Live 15%' },
  { id: 'settings', label: 'Settings' },
];

const GoogleGLogo: React.FC = () => (
  <svg
    version="1.1"
    xmlns="http://www.w3.org/2000/svg"
    viewBox="0 0 48 48"
    className="w-3.5 h-3.5 shrink-0"
    aria-hidden="true"
  >
    <path
      fill="#EA4335"
      d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"
    />
    <path
      fill="#4285F4"
      d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"
    />
    <path
      fill="#FBBC05"
      d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"
    />
    <path
      fill="#34A853"
      d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"
    />
    <path fill="none" d="M0 0h48v48H0z" />
  </svg>
);

export default function App() {
  const [activeTab, setActiveTab] = useState<WorkspaceTab>('orchestrator');
  const [overview, setOverview] = useState<any | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [wsLiveConnected, setWsLiveConnected] = useState<boolean>(false);
  const [pushTransport, setPushTransport] = useState<'WS' | 'SSE' | 'POLL'>('POLL');

  const [bannerNotice, setBannerNotice] = useState<{ tone: 'info' | 'warn'; text: string } | null>(
    null
  );

  // Google Single Sign-On (SSO) + Persisted Profile + 9-Table Firebase Failover Mirror
  const [user, setUser] = useState<User | null>(null);
  const [ssoProfile, setSsoProfile] = useState<UserSsoProfileRecord | null>(null);
  const [workspaceToken, setWorkspaceToken] = useState<string | null>(null);
  const [signingInSso, setSigningInSso] = useState<boolean>(false);
  const [failoverHealth, setFailoverHealth] = useState<FailoverBackupHealthSummary | null>(null);
  const [failoverActive, setFailoverActive] = useState<boolean>(false);

  const hydratedForUidRef = useRef<string | null>(null);
  const lastBackupSigRef = useRef<string>('');
  const backupInFlightRef = useRef<boolean>(false);
  const lastFailoverMirrorMsRef = useRef<number>(0);
  const pulseInFlightRef = useRef<boolean>(false);
  const loadedModelVersionRef = useRef<number | null>(null);
  const loadedWfRunIdRef = useRef<string | null>(null);

  const handleTabSelect = useCallback((tab: WorkspaceTab) => {
    setActiveTab(tab);
    void trackUserUsageEvent('TAB_VISIT', tab);
  }, []);

  const runNineTableFailoverMirror = useCallback(
    async (targetUser: User | null, force = false): Promise<FailoverBackupHealthSummary | null> => {
      if (!targetUser || !isOwnerGoogleUser(targetUser)) return null;
      const now = Date.now();
      if (!force && now - lastFailoverMirrorMsRef.current < 45_000) {
        return null;
      }
      lastFailoverMirrorMsRef.current = now;
      const summary = await syncNineFailoverTablesToFirestore(targetUser);
      setFailoverHealth(summary);
      return summary;
    },
    []
  );

  const loadOverview = useCallback(async (silent = false) => {
    try {
      if (!silent) setLoadError(null);
      const res = await fetch('/api/v3/overview');
      if (!res.ok) {
        throw new Error(`Overview API returned ${res.status}`);
      }
      const data = await res.json();
      loadedModelVersionRef.current = data?.mlSummary?.version ?? null;
      loadedWfRunIdRef.current = data?.mlSummary?.walkForward?.runId ?? null;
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

  const applyLivePulse = useCallback(
    (pulse: any) => {
      if (!pulse || typeof pulse !== 'object') return;
      const nextModelVersion: number | null = pulse?.mlLive?.version ?? null;
      const nextWfRunId: string | null = pulse?.mlLive?.walkForwardRunId ?? null;

      if (
        (loadedModelVersionRef.current !== null &&
          nextModelVersion !== null &&
          nextModelVersion !== loadedModelVersionRef.current) ||
        (loadedWfRunIdRef.current !== null &&
          nextWfRunId !== null &&
          nextWfRunId !== loadedWfRunIdRef.current)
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
                persistence: pulse.mlLive?.persistence ?? prev.mlSummary.persistence,
              }
            : prev.mlSummary,
        };
      });
    },
    [loadOverview]
  );

  const applyTickBatch = useCallback(
    (
      ticks: Array<{
        instrumentKey: string;
        symbol?: string;
        ltp: number;
        prevClose?: number;
        changePct?: number;
        bid?: number;
        ask?: number;
        spreadPct?: number;
        volume?: number;
        oi?: number;
        updatedAtMs?: number;
        liveSource?: string;
      }>,
      liveTickCount?: number
    ) => {
      if (!Array.isArray(ticks) || ticks.length === 0) return;
      setOverview((prev: any) => {
        if (!prev) return prev;
        const byKey = new Map<string, any>();
        const bySym = new Map<string, any>();
        for (const t of ticks) {
          if (t?.instrumentKey) byKey.set(t.instrumentKey, t);
          if (t?.symbol) bySym.set(String(t.symbol).toUpperCase(), t);
        }

        const prevBook: any[] = Array.isArray(prev.tickBook) ? prev.tickBook : [];
        const seenKeys = new Set<string>();
        const nextBook = prevBook.map((entry) => {
          const delta = byKey.get(entry.instrumentKey);
          if (!delta) return entry;
          seenKeys.add(entry.instrumentKey);
          return { ...entry, ...delta };
        });
        for (const [k, delta] of byKey.entries()) {
          if (!seenKeys.has(k)) nextBook.push(delta);
        }

        let nextAutonomous = prev.autonomous;
        if (prev.autonomous && Array.isArray(prev.autonomous.universe)) {
          let universeChanged = false;
          const nextUniverse = prev.autonomous.universe.map((asset: any) => {
            const symKey = String(asset.symbol || '').toUpperCase();
            const delta =
              bySym.get(symKey) ??
              (symKey === 'NIFTY' ? byKey.get('NSE_INDEX|Nifty 50') : undefined) ??
              (symKey === 'BANKNIFTY' ? byKey.get('NSE_INDEX|Nifty Bank') : undefined) ??
              (symKey === 'SENSEX' ? byKey.get('BSE_INDEX|SENSEX') : undefined);
            if (!delta || !(delta.ltp > 0)) return asset;
            universeChanged = true;
            const ltp = Number(delta.ltp.toFixed(2));
            const step = Number(asset.strikeStep) || 50;
            return {
              ...asset,
              spotPrice: ltp,
              dayChangePct: typeof delta.changePct === 'number' ? delta.changePct : asset.dayChangePct,
              isLiveQuote:
                delta.liveSource === 'LIVE_WS' || delta.liveSource === 'LIVE_REST'
                  ? true
                  : asset.isLiveQuote,
              atmStrike: Math.round(ltp / step) * step,
            };
          });

          const nextChannels = Array.isArray(prev.autonomous.channels)
            ? prev.autonomous.channels.map((ch: any) => {
                const delta =
                  ch.group === 'NIFTY'
                    ? byKey.get('NSE_INDEX|Nifty 50')
                    : ch.group === 'BANKNIFTY'
                    ? byKey.get('NSE_INDEX|Nifty Bank')
                    : ch.group === 'SENSEX'
                    ? byKey.get('BSE_INDEX|SENSEX')
                    : undefined;
                if (!delta || !(delta.ltp > 0)) return ch;
                return { ...ch, spotPrice: Number(delta.ltp.toFixed(2)) };
              })
            : prev.autonomous.channels;

          if (universeChanged) {
            nextAutonomous = {
              ...prev.autonomous,
              universe: nextUniverse,
              channels: nextChannels,
            };
          }
        }

        const nextWsFeed = prev.wsFeed
          ? {
              ...prev.wsFeed,
              lastTickAgeMs: 0,
              liveTickCount:
                typeof liveTickCount === 'number' && liveTickCount > (prev.wsFeed.liveTickCount ?? 0)
                  ? liveTickCount
                  : (prev.wsFeed.liveTickCount ?? 0) + ticks.length,
              tickCount:
                typeof liveTickCount === 'number' && liveTickCount > (prev.wsFeed.tickCount ?? 0)
                  ? liveTickCount
                  : (prev.wsFeed.tickCount ?? 0) + ticks.length,
            }
          : prev.wsFeed;

        return {
          ...prev,
          tickBook: nextBook,
          wsFeed: nextWsFeed,
          autonomous: nextAutonomous,
        };
      });
    },
    []
  );

  const loadLivePulseFallback = useCallback(async () => {
    if (pulseInFlightRef.current) return;
    if (typeof document !== 'undefined' && document.hidden) return;
    pulseInFlightRef.current = true;
    try {
      const res = await fetch('/api/v3/live-pulse');
      if (!res.ok) return;
      const pulse = await res.json();
      applyLivePulse(pulse);
    } catch {
      // Transient fallback poll miss ignored
    } finally {
      pulseInFlightRef.current = false;
    }
  }, [applyLivePulse]);

  // 1. Initial full overview load + Zero-Lag Dual Push (`/ws/v3` WebSocket + automatic `/api/v3/stream` SSE failover)
  useEffect(() => {
    void loadOverview(false);

    let disposed = false;
    let socket: WebSocket | null = null;
    let eventSource: EventSource | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let reconnectAttempt = 0;

    const handleFrame = (raw: string) => {
      try {
        const msg = JSON.parse(raw) as {
          type?: string;
          data?: unknown;
          ticks?: any[];
          liveTickCount?: number;
        };
        if (msg.type === 'TICK_BATCH' && Array.isArray(msg.ticks)) {
          applyTickBatch(msg.ticks, msg.liveTickCount);
        } else if ((msg.type === 'PULSE_SNAPSHOT' || msg.type === 'PULSE_UPDATE') && msg.data) {
          applyLivePulse(msg.data);
        }
      } catch {
        // Ignore malformed frame
      }
    };

    const closeSse = () => {
      if (eventSource) {
        try {
          eventSource.close();
        } catch {
          // Ignore close error
        }
        eventSource = null;
      }
    };

    const connectSse = () => {
      if (disposed || typeof window === 'undefined' || typeof EventSource === 'undefined') return;
      if (eventSource && eventSource.readyState !== EventSource.CLOSED) return;
      try {
        const es = new EventSource('/api/v3/stream');
        eventSource = es;
        es.onopen = () => {
          if (disposed) return;
          setWsLiveConnected(true);
          setPushTransport('SSE');
        };
        es.onmessage = (ev) => {
          handleFrame(String(ev.data));
        };
        es.onerror = () => {
          if (disposed) return;
          if (!socket || socket.readyState !== WebSocket.OPEN) {
            setWsLiveConnected(false);
            setPushTransport('POLL');
          }
        };
      } catch {
        setWsLiveConnected(false);
        setPushTransport('POLL');
      }
    };

    const connectWs = () => {
      if (disposed || typeof window === 'undefined') return;
      const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const wsUrl = `${proto}//${window.location.host}/ws/v3`;
      try {
        socket = new WebSocket(wsUrl);
      } catch {
        connectSse();
        return;
      }

      socket.onopen = () => {
        reconnectAttempt = 0;
        closeSse();
        setWsLiveConnected(true);
        setPushTransport('WS');
      };

      socket.onmessage = (ev) => {
        handleFrame(String(ev.data));
      };

      socket.onerror = () => {
        connectSse();
      };

      socket.onclose = () => {
        if (disposed) return;
        connectSse();
        const delayMs = Math.min(10_000, 1_500 * Math.pow(1.6, reconnectAttempt));
        reconnectAttempt += 1;
        reconnectTimer = setTimeout(connectWs, delayMs);
      };
    };

    connectWs();

    // Fast 1s HTTP fallback ONLY if BOTH WebSocket and SSE are currently disconnected
    const fallbackTimer = setInterval(() => {
      const wsOpen = Boolean(socket && socket.readyState === WebSocket.OPEN);
      const sseOpen = Boolean(eventSource && eventSource.readyState === EventSource.OPEN);
      if (!wsOpen && !sseOpen) {
        void loadLivePulseFallback();
      }
    }, 1_000);

    const handleVisibility = () => {
      if (typeof document !== 'undefined' && !document.hidden) {
        if (socket && socket.readyState === WebSocket.OPEN) {
          socket.send(JSON.stringify({ type: 'REQUEST_PULSE' }));
        } else {
          void loadLivePulseFallback();
        }
      }
    };
    document.addEventListener('visibilitychange', handleVisibility);

    return () => {
      disposed = true;
      clearInterval(fallbackTimer);
      if (reconnectTimer) clearTimeout(reconnectTimer);
      document.removeEventListener('visibilitychange', handleVisibility);
      closeSse();
      if (socket) {
        try {
          socket.close();
        } catch {
          // Ignore close error
        }
      }
    };
  }, [loadOverview, applyLivePulse, applyTickBatch, loadLivePulseFallback]);

  // 2. Persistent Google Single Sign-On (SSO) Listener + Profile Persistence + Automatic Failover Check
  useEffect(() => {
    const unsubAuth = subscribeAuthState((u) => {
      setUser(u);
      if (!u) {
        setSsoProfile(null);
        setFailoverActive(false);
        hydratedForUidRef.current = null;
        lastBackupSigRef.current = '';
        return;
      }

      const isNewSession = hydratedForUidRef.current !== u.uid;
      hydratedForUidRef.current = u.uid;

      void (async () => {
        try {
          const [pgProfile, fsProfile] = await Promise.all([
            syncUserSsoToPostgres(u, isNewSession),
            syncUserSsoProfile(u, isNewSession).catch(() => null),
          ]);
          const resolvedProfile = pgProfile || fsProfile;
          if (resolvedProfile) {
            setSsoProfile(resolvedProfile);
          } else {
            setSsoProfile({
              userId: u.uid,
              email: u.email || '',
              displayName: u.displayName || u.email || 'Google User',
              photoURL: u.photoURL || '',
              providerId: 'google.com',
              role: isOwnerGoogleUser(u) ? 'OWNER' : 'VIEWER',
              loginCount: 1,
              lastDeviceHint: 'Web Session',
            });
          }
        } catch {
          setSsoProfile({
            userId: u.uid,
            email: u.email || '',
            displayName: u.displayName || u.email || 'Google User',
            photoURL: u.photoURL || '',
            providerId: 'google.com',
            role: isOwnerGoogleUser(u) ? 'OWNER' : 'VIEWER',
            loginCount: 1,
            lastDeviceHint: 'Web Session',
          });
        }

        // Owner SSO: Check PostgreSQL health. Read Firebase failover backup ONLY if PostgreSQL is unreachable;
        // otherwise mirror all 9 canonical PostgreSQL tables asynchronously to Firebase failover collections.
        if (isNewSession && isOwnerGoogleUser(u)) {
          try {
            const dbRes = await fetch('/api/db/status');
            const dbJson = (await dbRes.json().catch(() => ({}))) as {
              postgres?: { connected?: boolean; status?: string };
            };
            const pgUp = Boolean(dbJson.postgres?.connected);

            if (!pgUp) {
              const fallback = await readNineFailoverTablesFromFirestore(u);
              if (fallback && fallback.health.mirroredTablesCount > 0) {
                setFailoverActive(true);
                setFailoverHealth(fallback.health);
                setBannerNotice({
                  tone: 'warn',
                  text: `PostgreSQL unreachable — Failover Mode active (loaded ${fallback.health.mirroredTablesCount}/9 Firebase backup tables).`,
                });
              }
              const hydrated = await hydrateServerFromCloudVault(u);
              if (hydrated.ok && (hydrated.mergedAudits > 0 || hydrated.mergedSamples > 0)) {
                await loadOverview(true);
              }
            } else {
              setFailoverActive(false);
              await runNineTableFailoverMirror(u, true);
              await syncFullCloudVaultBackup(u).catch(() => undefined);
            }
          } catch {
            // Silent recovery; continuous backup will retry on next state change
          }
        }
      })();
    });

    const unsubToken = subscribeWorkspaceToken((tok) => {
      setWorkspaceToken(tok);
    });

    return () => {
      unsubAuth();
      unsubToken();
    };
  }, [loadOverview, runNineTableFailoverMirror]);

  // 3. Continuous Asynchronous 9-Table Failover Mirror on State Changes (Owner SSO)
  useEffect(() => {
    if (!user || !overview || !isOwnerGoogleUser(user)) return;
    if (backupInFlightRef.current) return;

    const audits: ExecutionAuditRecord[] = overview.execution?.audits ?? [];
    const archives: MarketArchiveMeta[] = overview.recorder?.archives ?? [];
    const eventsCount = overview.autonomous?.recentEvents?.length ?? 0;
    const latestEventId = overview.autonomous?.recentEvents?.[0]?.id ?? '';

    const sig = [
      user.uid,
      overview.mlSummary?.version ?? 0,
      overview.mlSummary?.specialistB?.totalMicrostructureSamples ?? 0,
      audits.length,
      audits[0]?.auditId ?? '',
      audits[0]?.status ?? '',
      audits[0]?.stopLossPrice ?? '',
      audits[0]?.exitPrice ?? '',
      audits[0]?.endTimeIst ?? '',
      archives[0]?.dateIst ?? '',
      archives[0]?.barsRecorded ?? 0,
      eventsCount,
      latestEventId,
    ].join('|');

    if (sig === lastBackupSigRef.current) return;
    lastBackupSigRef.current = sig;
    backupInFlightRef.current = true;

    void (async () => {
      try {
        await runNineTableFailoverMirror(user, false);
        await syncFullCloudVaultBackup(user).catch(() => undefined);
        if (overview.mlSummary) {
          await syncModelVaultToFirestore(user.uid, overview.mlSummary).catch(() => undefined);
        }
        if (Array.isArray(overview.regimeStats) && overview.regimeStats.length > 0) {
          await syncRegimeStatsToFirestore(user.uid, overview.regimeStats).catch(() => undefined);
        }
      } finally {
        backupInFlightRef.current = false;
      }
    })();
  }, [user, overview, runNineTableFailoverMirror]);

  const handleGoogleSsoSignIn = async () => {
    setSigningInSso(true);
    setBannerNotice(null);
    try {
      const { user: signedUser, accessToken } = await signInWithGoogleSso();
      const wsLabel = accessToken ? ' + Google Tasks & Gmail active' : '';
      setBannerNotice({
        tone: 'info',
        text: isOwnerGoogleUser(signedUser)
          ? `Signed in via Google SSO (${signedUser.email}). PostgreSQL primary + 9-table Firebase failover active${wsLabel}.`
          : `Signed in via Google SSO (${signedUser.email}) in Read-Only Viewer mode${wsLabel}.`,
      });
    } catch (err) {
      setBannerNotice({
        tone: 'warn',
        text:
          err instanceof Error
            ? `Google SSO sign-in cancelled: ${err.message}`
            : 'Google SSO sign-in cancelled.',
      });
    } finally {
      setSigningInSso(false);
    }
  };

  const executionMode: ExecutionMode = overview?.execution?.mode ?? 'LIVE';
  const liveBrokerDispatchEnabled = Boolean(
    overview?.execution?.liveBrokerDispatchEnabled ?? overview?.settings?.liveBrokerDispatchEnabled
  );
  const autonomous = overview?.autonomous ?? null;
  const wsFeed = overview?.wsFeed ?? null;
  const tickBook: Array<{
    instrumentKey: string;
    symbol?: string;
    ltp: number;
    changePct?: number;
    liveSource?: string;
  }> = overview?.tickBook ?? [];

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

  const marketClosedPaused = Boolean(
    wsFeed?.marketClosedPaused || wsFeed?.mode === 'MARKET_CLOSED_PAUSED'
  );
  const feedModeLabel = marketClosedPaused
    ? 'Market Closed · Upstox Paused'
    : wsFeed?.mode === 'LIVE_UPSTOX_V3'
    ? 'Upstox V3 WebSocket'
    : wsFeed?.mode === 'LIVE_UPSTOX_REST'
    ? 'Upstox Live Stream'
    : 'Awaiting Daily Token';
  const watchdogHealthy = Boolean(
    wsFeed && !marketClosedPaused && !wsFeed.staleBlocked && wsFeed.connected
  );
  const watchdogAwaitingFeed = Boolean(
    wsFeed && !marketClosedPaused && !wsFeed.connected && !wsFeed.liveDataActive && !wsFeed.staleBlocked
  );

  const executionBadgeText =
    executionMode === 'PAPER'
      ? 'Paper Trading · Locked'
      : executionMode === 'SEMI_AUTO'
      ? 'Semi-Auto Shadow · Locked'
      : liveBrokerDispatchEnabled
      ? 'Upstox Live · Locked'
      : 'Live Shadow (Paper) · Locked';

  return (
    <div className="min-h-screen bg-[#090B10] text-slate-100 flex flex-col">
      {/* Strict 3-Zone Top Bar: Wordmark | Nav Links | Google SSO Account */}
      <header className="sticky top-0 z-30 h-16 bg-[#090B10]/95 backdrop-blur border-b border-slate-800/80">
        <div className="max-w-[1320px] mx-auto h-full px-4 sm:px-6 flex items-center justify-between gap-4">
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

          {/* Center: Clean Text Nav Links with Subtle Active Underline */}
          <nav aria-label="Primary views" className="hidden md:flex items-center gap-7 h-full">
            {NAV_TABS.map((tab) => {
              const active = activeTab === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => handleTabSelect(tab.id)}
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

          {/* Right: Google Single Sign-On (SSO) Account Control */}
          <div className="flex items-center shrink-0">
            {user ? (
              <div className="inline-flex items-center gap-2 bg-[#141A28] border border-slate-800 rounded-lg pl-2 pr-2.5 py-1.5">
                {user.photoURL ? (
                  <img
                    src={user.photoURL}
                    alt={user.displayName || 'Google account'}
                    referrerPolicy="no-referrer"
                    className="w-6 h-6 rounded-full object-cover border border-slate-700"
                  />
                ) : (
                  <div className="w-6 h-6 rounded-full bg-blue-600/30 border border-blue-500/40 flex items-center justify-center text-[11px] font-semibold text-blue-200">
                    {(user.displayName || user.email || 'U').slice(0, 1).toUpperCase()}
                  </div>
                )}
                <div className="hidden sm:flex flex-col leading-tight max-w-[140px]">
                  <span className="text-[11px] font-medium text-white truncate">
                    {ssoProfile?.displayName || user.displayName || user.email}
                  </span>
                  <span className="text-[10px] text-emerald-400">
                    {ssoProfile?.role === 'OWNER'
                      ? workspaceToken
                        ? 'SSO · Cloud + Workspace'
                        : 'SSO · Cloud Sync'
                      : 'SSO · Read-Only'}
                  </span>
                </div>
                <button
                  type="button"
                  title="Sign out of Google SSO"
                  onClick={() => void signOutFirebase()}
                  className="p-1 text-slate-400 hover:text-white rounded transition-colors"
                >
                  <LogOut className="w-3.5 h-3.5" />
                </button>
              </div>
            ) : (
              <button
                type="button"
                disabled={signingInSso}
                onClick={() => void handleGoogleSsoSignIn()}
                className="inline-flex items-center gap-2 px-3.5 py-2 text-xs font-medium bg-white hover:bg-slate-100 text-[#1f1f1f] border border-slate-300 rounded-lg shadow-sm transition-colors whitespace-nowrap disabled:opacity-50"
              >
                <GoogleGLogo />
                <span>{signingInSso ? 'Signing in…' : 'Sign in with Google'}</span>
              </button>
            )}
          </div>
        </div>
      </header>

      {/* Mobile Tab Bar */}
      <div className="md:hidden border-b border-slate-800/80 bg-[#090B10] px-4 flex items-center gap-5 overflow-x-auto">
        {NAV_TABS.map((tab) => {
          const active = activeTab === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              onClick={() => handleTabSelect(tab.id)}
              className={`relative py-3 text-xs font-medium whitespace-nowrap shrink-0 ${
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
      <main className="flex-1 w-full max-w-[1320px] mx-auto px-4 sm:px-6 py-6 space-y-6">
        {/* Live Engine Strip + Strictly Read-Only Locked Execution Mode Badge */}
        {overview && (
          <section
            aria-label="Live Engine Status"
            className="bg-[#10141E] border border-slate-800/80 rounded-xl px-5 py-3.5 space-y-3"
          >
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
                <span className="font-semibold text-white">AstraQ Engine</span>
                <span className="text-slate-700">·</span>
                <span className="text-slate-400 font-mono-num">
                  13 Assets · Cycle #{autonomous?.cycleCount ?? 0} · {autonomous?.istTime ?? '—'} IST
                </span>
              </div>

              <div className="flex items-center gap-2.5 text-xs">
                <span
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[#090B10] border border-slate-800 text-amber-300 font-medium whitespace-nowrap"
                  title="Settings are locked read-only across all devices"
                >
                  <Lock className="w-3.5 h-3.5 text-amber-400" />
                  {executionBadgeText}
                </span>
              </div>
            </div>

            {/* Live Market Stream Ticker & Real-Time WebSocket Strip */}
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
                  className={`inline-flex items-center gap-1 ${
                    wsLiveConnected ? 'text-emerald-400 font-medium' : 'text-amber-400'
                  }`}
                >
                  <Wifi className="w-3 h-3" />
                  {pushTransport === 'WS'
                    ? 'WS Push Live'
                    : pushTransport === 'SSE'
                    ? 'SSE Push Live'
                    : 'HTTP Fallback'}
                </span>
                <span className="text-slate-700">·</span>
                <span
                  className={
                    marketClosedPaused
                      ? 'text-amber-300 font-medium'
                      : wsFeed?.liveDataActive
                      ? 'text-emerald-400 font-medium'
                      : 'text-slate-400'
                  }
                >
                  {feedModeLabel}
                </span>
                <span className="text-slate-700">·</span>
                <span
                  className={
                    marketClosedPaused
                      ? 'text-slate-400'
                      : watchdogHealthy
                      ? 'text-emerald-400'
                      : watchdogAwaitingFeed
                      ? 'text-amber-400'
                      : 'text-rose-400 font-medium'
                  }
                >
                  {marketClosedPaused
                    ? wsFeed?.nextResumeIstLabel
                      ? `Resumes ${wsFeed.nextResumeIstLabel}`
                      : '08:30–15:50 IST Only'
                    : watchdogHealthy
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

            {bannerNotice && (
              <div
                className={`rounded-lg px-3.5 py-2 text-xs flex items-center justify-between gap-4 border ${
                  bannerNotice.tone === 'warn'
                    ? 'bg-amber-950/20 border-amber-800/60 text-amber-200'
                    : 'bg-[#090B10] border-slate-800 text-slate-200'
                }`}
              >
                <span className="inline-flex items-center gap-2">
                  <ShieldCheck className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                  {bannerNotice.text}
                </span>
                <button
                  type="button"
                  onClick={() => setBannerNotice(null)}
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
              Connecting NIFTY, BANKNIFTY, SENSEX, and Top 10 NSE stocks in Live Shadow Paper mode.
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
                  realizedNetPnlInr: overview.execution?.totals?.realizedNetPnlInr ?? 0,
                  unrealizedNetPnlInr: overview.execution?.totals?.unrealizedNetPnlInr ?? 0,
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
                signingInSso={signingInSso}
                onRequestSso={handleGoogleSsoSignIn}
              />
            )}

            {activeTab === 'settings' && (
              <SettingsView
                settings={overview.settings ?? null}
                upstoxLifecycle={overview.upstoxLifecycle ?? null}
                secretsConfigured={overview.secretsConfigured ?? null}
                ssoProfile={ssoProfile}
                user={user}
                failoverHealth={failoverHealth}
                failoverActive={failoverActive}
                onMirrorFailoverNow={() => runNineTableFailoverMirror(user, true)}
                onRequestSso={handleGoogleSsoSignIn}
                onUpdated={() => loadOverview(true)}
              />
            )}
          </>
        ) : null}
      </main>
    </div>
  );
}
