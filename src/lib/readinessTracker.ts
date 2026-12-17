/**
 * PulseOptimus Prime (AstraQ Engine) — Daily 15% Production-Readiness Tracker & Gemini EOD Briefing.
 *
 * Tracks the remaining 15% milestones (from 85% baseline to 100% live production readiness)
 * on a daily basis, generates structured Gemini EOD progress briefings via @google/genai
 * Interactions API (gemini-4-hydrogen), persists daily state to disk across restarts,
 * and stops daily EOD notifications automatically once 100% readiness is reached.
 */

import fs from 'node:fs';
import path from 'node:path';
import { GoogleGenAI } from '@google/genai';
import { getIstDateString, getIstTimeHHMM, isTradingDay } from '../core/sessionClock.ts';

const STATE_FILE = path.resolve(process.cwd(), '.data', 'readiness-tracker-state.json');
const DEFAULT_RECIPIENT_EMAIL = 'rajeshkagitala@gmail.com';
const BASE_COMPLETED_PCT = 85;
const EOD_REPORT_IST_MINUTES = 15 * 60 + 35; // 15:35 IST (right after 15:31 IST EOD ML cycle)
const CHECK_INTERVAL_MS = 60_000;

export type ReadinessMilestoneId =
  | 'live_fo_contracts'
  | 'specialist_b_samples'
  | 'cloud_run_webhook'
  | 'shadow_sessions'
  | 'one_lot_broker_cert';

export interface ReadinessMilestoneState {
  id: ReadinessMilestoneId;
  category: 'Live Microstructure (6%)' | 'Cloud Run & Webhook (4%)' | 'Live Shadow & Broker Cert (5%)';
  title: string;
  description: string;
  weightPct: number;
  targetDescription: string;
  currentMetricLabel: string;
  progressRatio: number; // 0..1
  autoCompleted: boolean;
  manualVerified: boolean;
  completed: boolean;
  completedAtIso: string | null;
  operatorNote: string;
  googleTaskId: string | null;
  googleTaskStatus: 'NOT_SYNCED' | 'needsAction' | 'completed';
  lastTaskSyncedAtIso: string | null;
}

export interface GeminiDailyBriefing {
  generatedAtIso: string;
  istDate: string;
  model: string;
  overallCompletionPct: number;
  emailSubject: string;
  executiveSummary: string;
  actionPlanForTomorrow: string[];
  riskBlockerAlert: string;
  emailBodyText: string;
  taskNotesById: Record<string, string>;
}

export interface DailyReadinessLogEntry {
  istDate: string;
  evaluatedAtIso: string;
  overallCompletionPct: number;
  completedCount: number;
  totalCount: number;
  specialistBSamples: number;
  qualifiedRecorderDays: number;
  liveAuditsCount: number;
  emailSent: boolean;
  emailSentAtIso: string | null;
  gmailMessageId: string | null;
  tasksSynced: boolean;
  summary: string;
}

export interface ReadinessTrackerStatus {
  baseCompletedPct: number;
  earnedRemainingPct: number;
  overallCompletionPct: number;
  remainingPct: number;
  goalReached: boolean;
  recipientEmail: string;
  scheduleIst: string;
  autoScheduleEnabled: boolean;
  googleTaskListId: string | null;
  googleTaskListTitle: string;
  lastEvaluatedIstDate: string | null;
  lastEmailedIstDate: string | null;
  lastTasksSyncedIstDate: string | null;
  pendingEodEmailIstDate: string | null;
  milestones: ReadinessMilestoneState[];
  latestGeminiBriefing: GeminiDailyBriefing | null;
  dailyLogs: DailyReadinessLogEntry[];
}

export interface ReadinessLiveTelemetry {
  istDate: string;
  istTime: string;
  isTradingDay: boolean;
  wsMode: string;
  wsConnected: boolean;
  liveDataActive: boolean;
  liveInstrumentsCount: number;
  liveFoContractsCount: number;
  specialistBSamples: number;
  specialistBBlendPct: number;
  firestoreStatus: string;
  lastWebhookReceivedAtIso: string | null;
  upstoxTokenStatus: string;
  qualifiedRecorderDays: number;
  todayBarsRecorded: number;
  executionMode: string;
  liveBrokerDispatchEnabled: boolean;
  totalAudits: number;
  resolvedAudits: number;
  netPnlInr: number;
  hasCertifiedLiveBrokerOrder: boolean;
}

