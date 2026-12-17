import type {
  McxSessionStatus,
  NseSessionStatus,
  RiskBudgetConfig,
  SessionClockType,
  SessionStatus,
} from './v2Types.ts';

export type { McxSessionStatus, NseSessionStatus, SessionStatus };

export const IST_OFFSET_MINUTES = 330; // Asia/Kolkata = UTC+05:30 fixed, no DST
export const IST_OFFSET_MS = IST_OFFSET_MINUTES * 60_000; // 19_800_000 ms
const MS_PER_DAY = 86_400_000;
const FIVE_MINUTES_MS = 300_000;

const HHMM_REGEX = /^([01]\d|2[0-3]):([0-5]\d)$/;
const ISO_DATE_REGEX = /^(\d{4})-(\d{2})-(\d{2})$/;

export type NseSessionMilestone =
  | 'MASTER_LOAD_0845'
  | 'EXPIRY_PIN_0900'
  | 'PRE_MARKET_0908'
  | 'MARKET_OPEN_0915'
  | 'ORB_ENTRY_OPEN_0930'
  | 'ENTRY_CLOSE_1445'
  | 'AUTO_FLAT_WARNING_1510'
  | 'AUTO_FLAT_1518'
  | 'MARKET_CLOSE_1530'
  | 'EOD_SELF_TRAIN_1531';

export interface IstDateTimeParts {
  readonly year: number;
  readonly month: number; // 1..12
  readonly day: number; // 1..31
  readonly hour: number; // 0..23
  readonly minute: number; // 0..59
  readonly second: number; // 0..59
  readonly millisecond: number; // 0..999
  readonly dayOfWeek: number; // 0=Sun, 1=Mon, ..., 6=Sat
  readonly minutesSinceMidnight: number; // 0..1439
  readonly secondsSinceMidnight: number; // 0..86399
  readonly msSinceMidnight: number; // 0..86399999
  readonly dateString: string; // 'YYYY-MM-DD'
  readonly timeHHMM: string; // 'HH:mm'
}

export const NSE_SESSION_MILESTONES = {
  masterLoadIst: '08:45',
  expiryPinIst: '09:00',
  preMarketSummaryIst: '09:08',
  marketOpenIst: '09:15',
  entryStartIst: '09:30',
  entryEndIst: '14:45',
  autoFlatWarningIst: '15:10',
  autoFlatIst: '15:18',
  marketCloseIst: '15:30',
  eodTrainingIst: '15:31',
} as const;

export const MCX_SESSION_MILESTONES = {
  marketOpenIst: '09:00',
  entryStartIst: '09:00',
  entryEndIst: '23:00',
  autoFlatIst: '23:15',
  summerCloseIst: '23:30', // US DST active
  winterCloseIst: '23:55', // US Standard Time (winter)
} as const;

export const UPSTOX_FEED_WINDOW_IST = {
  resumeStartIst: '08:30',
  pauseStartIst: '15:50',
} as const;

/**
 * Official NSE Equity & F&O Trading Holidays (IST YYYY-MM-DD) for 2026–2027.
 * Upstox WebSocket & REST polling stay cleanly paused on all NSE holidays and weekends.
 */
export const NSE_HOLIDAYS_IST: ReadonlySet<string> = new Set([
  // 2026 NSE Holidays
  '2026-01-26', // Republic Day
  '2026-03-03', // Holi
  '2026-03-26', // Shri Ram Navami
  '2026-03-31', // Shri Mahavir Jayanti
  '2026-04-03', // Good Friday
  '2026-04-14', // Dr. Baba Saheb Ambedkar Jayanti
  '2026-05-01', // Maharashtra Day
  '2026-05-28', // Bakri Id
  '2026-06-26', // Muharram
  '2026-09-14', // Ganesh Chaturthi
  '2026-10-02', // Mahatma Gandhi Jayanti
  '2026-10-20', // Dussehra
  '2026-11-10', // Diwali Balipratipada
  '2026-11-24', // Prakash Gurpurb Sri Guru Nanak Dev
  '2026-12-25', // Christmas
  // 2027 NSE Holidays (major fixed & calendar dates)
  '2027-01-26', // Republic Day
  '2027-03-22', // Holi
  '2027-03-26', // Good Friday
  '2027-04-14', // Dr. Baba Saheb Ambedkar Jayanti
  '2027-08-15', // Independence Day
  '2027-10-02', // Mahatma Gandhi Jayanti
  '2027-12-25', // Christmas
]);

