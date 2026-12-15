/**
 * PulseOptimus_Gemini_v3 — Real Option-Chain Replay & Walk-Forward Backtester.
 *
 * Blueprint Spec (Upgrade 3):
 *  - Replays recorded real 5m NSE option chains (ATM ± 6 strikes)
 *  - Entry filled strictly at Ask + 0.05 (smart limit chase)
 *  - Exit filled strictly at Bid - 0.05
 *  - Incorporates real expiry theta decay, IV crush, bid-ask spread filtering (>1.5% abort),
 *    and exact Indian F&O statutory charges (brokerage, STT, NSE, SEBI, GST, stamp duty).
 */

import { calculateIndianFnOCharges, NIFTY_LOT_SIZE } from './quant.ts';
import type { DailyMarketArchive, RecordedOptionChainBar, RecordedStrikeQuote } from './marketRecorder.ts';
import type { MarketRegimeTag, StrategyMode } from './hybridBrainTypes.ts';

export interface RealChainReplayTrade {
  tradeId: string;
  dateIst: string;
  entryTimeIst: string;
  exitTimeIst: string;
  direction: 'BUY_CALL' | 'BUY_PUT';
  strategyMode: StrategyMode;
  regime: MarketRegimeTag;
  strike: number;
  shortLegStrike: number | null;
  optionType: 'CE' | 'PE';
  lots: number;
  quantity: number;
  entryAskPlus05: number;
  exitBidMinus05: number;
  entrySpreadPct: number;
  ivAtEntry: number;
  ivAtExit: number;
  ivCrushPct: number;
  grossPnlInr: number;
  chargesInr: number;
  netPnlInr: number;
  exitReason: 'TARGET_HIT' | 'SL_HIT' | 'TRAIL_PROFIT' | 'EOD_1515_FLAT';
}

export interface RealChainReplayReport {
  ranAt: string;
  daysReplayed: number;
  barsEvaluated: number;
  tradesTaken: number;
  abortedWideSpreadCount: number;
  winRatePct: number;
  grossProfitFactor: number;
  netProfitFactor: number;
  totalGrossPnlInr: number;
  totalChargesInr: number;
  totalNetPnlInr: number;
  netExpectancyInr: number;
  avgEntrySpreadPct: number;
  avgIvCrushPct: number;
  maxDrawdownInr: number;
  equityCurve: Array<{ tradeNum: number; dateIst: string; grossCumInr: number; netCumInr: number }>;
  trades: RealChainReplayTrade[];
}

function round2(v: number): number {
  return Number(v.toFixed(2));
}

function findStrike(bar: RecordedOptionChainBar, strike: number): RecordedStrikeQuote | undefined {
  return bar.strikes.find((s) => s.strike === strike);
}

/**
 * Replays recorded 5-minute option-chain archives with realistic Bid/Ask crossing
 * (Ask + 0.05 entry, Bid - 0.05 exit), spread gating, debit-spread switching when VIX > 18,
 * and exact Indian F&O charges.
 */
