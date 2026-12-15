/**
 * Server-side Google Workspace API helpers (Google Tasks + Gmail Send).
 *
 * Strictly uses client-supplied OAuth Bearer tokens forwarded via Authorization header
 * (zero server-side OAuth redirect flows or stored refresh secrets).
 */

import type {
  ReadinessMilestoneId,
  ReadinessTrackerStatus,
} from './readinessTracker.ts';

const GOOGLE_TASKS_API = 'https://tasks.googleapis.com/tasks/v1';
const GMAIL_SEND_API = 'https://gmail.googleapis.com/gmail/v1/users/me/messages/send';

export interface LiveGoogleTaskItem {
  id: string;
  title: string;
  notes: string;
  status: 'needsAction' | 'completed';
  due: string | null;
  updated: string | null;
  webViewLink?: string | null;
}

export interface WorkspaceApiError {
  ok: false;
  statusCode: number;
  unauthorized: boolean;
  error: string;
}

function extractBearerToken(authHeader: string | undefined): string | null {
  if (!authHeader || typeof authHeader !== 'string') return null;
  const trimmed = authHeader.trim();
  if (!trimmed.toLowerCase().startsWith('bearer ')) return null;
  const token = trimmed.slice(7).trim();
  return token.length > 10 ? token : null;
}

export function getValidatedBearerToken(authHeader: string | undefined): string | null {
  return extractBearerToken(authHeader);
}

async function googleFetchJson<T>(
  url: string,
  bearerToken: string,
  init?: RequestInit
): Promise<{ ok: true; data: T } | WorkspaceApiError> {
  try {
    const res = await fetch(url, {
      ...init,
      headers: {
        Authorization: `Bearer ${bearerToken}`,
        Accept: 'application/json',
        ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
        ...(init?.headers ?? {}),
      },
    });
    const text = await res.text();
    let parsed: Record<string, unknown> = {};
    try {
      parsed = text ? (JSON.parse(text) as Record<string, unknown>) : {};
    } catch {
      parsed = {};
    }

    if (!res.ok) {
      const apiErrObj = parsed.error as { message?: string } | undefined;
      const errMsg =
        (apiErrObj && typeof apiErrObj.message === 'string' && apiErrObj.message) ||
        `Google API returned HTTP ${res.status}`;
      return {
        ok: false,
        statusCode: res.status,
        unauthorized: res.status === 401 || res.status === 403,
        error: errMsg,
      };
    }

    return { ok: true, data: parsed as T };
  } catch (err) {
    return {
      ok: false,
      statusCode: 502,
      unauthorized: false,
      error: err instanceof Error ? err.message : 'Network error calling Google Workspace API',
    };
  }
}

async function findOrCreateTrackerTaskList(
  bearerToken: string,
  preferredListId: string | null,
  listTitle: string,
  createIfMissing: boolean
): Promise<
  | { ok: true; taskListId: string | null; taskListTitle: string }
  | WorkspaceApiError
> {
  const listsRes = await googleFetchJson<{
    items?: Array<{ id?: string; title?: string }>;
  }>(`${GOOGLE_TASKS_API}/users/@me/lists?maxResults=50`, bearerToken);

  if (!listsRes.ok) return listsRes;

  const items = Array.isArray(listsRes.data.items) ? listsRes.data.items : [];
  const byId = preferredListId ? items.find((l) => l.id === preferredListId) : undefined;
  if (byId?.id) {
    return { ok: true, taskListId: byId.id, taskListTitle: byId.title || listTitle };
  }

  const byTitle = items.find(
    (l) => typeof l.title === 'string' && l.title.trim().toLowerCase() === listTitle.trim().toLowerCase()
  );
  if (byTitle?.id) {
    return { ok: true, taskListId: byTitle.id, taskListTitle: byTitle.title || listTitle };
  }

  if (!createIfMissing) {
    return { ok: true, taskListId: null, taskListTitle: listTitle };
  }

  const createRes = await googleFetchJson<{ id?: string; title?: string }>(
    `${GOOGLE_TASKS_API}/users/@me/lists`,
    bearerToken,
    {
      method: 'POST',
      body: JSON.stringify({ title: listTitle }),
    }
  );
  if (!createRes.ok) return createRes;

  if (!createRes.data.id) {
    return {
      ok: false,
      statusCode: 502,
      unauthorized: false,
      error: 'Google Tasks API created list without returning an id.',
    };
  }

  return {
    ok: true,
    taskListId: createRes.data.id,
    taskListTitle: createRes.data.title || listTitle,
  };
}

