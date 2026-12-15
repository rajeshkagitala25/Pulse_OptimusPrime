import type { OptionChainStrikeLive } from './optionBuyingAgent.ts';

export type IntradayOiVelocitySignal =
  | 'SHORT_COVERING_SQUEEZE'
  | 'LONG_UNWINDING_FLUSH'
  | 'BULL_WRITER_TRAP'
  | 'BEAR_WRITER_TRAP'
  | 'NEUTRAL';

export type StraddleVwapRegime = 'GAMMA_EXPANSION' | 'THETA_COMPRESSION' | 'NEUTRAL';

export interface IntradayOiVelocitySnapshot {
  available: boolean;
  windowMinutes: number;
  spotDeltaPts: number;
  atmStrike: number;
  atmCeDeltaOi: number;
  atmPeDeltaOi: number;
  netPutMinusCallFlow: number;
  atmIvDeltaPct: number;
  ceVolumeDelta: number;
  peVolumeDelta: number;
  atmStraddlePrice: number;
  straddleVwap: number;
  straddleVsVwapPct: number;
  straddleDelta15mPct: number;
  straddleRegime: StraddleVwapRegime;
  signal: IntradayOiVelocitySignal;
  summary: string;
}

interface StoredChainFrame {
  ts: number;
  dateIst: string;
  expiryLabel: string;
  spotPrice: number;
  atmIv: number;
  atmStraddlePrice: number;
  atmTotalVolume: number;
  strikesByPrice: Map<
    number,
    { ceOi: number; peOi: number; ceVolume: number; peVolume: number }
  >;
}

const MAX_FRAMES = 60; // ~25-30 minutes at fast 10-30s cadence
const MIN_WINDOW_MS = 2 * 60 * 1000; // Fast 2-min warm-up for real-time responsiveness
const TARGET_WINDOW_MS = 12 * 60 * 1000; // Ideal 10–15 min rolling institutional flow window
const MAX_WINDOW_MS = 22 * 60 * 1000;

let frames: StoredChainFrame[] = [];
let straddleVwapState: {
  dateIst: string;
  expiryLabel: string;
  pvSum: number;
  volSum: number;
  lastAtmVolume: number;
  sampleCount: number;
  simpleSum: number;
} | null = null;
let latestVelocitySnapshot: IntradayOiVelocitySnapshot | null = null;

function getIstDateKey(ts: number): string {
  return new Date(ts).toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
}

function round2(n: number): number {
  return Number(n.toFixed(2));
}

function formatLakhs(v: number): string {
  const abs = Math.abs(v);
  const sign = v >= 0 ? '+' : '-';
  if (abs >= 100000) return `${sign}${(abs / 100000).toFixed(2)}L`;
  if (abs >= 1000) return `${sign}${(abs / 1000).toFixed(0)}k`;
  return `${sign}${Math.round(abs)}`;
}

/**
 * Records a live option chain snapshot and computes:
 *  1) Real-time rolling 2m–15m intraday OI velocity (Short-Covering Squeeze / Long-Unwinding / Writer Traps)
 *  2) Live ATM IV Velocity (intraday IV expansion vs. IV crush)
 *  3) ATM Straddle Intraday VWAP & Gamma Expansion vs. Theta Compression regime
 */