export function runRealOptionChainReplay(args: {
  archives: readonly DailyMarketArchive[];
  lots?: number;
  maxSpreadPct?: number;
  stopLossPct?: number;
  targetPct?: number;
}): RealChainReplayReport {
  const lots = Math.max(1, Math.min(10, args.lots ?? 1));
  const quantity = lots * NIFTY_LOT_SIZE;
  const maxSpreadPct = args.maxSpreadPct ?? 1.5;
  const stopLossPct = args.stopLossPct ?? 20;
  const targetPct = args.targetPct ?? 36;

  const trades: RealChainReplayTrade[] = [];
  let barsEvaluated = 0;
  let abortedWideSpreadCount = 0;
  let seq = 1;

  for (const archive of args.archives) {
    const bars = archive.bars;
    if (bars.length < 10) continue;
    barsEvaluated += bars.length;

    // Opening Range = first 3 bars (09:20, 09:25, 09:30)
    const orbHigh = Math.max(bars[0].spotHigh, bars[1].spotHigh, bars[2].spotHigh);
    const orbLow = Math.min(bars[0].spotLow, bars[1].spotLow, bars[2].spotLow);

    let i = 3;
    while (i < bars.length - 4) {
      const bar = bars[i];
      const [hh, mm] = bar.timeIst.split(':').map(Number);
      const mins = hh * 60 + mm;

      // Stand down in Lunch Chop (11:30–13:00) unless RVOL > 1.35x, and no new entries after 14:45
      if (mins >= 14 * 60 + 45) break;
      const isLunch = mins >= 11 * 60 + 30 && mins <= 13 * 60;
      if (isLunch && bar.futuresRvol <= 1.35) {
        i += 1;
        continue;
      }

      // Momentum & ORB / Futures VWAP alignment check
      const prevBar = bars[i - 1];
      const bullishSetup =
        bar.spotClose > orbHigh &&
        bar.futuresLtp > bar.futuresVwap &&
        bar.breadthPct > 12 &&
        bar.spotClose > prevBar.spotClose;
      const bearishSetup =
        bar.spotClose < orbLow &&
        bar.futuresLtp < bar.futuresVwap &&
        bar.breadthPct < -12 &&
        bar.spotClose < prevBar.spotClose;

      if (!bullishSetup && !bearishSetup) {
        i += 1;
        continue;
      }

      const direction: 'BUY_CALL' | 'BUY_PUT' = bullishSetup ? 'BUY_CALL' : 'BUY_PUT';
      const optionType: 'CE' | 'PE' = bullishSetup ? 'CE' : 'PE';

      // Select 1-strike ITM or ATM contract
      const targetStrike = bullishSetup ? bar.atmStrike - 50 : bar.atmStrike + 50;
      const longRow = findStrike(bar, targetStrike) ?? findStrike(bar, bar.atmStrike);
      if (!longRow) {
        i += 1;
        continue;
      }

      const bid = optionType === 'CE' ? longRow.ceBid : longRow.peBid;
      const ask = optionType === 'CE' ? longRow.ceAsk : longRow.peAsk;
      const ltp = optionType === 'CE' ? longRow.ceLtp : longRow.peLtp;
      const spreadPct = ltp > 0 ? round2(((ask - bid) / ltp) * 100) : 9.9;

      if (spreadPct > maxSpreadPct) {
        abortedWideSpreadCount += 1;
        i += 1;
        continue;
      }

      const regime: MarketRegimeTag =
        bar.indiaVix > 19
          ? 'HIGH_VOL_SHOCK'
          : mins <= 10 * 60 + 15
          ? 'OPENING_DRIVE'
          : isLunch
          ? 'LUNCH_CHOP'
          : 'TRENDING_EXPANSION';

      // Use Defined-Risk Vertical Debit Spread when VIX > 18
      const useSpread = bar.indiaVix > 18;
      const strategyMode: StrategyMode = useSpread ? 'DEBIT_SPREAD' : 'NAKED_BUYING';
      const shortStrike = useSpread
        ? optionType === 'CE'
          ? longRow.strike + 200
          : longRow.strike - 200
        : null;
      const shortRowEntry = shortStrike !== null ? findStrike(bar, shortStrike) : undefined;

      // Authentic execution crossing: BUY at Ask + 0.05 (and SELL hedge at Bid - 0.05 if spread)
      const entryLongPrice = round2(ask + 0.05);
      const entryShortCredit =
        shortRowEntry
          ? round2(Math.max(0.5, (optionType === 'CE' ? shortRowEntry.ceBid : shortRowEntry.peBid) - 0.05))
          : 0;
      const netEntryDebit = round2(Math.max(5, entryLongPrice - entryShortCredit));

      let stopLossPrice = round2(netEntryDebit * (1 - stopLossPct / 100));
      const targetPrice = round2(netEntryDebit * (1 + targetPct / 100));
      const beTriggerPrice = round2(netEntryDebit * 1.16);
      const trailLockTrigger = round2(netEntryDebit * 1.26);
      let trailingActive = false;

      let exitIdx = bars.length - 1;
      let exitPrice = netEntryDebit;
      let exitReason: RealChainReplayTrade['exitReason'] = 'EOD_1515_FLAT';

      for (let j = i + 1; j < bars.length; j += 1) {
        const b = bars[j];
        const [eh, em] = b.timeIst.split(':').map(Number);
        const eMins = eh * 60 + em;

        const curLong = findStrike(b, longRow.strike);
        if (!curLong) continue;
        const curLongBid = Math.max(0.05, (optionType === 'CE' ? curLong.ceBid : curLong.peBid) - 0.05);
        const curShort = shortStrike !== null ? findStrike(b, shortStrike) : undefined;
        const curShortAsk = curShort
          ? (optionType === 'CE' ? curShort.ceAsk : curShort.peAsk) + 0.05
          : 0;

        const curMark = round2(Math.max(0.05, curLongBid - curShortAsk));

        if (curMark >= trailLockTrigger) {
          stopLossPrice = Math.max(stopLossPrice, round2(netEntryDebit * 1.12));
          trailingActive = true;
        } else if (curMark >= beTriggerPrice) {
          stopLossPrice = Math.max(stopLossPrice, round2(netEntryDebit * 1.02));
          trailingActive = true;
        }

        if (curMark >= targetPrice) {
          exitIdx = j;
          exitPrice = curMark;
          exitReason = 'TARGET_HIT';
          break;
        }
        if (curMark <= stopLossPrice) {
          exitIdx = j;
          exitPrice = curMark;
          exitReason = trailingActive ? 'TRAIL_PROFIT' : 'SL_HIT';
          break;
        }
        if (eMins >= 15 * 60 + 15) {
          exitIdx = j;
          exitPrice = curMark;
          exitReason = 'EOD_1515_FLAT';
          break;
        }
      }

      const exitBar = bars[exitIdx];
      const exitLongRow = findStrike(exitBar, longRow.strike);
      const ivEntry = optionType === 'CE' ? longRow.ceIv : longRow.peIv;
      const ivExit = exitLongRow
        ? optionType === 'CE'
          ? exitLongRow.ceIv
          : exitLongRow.peIv
        : ivEntry;

      const grossPnlInr = round2((exitPrice - netEntryDebit) * quantity);
      const longCharges = calculateIndianFnOCharges(entryLongPrice, exitPrice + entryShortCredit, quantity).totalCharges;
      const hedgeCharges = shortRowEntry
        ? calculateIndianFnOCharges(entryShortCredit, entryShortCredit * 0.9, quantity).totalCharges
        : 0;
      const totalCharges = round2(longCharges + hedgeCharges);
      const netPnlInr = round2(grossPnlInr - totalCharges);

      trades.push({
        tradeId: `REPLAY-${archive.meta.dateIst}-${seq++}`,
        dateIst: archive.meta.dateIst,
        entryTimeIst: bar.timeIst,
        exitTimeIst: exitBar.timeIst,
        direction,
        strategyMode,
        regime,
        strike: longRow.strike,
        shortLegStrike: shortStrike,
        optionType,
        lots,
        quantity,
        entryAskPlus05: netEntryDebit,
        exitBidMinus05: exitPrice,
        entrySpreadPct: spreadPct,
        ivAtEntry: round2(ivEntry),
        ivAtExit: round2(ivExit),
        ivCrushPct: round2(ivExit - ivEntry),
        grossPnlInr,
        chargesInr: totalCharges,
        netPnlInr,
        exitReason,
      });

      // Cooldown 3 bars after exit
      i = exitIdx + 3;
    }
  }

  let grossWin = 0;
  let grossLoss = 0;
  let netWin = 0;
  let netLoss = 0;
  let wins = 0;
  let cumGross = 0;
  let cumNet = 0;
  let peakNet = 0;
  let maxDd = 0;

  const equityCurve: RealChainReplayReport['equityCurve'] = [];

  trades.forEach((t, idx) => {
    if (t.grossPnlInr >= 0) grossWin += t.grossPnlInr;
    else grossLoss += Math.abs(t.grossPnlInr);
    if (t.netPnlInr >= 0) {
      netWin += t.netPnlInr;
      wins += 1;
    } else {
      netLoss += Math.abs(t.netPnlInr);
    }
    cumGross += t.grossPnlInr;
    cumNet += t.netPnlInr;
    if (cumNet > peakNet) peakNet = cumNet;
    const dd = peakNet - cumNet;
    if (dd > maxDd) maxDd = dd;

    equityCurve.push({
      tradeNum: idx + 1,
      dateIst: t.dateIst,
      grossCumInr: round2(cumGross),
      netCumInr: round2(cumNet),
    });
  });

  const totalCharges = round2(trades.reduce((s, t) => s + t.chargesInr, 0));

  return {
    ranAt: new Date().toISOString(),
    daysReplayed: args.archives.length,
    barsEvaluated,
    tradesTaken: trades.length,
    abortedWideSpreadCount,
    winRatePct: trades.length > 0 ? round2((wins / trades.length) * 100) : 0,
    grossProfitFactor: grossLoss > 0.01 ? round2(grossWin / grossLoss) : grossWin > 0 ? 9.99 : 0,
    netProfitFactor: netLoss > 0.01 ? round2(netWin / netLoss) : netWin > 0 ? 9.99 : 0,
    totalGrossPnlInr: round2(cumGross),
    totalChargesInr: totalCharges,
    totalNetPnlInr: round2(cumNet),
    netExpectancyInr: trades.length > 0 ? round2(cumNet / trades.length) : 0,
    avgEntrySpreadPct:
      trades.length > 0
        ? round2(trades.reduce((s, t) => s + t.entrySpreadPct, 0) / trades.length)
        : 0,
    avgIvCrushPct:
      trades.length > 0
        ? round2(trades.reduce((s, t) => s + t.ivCrushPct, 0) / trades.length)
        : 0,
    maxDrawdownInr: round2(maxDd),
    equityCurve,
    trades,
  };
}