export async function listGoogleTasksForTracker(
  bearerToken: string,
  preferredListId: string | null,
  listTitle: string
): Promise<
  | {
      ok: true;
      taskListId: string | null;
      taskListTitle: string;
      tasks: LiveGoogleTaskItem[];
    }
  | WorkspaceApiError
> {
  const listRes = await findOrCreateTrackerTaskList(
    bearerToken,
    preferredListId,
    listTitle,
    false
  );
  if (!listRes.ok) return listRes;

  if (!listRes.taskListId) {
    return {
      ok: true,
      taskListId: null,
      taskListTitle: listRes.taskListTitle,
      tasks: [],
    };
  }

  const tasksRes = await googleFetchJson<{
    items?: Array<{
      id?: string;
      title?: string;
      notes?: string;
      status?: string;
      due?: string;
      updated?: string;
      webViewLink?: string;
    }>;
  }>(
    `${GOOGLE_TASKS_API}/lists/${encodeURIComponent(
      listRes.taskListId
    )}/tasks?showCompleted=true&showHidden=true&maxResults=50`,
    bearerToken
  );

  if (!tasksRes.ok) return tasksRes;

  const items = Array.isArray(tasksRes.data.items) ? tasksRes.data.items : [];
  const tasks: LiveGoogleTaskItem[] = items
    .filter((t) => Boolean(t.id && t.title))
    .map((t) => ({
      id: String(t.id),
      title: String(t.title),
      notes: String(t.notes ?? ''),
      status: t.status === 'completed' ? 'completed' : 'needsAction',
      due: t.due ?? null,
      updated: t.updated ?? null,
      webViewLink: t.webViewLink ?? null,
    }));

  return {
    ok: true,
    taskListId: listRes.taskListId,
    taskListTitle: listRes.taskListTitle,
    tasks,
  };
}

export async function syncMilestonesToGoogleTasks(
  bearerToken: string,
  status: ReadinessTrackerStatus
): Promise<
  | {
      ok: true;
      taskListId: string;
      taskListTitle: string;
      syncedTasks: Array<{
        milestoneId: ReadinessMilestoneId;
        googleTaskId: string;
        status: 'needsAction' | 'completed';
      }>;
      liveTasks: LiveGoogleTaskItem[];
    }
  | WorkspaceApiError