export interface ReadinessTrackerDeps {
  getLiveTelemetry: () => ReadinessLiveTelemetry;
  onNotifyTelegram?: (args: { title: string; body: string }) => Promise<void> | void;
  onRecordEvent?: (summary: string, detail: string) => void;
}

interface PersistedMilestoneOverride {
  manualVerified: boolean;
  completedAtIso: string | null;
  operatorNote: string;
  googleTaskId: string | null;
  googleTaskStatus: 'NOT_SYNCED' | 'needsAction' | 'completed';
  lastTaskSyncedAtIso: string | null;
}

interface PersistedTrackerState {
  recipientEmail: string;
  autoScheduleEnabled: boolean;
  googleTaskListId: string | null;
  googleTaskListTitle: string;
  lastEvaluatedIstDate: string | null;
  lastEmailedIstDate: string | null;
  lastTasksSyncedIstDate: string | null;
  pendingEodEmailIstDate: string | null;
  overrides: Partial<Record<ReadinessMilestoneId, PersistedMilestoneOverride>>;
  latestGeminiBriefing: GeminiDailyBriefing | null;
  dailyLogs: DailyReadinessLogEntry[];
}

const MILESTONE_DEFINITIONS: ReadonlyArray<{
  id: ReadinessMilestoneId;
  category: ReadinessMilestoneState['category'];
  title: string;
  description: string;
  weightPct: number;
  targetDescription: string;
}> = [
  {
    id: 'live_fo_contracts',
    category: 'Live Microstructure (6%)',
    title: 'Live NSE F&O ATM Option & Futures Subscriptions',
    description:
      'Stream live Upstox V3 bid/ask, OI, and volume for active weekly ATM CE/PE contracts and NIFTY Futures instead of spot-derived estimates.',
    weightPct: 3,
    targetDescription: 'At least 3 live NSE_FO contracts streaming (Futures + ATM CE/PE)',
  },
  {
    id: 'specialist_b_samples',
    category: 'Live Microstructure (6%)',
    title: 'Specialist B Live Microstructure Training (30+ Samples)',
    description:
      'Accumulate 30+ real live trading / shadow-veto microstructure outcomes so Specialist B ramps above 0% blend weight.',
    weightPct: 3,
    targetDescription: '>= 30 live microstructure samples in AstraQ Specialist B',
  },
  {
    id: 'cloud_run_webhook',
    category: 'Cloud Run & Webhook (4%)',
    title: 'Cloud Run Firestore Vault & 08:30 IST Upstox Webhook E2E',
    description:
      'Verify Cloud Run service-account Firestore token persistence and confirm one real 08:30 IST WhatsApp approval -> Notifier Webhook hot-reload.',
    weightPct: 4,
    targetDescription: 'Firestore PERSISTED/RESTORED + verified Upstox Notifier Webhook receipt',
  },
  {
    id: 'shadow_sessions',
    category: 'Live Shadow & Broker Cert (5%)',
    title: 'Live Shadow (Paper) Market-Hours Validation (5+ Sessions)',
    description:
      'Run AstraQ in Live Shadow (Paper) across 5+ real NSE sessions (09:25-14:45 IST) with clean fills, trailing SL behavior, and net-positive audit stats.',
    weightPct: 3,
    targetDescription: '>= 5 qualified live NSE recording/shadow sessions',
  },
  {
    id: 'one_lot_broker_cert',
    category: 'Live Shadow & Broker Cert (5%)',
    title: 'Controlled 1-Lot Upstox Broker & Resting SL Certification',
    description:
      'Once model confidence is proven in Shadow mode, certify 1-lot live Upstox order placement and resting broker SL-M modification.',
    weightPct: 2,
    targetDescription: '1 verified live broker-dispatched order with confirmed resting SL order ID',
  },
];

function parseIstMinutes(hhmm: string): number {
  const [hStr, mStr] = hhmm.split(':');
  const h = Number(hStr);
  const m = Number(mStr);
  if (!Number.isFinite(h) || !Number.isFinite(m)) return 0;
  return h * 60 + m;
}

function getGeminiClient(): GoogleGenAI | null {
  const apiKey = process.env.GEMINI_API_KEY?.trim() ?? '';
  if (!apiKey || apiKey.startsWith('MY_')) return null;
  return new GoogleGenAI({
    apiKey,
    httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
  });
}