function pad2(n: number): string {
  return n < 10 ? `0${n}` : `${n}`;
}

function pad4(n: number): string {
  return String(n).padStart(4, '0');
}

function assertValidDate(date: Date): void {
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) {
    throw new RangeError('Invalid Date provided to sessionClock');
  }
}

interface ParsedIsoDate {
  readonly year: number;
  readonly month: number;
  readonly day: number;
  readonly utcMidnightMs: number;
}

function parseIsoDateStrict(isoDate: string): ParsedIsoDate {
  if (typeof isoDate !== 'string') {
    throw new RangeError(`Invalid ISO date string: ${String(isoDate)}`);
  }
  const match = ISO_DATE_REGEX.exec(isoDate);
  if (!match) {
    throw new RangeError(`Invalid ISO date string "${isoDate}". Expected YYYY-MM-DD.`);
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const utcMidnightMs = Date.UTC(year, month - 1, day, 0, 0, 0, 0);
  const check = new Date(utcMidnightMs);
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day
  ) {
    throw new RangeError(`Non-existent calendar date "${isoDate}".`);
  }
  return { year, month, day, utcMidnightMs };
}

function formatUtcDateIso(utcMs: number): string {
  const d = new Date(utcMs);
  return `${pad4(d.getUTCFullYear())}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`;
}

function getNthSundayOfMonthUtc(year: number, monthIndexZeroBased: number, nth: number): number {
  const firstDayOfWeek = new Date(Date.UTC(year, monthIndexZeroBased, 1)).getUTCDay(); // 0=Sun..6=Sat
  const firstSunday = 1 + ((7 - firstDayOfWeek) % 7);
  return firstSunday + (nth - 1) * 7;
}

/**
 * Pure UTC+05:30 (Asia/Kolkata) calendar & clock decomposition.
 * Completely independent of host OS timezone and Intl/ICU formatting.
 */
export function getIstParts(now: Date = new Date()): IstDateTimeParts {
  assertValidDate(now);
  const shifted = new Date(now.getTime() + IST_OFFSET_MS);
  assertValidDate(shifted);
  const year = shifted.getUTCFullYear();
  const month = shifted.getUTCMonth() + 1;
  const day = shifted.getUTCDate();
  const hour = shifted.getUTCHours();
  const minute = shifted.getUTCMinutes();
  const second = shifted.getUTCSeconds();
  const millisecond = shifted.getUTCMilliseconds();
  const dayOfWeek = shifted.getUTCDay();
  const minutesSinceMidnight = hour * 60 + minute;
  const secondsSinceMidnight = minutesSinceMidnight * 60 + second;
  const msSinceMidnight = secondsSinceMidnight * 1_000 + millisecond;
  const dateString = `${pad4(year)}-${pad2(month)}-${pad2(day)}`;
  const timeHHMM = `${pad2(hour)}:${pad2(minute)}`;

  return {
    year,
    month,
    day,
    hour,
    minute,
    second,
    millisecond,
    dayOfWeek,
    minutesSinceMidnight,
    secondsSinceMidnight,
    msSinceMidnight,
    dateString,
    timeHHMM,
  };
}

export function getIstDateString(now: Date = new Date()): string {
  return getIstParts(now).dateString;
}

export function getIstTimeHHMM(now: Date = new Date()): string {
  return getIstParts(now).timeHHMM;
}

export function getIstTimeHHMMSS(now: Date = new Date()): string {
  const p = getIstParts(now);
  return `${pad2(p.hour)}:${pad2(p.minute)}:${pad2(p.second)}`;
}

/**
 * Converts any ISO-8601 UTC timestamp string into exact Asia/Kolkata (IST, UTC+05:30)
 * wall-clock time formatted as 'HH:mm:ss'. Returns null if the input is empty or invalid.
 */
export function formatIsoToIstHHMMSS(iso?: string | null): string | null {
  if (!iso || typeof iso !== 'string') return null;
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return null;
  return getIstTimeHHMMSS(new Date(parsed));
}

export function parseHHMMToMinutes(hhmm: string): number {
  if (typeof hhmm !== 'string') {
    throw new RangeError(`Invalid HH:mm string: ${String(hhmm)}`);
  }
  const match = HHMM_REGEX.exec(hhmm);
  if (!match) {
    throw new RangeError(`Invalid HH:mm time string "${hhmm}". Expected 00:00..23:59.`);
  }
  return Number(match[1]) * 60 + Number(match[2]);
}

