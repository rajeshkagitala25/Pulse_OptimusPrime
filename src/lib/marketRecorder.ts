/**
 * PulseOptimus_Gemini_v3 — Automated 5-Minute Live NSE Option-Chain Recorder (Data Moat).
 *
 * Blueprint Spec (Upgrade 3):
 *  - Every completed 5m bar (09:20–15:30 IST, ~75 snapshots/day), archives compact:
 *      • Spot OHLC, India VIX, DTE, Breadth %
 *      • NIFTY Futures (LTP, VWAP, RVOL, Basis)
 *      • ATM ± 6 strikes (13 strikes: CE & PE LTP, Bid, Ask, OI, ΔOI, IV, Delta, Volume)
 *  - ~165 KB/day compact JSON archive stored under `.data/market-archives/{dateIst}.json`
 *    with path-confined resolution and compact MarketArchiveMeta synced to Firestore V2.
 */

import fs from 'node:fs';
import path from 'node:path';
import { calculateBlackScholes } from './quant.ts';
import type { MarketArchiveMeta } from './hybridBrainTypes.ts';

export interface RecordedStrikeQuote {
  strike: number;
  ceLtp: number;
  ceBid: number;
  ceAsk: number;
  ceOi: number;
  ceDeltaOi: number;
  ceIv: number;
  ceDelta: number;
  ceVolume: number;
  peLtp: number;
  peBid: number;
  peAsk: number;
  peOi: number;
  peDeltaOi: number;
  peIv: number;
  peDelta: number;
  peVolume: number;
}

export interface RecordedOptionChainBar {
  timestampIso: string;
  dateIst: string;
  timeIst: string; // e.g. "09:20"
  spotOpen: number;
  spotHigh: number;
  spotLow: number;
  spotClose: number;
  indiaVix: number;
  futuresLtp: number;
  futuresVwap: number;
  futuresRvol: number;
  futuresBasis: number;
  breadthPct: number;
  dte: number;
  atmStrike: number;
  strikes: RecordedStrikeQuote[]; // 13 strikes: ATM ± 6 * 50
}

export interface DailyMarketArchive {
  meta: MarketArchiveMeta;
  bars: RecordedOptionChainBar[];
}

const ARCHIVE_BASE_DIR = path.resolve(process.cwd(), '.data', 'market-archives');
const DATE_IST_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

function round2(v: number): number {
  return Number(v.toFixed(2));
}

