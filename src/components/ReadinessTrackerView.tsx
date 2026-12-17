import React, { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  CalendarClock,
  CheckCircle2,
  Circle,
  ListChecks,
  Lock,
  Mail,
  RefreshCw,
  Send,
  ShieldCheck,
  Sparkles,
  X,
} from 'lucide-react';
import type { User } from 'firebase/auth';
import { clearWorkspaceAccessToken } from '../lib/firebaseClient.ts';
import type {
  ReadinessMilestoneId,
  ReadinessTrackerStatus,
} from '../lib/readinessTracker.ts';
import type { LiveGoogleTaskItem } from '../lib/googleWorkspaceProxy.ts';

interface ReadinessTrackerViewProps {
  user: User | null;
  workspaceToken: string | null;
  signingInSso: boolean;
  onRequestSso: () => Promise<void>;
}

export const ReadinessTrackerView: React.FC<ReadinessTrackerViewProps> = ({
  user,
  workspaceToken,
  signingInSso,
  onRequestSso,
}) => {
  const [status, setStatus] = useState<ReadinessTrackerStatus | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  // Google Workspace live state (never seeded with fake data)
  const [loadingTasks, setLoadingTasks] = useState<boolean>(false);
  const [liveTasks, setLiveTasks] = useState<LiveGoogleTaskItem[]>([]);
  const [liveTaskListExists, setLiveTaskListExists] = useState<boolean>(false);
  const [workspaceAuthError, setWorkspaceAuthError] = useState<string | null>(null);

  // Gemini & Workspace action states
  const [generatingBrief, setGeneratingBrief] = useState<boolean>(false);
  const [syncingTasks, setSyncingTasks] = useState<boolean>(false);
  const [sendingEmail, setSendingEmail] = useState<boolean>(false);
  const [updatingMilestoneId, setUpdatingMilestoneId] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ tone: 'ok' | 'warn'; text: string } | null>(null);

  // Explicit confirmation modals (mandatory before any Workspace mutation)
  const [showTasksConfirm, setShowTasksConfirm] = useState<boolean>(false);
  const [showEmailConfirm, setShowEmailConfirm] = useState<boolean>(false);
  const [draftSubject, setDraftSubject] = useState<string>('');
  const [draftBody, setDraftBody] = useState<string>('');

  const loadStatus = useCallback(async () => {
    try {
      const res = await fetch('/api/readiness/status');
      if (!res.ok) throw new Error(`Readiness API returned ${res.status}`);
      const data = await res.json();
      if (data?.readiness) {
        setStatus(data.readiness);
      }
      setLoadError(null);
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : 'Unable to load readiness tracker');
    } finally {
      setLoading(false);
    }
  }, []);

  const loadLiveGoogleTasks = useCallback(async (token: string) => {
    setLoadingTasks(true);
    setWorkspaceAuthError(null);
    try {
      const res = await fetch('/api/workspace/tasks/list', {
        headers: { Authorization: `Bearer ${token}` },
      });
      const data = await res.json();
      if (res.status === 401 || res.status === 403 || data?.unauthorized) {
        clearWorkspaceAccessToken();
        setLiveTasks([]);
        setLiveTaskListExists(false);
        setWorkspaceAuthError(
          'Your Google SSO Workspace session expired or needs Tasks & Gmail consent. Refresh your top-bar Google SSO session to continue.'
        );
        return;
      }
      if (!res.ok || !data?.ok) {
        setWorkspaceAuthError(data?.error || 'Could not load Google Tasks.');
        return;
      }
      setLiveTaskListExists(Boolean(data.taskListId));
      setLiveTasks(Array.isArray(data.tasks) ? data.tasks : []);
    } catch (err) {
      setWorkspaceAuthError(err instanceof Error ? err.message : 'Network error reading Google Tasks.');
    } finally {
      setLoadingTasks(false);
    }
  }, []);

  useEffect(() => {
    void loadStatus();
  }, [loadStatus]);

  useEffect(() => {
    if (workspaceToken) {
      void loadLiveGoogleTasks(workspaceToken);
    } else {
      setLiveTasks([]);
      setLiveTaskListExists(false);
    }
  }, [workspaceToken, loadLiveGoogleTasks]);

  const handleToggleMilestone = async (id: ReadinessMilestoneId, nextVerified: boolean) => {
    setUpdatingMilestoneId(id);
    setFeedback(null);
    try {
      const res = await fetch(`/api/readiness/milestone/${encodeURIComponent(id)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ manualVerified: nextVerified }),
      });
      const data = await res.json();
      if (!res.ok || !data?.ok) {
        setFeedback({ tone: 'warn', text: data?.message || 'Unable to update milestone.' });
      } else {
        setStatus(data.readiness);
        setFeedback({ tone: 'ok', text: data.message });
      }
    } catch (err) {
      setFeedback({
        tone: 'warn',
        text: err instanceof Error ? err.message : 'Milestone update failed.',
      });
    } finally {
      setUpdatingMilestoneId(null);
    }
  };

  const handleGenerateGeminiBrief = async (openEmailModalAfter = false) => {
    setGeneratingBrief(true);
    setFeedback(null);
    try {
      const res = await fetch('/api/readiness/gemini-brief', { method: 'POST' });
      const data = await res.json();
      if (!res.ok || !data?.ok) {
        setFeedback({
          tone: 'warn',
          text: data?.error || 'Gemini could not generate today’s readiness briefing.',
        });
        return;
      }
      setStatus(data.readiness);
      if (data.briefing) {
        setDraftSubject(data.briefing.emailSubject);
        setDraftBody(data.briefing.emailBodyText);
      }
      setFeedback({
        tone: 'ok',
        text: `Gemini EOD readiness briefing generated (${data.readiness.overallCompletionPct}% complete).`,
      });
      if (openEmailModalAfter && data.briefing) {
        setShowEmailConfirm(true);
      }
    } catch (err) {
      setFeedback({
        tone: 'warn',
        text: err instanceof Error ? err.message : 'Network error calling Gemini briefing API.',
      });
    } finally {
      setGeneratingBrief(false);
    }
  };

  const handleOpenEmailModal = async () => {
    if (!status) return;
    if (status.latestGeminiBriefing && status.latestGeminiBriefing.emailBodyText) {
      setDraftSubject(status.latestGeminiBriefing.emailSubject);
      setDraftBody(status.latestGeminiBriefing.emailBodyText);
      setShowEmailConfirm(true);
      return;
    }
    await handleGenerateGeminiBrief(true);
  };

  const handleConfirmSyncTasks = async () => {
    if (!workspaceToken) return;
    setSyncingTasks(true);
    setFeedback(null);
    try {
      const res = await fetch('/api/workspace/tasks/sync', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${workspaceToken}`,
          'Content-Type': 'application/json',
        },
      });
      const data = await res.json();
      if (res.status === 401 || res.status === 403 || data?.unauthorized) {
        clearWorkspaceAccessToken();
        setShowTasksConfirm(false);
        setWorkspaceAuthError(
          'Google Tasks session expired. Refresh your unified Google SSO session to reconnect.'
        );
        return;
      }
      if (!res.ok || !data?.ok) {
        setFeedback({ tone: 'warn', text: data?.error || 'Failed to sync tasks to Google Tasks.' });
        return;
      }
      setStatus(data.readiness);
      setLiveTaskListExists(true);
      setLiveTasks(Array.isArray(data.tasks) ? data.tasks : []);
      setShowTasksConfirm(false);
      setFeedback({
        tone: 'ok',
        text: `Synced ${data.syncedCount} milestones to Google Tasks list "${data.taskListTitle}".`,
      });
    } catch (err) {
      setFeedback({
        tone: 'warn',
        text: err instanceof Error ? err.message : 'Network error syncing Google Tasks.',
      });
    } finally {
      setSyncingTasks(false);
    }
  };

  const handleConfirmSendEmail = async () => {
    if (!workspaceToken || !status) return;
    setSendingEmail(true);
    setFeedback(null);
    try {
      const res = await fetch('/api/workspace/gmail/send', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${workspaceToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          to: status.recipientEmail,
          subject: draftSubject,
          bodyText: draftBody,
        }),
      });
      const data = await res.json();
      if (res.status === 401 || res.status === 403 || data?.unauthorized) {
        clearWorkspaceAccessToken();
        setShowEmailConfirm(false);
        setWorkspaceAuthError(
          'Gmail send session expired. Refresh your unified Google SSO session to reconnect.'
        );
        return;
      }
      if (!res.ok || !data?.ok) {
        setFeedback({ tone: 'warn', text: data?.error || 'Unable to send email via Gmail.' });
        return;
      }
      setStatus(data.readiness);
      setShowEmailConfirm(false);
      setFeedback({
        tone: 'ok',
        text: `EOD readiness email sent via Gmail to ${data.to} (Message ID: ${data.messageId}).`,
      });
    } catch (err) {
      setFeedback({
        tone: 'warn',
        text: err instanceof Error ? err.message : 'Network error sending Gmail message.',
      });
    } finally {
      setSendingEmail(false);
    }
  };

  if (loading && !status) {
    return (
      <div className="py-20 flex flex-col items-center justify-center text-center space-y-3">
        <RefreshCw className="w-5 h-5 text-blue-500 animate-spin" />
        <div className="text-xs text-slate-400">Loading 15% Go-Live Readiness Tracker…</div>
      </div>
    );
  }

  if (loadError && !status) {
    return (
      <div className="bg-[#10141E] border border-slate-800 rounded-xl p-6 text-center space-y-2">
        <div className="text-sm font-semibold text-white">Unable to Load Readiness Tracker</div>
        <p className="text-xs text-slate-400">{loadError}</p>
      </div>
    );
  }

  if (!status) return null;

  const completedMilestonesCount = status.milestones.filter((m) => m.completed).length;

  return (
    <div className="space-y-6">
      {/* SECTION 1: HERO PROGRESS & SCHEDULE */}
      <section className="bg-[#10141E] border border-slate-800/80 rounded-xl p-6 space-y-5">
        <div className="flex flex-wrap items-start justify-between gap-4 border-b border-slate-800/80 pb-4">
          <div className="space-y-1">
            <div className="flex items-center gap-2">
              <Sparkles className="w-4 h-4 text-blue-400" />
              <h1 className="text-lg font-semibold text-white tracking-tight">
                Go-Live 15% Daily Tracker &amp; Gemini EOD Briefing
              </h1>
            </div>
            <p className="text-xs text-slate-400">
              Tracks the final 5 milestones from 85% to 100% live production readiness, syncs tasks to Google Tasks, and emails {status.recipientEmail} after NSE market close (15:35 IST) until 100% is reached.
            </p>
          </div>

          <div className="text-right font-mono-num">
            <div className="text-2xl font-bold text-white">
              {status.overallCompletionPct.toFixed(1)}%
              <span className="text-xs font-normal text-slate-500 ml-1.5">/ 100%</span>
            </div>
            <div
              className={`text-[11px] font-medium ${
                status.goalReached ? 'text-emerald-400' : 'text-amber-300'
              }`}
            >
              {status.goalReached
                ? 'Goal Reached · Daily Emails Auto-Stopped'
                : `${status.remainingPct.toFixed(1)}% remaining · ${completedMilestonesCount}/${status.milestones.length} milestones complete`}
            </div>
          </div>
        </div>

        {/* Progress Bar */}
        <div className="space-y-2">
          <div className="h-2.5 bg-[#090B10] border border-slate-800 rounded-full overflow-hidden flex">
            <div
              className="h-full bg-blue-600/80"
              style={{ width: `${status.baseCompletedPct}%` }}
              title="Core platform baseline (85%)"
            />
            <div
              className="h-full bg-emerald-500 transition-all duration-300"
              style={{ width: `${status.earnedRemainingPct}%` }}
              title={`Remaining 15% progress (+${status.earnedRemainingPct}%)`}
            />
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] font-mono-num text-slate-400">
            <span>Core Baseline: 85.0% Complete</span>
            <span>
              Final 15% Earned: +{status.earnedRemainingPct.toFixed(1)}% / 15.0%
            </span>
          </div>
        </div>

        {/* Pending 15:35 IST EOD Email Alert */}
        {status.pendingEodEmailIstDate && !status.goalReached && (
          <div className="bg-blue-950/30 border border-blue-700/60 rounded-lg px-4 py-3 flex flex-wrap items-center justify-between gap-3 text-xs">
            <div className="flex items-center gap-2 text-blue-200">
              <CalendarClock className="w-4 h-4 text-blue-400 shrink-0" />
              <span>
                Market-close EOD report for <strong className="font-mono-num">{status.pendingEodEmailIstDate}</strong> is ready to send to{' '}
                <strong className="font-mono-num">{status.recipientEmail}</strong>.
              </span>
            </div>
            {workspaceToken && (
              <button
                type="button"
                onClick={() => void handleOpenEmailModal()}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium bg-blue-600 hover:bg-blue-500 text-white rounded-md"
              >
                <Send className="w-3.5 h-3.5" />
                Review &amp; Send EOD Email
              </button>
            )}
          </div>
        )}

        {/* Daily Schedule & Recipient Summary (Locked Read-Only) */}
        <div className="bg-[#0B0F17] border border-slate-800/80 rounded-xl p-4 flex flex-wrap items-center justify-between gap-4">
          <div className="flex flex-wrap items-center gap-x-6 gap-y-2 text-xs">
            <div>
              <span className="text-[11px] text-slate-500 block">Daily EOD Email Recipient</span>
              <span className="font-mono-num text-white font-medium">{status.recipientEmail}</span>
            </div>
            <div>
              <span className="text-[11px] text-slate-500 block">Auto-Evaluation Schedule</span>
              <span className="text-slate-200">
                {status.autoScheduleEnabled
                  ? 'Every NSE trading day at 15:35 IST until 100%'
                  : 'Paused'}
              </span>
            </div>
          </div>

          <span className="inline-flex items-center gap-1.5 px-3 py-1.5 text-[11px] font-medium text-amber-300 bg-[#090B10] border border-slate-800 rounded-lg whitespace-nowrap">
            <Lock className="w-3 h-3 text-amber-400" />
            Schedule Locked · Read-Only
          </span>
        </div>
      </section>

      {/* SECTION 2: GOOGLE TASKS & GMAIL (UNIFIED APP-WIDE GOOGLE SSO) */}
      <section className="bg-[#10141E] border border-slate-800/80 rounded-xl p-6 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-800/80 pb-4">
          <div className="space-y-1">
            <h2 className="text-base font-semibold text-white">
              Google Tasks &amp; Gmail (Unified Google SSO)
            </h2>
            <p className="text-xs text-slate-400">
              {workspaceToken
                ? `Active via top-bar Google SSO (${user?.email ?? status.recipientEmail}) · Live Google Tasks & Gmail Send ready.`
                : user
                ? `Signed in via Google SSO (${user.email}). Refresh the SSO session once after a page reload to unlock in-memory Tasks & Gmail access.`
                : 'Uses the single app-wide Google SSO login in the top-right header for Cloud Sync, Google Tasks, and Gmail.'}
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
            <button
              type="button"
              disabled={generatingBrief}
              onClick={() => void handleGenerateGeminiBrief(false)}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium bg-[#141A28] hover:bg-slate-800 text-slate-100 border border-slate-700 rounded-lg transition-colors disabled:opacity-50"
            >
              <Sparkles className="w-3.5 h-3.5 text-blue-400" />
              {generatingBrief ? 'Running Gemini…' : 'Generate Gemini Briefing'}
            </button>

            {workspaceToken && (
              <>
                <button
                  type="button"
                  disabled={syncingTasks}
                  onClick={() => setShowTasksConfirm(true)}
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium bg-[#141A28] hover:bg-slate-800 text-white border border-slate-700 rounded-lg transition-colors disabled:opacity-50"
                >
                  <ListChecks className="w-3.5 h-3.5 text-emerald-400" />
                  Sync 15% to Google Tasks
                </button>
                <button
                  type="button"
                  disabled={sendingEmail || generatingBrief}
                  onClick={() => void handleOpenEmailModal()}
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium bg-blue-600 hover:bg-blue-500 text-white rounded-lg transition-colors disabled:opacity-50"
                >
                  <Mail className="w-3.5 h-3.5" />
                  Send EOD Email via Gmail
                </button>
              </>
            )}
          </div>
        </div>

        {feedback && (
          <div
            className={`rounded-lg px-3.5 py-2.5 text-xs border flex items-center justify-between gap-3 ${
              feedback.tone === 'ok'
                ? 'bg-emerald-950/20 border-emerald-800/60 text-emerald-200'
                : 'bg-amber-950/20 border-amber-800/60 text-amber-200'
            }`}
          >
            <span>{feedback.text}</span>
            <button
              type="button"
              onClick={() => setFeedback(null)}
              className="text-slate-400 hover:text-white"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        )}

        {workspaceAuthError && (
          <div className="rounded-lg px-3.5 py-2.5 text-xs border bg-amber-950/25 border-amber-700/60 text-amber-200 flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2">
              <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0" />
              <span>{workspaceAuthError}</span>
            </div>
            <button
              type="button"
              disabled={signingInSso}
              onClick={() => void onRequestSso()}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium bg-[#141A28] hover:bg-slate-800 text-white border border-slate-700 rounded-md disabled:opacity-50"
            >
              <RefreshCw className={`w-3 h-3 ${signingInSso ? 'animate-spin' : ''}`} />
              {signingInSso ? 'Refreshing…' : 'Refresh SSO Session'}
            </button>
          </div>
        )}

        {/* Unified SSO Status Notice (No separate Google login here) */}
        {!workspaceToken ? (
          <div className="bg-[#0B0F17] border border-slate-800/90 rounded-xl p-5 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4">
            <div className="space-y-1 max-w-2xl">
              <div className="flex items-center gap-2 text-sm font-semibold text-white">
                <ShieldCheck className="w-4 h-4 text-blue-400 shrink-0" />
                <span>
                  {user
                    ? `Google SSO Active (${user.email}) — Workspace Token Needs Refresh`
                    : 'Managed by Top-Bar Google SSO'}
                </span>
              </div>
              <p className="text-xs text-slate-400 leading-relaxed">
                {user ? (
                  <>
                    Your Google SSO profile is signed in, but Google Tasks &amp; Gmail OAuth access tokens are kept strictly in memory (cleared after a browser reload or 1-hour expiry). Refresh your single SSO session once to sync milestones to{' '}
                    <span className="text-slate-200 font-medium">Google Tasks</span> or email{' '}
                    <span className="font-mono-num text-slate-200">{status.recipientEmail}</span> via{' '}
                    <span className="text-slate-200 font-medium">Gmail</span>.
                  </>
                ) : (
                  <>
                    Sign in once using <strong className="text-slate-200">Sign in with Google</strong> in the top-right header. That single SSO session unlocks Cloud Vault sync, live{' '}
                    <span className="text-slate-200 font-medium">Google Tasks</span> milestone sync, and{' '}
                    <span className="text-slate-200 font-medium">Gmail</span> EOD dispatch (with confirmation before any write or send).
                  </>
                )}
              </p>
            </div>

            {user && (
              <button
                type="button"
                disabled={signingInSso}
                onClick={() => void onRequestSso()}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 bg-[#141A28] hover:bg-slate-800 text-slate-100 text-xs font-medium rounded-lg border border-slate-700 transition-colors whitespace-nowrap shrink-0 disabled:opacity-50"
              >
                <RefreshCw className={`w-3.5 h-3.5 text-blue-400 ${signingInSso ? 'animate-spin' : ''}`} />
                <span>{signingInSso ? 'Refreshing SSO…' : 'Refresh SSO Session'}</span>
              </button>
            )}
          </div>
        ) : (
          <div className="bg-[#0B0F17] border border-slate-800/80 rounded-xl p-4 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
              <div className="flex items-center gap-2">
                <ListChecks className="w-4 h-4 text-emerald-400" />
                <span className="font-semibold text-white">
                  Live Google Tasks List: {status.googleTaskListTitle}
                </span>
              </div>
              <button
                type="button"
                disabled={loadingTasks}
                onClick={() => void loadLiveGoogleTasks(workspaceToken)}
                className="inline-flex items-center gap-1 text-[11px] text-slate-400 hover:text-white"
              >
                <RefreshCw className={`w-3 h-3 ${loadingTasks ? 'animate-spin' : ''}`} />
                Refresh
              </button>
            </div>

            {loadingTasks ? (
              <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
                {[1, 2, 3, 4].map((i) => (
                  <div
                    key={i}
                    className="h-10 rounded-lg bg-slate-800/40 animate-pulse"
                  />
                ))}
              </div>
            ) : !liveTaskListExists || liveTasks.length === 0 ? (
              <div className="text-xs text-slate-400 py-3">
                No tasks exist in &quot;{status.googleTaskListTitle}&quot; yet. Click{' '}
                <strong className="text-slate-200">Sync 15% to Google Tasks</strong> above to create all 5 milestone tasks in your Google Tasks account.
              </div>
            ) : (
              <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
                {liveTasks.map((t) => (
                  <div
                    key={t.id}
                    className="bg-[#090B10] border border-slate-800/80 rounded-lg px-3 py-2 flex items-start justify-between gap-2 text-xs"
                  >
                    <div className="min-w-0">
                      <div className="font-medium text-slate-200 truncate">{t.title}</div>
                      {t.due && (
                        <div className="text-[10px] font-mono-num text-slate-500 mt-0.5">
                          Due {t.due.slice(0, 10)}
                        </div>
                      )}
                    </div>
                    <span
                      className={`text-[10px] font-mono-num shrink-0 ${
                        t.status === 'completed' ? 'text-emerald-400' : 'text-blue-400'
                      }`}
                    >
                      {t.status === 'completed' ? 'Completed' : 'Active'}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </section>

      {/* SECTION 3: THE 5 REMAINING MILESTONES (15% TOTAL) */}
      <section className="bg-[#10141E] border border-slate-800/80 rounded-xl overflow-hidden">
        <div className="px-6 py-4 border-b border-slate-800/80 flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-base font-semibold text-white">
              Remaining 15% Production-Readiness Checklist
            </h2>
            <p className="text-xs text-slate-400 mt-0.5">
              Auto-measured from live Upstox &amp; AstraQ telemetry; check off operator-verified steps once certified.
            </p>
          </div>
          <span className="text-xs font-mono-num text-slate-400">
            Last Synced: {status.lastTasksSyncedIstDate ?? 'Not synced'} · Last Emailed:{' '}
            {status.lastEmailedIstDate ?? 'Never'}
          </span>
        </div>

        <div className="divide-y divide-slate-800/70">
          {status.milestones.map((m) => {
            const pct = Math.round(m.progressRatio * 100);
            const busy = updatingMilestoneId === m.id;
            return (
              <div
                key={m.id}
                className="px-6 py-4 flex flex-col lg:flex-row lg:items-center justify-between gap-4 hover:bg-[#141A28]/60 transition-colors"
              >
                <div className="space-y-1.5 max-w-3xl">
                  <div className="flex flex-wrap items-center gap-2">
                    {m.completed ? (
                      <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
                    ) : (
                      <Circle className="w-4 h-4 text-slate-500 shrink-0" />
                    )}
                    <span className="text-sm font-semibold text-white">{m.title}</span>
                    <span className="text-[11px] font-mono-num text-blue-300">
                      +{m.weightPct}%
                    </span>
                    <span className="text-[11px] text-slate-500">· {m.category}</span>
                  </div>

                  <p className="text-xs text-slate-400 leading-relaxed pl-6">{m.description}</p>

                  <div className="pl-6 flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] font-mono-num">
                    <span className="text-slate-300">Live: {m.currentMetricLabel}</span>
                    <span className="text-slate-600">·</span>
                    <span className="text-slate-500">Target: {m.targetDescription}</span>
                    <span className="text-slate-600">·</span>
                    <span
                      className={
                        m.googleTaskStatus === 'completed'
                          ? 'text-emerald-400'
                          : m.googleTaskStatus === 'needsAction'
                          ? 'text-blue-400'
                          : 'text-slate-500'
                      }
                    >
                      Google Task:{' '}
                      {m.googleTaskStatus === 'NOT_SYNCED'
                        ? 'Not synced'
                        : m.googleTaskStatus === 'completed'
                        ? 'Completed'
                        : 'Synced'}
                    </span>
                  </div>
                </div>

                <div className="flex items-center gap-4 pl-6 lg:pl-0 shrink-0">
                  <div className="w-24">
                    <div className="flex justify-between text-[10px] font-mono-num text-slate-400 mb-1">
                      <span>Progress</span>
                      <span>{pct}%</span>
                    </div>
                    <div className="h-1.5 bg-[#090B10] rounded-full overflow-hidden">
                      <div
                        className={`h-full rounded-full ${
                          m.completed ? 'bg-emerald-500' : 'bg-blue-500'
                        }`}
                        style={{ width: `${pct}%` }}
                      />
                    </div>
                  </div>

                  <button
                    type="button"
                    disabled={busy || m.autoCompleted}
                    onClick={() => void handleToggleMilestone(m.id, !m.manualVerified)}
                    className={`px-3 py-1.5 text-xs font-medium rounded-lg border transition-colors whitespace-nowrap disabled:opacity-50 ${
                      m.completed
                        ? 'bg-emerald-950/30 border-emerald-700/70 text-emerald-300 hover:bg-emerald-950/50'
                        : 'bg-[#090B10] border-slate-700 text-slate-200 hover:border-slate-500'
                    }`}
                  >
                    {m.autoCompleted
                      ? 'Auto-Verified'
                      : m.manualVerified
                      ? 'Verified ✓'
                      : 'Mark Verified'}
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      </section>

      {/* SECTION 4: LATEST GEMINI BRIEFING & DAILY EOD LOG */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
        <section className="lg:col-span-7 bg-[#10141E] border border-slate-800/80 rounded-xl p-6 space-y-4">
          <div className="flex items-center justify-between gap-2 border-b border-slate-800/80 pb-3">
            <div className="flex items-center gap-2">
              <Sparkles className="w-4 h-4 text-blue-400" />
              <h2 className="text-sm font-semibold text-white">Latest Gemini EOD Briefing</h2>
            </div>
            {status.latestGeminiBriefing && (
              <span className="text-[11px] font-mono-num text-slate-500">
                {status.latestGeminiBriefing.istDate} · {status.latestGeminiBriefing.model}
              </span>
            )}
          </div>

          {!status.latestGeminiBriefing ? (
            <div className="py-8 text-center text-xs text-slate-500">
              No Gemini EOD briefing generated yet. Click{' '}
              <strong className="text-slate-300">Generate Gemini Briefing</strong> above or wait for the automatic 15:35 IST market-close run.
            </div>
          ) : (
            <div className="space-y-4 text-xs">
              <div>
                <div className="text-[11px] text-slate-500 uppercase tracking-wider">Subject</div>
                <div className="text-slate-100 font-medium mt-0.5">
                  {status.latestGeminiBriefing.emailSubject}
                </div>
              </div>
              <div>
                <div className="text-[11px] text-slate-500 uppercase tracking-wider">
                  Executive Summary
                </div>
                <p className="text-slate-300 leading-relaxed mt-1">
                  {status.latestGeminiBriefing.executiveSummary}
                </p>
              </div>
              {status.latestGeminiBriefing.actionPlanForTomorrow.length > 0 && (
                <div>
                  <div className="text-[11px] text-slate-500 uppercase tracking-wider">
                    Priority Actions for Tomorrow (09:15 IST)
                  </div>
                  <ul className="mt-1.5 space-y-1.5 text-slate-300 list-disc pl-5">
                    {status.latestGeminiBriefing.actionPlanForTomorrow.map((act, i) => (
                      <li key={i}>{act}</li>
                    ))}
                  </ul>
                </div>
              )}
              <div className="pt-2 border-t border-slate-800/70 flex items-center justify-between text-[11px]">
                <span className="text-slate-500">Top Blocker</span>
                <span className="text-amber-300 text-right">
                  {status.latestGeminiBriefing.riskBlockerAlert}
                </span>
              </div>
            </div>
          )}
        </section>

        <section className="lg:col-span-5 bg-[#10141E] border border-slate-800/80 rounded-xl p-6 space-y-4">
          <div className="flex items-center justify-between gap-2 border-b border-slate-800/80 pb-3">
            <h2 className="text-sm font-semibold text-white">Daily Tracking History</h2>
            <span className="text-[11px] font-mono-num text-slate-500">
              {status.dailyLogs.length} day(s) logged
            </span>
          </div>

          {status.dailyLogs.length === 0 ? (
            <div className="py-8 text-center text-xs text-slate-500">
              Daily entries appear here after each 15:35 IST market-close check, Google Tasks sync, or Gmail report dispatch.
            </div>
          ) : (
            <div className="divide-y divide-slate-800/60 max-h-[320px] overflow-y-auto">
              {status.dailyLogs.map((log) => (
                <div key={log.istDate} className="py-2.5 space-y-1 text-xs">
                  <div className="flex items-center justify-between font-mono-num">
                    <span className="font-semibold text-white">{log.istDate}</span>
                    <span className="text-emerald-400">{log.overallCompletionPct.toFixed(1)}%</span>
                  </div>
                  <div className="text-[11px] text-slate-400 line-clamp-2">{log.summary}</div>
                  <div className="flex items-center gap-3 text-[10px] font-mono-num text-slate-500">
                    <span>
                      Email: {log.emailSent ? 'Sent ✓' : 'Pending'}
                    </span>
                    <span>·</span>
                    <span>
                      Tasks: {log.tasksSynced ? 'Synced ✓' : 'Not synced'}
                    </span>
                    <span>·</span>
                    <span>SpecB: {log.specialistBSamples}</span>
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>
      </div>

      {/* CONFIRMATION MODAL 1: SYNC TO GOOGLE TASKS */}
      {showTasksConfirm && (
        <div
          role="dialog"
          aria-modal="true"
          className="fixed inset-0 z-50 bg-black/70 backdrop-blur-sm flex items-center justify-center p-4"
        >
          <div className="w-full max-w-lg bg-[#10141E] border border-slate-700 rounded-xl p-6 space-y-4">
            <div className="flex items-start justify-between gap-3">
              <div>
                <h3 className="text-base font-semibold text-white">
                  Confirm Google Tasks Sync
                </h3>
                <p className="text-xs text-slate-400 mt-1">
                  This will create or update <strong className="text-slate-200">{status.milestones.length} tasks</strong> in your Google Tasks list{' '}
                  <strong className="text-slate-200">&quot;{status.googleTaskListTitle}&quot;</strong>:
                </p>
              </div>
              <button
                type="button"
                onClick={() => setShowTasksConfirm(false)}
                className="text-slate-400 hover:text-white"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="bg-[#090B10] border border-slate-800 rounded-lg divide-y divide-slate-800/70 max-h-60 overflow-y-auto">
              {status.milestones.map((m) => (
                <div key={m.id} className="px-3 py-2 flex items-center justify-between gap-2 text-xs">
                  <span className="text-slate-200 truncate">
                    [+{m.weightPct}%] {m.title}
                  </span>
                  <span
                    className={`text-[11px] font-mono-num shrink-0 ${
                      m.completed ? 'text-emerald-400' : 'text-blue-400'
                    }`}
                  >
                    {m.completed ? 'completed' : 'needsAction'}
                  </span>
                </div>
              ))}
            </div>

            <div className="flex items-center justify-end gap-2.5 pt-2">
              <button
                type="button"
                onClick={() => setShowTasksConfirm(false)}
                className="px-3.5 py-2 text-xs font-medium text-slate-300 hover:text-white bg-[#090B10] border border-slate-700 rounded-lg"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={syncingTasks}
                onClick={() => void handleConfirmSyncTasks()}
                className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium bg-emerald-600 hover:bg-emerald-500 text-white rounded-lg disabled:opacity-50"
              >
                <ListChecks className="w-3.5 h-3.5" />
                {syncingTasks ? 'Syncing…' : 'Confirm & Sync Tasks'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* CONFIRMATION MODAL 2: SEND EOD EMAIL VIA GMAIL */}
      {showEmailConfirm && (
        <div
          role="dialog"
          aria-modal="true"
          className="fixed inset-0 z-50 bg-black/70 backdrop-blur-sm flex items-center justify-center p-4"
        >
          <div className="w-full max-w-2xl bg-[#10141E] border border-slate-700 rounded-xl p-6 space-y-4">
            <div className="flex items-start justify-between gap-3">
              <div>
                <h3 className="text-base font-semibold text-white">
                  Confirm &amp; Send EOD Report via Gmail
                </h3>
                <p className="text-xs text-slate-400 mt-1">
                  Review the Gemini-generated end-of-market-close report before sending from your Gmail account.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setShowEmailConfirm(false)}
                className="text-slate-400 hover:text-white"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="space-y-3 text-xs">
              <div className="flex items-center justify-between bg-[#090B10] border border-slate-800 rounded-lg px-3 py-2 font-mono-num">
                <span className="text-slate-500">To</span>
                <span className="text-white">{status.recipientEmail}</span>
              </div>

              <div className="space-y-1">
                <label className="text-[11px] text-slate-400">Subject</label>
                <input
                  type="text"
                  value={draftSubject}
                  onChange={(e) => setDraftSubject(e.target.value)}
                  className="w-full bg-[#090B10] border border-slate-800 focus:border-blue-500 rounded-lg px-3 py-2 text-xs text-white outline-none"
                />
              </div>

              <div className="space-y-1">
                <label className="text-[11px] text-slate-400">Email Body</label>
                <textarea
                  rows={10}
                  value={draftBody}
                  onChange={(e) => setDraftBody(e.target.value)}
                  className="w-full bg-[#090B10] border border-slate-800 focus:border-blue-500 rounded-lg px-3 py-2 text-xs font-mono-num text-slate-200 outline-none resize-y"
                />
              </div>
            </div>

            <div className="flex items-center justify-end gap-2.5 pt-2">
              <button
                type="button"
                onClick={() => setShowEmailConfirm(false)}
                className="px-3.5 py-2 text-xs font-medium text-slate-300 hover:text-white bg-[#090B10] border border-slate-700 rounded-lg"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={sendingEmail || !draftSubject.trim() || !draftBody.trim()}
                onClick={() => void handleConfirmSendEmail()}
                className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium bg-blue-600 hover:bg-blue-500 text-white rounded-lg disabled:opacity-50"
              >
                <Send className="w-3.5 h-3.5" />
                {sendingEmail ? 'Sending…' : 'Confirm & Send via Gmail'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