> {
  const listRes = await findOrCreateTrackerTaskList(
    bearerToken,
    status.googleTaskListId,
    status.googleTaskListTitle,
    true
  );
  if (!listRes.ok) return listRes;

  const taskListId = listRes.taskListId!;
  const existingTasksRes = await listGoogleTasksForTracker(
    bearerToken,
    taskListId,
    listRes.taskListTitle
  );
  if (!existingTasksRes.ok) return existingTasksRes;

  const existingTasks = existingTasksRes.tasks;
  const dueIso = `${new Date().toISOString().slice(0, 10)}T00:00:00.000Z`;
  const syncedTasks: Array<{
    milestoneId: ReadinessMilestoneId;
    googleTaskId: string;
    status: 'needsAction' | 'completed';
  }> = [];

  for (const m of status.milestones) {
    const taskTitle = `[+${m.weightPct}%] ${m.title}`;
    const geminiNote = status.latestGeminiBriefing?.taskNotesById?.[m.id] ?? '';
    const notesLines = [
      `Milestone ID: ${m.id}`,
      `Category: ${m.category}`,
      `Current Status: ${m.currentMetricLabel} (${Math.round(m.progressRatio * 100)}%)`,
      `Target: ${m.targetDescription}`,
      ...(geminiNote ? [`Gemini Daily Note: ${geminiNote}`] : []),
      ...(m.operatorNote ? [`Operator Note: ${m.operatorNote}`] : []),
      `Overall PulseOptimus Readiness: ${status.overallCompletionPct}% -> 100%`,
    ];
    const desiredStatus: 'needsAction' | 'completed' = m.completed ? 'completed' : 'needsAction';

    const matched =
      (m.googleTaskId ? existingTasks.find((t) => t.id === m.googleTaskId) : undefined) ??
      existingTasks.find(
        (t) =>
          t.notes.includes(`Milestone ID: ${m.id}`) ||
          t.title.trim().toLowerCase() === taskTitle.trim().toLowerCase()
      );

    const payload: Record<string, unknown> = {
      title: taskTitle,
      notes: notesLines.join('\n'),
      status: desiredStatus,
      due: dueIso,
      ...(desiredStatus === 'completed'
        ? { completed: m.completedAtIso ?? new Date().toISOString() }
        : { completed: null }),
    };

    if (matched) {
      const patchRes = await googleFetchJson<{ id?: string; status?: string }>(
        `${GOOGLE_TASKS_API}/lists/${encodeURIComponent(taskListId)}/tasks/${encodeURIComponent(
          matched.id
        )}`,
        bearerToken,
        {
          method: 'PATCH',
          body: JSON.stringify(payload),
        }
      );
      if (!patchRes.ok) return patchRes;
      syncedTasks.push({
        milestoneId: m.id,
        googleTaskId: patchRes.data.id || matched.id,
        status: desiredStatus,
      });
    } else {
      const insertRes = await googleFetchJson<{ id?: string; status?: string }>(
        `${GOOGLE_TASKS_API}/lists/${encodeURIComponent(taskListId)}/tasks`,
        bearerToken,
        {
          method: 'POST',
          body: JSON.stringify(payload),
        }
      );
      if (!insertRes.ok) return insertRes;
      if (insertRes.data.id) {
        syncedTasks.push({
          milestoneId: m.id,
          googleTaskId: insertRes.data.id,
          status: desiredStatus,
        });
      }
    }
  }

  const refreshed = await listGoogleTasksForTracker(
    bearerToken,
    taskListId,
    listRes.taskListTitle
  );
  if (!refreshed.ok) return refreshed;

  return {
    ok: true,
    taskListId,
    taskListTitle: listRes.taskListTitle,
    syncedTasks,
    liveTasks: refreshed.tasks,
  };
}

function encodeRfc2822Base64Url(args: {
  to: string;
  subject: string;
  bodyText: string;
}): string {
  const safeTo = args.to.replace(/[\r\n]/g, '').trim();
  const safeSubject = args.subject.replace(/[\r\n]/g, ' ').trim();
  const encodedSubject = `=?UTF-8?B?${Buffer.from(safeSubject, 'utf8').toString('base64')}?=`;
  const mime = [
    `To: ${safeTo}`,
    `Subject: ${encodedSubject}`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset="UTF-8"',
    'Content-Transfer-Encoding: 8bit',
    '',
    args.bodyText,
  ].join('\r\n');

  return Buffer.from(mime, 'utf8')
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

export async function sendGmailReadinessReport(
  bearerToken: string,
  args: { to: string; subject: string; bodyText: string }
): Promise<
  | { ok: true; messageId: string; threadId: string | null }
  | WorkspaceApiError
> {
  const cleanedTo = args.to.trim();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanedTo)) {
    return {
      ok: false,
      statusCode: 400,
      unauthorized: false,
      error: 'Invalid recipient email address.',
    };
  }
  if (!args.subject.trim() || !args.bodyText.trim()) {
    return {
      ok: false,
      statusCode: 400,
      unauthorized: false,
      error: 'Email subject and body are required.',
    };
  }

  const raw = encodeRfc2822Base64Url({
    to: cleanedTo,
    subject: args.subject,
    bodyText: args.bodyText,
  });

  const sendRes = await googleFetchJson<{ id?: string; threadId?: string }>(
    GMAIL_SEND_API,
    bearerToken,
    {
      method: 'POST',
      body: JSON.stringify({ raw }),
    }
  );

  if (!sendRes.ok) return sendRes;

  return {
    ok: true,
    messageId: sendRes.data.id || `gmail-${Date.now()}`,
    threadId: sendRes.data.threadId ?? null,
  };
}