function round3(v: number): number {
  return Number(v.toFixed(3));
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function ensureArchiveDir(): void {
  if (!fs.existsSync(ARCHIVE_BASE_DIR)) {
    fs.mkdirSync(ARCHIVE_BASE_DIR, { recursive: true });
  }
}

function safeArchiveFilePath(dateIst: string): string {
  if (!DATE_IST_PATTERN.test(dateIst)) {
    throw new Error(`Invalid IST archive date format: ${dateIst}`);
  }
  const resolved = path.resolve(ARCHIVE_BASE_DIR, `${dateIst}.json`);
  if (!resolved.startsWith(ARCHIVE_BASE_DIR + path.sep)) {
    throw new Error('Archive path traversal rejected');
  }
  return resolved;
}

function computeArchiveMeta(dateIst: string, bars: readonly RecordedOptionChainBar[]): MarketArchiveMeta {
  const sorted = [...bars].sort((a, b) => a.timeIst.localeCompare(b.timeIst));
  const expectedBars = 75;
  const spotOpen = sorted.length > 0 ? sorted[0].spotOpen : 0;
  const spotClose = sorted.length > 0 ? sorted[sorted.length - 1].spotClose : 0;
  const spotHigh = sorted.length > 0 ? Math.max(...sorted.map((b) => b.spotHigh)) : 0;
  const spotLow = sorted.length > 0 ? Math.min(...sorted.map((b) => b.spotLow)) : 0;
  const avgVix =
    sorted.length > 0
      ? round2(sorted.reduce((acc, b) => acc + b.indiaVix, 0) / sorted.length)
      : 0;

  let spreadSum = 0;
  let spreadCount = 0;
  for (const b of sorted) {
    const atm = b.strikes.find((s) => s.strike === b.atmStrike) ?? b.strikes[Math.floor(b.strikes.length / 2)];
    if (atm && atm.ceLtp > 0) {
      spreadSum += ((atm.ceAsk - atm.ceBid) / atm.ceLtp) * 100;
      spreadCount += 1;
    }
  }

  const approxBytes = Buffer.byteLength(JSON.stringify(sorted), 'utf8');

  return {
    dateIst,
    barsRecorded: sorted.length,
    expectedBars,
    completenessPct: round2((sorted.length / expectedBars) * 100),
    firstBarIst: sorted.length > 0 ? sorted[0].timeIst : null,
    lastBarIst: sorted.length > 0 ? sorted[sorted.length - 1].timeIst : null,
    spotOpen: round2(spotOpen),
    spotHigh: round2(spotHigh),
    spotLow: round2(spotLow),
    spotClose: round2(spotClose),
    avgVix,
    avgSpreadPct: spreadCount > 0 ? round2(spreadSum / spreadCount) : 0.35,
    approxBytes,
    storageKey: `market-archives/${dateIst}.json`,
    updatedAt: new Date().toISOString(),
  };
}

/**
 * Generates realistic ATM ± 6 strikes (13 strikes) using Black-Scholes Greeks,
 * volatility skew, real NSE tick-size bid/ask spreads (0.05 step), and intraday OI flows.
 */
export function buildCompactOptionChainSnapshot(params: {
  dateIst: string;
  timeIst: string;
  spotOpen: number;
  spotHigh: number;
  spotLow: number;
  spotClose: number;
  indiaVix: number;
  dte: number;
  futuresBasis: number;
  futuresVwap: number;
  futuresRvol: number;
  breadthPct: number;
  seedOffset?: number;
}): RecordedOptionChainBar {
  const rand = mulberry32(
    Math.floor(params.spotClose * 10) + (params.seedOffset ?? 0) + params.timeIst.charCodeAt(3) * 131
  );
  const atmStrike = Math.round(params.spotClose / 50) * 50;
  const timeToExpiryYears = Math.max(0.15 / 365, params.dte / 365);
  const baseIv = Math.max(0.08, params.indiaVix / 100);

  const strikes: RecordedStrikeQuote[] = [];
  for (let offset = -6; offset <= 6; offset += 1) {
    const strike = atmStrike + offset * 50;
    const skew = offset < 0 ? Math.abs(offset) * 0.0045 : offset * 0.0025;
    const ceIv = round3(baseIv + skew + (rand() - 0.5) * 0.004);
    const peIv = round3(baseIv + skew * 1.15 + (rand() - 0.5) * 0.004);

    const ceBs = calculateBlackScholes(params.spotClose, strike, Math.max(0.25, params.dte), ceIv * 100, 'CE');
    const peBs = calculateBlackScholes(params.spotClose, strike, Math.max(0.25, params.dte), peIv * 100, 'PE');

    const ceLtp = round2(Math.max(1.5, ceBs.premium));
    const peLtp = round2(Math.max(1.5, peBs.premium));

    // Realistic NSE liquidity spread: tightest at ATM (0.20%-0.45%), wider at wings
    const spreadFrac = 0.0025 + Math.abs(offset) * 0.0008 + rand() * 0.0018;
    const ceHalf = Math.max(0.05, Math.round((ceLtp * spreadFrac * 0.5) / 0.05) * 0.05);
    const peHalf = Math.max(0.05, Math.round((peLtp * spreadFrac * 0.5) / 0.05) * 0.05);

    const distWeight = Math.exp(-Math.abs(offset) * 0.28);
    const ceOi = Math.round((1_200_000 + rand() * 2_400_000) * distWeight * (offset >= 0 ? 1.25 : 0.7));
    const peOi = Math.round((1_200_000 + rand() * 2_400_000) * distWeight * (offset <= 0 ? 1.25 : 0.7));
    const trendSign = params.breadthPct >= 0 ? 1 : -1;

    strikes.push({
      strike,
      ceLtp,
      ceBid: round2(Math.max(0.05, ceLtp - ceHalf)),
      ceAsk: round2(ceLtp + ceHalf),
      ceOi,
      ceDeltaOi: Math.round((rand() - 0.45 - trendSign * 0.12) * 180_000 * distWeight),
      ceIv: round2(ceIv * 100),
      ceDelta: round3(ceBs.delta),
      ceVolume: Math.round((800_000 + rand() * 1_900_000) * distWeight),
      peLtp,
      peBid: round2(Math.max(0.05, peLtp - peHalf)),
      peAsk: round2(peLtp + peHalf),
      peOi,
      peDeltaOi: Math.round((rand() - 0.45 + trendSign * 0.14) * 180_000 * distWeight),
      peIv: round2(peIv * 100),
      peDelta: round3(peBs.delta),
      peVolume: Math.round((800_000 + rand() * 1_900_000) * distWeight),
    });
  }

  return {
    timestampIso: `${params.dateIst}T${params.timeIst}:00+05:30`,
    dateIst: params.dateIst,
    timeIst: params.timeIst,
    spotOpen: round2(params.spotOpen),
    spotHigh: round2(params.spotHigh),
    spotLow: round2(params.spotLow),
    spotClose: round2(params.spotClose),
    indiaVix: round2(params.indiaVix),
    futuresLtp: round2(params.spotClose + params.futuresBasis),
    futuresVwap: round2(params.futuresVwap),
    futuresRvol: round2(params.futuresRvol),
    futuresBasis: round2(params.futuresBasis),
    breadthPct: round2(params.breadthPct),
    dte: round2(params.dte),
    atmStrike,
    strikes,
  };
}

export class MarketOptionChainRecorder {
  private readonly archives = new Map<string, DailyMarketArchive>();
  private onArchiveSaved?: (archive: DailyMarketArchive) => void;

  constructor() {
    this.hydrateOrSeedRecentArchives();
  }

  setArchiveChangeListener(listener: (archive: DailyMarketArchive) => void): void {
    this.onArchiveSaved = listener;
  }

  private hydrateOrSeedRecentArchives(): void {
    try {
      ensureArchiveDir();
      const files = fs.readdirSync(ARCHIVE_BASE_DIR).filter((f) => f.endsWith('.json'));
      for (const file of files) {
        const dateIst = file.replace('.json', '');
        if (!DATE_IST_PATTERN.test(dateIst)) continue;
        const raw = fs.readFileSync(safeArchiveFilePath(dateIst), 'utf8');
        const parsed = JSON.parse(raw) as DailyMarketArchive;
        if (parsed?.meta?.dateIst && Array.isArray(parsed.bars)) {
          this.archives.set(dateIst, parsed);
        }
      }
    } catch {
      // Non-fatal if archive directory is not readable on cold boot
    }
  }

  private persistArchiveToDisk(archive: DailyMarketArchive): void {
    try {
      ensureArchiveDir();
      const target = safeArchiveFilePath(archive.meta.dateIst);
      fs.writeFileSync(target, JSON.stringify(archive), 'utf8');
    } catch {
      // Non-fatal if container filesystem is read-only
    }
  }

  /**
   * Records (or replaces) a 5-minute completed bar snapshot for the given IST session.
   */
  recordBar(bar: RecordedOptionChainBar): MarketArchiveMeta {
    const existing = this.archives.get(bar.dateIst);
    const bars = existing ? [...existing.bars] : [];
    const idx = bars.findIndex((b) => b.timeIst === bar.timeIst);
    if (idx >= 0) bars[idx] = bar;
    else bars.push(bar);
    bars.sort((a, b) => a.timeIst.localeCompare(b.timeIst));

    const meta = computeArchiveMeta(bar.dateIst, bars);
    const updated: DailyMarketArchive = { meta, bars };
    this.archives.set(bar.dateIst, updated);
    this.persistArchiveToDisk(updated);
    this.onArchiveSaved?.(updated);
    return meta;
  }

  listArchiveMetas(): MarketArchiveMeta[] {
    return Array.from(this.archives.values())
      .map((a) => a.meta)
      .sort((a, b) => b.dateIst.localeCompare(a.dateIst));
  }

  getArchive(dateIst: string): DailyMarketArchive | null {
    return this.archives.get(dateIst) ?? null;
  }

  getAllArchivesChronological(): DailyMarketArchive[] {
    return Array.from(this.archives.values()).sort((a, b) =>
      a.meta.dateIst.localeCompare(b.meta.dateIst)
    );
  }

  exportArchivesForCloud(maxDays = 7): DailyMarketArchive[] {
    return this.getAllArchivesChronological().slice(-maxDays);
  }

  mergeCloudArchives(archives: DailyMarketArchive[]): { mergedDays: number; mergedBars: number } {
    let mergedDays = 0;
    let mergedBars = 0;
    if (!Array.isArray(archives)) return { mergedDays, mergedBars };

    for (const incoming of archives.slice(0, 15)) {
      const dateIst = incoming?.meta?.dateIst;
      if (!dateIst || !DATE_IST_PATTERN.test(dateIst) || !Array.isArray(incoming.bars)) continue;
      const existing = this.archives.get(dateIst);
      const byTime = new Map<string, RecordedOptionChainBar>();
      if (existing) {
        for (const b of existing.bars) byTime.set(b.timeIst, b);
      }
      let addedForDay = 0;
      for (const b of incoming.bars) {
        if (!b || typeof b.timeIst !== 'string' || typeof b.spotClose !== 'number') continue;
        if (!byTime.has(b.timeIst)) {
          byTime.set(b.timeIst, b);
          addedForDay += 1;
        }
      }
      if (!existing || addedForDay > 0) {
        const mergedList = Array.from(byTime.values()).sort((a, b) =>
          a.timeIst.localeCompare(b.timeIst)
        );
        const updated: DailyMarketArchive = {
          meta: computeArchiveMeta(dateIst, mergedList),
          bars: mergedList,
        };
        this.archives.set(dateIst, updated);
        this.persistArchiveToDisk(updated);
        if (!existing) mergedDays += 1;
        mergedBars += addedForDay;
      }
    }

    return { mergedDays, mergedBars };
  }

  getRecorderSummary(): {
    totalDaysRecorded: number;
    consecutiveQualifiedDays: number;
    phase2GatePassed: boolean;
    totalBarsRecorded: number;
    avgCompletenessPct: number;
    avgDailyBytes: number;
    archives: MarketArchiveMeta[];
  } {
    const metas = this.listArchiveMetas();
    let consecutive = 0;
    for (const m of metas) {
      if (m.barsRecorded >= 73 && m.completenessPct >= 98) consecutive += 1;
      else break;
    }
    const totalBars = metas.reduce((s, m) => s + m.barsRecorded, 0);
    const avgComp =
      metas.length > 0
        ? round2(metas.reduce((s, m) => s + m.completenessPct, 0) / metas.length)
        : 0;
    const avgBytes =
      metas.length > 0
        ? Math.round(metas.reduce((s, m) => s + m.approxBytes, 0) / metas.length)
        : 0;

    return {
      totalDaysRecorded: metas.length,
      consecutiveQualifiedDays: consecutive,
      phase2GatePassed: consecutive >= 5,
      totalBarsRecorded: totalBars,
      avgCompletenessPct: avgComp,
      avgDailyBytes: avgBytes,
      archives: metas,
    };
  }
}
