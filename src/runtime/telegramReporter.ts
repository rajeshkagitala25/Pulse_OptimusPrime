import * as XLSX from 'xlsx';
import { calculateIndianFnOCharges } from '../core/quant.ts';
import { getIstDateString } from '../core/sessionClock.ts';
import type {
  BlockedNearMiss,
  EodCalibrationSnapshot,
  EodWorkbookResult,
  INotifier,
  NotificationEventType,
  NotificationMessage,
  ReliabilityKpis,
  TelegramDeliveryStatus,
  TrackedBotTrade,
} from '../core/v2Types.ts';

export type TelegramTransportFn = (msg: {
  text: string;
  eventType?: NotificationEventType;
  chatId?: string;
}) => Promise<unknown> | unknown;

export interface TelegramTransport {
  sendMessage(chatId: string, text: string): Promise<void>;
  sendDocument?(chatId: string, fileName: string, content: Uint8Array, caption?: string): Promise<void>;
}

export interface TelegramReporterOptions {
  readonly botToken?: string | null;
  readonly chatId?: string | null;
  readonly transport?: TelegramTransport | TelegramTransportFn;
  readonly enabled?: boolean;
  readonly fetchImpl?: typeof fetch;
  readonly timeoutMs?: number;
  readonly apiBaseUrl?: string;
}

const DEFAULT_TELEGRAM_API_BASE = 'https://api.telegram.org';
const DEFAULT_TELEGRAM_TIMEOUT_MS = 10_000;
const TELEGRAM_MAX_MESSAGE_CHARS = 4_000;
const TELEGRAM_MAX_CAPTION_CHARS = 1_024;
const XLSX_MIME_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