/**
 * Converts an IST calendar date ('YYYY-MM-DD') + wall-clock time ('HH:mm') + optional
 * integer seconds (0..59) into the exact UTC Date instant.
 */
export function istToUtcDate(istDate: string, timeHHMM: string, seconds = 0): Date {
  const { year, month, day } = parseIsoDateStrict(istDate);
  const totalMinutes = parseHHMMToMinutes(timeHHMM);
  if (typeof seconds !== 'number' || !Number.isInteger(seconds) || seconds < 0 || seconds > 59) {
    throw new RangeError(`Invalid seconds value "${String(seconds)}". Expected integer 0..59.`);
  }
  const hour = Math.floor(totalMinutes / 60);
  const minute = totalMinutes % 60;
  const istAsUtcMs = Date.UTC(year, month - 1, day, hour, minute, seconds, 0);
  return new Date(istAsUtcMs - IST_OFFSET_MS);
}

/**
 * Exact US Daylight Saving Time check (US Energy Policy Act of 2005, active since 2007):
 * Starts 2nd Sunday of March at 02:00 EST (07:00:00.000 UTC, inclusive)
 * Ends 1st Sunday of November at 02:00 EDT (06:00:00.000 UTC, exclusive).
 */
export function isUsDstActive(now: Date = new Date()): boolean {
  assertValidDate(now);
  const utcYear = now.getUTCFullYear();
  const secondSundayMarch = getNthSundayOfMonthUtc(utcYear, 2, 2);
  const firstSundayNovember = getNthSundayOfMonthUtc(utcYear, 10, 1);
  const dstStartUtcMs = Date.UTC(utcYear, 2, secondSundayMarch, 7, 0, 0, 0);
  const dstEndUtcMs = Date.UTC(utcYear, 10, firstSundayNovember, 6, 0, 0, 0);
  const utcMs = now.getTime();
  return utcMs >= dstStartUtcMs && utcMs < dstEndUtcMs;
}

export function getMcxCloseTimeHHMM(now: Date = new Date()): '23:30' | '23:55' {
  return isUsDstActive(now)
    ? MCX_SESSION_MILESTONES.summerCloseIst
    : MCX_SESSION_MILESTONES.winterCloseIst;
}

function toHolidaySet(
  holidays?: ReadonlySet<string> | Iterable<string>
): ReadonlySet<string> | undefined {
  if (!holidays) return undefined;
  return holidays instanceof Set ? holidays : new Set(holidays);
}

export function isTradingDay(
  now: Date = new Date(),
  holidays?: ReadonlySet<string> | Iterable<string>
): boolean {
  const parts = getIstParts(now);
  if (parts.dayOfWeek === 0 || parts.dayOfWeek === 6) {
    return false;
  }
  const holidaySet = toHolidaySet(holidays);
  if (holidaySet?.has(parts.dateString)) {
    return false;
  }
  return true;
}