export function recordAndComputeIntradayOiVelocity(args: {
  spotPrice: number;
  expiryLabel: string;
  strikes: OptionChainStrikeLive[];
  nowMs?: number;
}): IntradayOiVelocitySnapshot {
  const { spotPrice, expiryLabel, strikes } = args;
  const nowMs = args.nowMs ?? Date.now();
  const atmStrike = Math.round(spotPrice / 50) * 50;

  const empty: IntradayOiVelocitySnapshot = {
    available: false,
    windowMinutes: 0,
    spotDeltaPts: 0,
    atmStrike,
    atmCeDeltaOi: 0,
    atmPeDeltaOi: 0,
    netPutMinusCallFlow: 0,
    atmIvDeltaPct: 0,
    ceVolumeDelta: 0,
    peVolumeDelta: 0,
    atmStraddlePrice: 0,
    straddleVwap: 0,
    straddleVsVwapPct: 0,
    straddleDelta15mPct: 0,
    straddleRegime: 'NEUTRAL',
    signal: 'NEUTRAL',
    summary: 'Warming up live intraday OI & Straddle VWAP buffer',
  };

  if (!Array.isArray(strikes) || strikes.length < 5 || spotPrice <= 0) {
    return empty;
  }

  const dateIst = getIstDateKey(nowMs);
  // Reset buffers cleanly on a new IST session or expiry switch
  if (
    frames.length > 0 &&
    (frames[frames.length - 1].dateIst !== dateIst ||
      frames[frames.length - 1].expiryLabel !== expiryLabel)
  ) {
    frames = [];
    straddleVwapState = null;
  }

  const strikesByPrice = new Map<
    number,
    { ceOi: number; peOi: number; ceVolume: number; peVolume: number }
  >();
  let atmIv = 0;
  let atmStraddlePrice = 0;
  let atmTotalVolume = 0;
  let bestAtmDist = Infinity;

  for (const s of strikes) {
    const ceVol = Math.max(0, s.ceVolume || 0);
    const peVol = Math.max(0, s.peVolume || 0);
    strikesByPrice.set(s.strike, {
      ceOi: Math.max(0, s.ceOi || 0),
      peOi: Math.max(0, s.peOi || 0),
      ceVolume: ceVol,
      peVolume: peVol,
    });
    const dist = Math.abs(s.strike - spotPrice);
    if (dist < bestAtmDist) {
      bestAtmDist = dist;
      const ivs = [s.ceIv, s.peIv].filter((v) => typeof v === 'number' && v > 0);
      atmIv = ivs.length ? ivs.reduce((a, b) => a + b, 0) / ivs.length : 0;
      atmStraddlePrice = round2(Math.max(0, s.ceLtp || 0) + Math.max(0, s.peLtp || 0));
      atmTotalVolume = ceVol + peVol;
    }
  }

  // Update running session ATM Straddle VWAP
  if (
    !straddleVwapState ||
    straddleVwapState.dateIst !== dateIst ||
    straddleVwapState.expiryLabel !== expiryLabel
  ) {
    straddleVwapState = {
      dateIst,
      expiryLabel,
      pvSum: 0,
      volSum: 0,
      lastAtmVolume: atmTotalVolume,
      sampleCount: 0,
      simpleSum: 0,
    };
  }

  const lastFrame = frames[frames.length - 1];
  const shouldRecordFrame = !lastFrame || nowMs - lastFrame.ts >= 15_000;
  if (shouldRecordFrame && atmStraddlePrice > 0) {
    const volDelta = Math.max(0, atmTotalVolume - straddleVwapState.lastAtmVolume);
    const weight = volDelta > 0 ? volDelta : 1;
    straddleVwapState.pvSum += atmStraddlePrice * weight;
    straddleVwapState.volSum += weight;
    straddleVwapState.lastAtmVolume = Math.max(straddleVwapState.lastAtmVolume, atmTotalVolume);
    straddleVwapState.sampleCount += 1;
    straddleVwapState.simpleSum += atmStraddlePrice;

    frames.push({
      ts: nowMs,
      dateIst,
      expiryLabel,
      spotPrice,
      atmIv,
      atmStraddlePrice,
      atmTotalVolume,
      strikesByPrice,
    });
    if (frames.length > MAX_FRAMES) {
      frames = frames.slice(frames.length - MAX_FRAMES);
    }
  }

  const straddleVwap =
    straddleVwapState && straddleVwapState.volSum > 0
      ? round2(straddleVwapState.pvSum / straddleVwapState.volSum)
      : atmStraddlePrice;
  const straddleVsVwapPct =
    straddleVwap > 0 ? round2(((atmStraddlePrice - straddleVwap) / straddleVwap) * 100) : 0;

  // Pick reference frame closest to TARGET_WINDOW_MS (12 min) within [2m..22m]
  const eligible = frames.filter(
    (f) => nowMs - f.ts >= MIN_WINDOW_MS && nowMs - f.ts <= MAX_WINDOW_MS
  );
  if (eligible.length === 0) {
    const warmupSnapshot: IntradayOiVelocitySnapshot = {
      ...empty,
      atmStraddlePrice,
      straddleVwap,
      straddleVsVwapPct,
      summary: `Straddle ₹${atmStraddlePrice.toFixed(1)} (VWAP ₹${straddleVwap.toFixed(1)}) · warming 2m ΔOI buffer`,
    };
    latestVelocitySnapshot = warmupSnapshot;
    return warmupSnapshot;
  }

  const ref = eligible.reduce((best, cur) =>
    Math.abs(nowMs - cur.ts - TARGET_WINDOW_MS) < Math.abs(nowMs - best.ts - TARGET_WINDOW_MS)
      ? cur
      : best
  );

  const windowMinutes = Math.max(1, Math.round((nowMs - ref.ts) / 60_000));
  const spotDeltaPts = round2(spotPrice - ref.spotPrice);
  const atmIvDeltaPct =
    atmIv > 0 && ref.atmIv > 0 ? round2(atmIv - ref.atmIv) : 0;
  const straddleDelta15mPct =
    ref.atmStraddlePrice > 0 && atmStraddlePrice > 0
      ? round2(((atmStraddlePrice - ref.atmStraddlePrice) / ref.atmStraddlePrice) * 100)
      : 0;

  const straddleRegime: StraddleVwapRegime =
    straddleVsVwapPct >= 1.2 || straddleDelta15mPct >= 2.5
      ? 'GAMMA_EXPANSION'
      : straddleVsVwapPct <= -1.5 && straddleDelta15mPct <= -1.2
        ? 'THETA_COMPRESSION'
        : 'NEUTRAL';

  let atmCeDeltaOi = 0;
  let atmPeDeltaOi = 0;
  let ceVolumeDelta = 0;
  let peVolumeDelta = 0;

  for (const [strike, curRow] of strikesByPrice.entries()) {
    if (Math.abs(strike - atmStrike) > 150) continue;
    const prevRow = ref.strikesByPrice.get(strike);
    if (!prevRow) continue;
    atmCeDeltaOi += curRow.ceOi - prevRow.ceOi;
    atmPeDeltaOi += curRow.peOi - prevRow.peOi;
    ceVolumeDelta += Math.max(0, curRow.ceVolume - prevRow.ceVolume);
    peVolumeDelta += Math.max(0, curRow.peVolume - prevRow.peVolume);
  }

  const netPutMinusCallFlow = atmPeDeltaOi - atmCeDeltaOi;

  let signal: IntradayOiVelocitySignal = 'NEUTRAL';
  if (spotDeltaPts >= 12 && atmCeDeltaOi <= -40_000 && atmPeDeltaOi >= 30_000) {
    signal = 'SHORT_COVERING_SQUEEZE';
  } else if (spotDeltaPts >= 14 && netPutMinusCallFlow >= 150_000 && atmCeDeltaOi <= 25_000) {
    signal = 'SHORT_COVERING_SQUEEZE';
  } else if (spotDeltaPts <= -12 && atmPeDeltaOi <= -40_000 && atmCeDeltaOi >= 30_000) {
    signal = 'LONG_UNWINDING_FLUSH';
  } else if (spotDeltaPts <= -14 && netPutMinusCallFlow <= -150_000 && atmPeDeltaOi <= 25_000) {
    signal = 'LONG_UNWINDING_FLUSH';
  } else if (spotDeltaPts >= 12 && atmCeDeltaOi >= 120_000 && atmCeDeltaOi > Math.max(0, atmPeDeltaOi) * 1.55) {
    signal = 'BULL_WRITER_TRAP';
  } else if (spotDeltaPts <= -12 && atmPeDeltaOi >= 120_000 && atmPeDeltaOi > Math.max(0, atmCeDeltaOi) * 1.55) {
    signal = 'BEAR_WRITER_TRAP';
  }

  const signalLabel =
    signal === 'SHORT_COVERING_SQUEEZE'
      ? 'Live Call Short-Covering Squeeze'
      : signal === 'LONG_UNWINDING_FLUSH'
        ? 'Live Put Unwinding Flush'
        : signal === 'BULL_WRITER_TRAP'
          ? 'Call Writers Selling Into Rally (Trap Risk)'
          : signal === 'BEAR_WRITER_TRAP'
            ? 'Put Writers Absorbing Dip (Trap Risk)'
            : 'Balanced Intraday OI Flow';

  const straddleNote =
    straddleRegime === 'GAMMA_EXPANSION'
      ? `Straddle ₹${atmStraddlePrice.toFixed(0)} > VWAP (${straddleVsVwapPct >= 0 ? '+' : ''}${straddleVsVwapPct}% Gamma Expansion)`
      : straddleRegime === 'THETA_COMPRESSION'
        ? `Straddle ₹${atmStraddlePrice.toFixed(0)} < VWAP (${straddleVsVwapPct}% Theta Compression)`
        : `Straddle ₹${atmStraddlePrice.toFixed(0)} vs VWAP ₹${straddleVwap.toFixed(0)}`;

  const summary = `${signalLabel} (${windowMinutes}m ΔOI: CE ${formatLakhs(atmCeDeltaOi)}, PE ${formatLakhs(atmPeDeltaOi)}, Spot ${spotDeltaPts >= 0 ? '+' : ''}${spotDeltaPts}pt${atmIvDeltaPct !== 0 ? `, IV ${atmIvDeltaPct >= 0 ? '+' : ''}${atmIvDeltaPct}%` : ''}) · ${straddleNote}`;

  const result: IntradayOiVelocitySnapshot = {
    available: true,
    windowMinutes,
    spotDeltaPts,
    atmStrike,
    atmCeDeltaOi,
    atmPeDeltaOi,
    netPutMinusCallFlow,
    atmIvDeltaPct,
    ceVolumeDelta,
    peVolumeDelta,
    atmStraddlePrice,
    straddleVwap,
    straddleVsVwapPct,
    straddleDelta15mPct,
    straddleRegime,
    signal,
    summary,
  };
  latestVelocitySnapshot = result;
  return result;
}

export function getLatestIntradayOiVelocity(): IntradayOiVelocitySnapshot | null {
  return latestVelocitySnapshot;
}