export class ReadinessTrackerManager {
  private readonly deps: ReadinessTrackerDeps;
  private state: PersistedTrackerState;
  private timer: NodeJS.Timeout | null = null;
  private eodEvaluationInFlight = false;
  private onStateChanged?: (state: PersistedTrackerState) => void;

  constructor(deps: ReadinessTrackerDeps) {
    this.deps = deps;
    this.state = this.loadStateFromDisk();
  }

  setStateChangeListener(listener: (state: PersistedTrackerState) => void): void {
    this.onStateChanged = listener;
  }

  start(): void {
    if (this.timer) return;
    // Check once per minute for 15:35 IST market-close evaluation
    this.timer = setInterval(() => {
      void this.checkDailyMarketCloseTrigger();
    }, CHECK_INTERVAL_MS);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  getStatus(): ReadinessTrackerStatus {
    const telemetry = this.deps.getLiveTelemetry();
    const milestones = this.evaluateMilestones(telemetry);

    let earned = 0;
    for (const m of milestones) {
      if (m.completed) {
        earned += m.weightPct;
      } else {
        earned += Number((m.weightPct * m.progressRatio).toFixed(2));
      }
    }
    const earnedRemainingPct = Math.min(15, Number(earned.toFixed(1)));
    const allDone = milestones.every((m) => m.completed);
    const overallCompletionPct = allDone
      ? 100
      : Math.min(99.9, Number((BASE_COMPLETED_PCT + earnedRemainingPct).toFixed(1)));
    const remainingPct = Number(Math.max(0, 100 - overallCompletionPct).toFixed(1));

    return {
      baseCompletedPct: BASE_COMPLETED_PCT,
      earnedRemainingPct,
      overallCompletionPct,
      remainingPct,
      goalReached: allDone,
      recipientEmail: this.state.recipientEmail,
      scheduleIst: '15:35 IST (Daily NSE Market Close)',
      autoScheduleEnabled: this.state.autoScheduleEnabled,
      googleTaskListId: this.state.googleTaskListId,
      googleTaskListTitle: this.state.googleTaskListTitle,
      lastEvaluatedIstDate: this.state.lastEvaluatedIstDate,
      lastEmailedIstDate: this.state.lastEmailedIstDate,
      lastTasksSyncedIstDate: this.state.lastTasksSyncedIstDate,
      pendingEodEmailIstDate: allDone ? null : this.state.pendingEodEmailIstDate,
      milestones,
      latestGeminiBriefing: this.state.latestGeminiBriefing,
      dailyLogs: this.state.dailyLogs.slice(0, 30),
    };
  }

  exportPersistedState(): PersistedTrackerState {
    return {
      ...this.state,
      overrides: { ...this.state.overrides },
      dailyLogs: this.state.dailyLogs.slice(0, 30),
    };
  }

  mergeCloudState(cloud: Partial<PersistedTrackerState> | null | undefined): boolean {
    if (!cloud || typeof cloud !== 'object') return false;
    let changed = false;

    if (cloud.overrides && typeof cloud.overrides === 'object') {
      for (const [id, ov] of Object.entries(cloud.overrides)) {
        const key = id as ReadinessMilestoneId;
        if (!ov || typeof ov !== 'object') continue;
        const local = this.state.overrides[key];
        if (!local || (!local.manualVerified && ov.manualVerified) || (!local.operatorNote && ov.operatorNote)) {
          this.state.overrides[key] = {
            manualVerified: Boolean(ov.manualVerified || local?.manualVerified),
            completedAtIso: ov.completedAtIso ?? local?.completedAtIso ?? null,
            operatorNote: (local?.operatorNote || ov.operatorNote || '').slice(0, 280),
            googleTaskId: local?.googleTaskId ?? ov.googleTaskId ?? null,
            googleTaskStatus: local?.googleTaskStatus && local.googleTaskStatus !== 'NOT_SYNCED'
              ? local.googleTaskStatus
              : (ov.googleTaskStatus ?? 'NOT_SYNCED'),
            lastTaskSyncedAtIso: local?.lastTaskSyncedAtIso ?? ov.lastTaskSyncedAtIso ?? null,
          };
          changed = true;
        }
      }
    }

    if (Array.isArray(cloud.dailyLogs) && cloud.dailyLogs.length > 0) {
      const existingDates = new Set(this.state.dailyLogs.map((d) => d.istDate));
      for (const log of cloud.dailyLogs.slice(0, 30)) {
        if (log && typeof log.istDate === 'string' && !existingDates.has(log.istDate)) {
          this.state.dailyLogs.push(log);
          existingDates.add(log.istDate);
          changed = true;
        }
      }
      if (changed) {
        this.state.dailyLogs.sort((a, b) => b.istDate.localeCompare(a.istDate));
        this.state.dailyLogs = this.state.dailyLogs.slice(0, 60);
      }
    }

    if (!this.state.latestGeminiBriefing && cloud.latestGeminiBriefing) {
      this.state.latestGeminiBriefing = cloud.latestGeminiBriefing;
      changed = true;
    }

    if (changed) {
      this.saveStateToDisk();
    }
    return changed;
  }

  updateConfig(input: {
    recipientEmail?: string;
    autoScheduleEnabled?: boolean;
  }): { ok: boolean; message: string; status: ReadinessTrackerStatus } {
    if (typeof input.recipientEmail === 'string') {
      const cleaned = input.recipientEmail.trim();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleaned) || cleaned.length > 120) {
        return {
          ok: false,
          message: 'Please enter a valid recipient email address.',
          status: this.getStatus(),
        };
      }
      this.state.recipientEmail = cleaned;
    }
    if (typeof input.autoScheduleEnabled === 'boolean') {
      this.state.autoScheduleEnabled = input.autoScheduleEnabled;
    }
    this.saveStateToDisk();
    return {
      ok: true,
      message: `Daily readiness tracker updated (${this.state.recipientEmail} · ${
        this.state.autoScheduleEnabled ? '15:35 IST active' : 'paused'
      }).`,
      status: this.getStatus(),
    };
  }

  updateMilestone(
    id: ReadinessMilestoneId,
    patch: { manualVerified?: boolean; operatorNote?: string }
  ): { ok: boolean; message: string; status: ReadinessTrackerStatus } {
    const def = MILESTONE_DEFINITIONS.find((m) => m.id === id);
    if (!def) {
      return { ok: false, message: `Unknown milestone: ${id}`, status: this.getStatus() };
    }
    const existing = this.getOverride(id);
    const nextManual =
      typeof patch.manualVerified === 'boolean' ? patch.manualVerified : existing.manualVerified;
    const nextNote =
      typeof patch.operatorNote === 'string'
        ? patch.operatorNote.trim().slice(0, 280)
        : existing.operatorNote;

    this.state.overrides[id] = {
      ...existing,
      manualVerified: nextManual,
      completedAtIso: nextManual
        ? existing.completedAtIso ?? new Date().toISOString()
        : null,
      operatorNote: nextNote,
    };
    this.saveStateToDisk();
    this.deps.onRecordEvent?.(
      'Readiness Milestone Updated',
      `${def.title}: ${nextManual ? 'Verified Complete' : 'In Progress'}`
    );

    const status = this.getStatus();
    if (status.goalReached) {
      this.state.pendingEodEmailIstDate = null;
      this.saveStateToDisk();
    }

    return {
      ok: true,
      message: `${def.title} updated (${status.overallCompletionPct}% overall).`,
      status,
    };
  }

  recordGoogleTasksSync(args: {
    taskListId: string;
    taskListTitle: string;
    syncedTasks: Array<{
      milestoneId: ReadinessMilestoneId;
      googleTaskId: string;
      status: 'needsAction' | 'completed';
    }>;
  }): ReadinessTrackerStatus {
    const nowIso = new Date().toISOString();
    const todayIst = getIstDateString();
    this.state.googleTaskListId = args.taskListId;
    this.state.googleTaskListTitle = args.taskListTitle;
    this.state.lastTasksSyncedIstDate = todayIst;

    for (const item of args.syncedTasks) {
      const existing = this.getOverride(item.milestoneId);
      this.state.overrides[item.milestoneId] = {
        ...existing,
        googleTaskId: item.googleTaskId,
        googleTaskStatus: item.status,
        lastTaskSyncedAtIso: nowIso,
      };
    }

    this.upsertTodayLog({ tasksSynced: true });
    this.saveStateToDisk();
    this.deps.onRecordEvent?.(
      'Google Tasks Synced',
      `Synced ${args.syncedTasks.length} remaining readiness milestones to "${args.taskListTitle}"`
    );
    return this.getStatus();
  }

  recordEmailSent(args: {
    gmailMessageId: string;
    recipientEmail: string;
    subject: string;
  }): ReadinessTrackerStatus {
    const nowIso = new Date().toISOString();
    const todayIst = getIstDateString();
    this.state.lastEmailedIstDate = todayIst;
    if (this.state.pendingEodEmailIstDate === todayIst) {
      this.state.pendingEodEmailIstDate = null;
    }

    this.upsertTodayLog({
      emailSent: true,
      emailSentAtIso: nowIso,
      gmailMessageId: args.gmailMessageId,
      summary: `EOD report emailed to ${args.recipientEmail}: ${args.subject}`,
    });
    this.saveStateToDisk();
    this.deps.onRecordEvent?.(
      'EOD Readiness Email Sent',
      `Sent to ${args.recipientEmail} via Gmail (id=${args.gmailMessageId})`
    );
    return this.getStatus();
  }

  async generateGeminiDailyBriefing(): Promise<{
    ok: boolean;
    error?: string;
    briefing?: GeminiDailyBriefing;
    status: ReadinessTrackerStatus;
  }> {
    const ai = getGeminiClient();
    const status = this.getStatus();
    if (!ai) {
      return {
        ok: false,
        error:
          'GEMINI_API_KEY is not configured in server secrets. Configure GEMINI_API_KEY in Settings > Secrets to generate Gemini daily briefings.',
        status,
      };
    }

    const telemetry = this.deps.getLiveTelemetry();
    const todayIst = telemetry.istDate;

    const promptPayload = {
      dateIst: todayIst,
      timeIst: telemetry.istTime,
      recipientEmail: status.recipientEmail,
      overallCompletionPct: status.overallCompletionPct,
      remainingPct: status.remainingPct,
      goalReached: status.goalReached,
      liveTelemetry: {
        wsMode: telemetry.wsMode,
        wsConnected: telemetry.wsConnected,
        liveInstrumentsCount: telemetry.liveInstrumentsCount,
        liveFoContractsCount: telemetry.liveFoContractsCount,
        specialistBSamples: telemetry.specialistBSamples,
        specialistBBlendPct: telemetry.specialistBBlendPct,
        upstoxTokenStatus: telemetry.upstoxTokenStatus,
        firestoreStatus: telemetry.firestoreStatus,
        lastWebhookReceivedAtIso: telemetry.lastWebhookReceivedAtIso,
        qualifiedRecorderDays: telemetry.qualifiedRecorderDays,
        todayBarsRecorded: telemetry.todayBarsRecorded,
        executionMode: telemetry.executionMode,
        liveBrokerDispatchEnabled: telemetry.liveBrokerDispatchEnabled,
        totalAudits: telemetry.totalAudits,
        resolvedAudits: telemetry.resolvedAudits,
        netPnlInr: telemetry.netPnlInr,
      },
      milestones: status.milestones.map((m) => ({
        id: m.id,
        title: m.title,
        weightPct: m.weightPct,
        completed: m.completed,
        progressPct: Math.round(m.progressRatio * 100),
        currentMetric: m.currentMetricLabel,
        target: m.targetDescription,
        operatorNote: m.operatorNote || undefined,
      })),
    };

    try {
      const candidateModels = ['gemini-4-hydrogen', 'gemini-4-hydrogen', 'gemini-3.5-flash-lite'];
      let interaction: Awaited<ReturnType<typeof ai.interactions.create>> | null = null;
      let usedModel = 'gemini-4-hydrogen';
      let lastErr: unknown = null;

      for (let attempt = 0; attempt < candidateModels.length; attempt++) {
        const model = candidateModels[attempt];
        try {
          usedModel = model;
          interaction = await ai.interactions.create({
            model,
            store: false,
            system_instruction:
              'You are the PulseOptimus Prime (AstraQ Engine) Go-Live Readiness Auditor. Produce a concise, accurate, data-grounded End-of-Day progress briefing tracking the remaining 15% milestones to 100% live production readiness. Never invent fake trades or inflated numbers—report the exact metrics supplied. Keep emailBodyText crisp, scannable plain text with clear bullet points and exact numbers.',
            input:
              `Generate today's (${todayIst} IST) End-of-Market-Close readiness briefing and Google Tasks status notes from this live snapshot:\n` +
              JSON.stringify(promptPayload, null, 2),
            response_format: {
              type: 'text',
              mime_type: 'application/json',
              schema: {
                type: 'object',
                properties: {
                  emailSubject: {
                    type: 'string',
                    description: 'Concise email subject including date and completion percentage.',
                  },
                  executiveSummary: {
                    type: 'string',
                    description: '2-3 sentence summary of today progress toward 100% readiness.',
                  },
                  actionPlanForTomorrow: {
                    type: 'array',
                    items: { type: 'string' },
                    description: 'Exactly 3 concrete, prioritized next actions for tomorrow NSE session.',
                  },
                  riskBlockerAlert: {
                    type: 'string',
                    description: 'Most critical current blocker or "None".',
                  },
                  emailBodyText: {
                    type: 'string',
                    description:
                      'Complete plain-text email body addressed to Rajesh summarizing all 5 milestones, exact live metrics, tomorrow action plan, and auto-stop notice once 100% is reached.',
                  },
                  taskNotes: {
                    type: 'array',
                    items: {
                      type: 'object',
                      properties: {
                        id: { type: 'string' },
                        note: { type: 'string' },
                      },
                      required: ['id', 'note'],
                    },
                    description: 'One short 1-2 sentence status note per milestone id for Google Tasks.',
                  },
                },
                required: [
                  'emailSubject',
                  'executiveSummary',
                  'actionPlanForTomorrow',
                  'riskBlockerAlert',
                  'emailBodyText',
                  'taskNotes',
                ],
              },
            },
          });
          break;
        } catch (err) {
          lastErr = err;
          const msg = err instanceof Error ? err.message : String(err);
          const isTransient = /\b(503|429|500|504|UNAVAILABLE|RESOURCE_EXHAUSTED)\b/i.test(msg);
          if (!isTransient || attempt === candidateModels.length - 1) {
            throw err;
          }
          await new Promise((resolve) => setTimeout(resolve, 1000 * (attempt + 1)));
        }
      }

      if (!interaction) {
        throw lastErr ?? new Error('Gemini interaction failed');
      }

      const rawText = interaction.output_text?.trim();
      if (!rawText) {
        return {
          ok: false,
          error: 'Gemini returned an empty briefing response.',
          status,
        };
      }

      const parsed = JSON.parse(rawText) as {
        emailSubject: string;
        executiveSummary: string;
        actionPlanForTomorrow: string[];
        riskBlockerAlert: string;
        emailBodyText: string;
        taskNotes: Array<{ id: string; note: string }>;
      };

      const taskNotesById: Record<string, string> = {};
      if (Array.isArray(parsed.taskNotes)) {
        for (const item of parsed.taskNotes) {
          if (item && typeof item.id === 'string' && typeof item.note === 'string') {
            taskNotesById[item.id] = item.note.trim().slice(0, 400);
          }
        }
      }

      const briefing: GeminiDailyBriefing = {
        generatedAtIso: new Date().toISOString(),
        istDate: todayIst,
        model: usedModel,
        overallCompletionPct: status.overallCompletionPct,
        emailSubject: String(parsed.emailSubject || `PulseOptimus Prime EOD Readiness (${status.overallCompletionPct}%) — ${todayIst}`).slice(0, 180),
        executiveSummary: String(parsed.executiveSummary || '').slice(0, 800),
        actionPlanForTomorrow: Array.isArray(parsed.actionPlanForTomorrow)
          ? parsed.actionPlanForTomorrow.slice(0, 5).map((s) => String(s).slice(0, 260))
          : [],
        riskBlockerAlert: String(parsed.riskBlockerAlert || 'None').slice(0, 300),
        emailBodyText: String(parsed.emailBodyText || '').slice(0, 8000),
        taskNotesById,
      };

      this.state.latestGeminiBriefing = briefing;
      this.state.lastEvaluatedIstDate = todayIst;
      this.upsertTodayLog({
        summary: briefing.executiveSummary,
      });
      this.saveStateToDisk();
      this.deps.onRecordEvent?.(
        'Gemini Readiness Briefing Ready',
        `${status.overallCompletionPct}% complete · ${briefing.emailSubject}`
      );

      return { ok: true, briefing, status: this.getStatus() };
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Gemini briefing generation failed';
      return {
        ok: false,
        error: msg,
        status,
      };
    }
  }

  private async checkDailyMarketCloseTrigger(): Promise<void> {
    if (this.eodEvaluationInFlight) return;
    if (!this.state.autoScheduleEnabled) return;

    const status = this.getStatus();
    if (status.goalReached) return; // Auto-stop once 100% outcome is reached!

    const todayIst = getIstDateString();
    if (!isTradingDay()) return;

    const nowMins = parseIstMinutes(getIstTimeHHMM());
    if (nowMins < EOD_REPORT_IST_MINUTES) return;

    // Already evaluated for today's market close
    if (this.state.lastEvaluatedIstDate === todayIst) return;

    this.eodEvaluationInFlight = true;
    try {
      const res = await this.generateGeminiDailyBriefing();
      if (this.state.lastEmailedIstDate !== todayIst) {
        this.state.pendingEodEmailIstDate = todayIst;
      }
      this.saveStateToDisk();

      const updatedStatus = this.getStatus();
      await this.deps.onNotifyTelegram?.({
        title: `15:35 IST Go-Live Tracker (${updatedStatus.overallCompletionPct}% → 100%)`,
        body:
          res.ok && res.briefing
            ? `${res.briefing.executiveSummary}\n\nOpen PulseOptimus Go-Live 15% tab to dispatch today's Gmail report to ${updatedStatus.recipientEmail}.`
            : `Market closed at ${updatedStatus.overallCompletionPct}% readiness. Open Go-Live 15% tab to review milestones and email ${updatedStatus.recipientEmail}.`,
      });
    } finally {
      this.eodEvaluationInFlight = false;
    }
  }

  private evaluateMilestones(t: ReadinessLiveTelemetry): ReadinessMilestoneState[] {
    return MILESTONE_DEFINITIONS.map((def) => {
      const ov = this.getOverride(def.id);
      let progressRatio = 0;
      let autoCompleted = false;
      let currentMetricLabel = '';

      switch (def.id) {
        case 'live_fo_contracts': {
          const count = Math.max(0, t.liveFoContractsCount);
          progressRatio = Math.min(1, count / 3);
          autoCompleted = count >= 3;
          currentMetricLabel = `${count} / 3 live NSE_FO contracts streaming`;
          break;
        }
        case 'specialist_b_samples': {
          const count = Math.max(0, t.specialistBSamples);
          progressRatio = Math.min(1, count / 30);
          autoCompleted = count >= 30;
          currentMetricLabel = `${count} / 30 live samples (Blend ${t.specialistBBlendPct.toFixed(1)}%)`;
          break;
        }
        case 'cloud_run_webhook': {
          const fsOk = t.firestoreStatus === 'PERSISTED' || t.firestoreStatus === 'RESTORED';
          const whOk = Boolean(t.lastWebhookReceivedAtIso);
          progressRatio = (fsOk ? 0.5 : 0) + (whOk ? 0.5 : 0);
          autoCompleted = fsOk && whOk;
          currentMetricLabel = `Firestore: ${t.firestoreStatus} · Webhook: ${whOk ? 'Verified' : 'Pending'}`;
          break;
        }
        case 'shadow_sessions': {
          const days = Math.max(0, t.qualifiedRecorderDays);
          progressRatio = Math.min(1, days / 5);
          autoCompleted = days >= 5 && t.netPnlInr >= 0;
          currentMetricLabel = `${days} / 5 qualified sessions · ${t.resolvedAudits} settled audits`;
          break;
        }
        case 'one_lot_broker_cert': {
          autoCompleted = t.hasCertifiedLiveBrokerOrder;
          progressRatio = autoCompleted ? 1 : 0;
          currentMetricLabel = autoCompleted
            ? '1-lot Upstox broker order + resting SL certified'
            : `Broker Dispatch: ${t.liveBrokerDispatchEnabled ? 'Unlocked' : 'Locked (Shadow Paper)'}`;
          break;
        }
      }

      const completed = autoCompleted || ov.manualVerified;
      return {
        id: def.id,
        category: def.category,
        title: def.title,
        description: def.description,
        weightPct: def.weightPct,
        targetDescription: def.targetDescription,
        currentMetricLabel,
        progressRatio: completed ? 1 : progressRatio,
        autoCompleted,
        manualVerified: ov.manualVerified,
        completed,
        completedAtIso: completed ? ov.completedAtIso ?? new Date().toISOString() : null,
        operatorNote: ov.operatorNote,
        googleTaskId: ov.googleTaskId,
        googleTaskStatus: ov.googleTaskStatus,
        lastTaskSyncedAtIso: ov.lastTaskSyncedAtIso,
      };
    });
  }

  private getOverride(id: ReadinessMilestoneId): PersistedMilestoneOverride {
    const existing = this.state.overrides[id];
    if (existing) return existing;
    return {
      manualVerified: false,
      completedAtIso: null,
      operatorNote: '',
      googleTaskId: null,
      googleTaskStatus: 'NOT_SYNCED',
      lastTaskSyncedAtIso: null,
    };
  }

  private upsertTodayLog(partial: Partial<DailyReadinessLogEntry>): void {
    const telemetry = this.deps.getLiveTelemetry();
    const milestones = this.evaluateMilestones(telemetry);
    const completedCount = milestones.filter((m) => m.completed).length;
    let earned = 0;
    for (const m of milestones) {
      earned += m.completed ? m.weightPct : m.weightPct * m.progressRatio;
    }
    const overallCompletionPct =
      completedCount === milestones.length
        ? 100
        : Math.min(99.9, Number((BASE_COMPLETED_PCT + Math.min(15, earned)).toFixed(1)));

    const todayIst = telemetry.istDate;
    const idx = this.state.dailyLogs.findIndex((d) => d.istDate === todayIst);
    const base: DailyReadinessLogEntry =
      idx >= 0
        ? this.state.dailyLogs[idx]
        : {
            istDate: todayIst,
            evaluatedAtIso: new Date().toISOString(),
            overallCompletionPct,
            completedCount,
            totalCount: milestones.length,
            specialistBSamples: telemetry.specialistBSamples,
            qualifiedRecorderDays: telemetry.qualifiedRecorderDays,
            liveAuditsCount: telemetry.totalAudits,
            emailSent: false,
            emailSentAtIso: null,
            gmailMessageId: null,
            tasksSynced: false,
            summary: `Tracked ${overallCompletionPct}% readiness (${completedCount}/${milestones.length} milestones complete).`,
          };

    const merged: DailyReadinessLogEntry = {
      ...base,
      ...partial,
      evaluatedAtIso: new Date().toISOString(),
      overallCompletionPct,
      completedCount,
      totalCount: milestones.length,
      specialistBSamples: telemetry.specialistBSamples,
      qualifiedRecorderDays: telemetry.qualifiedRecorderDays,
      liveAuditsCount: telemetry.totalAudits,
    };

    if (idx >= 0) {
      this.state.dailyLogs[idx] = merged;
    } else {
      this.state.dailyLogs.unshift(merged);
      if (this.state.dailyLogs.length > 60) {
        this.state.dailyLogs = this.state.dailyLogs.slice(0, 60);
      }
    }
  }

  private loadStateFromDisk(): PersistedTrackerState {
    const fallback: PersistedTrackerState = {
      recipientEmail: DEFAULT_RECIPIENT_EMAIL,
      autoScheduleEnabled: true,
      googleTaskListId: null,
      googleTaskListTitle: 'PulseOptimus Prime — 15% Go-Live Tracker',
      lastEvaluatedIstDate: null,
      lastEmailedIstDate: null,
      lastTasksSyncedIstDate: null,
      pendingEodEmailIstDate: null,
      overrides: {},
      latestGeminiBriefing: null,
      dailyLogs: [],
    };
    try {
      if (!fs.existsSync(STATE_FILE)) return fallback;
      const raw = fs.readFileSync(STATE_FILE, 'utf8');
      const parsed = JSON.parse(raw) as Partial<PersistedTrackerState>;
      return {
        ...fallback,
        ...parsed,
        overrides: parsed.overrides && typeof parsed.overrides === 'object' ? parsed.overrides : {},
        dailyLogs: Array.isArray(parsed.dailyLogs) ? parsed.dailyLogs : [],
      };
    } catch {
      return fallback;
    }
  }

  private saveStateToDisk(): void {
    try {
      const dir = path.dirname(STATE_FILE);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
      const tmp = `${STATE_FILE}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.state, null, 2), { encoding: 'utf8', mode: 0o600 });
      fs.renameSync(tmp, STATE_FILE);
    } catch {
      // Non-fatal on read-only filesystems
    }
    this.onStateChanged?.(this.exportPersistedState());
  }
}