export function getSessionStatus(
  clockType: 'NSE_BSE',
  now?: Date,
  config?: Partial<RiskBudgetConfig>,
  holidays?: ReadonlySet<string> | Iterable<string>
): NseSessionStatus;
export function getSessionStatus(
  clockType: 'MCX',
  now?: Date,
  config?: Partial<RiskBudgetConfig>,
  holidays?: ReadonlySet<string> | Iterable<string>
): McxSessionStatus;
export function getSessionStatus(
  clockType: SessionClockType,
  now?: Date,
  config?: Partial<RiskBudgetConfig>,
  holidays?: ReadonlySet<string> | Iterable<string>
): SessionStatus;
export function getSessionStatus(
  clockType: SessionClockType,
  now: Date = new Date(),
  config?: Partial<RiskBudgetConfig>,
  holidays?: ReadonlySet<string> | Iterable<string>
): SessionStatus {
  const parts = getIstParts(now);
  const mins = parts.minutesSinceMidnight;

  if (clockType === 'MCX') {
    const mcxOpen = parseHHMMToMinutes(MCX_SESSION_MILESTONES.marketOpenIst);
    const configuredAutoFlat = parseHHMMToMinutes(
      config?.mcxAutoFlatIst ?? MCX_SESSION_MILESTONES.autoFlatIst
    );
    const mcxClose = parseHHMMToMinutes(getMcxCloseTimeHHMM(now));
    const effectiveAutoFlat = Math.min(configuredAutoFlat, mcxClose);

    if (!isTradingDay(now, holidays)) {
      return 'CLOSED';
    }
    if (mins < mcxOpen || mins >= mcxClose) {
      return 'CLOSED';
    }
    if (mins >= effectiveAutoFlat) {
      return 'AUTO_FLAT';
    }
    return 'OPEN';
  }

  const preMarketStart = parseHHMMToMinutes(NSE_SESSION_MILESTONES.masterLoadIst);
  const marketOpen = parseHHMMToMinutes(NSE_SESSION_MILESTONES.marketOpenIst);
  const marketClose = parseHHMMToMinutes(NSE_SESSION_MILESTONES.marketCloseIst);
  const entryStart = parseHHMMToMinutes(
    config?.entryStartIst ?? NSE_SESSION_MILESTONES.entryStartIst
  );
  const entryEnd = parseHHMMToMinutes(config?.entryEndIst ?? NSE_SESSION_MILESTONES.entryEndIst);
  const configuredAutoFlat = parseHHMMToMinutes(
    config?.autoFlatIst ?? NSE_SESSION_MILESTONES.autoFlatIst
  );
  const effectiveAutoFlat = Math.min(configuredAutoFlat, marketClose);

  if (!isTradingDay(now, holidays)) {
    return 'CLOSED';
  }
  if (mins < preMarketStart || mins >= marketClose) {
    return 'CLOSED';
  }
  if (mins < marketOpen) {
    return 'PRE_MARKET';
  }
  // AUTO_FLAT strictly dominates ENTRY_WINDOW even if custom config overlaps
  if (mins >= effectiveAutoFlat) {
    return 'AUTO_FLAT';
  }
  if (entryStart <= entryEnd && mins >= entryStart && mins <= entryEnd) {
    return 'ENTRY_WINDOW';
  }
  return 'OPEN';
}

export function isWithinEntryWindow(
  clockType: SessionClockType,
  nowOrConfig?: Date | Partial<RiskBudgetConfig>,
  configOrNow?: Partial<RiskBudgetConfig> | Date,
  holidays?: ReadonlySet<string> | Iterable<string>
): boolean {
  const now: Date =
    nowOrConfig instanceof Date
      ? nowOrConfig
      : configOrNow instanceof Date
        ? configOrNow
        : new Date();
  const config: Partial<RiskBudgetConfig> | undefined =
    nowOrConfig instanceof Date
      ? (configOrNow instanceof Date ? undefined : configOrNow)
      : nowOrConfig;
  const parts = getIstParts(now);
  const mins = parts.minutesSinceMidnight;

  if (clockType === 'MCX') {
    const mcxOpen = parseHHMMToMinutes(MCX_SESSION_MILESTONES.marketOpenIst);
    const entryStart = parseHHMMToMinutes(
      config?.mcxEntryStartIst ?? MCX_SESSION_MILESTONES.entryStartIst
    );
    const entryEnd = parseHHMMToMinutes(
      config?.mcxEntryEndIst ?? MCX_SESSION_MILESTONES.entryEndIst
    );
    const autoFlat = parseHHMMToMinutes(
      config?.mcxAutoFlatIst ?? MCX_SESSION_MILESTONES.autoFlatIst
    );
    const mcxClose = parseHHMMToMinutes(getMcxCloseTimeHHMM(now));

    if (!isTradingDay(now, holidays)) {
      return false;
    }
    if (entryStart > entryEnd) {
      return false;
    }
    return (
      mins >= mcxOpen &&
      mins >= entryStart &&
      mins <= entryEnd &&
      mins < autoFlat &&
      mins < mcxClose
    );
  }

  const marketOpen = parseHHMMToMinutes(NSE_SESSION_MILESTONES.marketOpenIst);
  const marketClose = parseHHMMToMinutes(NSE_SESSION_MILESTONES.marketCloseIst);
  const entryStart = parseHHMMToMinutes(
    config?.entryStartIst ?? NSE_SESSION_MILESTONES.entryStartIst
  );
  const entryEnd = parseHHMMToMinutes(config?.entryEndIst ?? NSE_SESSION_MILESTONES.entryEndIst);
  const autoFlat = parseHHMMToMinutes(config?.autoFlatIst ?? NSE_SESSION_MILESTONES.autoFlatIst);

  if (!isTradingDay(now, holidays)) {
    return false;
  }
  if (entryStart > entryEnd) {
    return false;
  }
  return (
    mins >= marketOpen &&
    mins >= entryStart &&
    mins <= entryEnd &&
    mins < autoFlat &&
    mins < marketClose
  );
}

