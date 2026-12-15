import { countTradingDaysBetween, getIstDateString } from '../core/sessionClock.ts';
import type {
  AssetClass,
  EarningsEvent,
  ExchangeSegment,
  MacroCalendarEvent,
  NewsEventCheckResult,
  NewsGuardInput,
  NewsHeadlineItem,
} from '../core/v2Types.ts';

export interface NewsEventGuardOptions {
  readonly deliveryCutoffTradingDays?: number; // default 4 (configurable 3 or 4)
  readonly macroEvents?: MacroCalendarEvent[];
  readonly earningsEvents?: EarningsEvent[];
  readonly headlines?: NewsHeadlineItem[];
}

export type FlexibleNewsGuardInput = Omit<NewsGuardInput, 'asset'> & {
  readonly asset?: NewsGuardInput['asset'];
  readonly underlyingId?: string;
  readonly symbol?: string;
  readonly assetClass?: AssetClass;
  readonly optionSegment?: ExchangeSegment;
  readonly underlyingSegment?: ExchangeSegment;
};

/**
 * News, Macro, Earnings & Physical Delivery Event Guard (Spec §8).
 */
export class NewsEventGuard {
  private defaultDeliveryCutoffDays: number;
  private macroEvents: MacroCalendarEvent[];
  private earningsEvents: EarningsEvent[];
  private headlines: NewsHeadlineItem[];

  constructor(options?: NewsEventGuardOptions) {
    this.defaultDeliveryCutoffDays = options?.deliveryCutoffTradingDays ?? 4;
    this.macroEvents = [...(options?.macroEvents ?? [])];
    this.earningsEvents = [...(options?.earningsEvents ?? [])];
    this.headlines = [...(options?.headlines ?? [])];
  }

  setMacroEvents(events: MacroCalendarEvent[]): void {
    this.macroEvents = [...events];
  }

  setEarningsEvents(events: EarningsEvent[]): void {
    this.earningsEvents = [...events];
  }

  setHeadlines(items: NewsHeadlineItem[]): void {
    this.headlines = [...items];
  }

