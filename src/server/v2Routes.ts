import { randomBytes } from 'node:crypto';
import express from 'express';
import type { SchedulerMilestoneId } from '../core/v2Types.ts';
import { sanitizeErrorMessage } from '../feeds/marketFeedAdapter.ts';
import { VALID_SCHEDULER_MILESTONES } from '../runtime/autonomousScheduler.ts';
import type { MultiAssetOrchestrator } from '../runtime/multiAssetOrchestrator.ts';

const HHMM_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;
const UPSTOX_AUTHORIZE_URL = 'https://api.upstox.com/v2/login/authorization/dialog';
const DEFAULT_OAUTH_STATE_TTL_MS = 10 * 60_000;
const MAX_OAUTH_STATES = 500;

export interface V2RouterOptions {
  readonly upstoxApiKey?: string;
  readonly upstoxApiSecret?: string;
  readonly upstoxRedirectUri?: string;
  readonly oauthStateTtlMs?: number;
  readonly nowMs?: () => number;
}

export function createV2Router(
  orchestrator: MultiAssetOrchestrator,
  options?: V2RouterOptions
): express.Router {
  const router = express.Router();
  const oauthStates = new Map<string, { createdAtMs: number; redirectUri: string }>();
  const oauthStateTtlMs = Math.max(1_000, options?.oauthStateTtlMs ?? DEFAULT_OAUTH_STATE_TTL_MS);
  const nowMs = options?.nowMs ?? (() => Date.now());

  const pruneExpiredOAuthStates = (currentMs: number): void => {
    for (const [state, entry] of oauthStates.entries()) {
      if (currentMs - entry.createdAtMs > oauthStateTtlMs) {
        oauthStates.delete(state);
      }
    }
    while (oauthStates.size >= MAX_OAUTH_STATES) {
      const oldestKey = oauthStates.keys().next().value;
      if (oldestKey === undefined) break;
      oauthStates.delete(oldestKey);
    }
  };

  const resolveOAuthCredentials = () => ({
    apiKey: options?.upstoxApiKey?.trim() || process.env.UPSTOX_API_KEY?.trim() || '',
    apiSecret: options?.upstoxApiSecret?.trim() || process.env.UPSTOX_API_SECRET?.trim() || '',
  });

  const SAFE_HOST_RE = /^[A-Za-z0-9.\-:[\]]+$/;

  const resolveRedirectUri = (req: express.Request): string => {
    const explicit = options?.upstoxRedirectUri?.trim() || process.env.UPSTOX_REDIRECT_URI?.trim();
    if (explicit) return explicit;
    let host = '';
    if (req.app.get('trust proxy')) {
      const forwardedHost = req.get('x-forwarded-host');
      if (forwardedHost) {
        const firstHost = forwardedHost.split(',')[0]?.trim() ?? '';
        if (firstHost && SAFE_HOST_RE.test(firstHost)) {
          host = firstHost;
        }
      }
    }
    if (!host) {
      const rawHost = (req.get('host') || 'localhost:8080').trim();
      host = rawHost && SAFE_HOST_RE.test(rawHost) ? rawHost : 'localhost:8080';
    }
    const proto = req.protocol === 'https' ? 'https' : 'http';
    return `${proto}://${host}/api/v2/broker/upstox/callback`;
  };

  router.get('/cockpit', async (_req, res) => {
    try {
      const state = await orchestrator.getCockpitState();
      res.json(state);
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to fetch cockpit state' });
    }
  });

  // --- Phase A: Broker Connection Status, Token Hot-Swap & Upstox OAuth 2.0 ---
  router.get('/broker/status', (_req, res) => {
    res.json(orchestrator.getBrokerStatus());
  });

  router.post('/broker/token', async (req, res) => {
    const body = req.body ?? {};
    const rawToken = typeof body.accessToken === 'string' ? body.accessToken : '';
    const trimmed = rawToken.trim().replace(/^Bearer\s+/i, '').trim();
    if (trimmed.length < 8 || /[\s\x00-\x1f\x7f]/.test(trimmed)) {
      res.status(400).json({
        error: 'accessToken must be a valid non-empty broker token (minimum 8 characters, no whitespace)',
      });
      return;
    }
    try {
      const status = await orchestrator.setBrokerAccessToken(trimmed, {
        source: 'UI_HOT_SWAP',
        reconnect: body.reconnect !== false,
        refreshMaster: Boolean(body.refreshMaster),
      });
      // Security invariant: return only masked token inside BrokerConnectionStatus, never raw plaintext
      res.json({ ok: true, status });
    } catch (err) {
      const { apiSecret } = resolveOAuthCredentials();
      const safeMsg = sanitizeErrorMessage(err, [
        rawToken,
        trimmed,
        apiSecret,
        process.env.UPSTOX_ACCESS_TOKEN,
        process.env.UPSTOX_API_SECRET,
      ]);
      res.status(400).json({ error: safeMsg });
    }
  });

  router.delete('/broker/token', async (_req, res) => {
    try {
      const status = await orchestrator.clearBrokerAccessToken();
      res.json({ ok: true, status });
    } catch (err) {
      const { apiSecret } = resolveOAuthCredentials();
      const safeMsg = sanitizeErrorMessage(err, [
        apiSecret,
        process.env.UPSTOX_ACCESS_TOKEN,
        process.env.UPSTOX_API_SECRET,
      ]);
      res.status(500).json({ error: safeMsg });
    }
  });

  router.get('/broker/upstox/login', (req, res) => {
    const { apiKey, apiSecret } = resolveOAuthCredentials();
    if (!apiKey || !apiSecret) {
      res.status(503).json({
        error: 'Upstox OAuth is not configured (set UPSTOX_API_KEY and UPSTOX_API_SECRET)',
      });
      return;
    }

    const currentMs = nowMs();
    pruneExpiredOAuthStates(currentMs);
    const redirectUri = resolveRedirectUri(req);
    const state = randomBytes(24).toString('hex');
    oauthStates.set(state, { createdAtMs: currentMs, redirectUri });

    const authorizeUrl =
      `${UPSTOX_AUTHORIZE_URL}?response_type=code` +
      `&client_id=${encodeURIComponent(apiKey)}` +
      `&redirect_uri=${encodeURIComponent(redirectUri)}` +
      `&state=${encodeURIComponent(state)}`;

    if (req.query.format === 'json') {
      res.json({ authorizeUrl, redirectUri, state });
      return;
    }
    res.redirect(302, authorizeUrl);
  });

  router.get('/broker/upstox/callback', async (req, res) => {
    const acceptHeader = typeof req.headers.accept === 'string' ? req.headers.accept : '';
    const wantsJson =
      req.query.format === 'json' ||
      (acceptHeader.includes('application/json') && !acceptHeader.includes('text/html'));

    if (req.query.error) {
      if (wantsJson) {
        res.status(400).json({ error: 'Upstox OAuth authorization denied' });
      } else {
        res.redirect(302, '/?upstox_auth=error&reason=access_denied');
      }
      return;
    }

    const currentMs = nowMs();
    const state = typeof req.query.state === 'string' ? req.query.state.trim() : '';
    const code = typeof req.query.code === 'string' ? req.query.code.trim() : '';

    // Strict single-use CSRF state check: delete immediately on lookup
    const entry = state ? oauthStates.get(state) : undefined;
    if (state) {
      oauthStates.delete(state);
    }
    pruneExpiredOAuthStates(currentMs);

    if (!state || !entry || currentMs - entry.createdAtMs > oauthStateTtlMs) {
      if (wantsJson) {
        res.status(400).json({ error: 'Invalid or expired OAuth state' });
      } else {
        res.redirect(302, '/?upstox_auth=error&reason=invalid_state');
      }
      return;
    }

    if (!code) {
      if (wantsJson) {
        res.status(400).json({ error: 'Missing OAuth authorization code' });
      } else {
        res.redirect(302, '/?upstox_auth=error&reason=missing_code');
      }
      return;
    }

    const { apiKey, apiSecret } = resolveOAuthCredentials();
    try {
      const result = await orchestrator.exchangeUpstoxOAuthCode({
        code,
        redirectUri: entry.redirectUri,
        apiKey: apiKey || undefined,
        apiSecret: apiSecret || undefined,
      });
      if (wantsJson) {
        res.json({
          ok: true,
          status: result.status,
          ...(result.userId ? { userId: result.userId } : {}),
          ...(result.userName ? { userName: result.userName } : {}),
        });
      } else {
        res.redirect(302, '/?upstox_auth=connected');
      }
    } catch (err) {
      const safeMsg = sanitizeErrorMessage(err, [
        code,
        apiSecret,
        process.env.UPSTOX_ACCESS_TOKEN,
        process.env.UPSTOX_API_SECRET,
      ]);
      if (wantsJson) {
        res.status(502).json({ error: safeMsg });
      } else {
        res.redirect(302, '/?upstox_auth=error&reason=exchange_failed');
      }
    }
  });

  // --- Phase A: Autonomous IST Scheduler Control & Telemetry ---
  router.get('/scheduler/status', (_req, res) => {
    res.json(orchestrator.getSchedulerStatus());
  });

  router.post('/scheduler/pause', (_req, res) => {
    res.json(orchestrator.pauseScheduler());
  });

  router.post('/scheduler/resume', (_req, res) => {
    res.json(orchestrator.resumeScheduler());
  });

  router.post('/scheduler/trigger', async (req, res) => {
    const body = req.body ?? {};
    const milestone = typeof body.milestone === 'string' ? body.milestone.trim() : '';
    if (!VALID_SCHEDULER_MILESTONES.has(milestone as SchedulerMilestoneId)) {
      res.status(400).json({ error: `Invalid scheduler milestone "${milestone}"` });
      return;
    }

    let parsedDate: Date | undefined;
    if (body.nowIso !== undefined && body.nowIso !== null && body.nowIso !== '') {
      const candidate = new Date(String(body.nowIso));
      if (Number.isNaN(candidate.getTime())) {
        res.status(400).json({ error: 'Invalid nowIso timestamp' });
        return;
      }
      parsedDate = candidate;
    }

    try {
      const result = await orchestrator.triggerSchedulerMilestone(
        milestone as SchedulerMilestoneId,
        {
          force: Boolean(body.force),
          now: parsedDate,
        }
      );
      res.json({
        ok: true,
        milestone,
        executed: result.executed,
        skippedReason: result.skippedReason ?? null,
        status: result.status,
      });
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Scheduler trigger failed',
      });
    }
  });

  router.get('/risk-config', (_req, res) => {
    res.json(orchestrator.riskGate.getConfig());
  });

  router.put('/risk-config', (req, res) => {
    const body = req.body ?? {};
    if (body.entryStartIst !== undefined && !HHMM_RE.test(String(body.entryStartIst))) {
      res.status(400).json({ error: 'Invalid entryStartIst (expected HH:mm)' });
      return;
    }
    if (body.entryEndIst !== undefined && !HHMM_RE.test(String(body.entryEndIst))) {
      res.status(400).json({ error: 'Invalid entryEndIst (expected HH:mm)' });
      return;
    }
    if (body.autoFlatIst !== undefined && !HHMM_RE.test(String(body.autoFlatIst))) {
      res.status(400).json({ error: 'Invalid autoFlatIst (expected HH:mm)' });
      return;
    }
    if (body.mcxAutoFlatIst !== undefined && !HHMM_RE.test(String(body.mcxAutoFlatIst))) {
      res.status(400).json({ error: 'Invalid mcxAutoFlatIst (expected HH:mm)' });
      return;
    }
    if (body.mcxEntryStartIst !== undefined && !HHMM_RE.test(String(body.mcxEntryStartIst))) {
      res.status(400).json({ error: 'Invalid mcxEntryStartIst (expected HH:mm)' });
      return;
    }
    if (body.mcxEntryEndIst !== undefined && !HHMM_RE.test(String(body.mcxEntryEndIst))) {
      res.status(400).json({ error: 'Invalid mcxEntryEndIst (expected HH:mm)' });
      return;
    }
    const isInvalidNumber = (val: unknown): boolean =>
      val === null || val === '' || typeof val === 'boolean' || !Number.isFinite(Number(val));

    if (
      body.maxLossPerTradeInr !== undefined &&
      (isInvalidNumber(body.maxLossPerTradeInr) || Number(body.maxLossPerTradeInr) <= 0)
    ) {
      res.status(400).json({ error: 'maxLossPerTradeInr must be a positive finite number' });
      return;
    }
    if (
      body.maxDailyLossInr !== undefined &&
      (isInvalidNumber(body.maxDailyLossInr) || Number(body.maxDailyLossInr) <= 0)
    ) {
      res.status(400).json({ error: 'maxDailyLossInr must be a positive finite number' });
      return;
    }
    if (
      body.capitalInr !== undefined &&
      (isInvalidNumber(body.capitalInr) || Number(body.capitalInr) < 50_000)
    ) {
      res.status(400).json({ error: 'capitalInr must be a finite number >= 50,000' });
      return;
    }

    const numericFields = [
      'maxTradesPerDayGlobal',
      'maxTradesPerSymbolPerDay',
      'maxTradesPerDayPerSymbol',
      'maxConsecutiveLosses',
      'cooldownMinutes',
      'maxConcurrentIndexTrades',
      'maxConcurrentStockTrades',
      'maxConcurrentPerSymbol',
      'maxConcurrentGlobal',
      'maxConcurrentPerSector',
      'deliveryCutoffTradingDays',
    ] as const;

    for (const field of numericFields) {
      if (body[field] !== undefined) {
        if (isInvalidNumber(body[field])) {
          res.status(400).json({ error: `${field} must be a finite number` });
          return;
        }
        const num = Number(body[field]);
        if (field === 'cooldownMinutes' ? num < 0 : num <= 0) {
          res.status(400).json({
            error: `${field} must be ${field === 'cooldownMinutes' ? '>= 0' : '> 0'}`,
          });
          return;
        }
      }
    }

    const updated = orchestrator.updateRiskConfig(body);
    res.json(updated);
  });

  router.post('/simulate/scenario', async (req, res) => {
    try {
      const body = req.body ?? {};
      const scenario =
        body.scenario === 'BEARISH_BREAKDOWN' || body.scenario === 'BANK_DIVERGENCE'
          ? body.scenario
          : 'BULLISH_CONSENSUS';
      const result = await orchestrator.runSimulationCycle({
        scenario,
        underlyingIds: Array.isArray(body.underlyingIds) ? body.underlyingIds : undefined,
        strategyId: typeof body.strategyId === 'string' ? body.strategyId : undefined,
        seed: typeof body.seed === 'number' ? body.seed : undefined,
      });
      res.json(result);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Simulation failed' });
    }
  });

  // Strictly NO bulk /tickets/approve-all endpoint (SEBI April 2026 Gate 2 HITL compliance -> 404 Not Found)

  router.post('/tickets/:ticketId/approve', async (req, res) => {
    try {
      const ticket = await orchestrator.approveTicket(req.params.ticketId);
      res.json(ticket);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Ticket approval failed' });
    }
  });

  router.post('/tickets/:ticketId/reject', (req, res) => {
    try {
      const ticket = orchestrator.rejectTicket(req.params.ticketId);
      res.json(ticket);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Ticket rejection failed' });
    }
  });

  router.get('/reports/eod.xlsx', async (_req, res) => {
    try {
      const wb = await orchestrator.generateEodWorkbook();
      res.setHeader('Content-Type', wb.mimeType);
      res.setHeader('Content-Disposition', `attachment; filename="${wb.fileName}"`);
      res.send(Buffer.from(wb.buffer));
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Workbook generation failed' });
    }
  });

  router.post('/eod/calibrate', async (_req, res) => {
    try {
      const cal = await orchestrator.runEodCalibration();
      res.json(cal);
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'EOD calibration failed' });
    }
  });

  return router;
}