/**
 * Safety invariant: on any trading day, stays `true` at/after the effective auto-flat time
 * (`min(configuredAutoFlat, officialMarketClose)`, including after official close, e.g.,
 * 15:30/15:32 IST on NSE or 23:30 IST in summer on MCX) so late or post-restart sweeps
 * still flatten any lingering intraday trade rather than leaving it orphaned.
 */
export function shouldAutoFlat(
  clockType: SessionClockType,
  nowOrConfig?: Date | Partial<RiskBudgetConfig>,
  configOrNow?: Partial<RiskBudgetConfig> | Date,
  holidays?: ReadonlySet<string> | Iterable<string>
): boolean {
  const now: Date =
    nowOrConfig instanceof Date
      ? nowOrConfig
      : configOrNow instanceof Date
        ? configOrNow
        : new Date();
  const config: Partial<RiskBudgetConfig> | undefined =
    nowOrConfig instanceof Date
      ? (configOrNow instanceof Date ? undefined : configOrNow)
      : nowOrConfig;
  const parts = getIstParts(now);
  const configuredAutoFlatMinutes =
    clockType === 'MCX'
      ? parseHHMMToMinutes(config?.mcxAutoFlatIst ?? MCX_SESSION_MILESTONES.autoFlatIst)
      : parseHHMMToMinutes(config?.autoFlatIst ?? NSE_SESSION_MILESTONES.autoFlatIst);
  const marketCloseMinutes =
    clockType === 'MCX'
      ? parseHHMMToMinutes(getMcxCloseTimeHHMM(now))
      : parseHHMMToMinutes(NSE_SESSION_MILESTONES.marketCloseIst);
  const effectiveAutoFlatMinutes = Math.min(configuredAutoFlatMinutes, marketCloseMinutes);

  if (!isTradingDay(now, holidays)) {
    return false;
  }
  return parts.minutesSinceMidnight >= effectiveAutoFlatMinutes;
}

export function remainingFiveMinuteBarsUntilFlat(
  clockType: SessionClockType,
  now: Date = new Date(),
  config?: Partial<RiskBudgetConfig>,
  holidays?: ReadonlySet<string> | Iterable<string>
): number {
  const parts = getIstParts(now);
  const configuredAutoFlatMinutes =
    clockType === 'MCX'
      ? parseHHMMToMinutes(config?.mcxAutoFlatIst ?? MCX_SESSION_MILESTONES.autoFlatIst)
      : parseHHMMToMinutes(config?.autoFlatIst ?? NSE_SESSION_MILESTONES.autoFlatIst);
  const marketCloseMinutes =
    clockType === 'MCX'
      ? parseHHMMToMinutes(getMcxCloseTimeHHMM(now))
      : parseHHMMToMinutes(NSE_SESSION_MILESTONES.marketCloseIst);
  const effectiveAutoFlatMinutes = Math.min(configuredAutoFlatMinutes, marketCloseMinutes);

  if (!isTradingDay(now, holidays)) {
    return 0;
  }

  const nowMs = parts.msSinceMidnight;
  const effectiveAutoFlatMs = effectiveAutoFlatMinutes * 60_000;
  if (nowMs >= effectiveAutoFlatMs) {
    return 0;
  }

  if (clockType === 'MCX') {
    const mcxOpenMs = parseHHMMToMinutes(MCX_SESSION_MILESTONES.marketOpenIst) * 60_000;
    if (nowMs < mcxOpenMs) {
      return 0;
    }
    return Math.floor((effectiveAutoFlatMs - nowMs) / FIVE_MINUTES_MS);
  }

  const preMarketStartMs = parseHHMMToMinutes(NSE_SESSION_MILESTONES.masterLoadIst) * 60_000;
  const marketOpenMs = parseHHMMToMinutes(NSE_SESSION_MILESTONES.marketOpenIst) * 60_000;
  if (nowMs < preMarketStartMs) {
    return 0;
  }
  const effectiveStartMs = Math.max(nowMs, marketOpenMs);
  if (effectiveStartMs >= effectiveAutoFlatMs) {
    return 0;
  }
  return Math.floor((effectiveAutoFlatMs - effectiveStartMs) / FIVE_MINUTES_MS);
}

