import React, { useEffect, useState } from 'react';
import {
  CartesianGrid,
  Legend,
  Line,
  LineChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import { Database } from 'lucide-react';
import type { MarketArchiveMeta } from '../lib/hybridBrainTypes.ts';
import type { DailyMarketArchive } from '../lib/marketRecorder.ts';
import type { RealChainReplayReport } from '../lib/realOptionBacktester.ts';

interface ChainRecorderViewProps {
  recorder: {
    totalDaysRecorded: number;
    consecutiveQualifiedDays: number;
    phase2GatePassed: boolean;
    totalBarsRecorded: number;
    avgCompletenessPct: number;
    avgDailyBytes: number;
    archives: MarketArchiveMeta[];
  };
}

function fmtInr(val: number): string {
  const sign = val >= 0 ? '+' : '-';
  return `${sign}₹${Math.abs(val).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;
}

export const ChainRecorderView: React.FC<ChainRecorderViewProps> = ({ recorder }) => {
  const [selectedDate, setSelectedDate] = useState<string>(recorder.archives[0]?.dateIst ?? '');
  const [archiveDetail, setArchiveDetail] = useState<DailyMarketArchive | null>(null);
  const [barIndex, setBarIndex] = useState<number>(0);
  const [replayReport, setReplayReport] = useState<RealChainReplayReport | null>(null);

  useEffect(() => {
    void (async () => {
      try {
        const statusRes = await fetch('/api/recorder/status');
        if (statusRes.ok) {
          const data = await statusRes.json();
          if (data.latestReplay) setReplayReport(data.latestReplay);
        }
      } catch {
        // ignore transient boot error
      }
    })();
  }, [recorder.totalBarsRecorded]);

  useEffect(() => {
    const targetDate = selectedDate || recorder.archives[0]?.dateIst;
    if (!targetDate) return;
    if (!selectedDate) setSelectedDate(targetDate);
    void (async () => {
      try {
        const res = await fetch(`/api/recorder/archive/${encodeURIComponent(targetDate)}`);
        if (res.ok) {
          const data: DailyMarketArchive = await res.json();
          setArchiveDetail(data);
          setBarIndex((prev) => Math.min(prev, Math.max(0, data.bars.length - 1)));
        }
      } catch {
        // ignore
      }
    })();
  }, [selectedDate, recorder.archives]);

  const activeBar = archiveDetail?.bars[barIndex] ?? null;

  return (
    <div className="space-y-8">
      {/* Header (Zero manual capture/replay buttons) */}
      <div className="flex flex-wrap items-end justify-between gap-4 border-b border-slate-800 pb-5">
        <div>
          <h1 className="text-2xl font-semibold text-white tracking-tight">
            AstraQ 5m Option-Chain Recorder & Replay
          </h1>
          <p className="text-sm text-slate-400 mt-1">
            Automatically archives ATM ± 6 strikes (13 strikes: LTP, Bid/Ask, OI, ΔOI, IV, Delta, Volume) every 5m bar and updates real-chain replay metrics
          </p>
        </div>
        <span className="text-xs font-mono-num text-emerald-400">
          Auto-Archiving Every 5m Bar (09:20–15:30 IST)
        </span>
      </div>

      {/* Phase 2 Data Moat KPI Strip */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        <div className="bg-[#111622] border border-slate-800 rounded-lg p-5">
          <div className="text-xs text-slate-400">Phase 2 Gate (≥98% Completeness)</div>
          <div
            className={`text-2xl font-semibold font-mono-num mt-1.5 ${
              recorder.phase2GatePassed ? 'text-emerald-400' : 'text-amber-400'
            }`}
          >
            {recorder.consecutiveQualifiedDays} / 5 Days
          </div>
          <div className="text-xs text-slate-500 mt-2">
            {recorder.phase2GatePassed ? 'Gate Met (≥73/75 bars/day)' : 'Recording daily archives'} · Avg {recorder.avgCompletenessPct.toFixed(1)}%
          </div>
        </div>

        <div className="bg-[#111622] border border-slate-800 rounded-lg p-5">
          <div className="text-xs text-slate-400">Recorded Sessions & Bars</div>
          <div className="text-2xl font-semibold font-mono-num text-white mt-1.5">
            {recorder.totalBarsRecorded.toLocaleString()} Bars
          </div>
          <div className="text-xs text-slate-500 font-mono-num mt-2">
            {recorder.totalDaysRecorded} sessions · Avg {(recorder.avgDailyBytes / 1024).toFixed(1)} KB/day
          </div>
        </div>

        <div className="bg-[#111622] border border-slate-800 rounded-lg p-5">
          <div className="text-xs text-slate-400">Auto-Replay Net P&L (Ask+0.05 / Bid-0.05)</div>
          <div
            className={`text-2xl font-semibold font-mono-num mt-1.5 ${
              (replayReport?.totalNetPnlInr ?? 0) >= 0 ? 'text-emerald-400' : 'text-red-400'
            }`}
          >
            {fmtInr(replayReport?.totalNetPnlInr ?? 0)}
          </div>
          <div className="text-xs text-slate-500 font-mono-num mt-2">
            Net PF {(replayReport?.netProfitFactor ?? 0).toFixed(2)} · Win {(replayReport?.winRatePct ?? 0).toFixed(1)}%
          </div>
        </div>

        <div className="bg-[#111622] border border-slate-800 rounded-lg p-5">
          <div className="text-xs text-slate-400">Real Spread & IV Crush Telemetry</div>
          <div className="text-2xl font-semibold font-mono-num text-white mt-1.5">
            {(replayReport?.avgEntrySpreadPct ?? 0).toFixed(2)}%
          </div>
          <div className="text-xs text-slate-500 font-mono-num mt-2">
            Avg IV Crush {(replayReport?.avgIvCrushPct ?? 0).toFixed(2)}% · Aborted Spreads {replayReport?.abortedWideSpreadCount ?? 0}
          </div>
        </div>
      </div>

      {/* Automatic Real Option-Chain Replay Equity Curve */}
      <div className="bg-[#111622] border border-slate-800 rounded-lg p-5 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-base font-semibold text-white">Automated Real Chain Replay: Gross vs Net INR Curve</h2>
            <p className="text-xs text-slate-400 mt-0.5">
              Replayed automatically after every archived 5m bar using Ask+0.05 entry, Bid-0.05 exit, &gt;1.5% spread abort, and exact Indian F&O charges
            </p>
          </div>
          <span className="text-xs text-slate-400 font-mono-num">
            Charges ₹{(replayReport?.totalChargesInr ?? 0).toLocaleString('en-IN')} · Max DD ₹
            {(replayReport?.maxDrawdownInr ?? 0).toLocaleString('en-IN')}
          </span>
        </div>
        <div className="h-60 w-full">
          <ResponsiveContainer width="100%" height="100%">
            <LineChart data={replayReport?.equityCurve ?? []} margin={{ top: 4, right: 12, left: 0, bottom: 0 }}>
              <CartesianGrid stroke="#1E293B" strokeDasharray="3 3" vertical={false} />
              <XAxis dataKey="tradeNum" tick={{ fill: '#94A3B8', fontSize: 10 }} axisLine={false} tickLine={false} />
              <YAxis tick={{ fill: '#94A3B8', fontSize: 10 }} axisLine={false} tickLine={false} />
              <Tooltip
                contentStyle={{
                  backgroundColor: '#0B0E14',
                  borderColor: '#334155',
                  fontSize: '12px',
                  borderRadius: '6px',
                }}
              />
              <Legend wrapperStyle={{ fontSize: '11px' }} />
              <Line type="monotone" dataKey="grossCumInr" name="Gross INR" stroke="#64748B" strokeWidth={1.5} dot={false} />
              <Line type="monotone" dataKey="netCumInr" name="Net After Charges INR" stroke="#10B981" strokeWidth={2} dot={false} />
            </LineChart>
          </ResponsiveContainer>
        </div>
      </div>

      {/* Recorded Daily Archives Selector & ATM ± 6 Strikes Bar Inspector (Read-Only) */}
      <div className="bg-[#111622] border border-slate-800 rounded-lg overflow-hidden">
        <div className="px-5 py-4 border-b border-slate-800 flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <Database className="w-4 h-4 text-blue-400" />
            <h2 className="text-base font-semibold text-white">Recorded ATM ± 6 Strikes Archive Inspector</h2>
          </div>
          <div className="flex flex-wrap items-center gap-3 text-xs">
            <select
              value={selectedDate}
              onChange={(e) => setSelectedDate(e.target.value)}
              className="bg-[#0B0E14] border border-slate-700 rounded px-3 py-1.5 text-xs font-mono-num text-white"
            >
              {recorder.archives.map((a) => (
                <option key={a.dateIst} value={a.dateIst}>
                  {a.dateIst} ({a.barsRecorded}/{a.expectedBars} bars · {a.completenessPct}%)
                </option>
              ))}
            </select>
            {archiveDetail && archiveDetail.bars.length > 0 && (
              <div className="flex items-center gap-2 font-mono-num text-slate-300">
                <span>Bar {barIndex + 1}/{archiveDetail.bars.length}</span>
                <input
                  type="range"
                  min={0}
                  max={archiveDetail.bars.length - 1}
                  value={barIndex}
                  onChange={(e) => setBarIndex(Number(e.target.value))}
                  className="w-32 accent-blue-500"
                />
                <span className="text-blue-300">{activeBar?.timeIst} IST</span>
              </div>
            )}
          </div>
        </div>

        {activeBar && (
          <>
            <div className="px-5 py-3 bg-[#0B0E14]/60 border-b border-slate-800 flex flex-wrap items-center gap-x-6 gap-y-1 text-xs font-mono-num text-slate-300">
              <span>Spot Close: {activeBar.spotClose.toFixed(2)}</span>
              <span>ATM: {activeBar.atmStrike}</span>
              <span>VIX: {activeBar.indiaVix.toFixed(2)}</span>
              <span>Fut LTP: {activeBar.futuresLtp.toFixed(2)} (RVOL {activeBar.futuresRvol.toFixed(2)}x)</span>
              <span>Breadth: {activeBar.breadthPct.toFixed(1)}%</span>
              <span>DTE: {activeBar.dte.toFixed(2)}</span>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse text-xs font-mono-num">
                <thead>
                  <tr className="border-b border-slate-800 text-slate-400">
                    <th className="py-2 px-3 text-right">CE OI</th>
                    <th className="py-2 px-3 text-right">CE Delta</th>
                    <th className="py-2 px-3 text-right">CE Bid / Ask</th>
                    <th className="py-2 px-3 text-center text-white">Strike</th>
                    <th className="py-2 px-3 text-left">PE Bid / Ask</th>
                    <th className="py-2 px-3 text-left">PE Delta</th>
                    <th className="py-2 px-3 text-left">PE OI</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/70">
                  {activeBar.strikes.map((s) => (
                    <tr
                      key={s.strike}
                      className={s.strike === activeBar.atmStrike ? 'bg-blue-950/30' : 'hover:bg-slate-800/30'}
                    >
                      <td className="py-2 px-3 text-right text-slate-400">{(s.ceOi / 1000).toFixed(0)}k</td>
                      <td className="py-2 px-3 text-right text-emerald-400">{s.ceDelta.toFixed(2)}</td>
                      <td className="py-2 px-3 text-right text-slate-200">
                        {s.ceBid.toFixed(2)} / {s.ceAsk.toFixed(2)}
                      </td>
                      <td className="py-2 px-3 text-center font-semibold text-white">
                        {s.strike}
                        {s.strike === activeBar.atmStrike ? ' · ATM' : ''}
                      </td>
                      <td className="py-2 px-3 text-left text-slate-200">
                        {s.peBid.toFixed(2)} / {s.peAsk.toFixed(2)}
                      </td>
                      <td className="py-2 px-3 text-left text-red-400">{s.peDelta.toFixed(2)}</td>
                      <td className="py-2 px-3 text-left text-slate-400">{(s.peOi / 1000).toFixed(0)}k</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        )}
      </div>
    </div>
  );
};