function normalizeOptionalSecret(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * Escapes HTML special characters required by Telegram Bot API `parse_mode: 'HTML'`.
 */
export function escapeTelegramHtml(text: string): string {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

/**
 * Escapes and chunks raw text into valid Telegram HTML segments of at most `maxLen` UTF-16 code units
 * (default 4000, safely under Telegram's 4096 hard limit).
 * Preserves line boundaries whenever possible, never splits HTML entities (`&amp;`/`&lt;`/`&gt;`),
 * never splits UTF-16 surrogate pairs (emojis), and always makes forward progress on long single lines.
 */
export function chunkTelegramHtmlMessage(text: string, maxLen = TELEGRAM_MAX_MESSAGE_CHARS): string[] {
  const safeMax = Number.isFinite(maxLen) ? Math.floor(maxLen) : TELEGRAM_MAX_MESSAGE_CHARS;
  const limit = Math.max(5, safeMax);
  if (text.length === 0) return [''];

  const lines = text.split('\n');
  const chunks: string[] = [];
  let current = '';

  for (const line of lines) {
    const escapedLine = escapeTelegramHtml(line);
    if (current.length === 0 && escapedLine.length <= limit) {
      current = escapedLine;
      continue;
    }
    if (current.length > 0 && current.length + 1 + escapedLine.length <= limit) {
      current += `\n${escapedLine}`;
      continue;
    }

    if (current.length > 0) {
      chunks.push(current);
      current = '';
    }

    if (escapedLine.length <= limit) {
      current = escapedLine;
      continue;
    }

    // Single line exceeds limit: split by full Unicode code points (preserves surrogate pairs & entities)
    for (const cp of line) {
      const escCp = escapeTelegramHtml(cp);
      if (current.length + escCp.length > limit) {
        if (current.length > 0) {
          chunks.push(current);
        }
        current = escCp;
      } else {
        current += escCp;
      }
    }
  }

  if (current.length > 0 || chunks.length === 0) {
    chunks.push(current);
  }
  return chunks;
}

/**
 * Escapes and truncates a Telegram document caption safely to `<= maxLen` characters (default 1024),
 * never splitting HTML entities or UTF-16 surrogate pairs.
 */
export function formatTelegramHtmlCaption(
  rawCaption: string,
  maxLen = TELEGRAM_MAX_CAPTION_CHARS
): string {
  const safeMax = Number.isFinite(maxLen) ? Math.floor(maxLen) : TELEGRAM_MAX_CAPTION_CHARS;
  const limit = Math.max(8, safeMax);
  const fullEscaped = escapeTelegramHtml(rawCaption);
  if (fullEscaped.length <= limit) {
    return fullEscaped;
  }

  const ellipsis = '...';
  const budget = limit - ellipsis.length;
  let out = '';
  for (const cp of rawCaption) {
    const escCp = escapeTelegramHtml(cp);
    if (out.length + escCp.length > budget) {
      break;
    }
    out += escCp;
  }
  return `${out}${ellipsis}`;
}

function sanitizeTelegramError(err: unknown, botToken: string | null): string {
  const parts: string[] = [];
  if (err instanceof Error) {
    if (err.message) parts.push(err.message);
    const cause = (err as Error & { cause?: unknown }).cause;
    if (cause instanceof Error && cause.message && cause.message !== err.message) {
      parts.push(cause.message);
    } else if (typeof cause === 'string' && cause) {
      parts.push(cause);
    }
  } else {
    parts.push(String(err));
  }

  let msg = parts.join(' | ');
  if (botToken && botToken.length > 0) {
    msg = msg.split(botToken).join('[REDACTED_TOKEN]');
    const encoded = encodeURIComponent(botToken);
    if (encoded !== botToken) {
      msg = msg.split(encoded).join('[REDACTED_TOKEN]');
    }
    const colonIdx = botToken.indexOf(':');
    const secretPart = colonIdx >= 0 ? botToken.slice(colonIdx + 1) : '';
    if (secretPart.length >= 6) {
      msg = msg.split(secretPart).join('[REDACTED_TOKEN]');
      const encodedSecret = encodeURIComponent(secretPart);
      if (encodedSecret !== secretPart) {
        msg = msg.split(encodedSecret).join('[REDACTED_TOKEN]');
      }
    }
  }
  msg = msg.replace(/\/bot[^/\s?&#]+/gi, '/bot[REDACTED]');
  msg = msg.replace(/bot[0-9]{5,}:[A-Za-z0-9_-]{8,}/gi, 'bot[REDACTED]');
  return msg.slice(0, 300);
}

interface TelegramApiResponse {
  ok?: boolean;
  description?: string;
  error_code?: number;
  parameters?: {
    retry_after?: number;
  };
}

/**
 * Automated Telegram Notifier & Real ExcelJS (.xlsx) EOD Workbook Generator (Spec §3 & §12).
 */
export class TelegramReporter implements INotifier {
  readonly id = 'telegram_reporter';
  readonly name = 'Telegram Bot & ExcelJS EOD Reporter';
  readonly channel = 'TELEGRAM';
  readonly enabled: boolean;

  private readonly botToken: string | null;
  private readonly chatId: string | null;
  private readonly transport?: TelegramTransport | TelegramTransportFn;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly apiBaseUrl: string;
  private readonly sentHistory: NotificationMessage[] = [];

  private sentCount = 0;
  private failedCount = 0;
  private lastDeliveredAtIso: string | null = null;
  private lastError: string | null = null;

  constructor(options?: TelegramReporterOptions) {
    this.botToken =
      options && 'botToken' in options
        ? normalizeOptionalSecret(options.botToken)
        : normalizeOptionalSecret(process.env.TELEGRAM_BOT_TOKEN);
    this.chatId =
      options && 'chatId' in options
        ? normalizeOptionalSecret(options.chatId)
        : normalizeOptionalSecret(process.env.TELEGRAM_CHAT_ID);
    this.transport = options?.transport;
    this.enabled = options?.enabled ?? true;
    this.fetchImpl = options?.fetchImpl ?? globalThis.fetch.bind(globalThis);
    this.timeoutMs = options?.timeoutMs ?? DEFAULT_TELEGRAM_TIMEOUT_MS;
    this.apiBaseUrl = (options?.apiBaseUrl ?? DEFAULT_TELEGRAM_API_BASE).replace(/\/+$/, '');
  }

  getSentMessages(): NotificationMessage[] {
    return [...this.sentHistory];
  }

  getSentHistory(): NotificationMessage[] {
    return [...this.sentHistory];
  }

  getDeliveryStatus(): TelegramDeliveryStatus {
    const configured = Boolean(this.botToken && this.chatId);
    return {
      configured,
      enabled: this.enabled && configured,
      sentCount: this.sentCount,
      failedCount: this.failedCount,
      lastDeliveredAtIso: this.lastDeliveredAtIso,
      lastError: this.lastError,
    };
  }

  private recordDeliverySuccess(): void {
    this.sentCount += 1;
    this.lastDeliveredAtIso = new Date().toISOString();
    this.lastError = null;
  }

  private recordDeliveryFailure(err: unknown): void {
    this.failedCount += 1;
    this.lastError = sanitizeTelegramError(err, this.botToken);
  }

  private async inspectTelegramResponse(res: Response, endpoint: string): Promise<boolean> {
    const payload = (await res.json().catch(() => null)) as TelegramApiResponse | null;
    if (res.ok && payload?.ok === true) {
      return true;
    }
    const status = payload?.error_code ?? res.status;
    const desc = payload?.description ?? res.statusText ?? 'Unknown Telegram API error';
    const retryAfter = payload?.parameters?.retry_after;
    const retryNote =
      typeof retryAfter === 'number' && Number.isFinite(retryAfter)
        ? ` (retry_after=${retryAfter}s)`
        : '';
    this.recordDeliveryFailure(`Telegram ${endpoint} HTTP ${status}: ${desc}${retryNote}`);
    return false;
  }

  async send(
    message: NotificationMessage & { readonly istTimestamp?: string }
  ): Promise<void> {
    const normalized: NotificationMessage = {
      ...message,
      timestamp: message.timestamp ?? message.istTimestamp ?? new Date().toISOString(),
      istDate: message.istDate ?? getIstDateString(),
    };
    this.sentHistory.push(normalized);
    if (!this.enabled) return;

    const text = `[${normalized.eventType}] ${normalized.title}\n${normalized.body}`;
    if (typeof this.transport === 'function') {
      try {
        await this.transport({
          text,
          eventType: normalized.eventType,
          chatId: this.chatId ?? 'default',
        });
        this.recordDeliverySuccess();
      } catch (err) {
        this.recordDeliveryFailure(err);
      }
      return;
    }
    if (this.transport) {
      try {
        await this.transport.sendMessage(this.chatId ?? 'default', text);
        this.recordDeliverySuccess();
      } catch (err) {
        this.recordDeliveryFailure(err);
      }
      return;
    }

    if (!this.botToken || !this.chatId) {
      return;
    }

    const chunks = chunkTelegramHtmlMessage(text, TELEGRAM_MAX_MESSAGE_CHARS);
    const url = `${this.apiBaseUrl}/bot${this.botToken}/sendMessage`;

    for (const chunk of chunks) {
      try {
        const res = await this.fetchImpl(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            chat_id: this.chatId,
            text: chunk,
            parse_mode: 'HTML',
            link_preview_options: { is_disabled: true },
          }),
          signal: AbortSignal.timeout(this.timeoutMs),
        });
        const ok = await this.inspectTelegramResponse(res, 'sendMessage');
        if (!ok) return;
      } catch (err) {
        this.recordDeliveryFailure(err);
        return;
      }
    }

    this.recordDeliverySuccess();
  }

  async notify(
    message: Omit<NotificationMessage, 'timestamp' | 'istDate'> & {
      readonly timestamp?: string;
      readonly istDate?: string;
      readonly istTimestamp?: string;
    }
  ): Promise<void> {
    await this.send({
      ...message,
      timestamp: message.timestamp ?? message.istTimestamp ?? new Date().toISOString(),
      istDate: message.istDate ?? getIstDateString(),
    });
  }

  async sendDocument(
    fileName: string,
    content: Uint8Array,
    caption?: string,
    mimeType = XLSX_MIME_TYPE
  ): Promise<void> {
    if (!this.enabled) return;

    if (this.transport) {
      if (typeof this.transport !== 'function' && this.transport.sendDocument) {
        try {
          await this.transport.sendDocument(this.chatId ?? 'default', fileName, content, caption);
          this.recordDeliverySuccess();
        } catch (err) {
          this.recordDeliveryFailure(err);
        }
      }
      return;
    }

    if (!this.botToken || !this.chatId) {
      return;
    }

    // Copy into an exact-sized Uint8Array for strict TS 5.7 BlobPart compatibility and zero Buffer pool leakage
    const exactBytes = new Uint8Array(content.byteLength);
    exactBytes.set(content);
    const blob = new Blob([exactBytes], { type: mimeType });
    const form = new FormData();
    form.append('chat_id', this.chatId);
    form.append('document', blob, fileName);
    if (caption && caption.trim().length > 0) {
      form.append('caption', formatTelegramHtmlCaption(caption, TELEGRAM_MAX_CAPTION_CHARS));
      form.append('parse_mode', 'HTML');
    }

    const url = `${this.apiBaseUrl}/bot${this.botToken}/sendDocument`;
    try {
      const res = await this.fetchImpl(url, {
        method: 'POST',
        body: form,
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      const ok = await this.inspectTelegramResponse(res, 'sendDocument');
      if (ok) {
        this.recordDeliverySuccess();
      }
    } catch (err) {
      this.recordDeliveryFailure(err);
    }
  }

  async sendWorkbook(workbook: EodWorkbookResult, caption?: string): Promise<void> {
    await this.sendDocument(
      workbook.fileName,
      workbook.buffer,
      caption ?? `PulseOptimus EOD Report (${workbook.istDate})`,
      workbook.mimeType
    );
  }

  formatEventMessage(
    eventType: NotificationEventType,
    title: string,
    body: string,
    extra?: Partial<NotificationMessage>
  ): NotificationMessage {
    return {
      eventType,
      title,
      body,
      timestamp: new Date().toISOString(),
      istDate: extra?.istDate ?? getIstDateString(),
      symbol: extra?.symbol,
      severity: extra?.severity ?? 'INFO',
      metadata: extra?.metadata,
    };
  }

  async buildEodWorkbook(params: {
    istDate: string;
    kpis: ReliabilityKpis;
    trades?: readonly TrackedBotTrade[];
    liveTrades?: readonly TrackedBotTrade[];
    blockedNearMisses: readonly BlockedNearMiss[];
    calibration?: EodCalibrationSnapshot | null;
  }): Promise<EodWorkbookResult> {
    return this.generateEodWorkbook({
      istDate: params.istDate,
      kpis: params.kpis,
      liveTrades: params.liveTrades ?? params.trades ?? [],
      blockedNearMisses: params.blockedNearMisses,
      calibration: params.calibration,
    });
  }

  /**
   * Generates a real multi-sheet SheetJS `.xlsx` workbook buffer (Summary, Live Trades,
   * Blocked Near-Misses, Calibration) including Gross vs Net INR P&L, Indian F&O charges,
   * fill slippage, and kill-switch audit fields.
   */
  async generateEodWorkbook(params: {
    istDate: string;
    kpis: ReliabilityKpis;
    liveTrades: readonly TrackedBotTrade[];
    blockedNearMisses: readonly BlockedNearMissesType[];
    calibration?: EodCalibrationSnapshot | null;
    killSwitchSummary?: string;
  }): Promise<EodWorkbookResult> {
    const { istDate, kpis, liveTrades, blockedNearMisses, calibration, killSwitchSummary } = params;
    const wb = XLSX.utils.book_new();

    const liveOnly = liveTrades.filter((t) => t.mode === 'LIVE_BOT');
    let totalGrossInr = 0;
    let totalChargesInr = 0;
    let totalNetInr = 0;

    const tradeRows = liveOnly.map((t) => {
      const exitP = t.exitPremium ?? t.currentPremium;
      const gross = Number(((exitP - t.entryPremium) * t.quantity).toFixed(2));
      const charges = calculateIndianFnOCharges(t.entryPremium, exitP, t.quantity).totalCharges;
      const net = Number((t.netPnlInr ?? gross - charges).toFixed(2));
      totalGrossInr += gross;
      totalChargesInr += charges;
      totalNetInr += net;
      return {
        'Trade ID': t.id,
        Symbol: t.symbol,
        'Instrument Key': t.instrumentKey,
        Direction: t.direction,
        Strike: t.strike,
        Type: t.optionType,
        Expiry: t.expiryIso,
        Lots: t.lots,
        Qty: t.quantity,
        'Entry LTP': t.entryPremium,
        'Initial SL': t.initialStopLoss,
        Target: t.targetPremium,
        'Exit LTP': exitP,
        'Slippage (INR)': t.slippageInr ?? 0,
        'Gross PnL (INR)': gross,
        'F&O Charges (INR)': charges,
        'Net PnL (INR)': net,
        Status: t.status,
      };
    });

    const summaryRows = [
      { Metric: 'IST Trading Date', Value: istDate },
      { Metric: 'Today Resolved Live Trades', Value: kpis.todayResolvedTotal },
      { Metric: 'Today Success (Target + Trail Profit)', Value: kpis.todaySuccessCount },
      { Metric: 'Today Failed SL', Value: kpis.todayFailedSlCount },
      { Metric: 'Today Closed Flat (15:18 EOD)', Value: kpis.todayClosedFlatCount },
      { Metric: 'Today Daily Reliability %', Value: kpis.todayReliabilityPct },
      { Metric: 'Today Gross P&L (INR)', Value: Number(totalGrossInr.toFixed(2)) },
      { Metric: 'Today Indian F&O Charges (INR)', Value: Number(totalChargesInr.toFixed(2)) },
      { Metric: 'Today Net-After-Charges P&L (INR)', Value: Number((totalNetInr || kpis.todayNetPaperPnlInr).toFixed(2)) },
      { Metric: 'Overall Reliability %', Value: kpis.overallReliabilityPct },
      { Metric: 'Overall Net Paper P&L (INR)', Value: kpis.overallNetPaperPnlInr },
      { Metric: 'Blocked Near-Misses Today', Value: blockedNearMisses.length },
      { Metric: 'Kill-Switch Status', Value: killSwitchSummary ?? 'NOMINAL (PAPER LOCKED)' },
    ];

    const blockedRows = blockedNearMisses.map((m) => ({
      ID: m.id,
      Symbol: m.symbol,
      Direction: m.direction,
      Strike: m.strike ?? '',
      'Entry LTP': m.entryLtp ?? '',
      'Computed SL': m.computedStopLoss ?? '',
      'Computed Target': m.computedTarget ?? '',
      Stage: m.blockedAtStage,
      'Block Reason': m.blockReason,
    }));

    const calRows = calibration
      ? [
          { Parameter: 'IST Date', Value: calibration.istDate },
          { Parameter: 'Min Decision Score [65..78]', Value: calibration.recommendedMinDecisionScore },
          { Parameter: 'Climax ATR Mult [1.9..2.5]', Value: calibration.recommendedClimaxAtrMult },
          { Parameter: 'Trail BE Fraction [0.72..0.84]', Value: calibration.recommendedTrailBeFraction },
          { Parameter: 'Notes', Value: calibration.notes.join(' | ') },
        ]
      : [{ Parameter: 'Status', Value: 'No calibration run recorded yet' }];

    const summarySheet = XLSX.utils.json_to_sheet(summaryRows);
    const tradesSheet = XLSX.utils.json_to_sheet(
      tradeRows.length > 0 ? tradeRows : [{ Info: 'No live trades recorded today' }]
    );
    const blockedSheet = XLSX.utils.json_to_sheet(
      blockedRows.length > 0 ? blockedRows : [{ Info: 'No blocked near-misses recorded today' }]
    );
    const calSheet = XLSX.utils.json_to_sheet(calRows);

    XLSX.utils.book_append_sheet(wb, summarySheet, 'Summary');
    XLSX.utils.book_append_sheet(wb, tradesSheet, 'Live Trades');
    XLSX.utils.book_append_sheet(wb, blockedSheet, 'Blocked Near-Misses');
    XLSX.utils.book_append_sheet(wb, calSheet, 'Calibration');

    const rawOut = XLSX.write(wb, { type: 'array', bookType: 'xlsx' }) as ArrayBuffer;
    const buffer = new Uint8Array(rawOut);

    return {
      istDate,
      fileName: `pulse-optimus-v3-eod-${istDate}.xlsx`,
      mimeType: XLSX_MIME_TYPE,
      buffer,
      sheetNames: ['Summary', 'Live Trades', 'Blocked Near-Misses', 'Calibration'],
      rowCounts: {
        Summary: summaryRows.length + 1,
        'Live Trades': tradeRows.length + 1,
        'Blocked Near-Misses': blockedRows.length + 1,
        Calibration: calRows.length + 1,
      },
      tradesCount: liveOnly.length,
      blockedCount: blockedNearMisses.length,
      generatedAt: new Date().toISOString(),
    };
  }
}

type BlockedNearMissesType = BlockedNearMiss;