/**
 * Counts Mon–Fri trading days strictly after `fromIstDate` up to and including `toExpiryIso`:
 * `(fromIstDate, toExpiryIso]`, excluding any 'YYYY-MM-DD' dates present in `holidays`.
 * Returns 0 when `toExpiryIso <= fromIstDate`.
 */
export function countTradingDaysBetween(
  fromIstDate: string,
  toExpiryIso: string,
  holidays?: ReadonlySet<string> | Iterable<string>
): number {
  const from = parseIsoDateStrict(fromIstDate);
  const to = parseIsoDateStrict(toExpiryIso);

  if (to.utcMidnightMs <= from.utcMidnightMs) {
    return 0;
  }

  const holidaySet = toHolidaySet(holidays);
  let count = 0;
  for (let cursorMs = from.utcMidnightMs + MS_PER_DAY; cursorMs <= to.utcMidnightMs; cursorMs += MS_PER_DAY) {
    const dayOfWeek = new Date(cursorMs).getUTCDay();
    if (dayOfWeek === 0 || dayOfWeek === 6) {
      continue;
    }
    if (holidaySet && holidaySet.size > 0 && holidaySet.has(formatUtcDateIso(cursorMs))) {
      continue;
    }
    count += 1;
  }
  return count;
}

export function getActiveNseMilestone(
  now: Date = new Date(),
  config?: Partial<RiskBudgetConfig>,
  holidays?: ReadonlySet<string>
): NseSessionMilestone | null {
  const parts = getIstParts(now);
  const entryStartMin = parseHHMMToMinutes(
    config?.entryStartIst ?? NSE_SESSION_MILESTONES.entryStartIst
  );
  const entryEndMin = parseHHMMToMinutes(config?.entryEndIst ?? NSE_SESSION_MILESTONES.entryEndIst);
  const autoFlatMin = parseHHMMToMinutes(config?.autoFlatIst ?? NSE_SESSION_MILESTONES.autoFlatIst);

  if (!isTradingDay(now, holidays)) {
    return null;
  }

  const mins = parts.minutesSinceMidnight;
  const masterLoadMin = parseHHMMToMinutes(NSE_SESSION_MILESTONES.masterLoadIst);
  const expiryPinMin = parseHHMMToMinutes(NSE_SESSION_MILESTONES.expiryPinIst);
  const preMarketSummaryMin = parseHHMMToMinutes(NSE_SESSION_MILESTONES.preMarketSummaryIst);
  const marketOpenMin = parseHHMMToMinutes(NSE_SESSION_MILESTONES.marketOpenIst);
  const autoFlatWarningMin = parseHHMMToMinutes(NSE_SESSION_MILESTONES.autoFlatWarningIst);
  const marketCloseMin = parseHHMMToMinutes(NSE_SESSION_MILESTONES.marketCloseIst);
  const eodTrainingMin = parseHHMMToMinutes(NSE_SESSION_MILESTONES.eodTrainingIst);

  // Fixed exchange lifecycle milestones always take precedence and can never be shadowed
  if (mins === masterLoadMin) return 'MASTER_LOAD_0845';
  if (mins === expiryPinMin) return 'EXPIRY_PIN_0900';
  if (mins === preMarketSummaryMin) return 'PRE_MARKET_0908';
  if (mins === marketOpenMin) return 'MARKET_OPEN_0915';
  if (mins === marketCloseMin) return 'MARKET_CLOSE_1530';
  if (mins === eodTrainingMin) return 'EOD_SELF_TRAIN_1531';

  // Intraday configurable milestones (strictly inside open trading hours 09:15..15:30)
  const effectiveAutoFlatMin = Math.min(autoFlatMin, marketCloseMin);
  if (autoFlatMin > marketOpenMin && autoFlatMin < marketCloseMin && mins === autoFlatMin) {
    return 'AUTO_FLAT_1518';
  }

  const hasValidEntryWindow =
    entryStartMin <= entryEndMin &&
    entryEndMin >= marketOpenMin &&
    entryStartMin < effectiveAutoFlatMin;
  if (hasValidEntryWindow) {
    if (
      mins === entryStartMin &&
      entryStartMin > marketOpenMin &&
      entryStartMin < effectiveAutoFlatMin
    ) {
      return 'ORB_ENTRY_OPEN_0930';
    }
    if (
      mins === entryEndMin &&
      entryEndMin > marketOpenMin &&
      entryEndMin < effectiveAutoFlatMin
    ) {
      return 'ENTRY_CLOSE_1445';
    }
  }

  if (mins === autoFlatWarningMin && mins < effectiveAutoFlatMin) {
    return 'AUTO_FLAT_WARNING_1510';
  }

  return null;
}