  evaluate(input: FlexibleNewsGuardInput): NewsEventCheckResult {
    const now = input.now ?? new Date();
    const nowMs = now.getTime();
    const assetId = input.asset?.id ?? input.underlyingId ?? input.symbol ?? 'UNKNOWN';
    const symbol = input.asset?.symbol ?? input.symbol ?? assetId;
    const assetClass: AssetClass = input.asset?.assetClass ?? input.assetClass ?? 'NSE_INDEX';
    const optionSegment = input.asset?.optionSegment ?? input.optionSegment ?? 'NSE_FO';
    const underlyingSegment = input.asset?.underlyingSegment ?? input.underlyingSegment ?? 'NSE_INDEX';
    const isStock = assetClass === 'NSE_STOCK';

    const macroEvents = input.macroEvents ?? this.macroEvents;
    const earningsEvents = input.earningsEvents ?? this.earningsEvents;
    const headlines = input.headlines ?? this.headlines;
    const deliveryCutoff = input.deliveryCutoffTradingDays ?? this.defaultDeliveryCutoffDays;

    const badges: string[] = [];
    const blockReasons: string[] = [];
    let macroBlackoutBlocked = false;
    let earningsBlocked = false;
    let physicalDeliveryBlocked = false;
    let shockDetected = false;

    // 1. Macro Economic Calendar (±20m default)
    for (const ev of macroEvents) {
      if (
        ev.affectedSegments &&
        ev.affectedSegments.length > 0 &&
        !ev.affectedSegments.includes(optionSegment) &&
        !ev.affectedSegments.includes(underlyingSegment)
      ) {
        continue;
      }
      const evMs = Date.parse(ev.scheduledAtIso);
      if (!Number.isFinite(evMs)) continue;
      const beforeMs = (ev.blackoutMinutesBefore ?? 20) * 60_000;
      const afterMs = (ev.blackoutMinutesAfter ?? 20) * 60_000;

      if (nowMs >= evMs - beforeMs && nowMs <= evMs + afterMs) {
        macroBlackoutBlocked = true;
        badges.push(`MACRO:${ev.category ?? 'EVENT'}`);
        blockReasons.push(
          `Macro blackout active: ${ev.title} (${ev.category ?? 'EVENT'}, ±${ev.blackoutMinutesBefore ?? 20}m)`
        );
      }
    }

    // 2. Stock Earnings IV-Crush Guard (±48h default)
    if (isStock) {
      for (const earn of earningsEvents) {
        const matches =
          earn.symbol.toUpperCase() === symbol.toUpperCase() ||
          earn.symbol.toUpperCase() === assetId.toUpperCase() ||
          (earn.underlyingId && earn.underlyingId.toUpperCase() === assetId.toUpperCase());
        if (!matches) continue;
        const annIso = earn.announcementAtIso ?? (earn as unknown as { announcedAtIso?: string }).announcedAtIso;
        const annMs = annIso ? Date.parse(annIso) : Number.NaN;
        if (!Number.isFinite(annMs)) continue;
        const beforeMs = (earn.blackoutHoursBefore ?? 48) * 3_600_000;
        const afterMs = (earn.blackoutHoursAfter ?? 48) * 3_600_000;

        if (nowMs >= annMs - beforeMs && nowMs <= annMs + afterMs) {
          earningsBlocked = true;
          badges.push(`EARNINGS:${symbol}`);
          blockReasons.push(
            `Earnings IV-crush blackout for ${symbol} (±${earn.blackoutHoursBefore ?? 48}h of ${earn.quarterLabel ?? 'results'})`
          );
        }
      }

      // 3. Stock Physical Delivery Margin Cutoff (last 3–4 trading days before monthly expiry)
      let tradingDaysToExpiry: number | undefined = input.tradingDaysToExpiry;
      if (tradingDaysToExpiry === undefined && input.pinnedExpiry) {
        if (typeof input.pinnedExpiry.tradingDaysToExpiry === 'number') {
          tradingDaysToExpiry = input.pinnedExpiry.tradingDaysToExpiry;
        } else if (input.pinnedExpiry.expiryIso) {
          tradingDaysToExpiry = countTradingDaysBetween(
            getIstDateString(now),
            input.pinnedExpiry.expiryIso,
            input.holidays
          );
        }
      }
      if (tradingDaysToExpiry !== undefined && tradingDaysToExpiry <= deliveryCutoff) {
        physicalDeliveryBlocked = true;
        badges.push(`DELIVERY_CUTOFF:${tradingDaysToExpiry}d`);
        blockReasons.push(
          `Physical delivery margin cutoff: ${symbol} has ${tradingDaysToExpiry} trading day(s) to monthly expiry (cutoff <= ${deliveryCutoff})`
        );
      }
    }

    // 4. Live Headline / RSS Shock Filter (Advisory badges without false hard-block)
    for (const item of headlines as Array<NewsHeadlineItem & { title?: string }>) {
      const relevant =
        !item.symbols ||
        item.symbols.length === 0 ||
        item.symbols.some(
          (s) =>
            s.toUpperCase() === symbol.toUpperCase() ||
            s.toUpperCase() === assetId.toUpperCase()
        );
      if (!relevant) continue;
      const sent = String(item.sentiment ?? 'NEUTRAL').toUpperCase();
      if (item.isShock || sent.includes('SHOCK')) {
        shockDetected = true;
        badges.push(`SHOCK:${sent}`);
      } else {
        badges.push(`NEWS:${sent}`);
      }
    }

    const blocked = macroBlackoutBlocked || earningsBlocked || physicalDeliveryBlocked;
    const severity: NewsEventCheckResult['severity'] = blocked
      ? 'BLOCK'
      : shockDetected || badges.length > 0
        ? 'ADVISORY'
        : 'CLEAR';

    return {
      blocked,
      severity,
      badges: Array.from(new Set(badges)),
      blockReason: blockReasons.length > 0 ? blockReasons.join('; ') : null,
      macroBlackoutBlocked,
      earningsBlocked,
      physicalDeliveryBlocked,
      shockDetected,
    };
  }
}