export interface UpstoxFeedPauseState {
  readonly open: boolean;
  readonly isWeekend: boolean;
  readonly isHoliday: boolean;
  readonly currentDateIst: string;
  readonly currentTimeIst: string;
  readonly pauseWindowLabel: string;
  readonly nextResumeIstLabel: string;
  readonly reason: string;
}

export function isNseHoliday(
  now: Date = new Date(),
  holidays: ReadonlySet<string> = NSE_HOLIDAYS_IST
): boolean {
  const parts = getIstParts(now);
  return holidays.has(parts.dateString);
}

/**
 * Returns true ONLY during active Upstox stream hours:
 * Monday–Friday (excluding NSE holidays), 08:30 IST (inclusive) to 15:50 IST (exclusive).
 * Strictly false from 15:50 IST through 08:30 IST next trading day, weekends, and NSE holidays.
 */
export function isUpstoxFeedWindowOpen(
  now: Date = new Date(),
  holidays: ReadonlySet<string> = NSE_HOLIDAYS_IST
): boolean {
  if (!isTradingDay(now, holidays)) {
    return false;
  }
  const mins = getIstParts(now).minutesSinceMidnight;
  const resumeMin = parseHHMMToMinutes(UPSTOX_FEED_WINDOW_IST.resumeStartIst); // 08:30 = 510
  const pauseMin = parseHHMMToMinutes(UPSTOX_FEED_WINDOW_IST.pauseStartIst); // 15:50 = 950
  return mins >= resumeMin && mins < pauseMin;
}

export function getNextUpstoxResumeLabelIst(
  now: Date = new Date(),
  holidays: ReadonlySet<string> = NSE_HOLIDAYS_IST
): string {
  const parts = getIstParts(now);
  const resumeMin = parseHHMMToMinutes(UPSTOX_FEED_WINDOW_IST.resumeStartIst);
  if (isTradingDay(now, holidays) && parts.minutesSinceMidnight < resumeMin) {
    return `Today ${parts.dateString} 08:30 IST`;
  }
  const baseUtc = parseIsoDateStrict(parts.dateString).utcMidnightMs;
  for (let offset = 1; offset <= 10; offset += 1) {
    const candidateIso = formatUtcDateIso(baseUtc + offset * MS_PER_DAY);
    const candidateDate = istToUtcDate(candidateIso, '08:30');
    if (isTradingDay(candidateDate, holidays)) {
      return `${candidateIso} 08:30 IST`;
    }
  }
  return 'Next NSE Trading Day 08:30 IST';
}

export function getUpstoxFeedPauseState(
  now: Date = new Date(),
  holidays: ReadonlySet<string> = NSE_HOLIDAYS_IST
): UpstoxFeedPauseState {
  const parts = getIstParts(now);
  const isWeekend = parts.dayOfWeek === 0 || parts.dayOfWeek === 6;
  const isHoliday = !isWeekend && holidays.has(parts.dateString);
  const open = isUpstoxFeedWindowOpen(now, holidays);
  const nextResumeIstLabel = getNextUpstoxResumeLabelIst(now, holidays);
  const pauseWindowLabel = '15:50–08:30 IST · Weekends & NSE Holidays';

  let reason = 'Active NSE stream window (08:30–15:50 IST)';
  if (isWeekend) {
    reason = `Weekend — Upstox WebSocket & REST paused until ${nextResumeIstLabel}`;
  } else if (isHoliday) {
    reason = `NSE Trading Holiday (${parts.dateString}) — Upstox paused until ${nextResumeIstLabel}`;
  } else if (!open) {
    reason = `After-hours pause (15:50–08:30 IST) — Upstox paused until ${nextResumeIstLabel}`;
  }

  return {
    open,
    isWeekend,
    isHoliday,
    currentDateIst: parts.dateString,
    currentTimeIst: getIstTimeHHMMSS(now),
    pauseWindowLabel,
    nextResumeIstLabel,
    reason,
  };
}

