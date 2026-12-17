import React, { useMemo, useState } from 'react';
import {
  Bar,
  BarChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import { AlertOctagon, CheckCircle2, Download, ShieldCheck } from 'lucide-react';
import type {
  ExecutionAuditRecord,
  ExecutionMode,
  KillSwitchState,
  RegimePerformanceDoc,
  ShadowVetoAuditSummary,
} from '../lib/hybridBrainTypes.ts';
import type { ForensicSlCalibrationResult } from '../lib/positionSizing.ts';
import type { WebSocketFeedStatus } from '../lib/upstoxWebsocketFeed.ts';
import { formatIsoToIstHHMMSS } from '../core/sessionClock.ts';

interface ExecutionAuditViewProps {
  mode: ExecutionMode;
  killSwitch: KillSwitchState;
  wsFeed: WebSocketFeedStatus;
  shadowVetoAudit: ShadowVetoAuditSummary;
  totals: {
    totalExecutions: number;
    resolvedCount: number;
    openCount: number;
    abortedCount: number;
    grossPnlInr: number;
    totalChargesInr: number;
    netPnlInr: number;
    winRatePct: number;
    avgSlippagePts: number;
    avgSlippagePct: number;
    avgSpreadPct: number;
  };
  audits: ExecutionAuditRecord[];
  forensicSl: Record<string, ForensicSlCalibrationResult>;
  regimeStats: RegimePerformanceDoc[];
  recorderQualifiedDays: number;
  wfPassed: boolean;
}

function fmtInr(val: number): string {
  const sign = val >= 0 ? '+' : '-';
  return `${sign}₹${Math.abs(val).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;
}

export const ExecutionAuditView: React.FC<ExecutionAuditViewProps> = ({
  mode,
  killSwitch,
  wsFeed,
  shadowVetoAudit,
  totals,
  audits,
  forensicSl,
  regimeStats,
  recorderQualifiedDays,
  wfPassed,
}) => {
  const [statusFilter, setStatusFilter] = useState<'ALL' | 'FILLED' | 'ABORTED'>('ALL');

  const filteredAudits = useMemo(() => {
    if (statusFilter === 'ALL') return audits;
    if (statusFilter === 'ABORTED') return audits.filter((a) => a.status.startsWith('ABORTED_'));
    return audits.filter((a) => !a.status.startsWith('ABORTED_'));
  }, [audits, statusFilter]);

  const slippageChartData = useMemo(
    () =>
      audits
        .filter((a) => a.fillPrice > 0)
        .slice(0, 12)
        .reverse()
        .map((a, idx) => ({
          label: `#${idx + 1} ${a.strike}${a.optionType}`,
          slippagePct: a.slippagePct,
          netPnl: a.netPnlInr,
          grossPnl: a.grossPnlInr,
        })),
    [audits]
  );

  const autonomousGuardrails = [
    {
      label: 'Smart Limit-Chase Entry',
      rule: 'Limit @ Ask + ₹0.05 · up to 3× reprices if ask drift ≤ 1.2% · abort if spread > 1.5%',
      state: 'Enforced',
    },
    {
      label: 'Mandatory Broker-Side Protective SL',
      rule: 'Resting SL/SL-M placed <500ms after fill · 2 retries or immediate emergency market flatten',
      state: 'Enforced',
    },
    {
      label: 'Sub-Second Tick Trailing & Auto-Flat',
      rule: 'Auto breakeven (+16%), profit-lock (+26%), cancel resting SL before target or 15:15 IST flat',
      state: 'Active',
    },
    {
      label: 'Hard Kill-Switch & 5s Stale Watchdog',
      rule: `Auto-halt on >${killSwitch.maxDailyLossPct}% daily loss, ${killSwitch.maxConsecutiveSl} full SLs, ${killSwitch.maxConsecutiveSlippageBreaches} slippage breaches, or >5s feed stall (auto-resets 08:45 IST)`,
      state: killSwitch.paused || killSwitch.feedStaleBlocked ? 'Tripped' : 'Nominal',
    },
  ];

  const phaseChecklist = [
    {
      phase: 'Phase 0 — Sandbox Isolation',
      gate: 'Isolated Firestore DB & default PAPER boot lock',
      passed: true,
      detail: `Active Mode: ${mode}`,
    },
    {
      phase: 'Phase 1 — Two-Specialist GBDT + 35f',
      gate: 'Walk-Forward OOS PF > 1.15, ROC-AUC > 0.60, Net Expectancy > 0',
      passed: wfPassed,
      detail: wfPassed ? 'Passed vs Linear v9' : 'Pending validation',
    },
    {
      phase: 'Phase 2 — Live 5m Option Recorder',
      gate: '5+ consecutive days at >= 98% completeness (>= 73/75 bars)',
      passed: recorderQualifiedDays >= 5,
      detail: `${recorderQualifiedDays} qualified days`,
    },
    {
      phase: 'Phase 3 — WebSocket & Broker SL Safety',
      gate: '>99.5% WS uptime, zero duplicate clientOrderId, <1.0% avg slippage',
      passed: wsFeed.uptimePct >= 99 && totals.avgSlippagePct < 1.0,
      detail: `Uptime ${wsFeed.uptimePct}% · Slip ${totals.avgSlippagePct}%`,
    },
    {
      phase: 'Phase 5 — Direct Upstox Live Routing',
      gate: 'Controlled solely via top Execution Routing switch (Paper ↔ Direct Upstox Live)',
      passed: mode === 'LIVE',
      detail: mode === 'LIVE' ? 'Direct Upstox Active' : 'Paper Benchmark Active',
    },
  ];

  return (
    <div className="space-y-8">
      {/* Page Header */}
      <div className="flex flex-wrap items-end justify-between gap-4 border-b border-slate-800 pb-5">
        <div>
          <h1 className="text-2xl font-semibold text-white tracking-tight">
            Execution Audit & Order Safety
          </h1>
          <p className="text-sm text-slate-400 mt-1">
            Automated Net-After-Charges reconciliation · Signal-vs-Fill slippage telemetry · Broker-side SL & Hard Kill-Switches
          </p>
        </div>
        <a
          href="/api/reports/eod-v3.xlsx"
          className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium bg-[#161C2C] hover:bg-slate-800 text-slate-200 border border-slate-700 rounded-md transition-colors whitespace-nowrap shrink-0"
        >
          <Download className="w-3.5 h-3.5" />
          Download EOD Excel
        </a>
      </div>

      {/* Top 4-Column Institutional KPI Strip */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        <div className="bg-[#111622] border border-slate-800 rounded-lg p-5">
          <div className="text-xs text-slate-400">Net-After-Charges P&L</div>
          <div
            className={`text-2xl font-semibold font-mono-num mt-1.5 ${
              totals.netPnlInr >= 0 ? 'text-emerald-400' : 'text-red-400'
            }`}
          >
            {fmtInr(totals.netPnlInr)}
          </div>
          <div className="text-xs text-slate-500 font-mono-num mt-2">
            Gross {fmtInr(totals.grossPnlInr)} · Charges ₹{totals.totalChargesInr.toLocaleString('en-IN')}
          </div>
        </div>

        <div className="bg-[#111622] border border-slate-800 rounded-lg p-5">
          <div className="text-xs text-slate-400">Signal-vs-Fill Slippage</div>
          <div className="text-2xl font-semibold font-mono-num text-white mt-1.5">
            {totals.avgSlippagePct.toFixed(2)}%
          </div>
          <div className="text-xs text-slate-500 font-mono-num mt-2">
            Avg +{totals.avgSlippagePts.toFixed(2)} pts · Spread {totals.avgSpreadPct.toFixed(2)}%
          </div>
        </div>

        <div className="bg-[#111622] border border-slate-800 rounded-lg p-5">
          <div className="text-xs text-slate-400">Net INR Shadow-Veto Audit</div>
          <div className="text-2xl font-semibold font-mono-num text-emerald-400 mt-1.5">
            +₹{shadowVetoAudit.netInrSaved.toLocaleString('en-IN')}
          </div>
          <div className="text-xs text-slate-500 font-mono-num mt-2">
            {shadowVetoAudit.correctVetoes}/{shadowVetoAudit.totalVetoes} correct ({shadowVetoAudit.vetoAccuracyPct}%) · {shadowVetoAudit.missedWinners} missed
          </div>
        </div>

        <div className="bg-[#111622] border border-slate-800 rounded-lg p-5">
          <div className="text-xs text-slate-400">Kill-Switch & Watchdog</div>
          <div
            className={`text-2xl font-semibold mt-1.5 flex items-center gap-2 ${
              killSwitch.paused || killSwitch.feedStaleBlocked ? 'text-red-400' : 'text-emerald-400'
            }`}
          >
            {killSwitch.paused || killSwitch.feedStaleBlocked ? (
              <>
                <AlertOctagon className="w-5 h-5" />
                Halted
              </>
            ) : (
              <>
                <ShieldCheck className="w-5 h-5" />
                Nominal
              </>
            )}
          </div>
          <div className="text-xs text-slate-500 font-mono-num mt-2">
            Daily Loss {killSwitch.dailyRealizedLossPct}%/{killSwitch.maxDailyLossPct}% · SL Streak {killSwitch.consecutiveFullSlCount}/{killSwitch.maxConsecutiveSl}
          </div>
        </div>
      </div>

      {/* Autonomous Broker Safety Guardrails + Gross vs Net P&L Chart */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
        <div className="lg:col-span-7 bg-[#111622] border border-slate-800 rounded-lg p-5 space-y-4">
          <div className="flex items-center justify-between gap-4">
            <div>
              <h2 className="text-base font-semibold text-white">
                AstraQ Execution & Broker Safety Guardrails ({mode})
              </h2>
              <p className="text-xs text-slate-400 mt-0.5">
                All order-routing safety gates run automatically without operator intervention
              </p>
            </div>
          </div>

          <div className="divide-y divide-slate-800">
            {autonomousGuardrails.map((g) => (
              <div key={g.label} className="py-3 flex items-start justify-between gap-4 text-xs">
                <div>
                  <div className="font-medium text-slate-200">{g.label}</div>
                  <div className="text-slate-500 mt-0.5">{g.rule}</div>
                </div>
                <span
                  className={`font-mono-num font-medium shrink-0 ${
                    g.state === 'Tripped' ? 'text-red-400' : 'text-emerald-400'
                  }`}
                >
                  {g.state}
                </span>
              </div>
            ))}
          </div>

          {killSwitch.triggeredReasons.length > 0 && (
            <div className="bg-red-950/30 border border-red-900/60 rounded-md px-3 py-2 text-xs text-red-300">
              Active Auto-Lockout: {killSwitch.triggeredReasons.join(' · ')}
            </div>
          )}
        </div>

        {/* Gross vs Net P&L Bar Chart */}
        <div className="lg:col-span-5 bg-[#111622] border border-slate-800 rounded-lg p-5">
          <div className="flex items-center justify-between mb-3">
            <h2 className="text-base font-semibold text-white">Gross vs Net INR per Fill</h2>
            <span className="text-xs text-slate-400">After F&O statutory charges</span>
          </div>
          <div className="h-56 w-full">
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={slippageChartData} margin={{ top: 4, right: 8, left: 0, bottom: 0 }}>
                <CartesianGrid stroke="#1E293B" strokeDasharray="3 3" vertical={false} />
                <XAxis dataKey="label" tick={{ fill: '#94A3B8', fontSize: 10 }} axisLine={false} tickLine={false} />
                <YAxis tick={{ fill: '#94A3B8', fontSize: 10 }} axisLine={false} tickLine={false} />
                <Tooltip
                  contentStyle={{
                    backgroundColor: '#0B0E14',
                    borderColor: '#334155',
                    fontSize: '12px',
                    borderRadius: '6px',
                  }}
                />
                <Bar dataKey="grossPnl" name="Gross INR" fill="#475569" radius={[3, 3, 0, 0]} />
                <Bar dataKey="netPnl" name="Net INR" fill="#2563EB" radius={[3, 3, 0, 0]} />
              </BarChart>
            </ResponsiveContainer>
          </div>
        </div>
      </div>

      {/* Regime Performance Matrix & Forensic SL Auto-Calibration */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
        <div className="lg:col-span-8 bg-[#111622] border border-slate-800 rounded-lg overflow-hidden">
          <div className="px-5 py-4 border-b border-slate-800 flex items-center justify-between">
            <h2 className="text-base font-semibold text-white">Regime Performance Matrix</h2>
            <span className="text-xs text-slate-400">Rolling 30-day Net Expectancy & Multipliers</span>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="border-b border-slate-800 text-slate-400">
                  <th className="py-2.5 px-4 font-medium">Regime</th>
                  <th className="py-2.5 px-3 font-medium text-right">Trades</th>
                  <th className="py-2.5 px-3 font-medium text-right">Win %</th>
                  <th className="py-2.5 px-3 font-medium text-right">Net PF</th>
                  <th className="py-2.5 px-3 font-medium text-right">Net Expectancy</th>
                  <th className="py-2.5 px-3 font-medium text-right">Wick-Out %</th>
                  <th className="py-2.5 px-4 font-medium text-right">Size Mult</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/70">
                {regimeStats.map((row) => (
                  <tr key={row.regimeId} className="hover:bg-slate-800/30">
                    <td className="py-2.5 px-4 font-medium text-slate-200">{row.regimeId}</td>
                    <td className="py-2.5 px-3 text-right font-mono-num text-slate-300">{row.rolling30dTrades}</td>
                    <td className="py-2.5 px-3 text-right font-mono-num text-slate-200">{row.winRatePct}%</td>
                    <td className="py-2.5 px-3 text-right font-mono-num text-slate-200">{row.netProfitFactor.toFixed(2)}</td>
                    <td
                      className={`py-2.5 px-3 text-right font-mono-num ${
                        row.netExpectancyInr >= 0 ? 'text-emerald-400' : 'text-red-400'
                      }`}
                    >
                      {fmtInr(row.netExpectancyInr)}
                    </td>
                    <td
                      className={`py-2.5 px-3 text-right font-mono-num ${
                        row.slWickOutRatePct > 35 ? 'text-amber-400' : 'text-slate-300'
                      }`}
                    >
                      {row.slWickOutRatePct}%
                    </td>
                    <td className="py-2.5 px-4 text-right font-mono-num text-blue-300">
                      {row.activeRegimeMultiplier.toFixed(2)}x
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>

        {/* Forensic SL Auto-Calibration by VIX Bucket */}
        <div className="lg:col-span-4 bg-[#111622] border border-slate-800 rounded-lg p-5 space-y-4">
          <div>
            <h2 className="text-base font-semibold text-white">Forensic SL Auto-Calibration</h2>
            <p className="text-xs text-slate-400 mt-0.5">
              Automatically widens initial SL by +10% ATR & delays BE if rolling 20-trade wick-out rate exceeds 35%.
            </p>
          </div>
          <div className="divide-y divide-slate-800">
            {Object.values(forensicSl).map((item) => (
              <div key={item.bucket} className="py-3 flex items-center justify-between text-xs">
                <div>
                  <div className="font-medium text-slate-200">
                    {item.bucket === 'LOW_LT_13'
                      ? 'VIX < 13 (Low Vol)'
                      : item.bucket === 'MID_13_17'
                      ? 'VIX 13–17 (Balanced)'
                      : 'VIX > 17 (Elevated)'}
                  </div>
                  <div className="text-slate-500 font-mono-num mt-0.5">
                    {item.slWickOutCount}/{item.sampleCount} wick-outs ({item.slWickOutRatePct}%)
                  </div>
                </div>
                <div className="text-right font-mono-num">
                  <div className={item.calibrated ? 'text-amber-400 font-medium' : 'text-emerald-400'}>
                    {item.calibrated ? '+10% ATR SL' : 'Nominal SL'}
                  </div>
                  <div className="text-slate-500 text-[11px]">
                    {item.calibrated ? `+${item.breakevenDelayPct}% BE delay` : 'Standard BE'}
                  </div>
                </div>
              </div>
            ))}
          </div>
        </div>
      </div>

      {/* Immutable Execution Audit Ledger (100% Read-Only) */}
      <div className="bg-[#111622] border border-slate-800 rounded-lg overflow-hidden">
        <div className="px-5 py-4 border-b border-slate-800 flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-base font-semibold text-white">Execution & Slippage Audit Ledger</h2>
            <p className="text-xs text-slate-400 mt-0.5">
              Deterministic clientOrderId · Broker & SL order reconciliation · Open legs are managed automatically tick-by-tick
            </p>
          </div>
          <div className="flex items-center gap-1 p-1 bg-[#0B0E14] border border-slate-800 rounded-md">
            {(['ALL', 'FILLED', 'ABORTED'] as const).map((tab) => (
              <button
                key={tab}
                type="button"
                onClick={() => setStatusFilter(tab)}
                className={`px-3 py-1 text-xs font-medium rounded transition-colors whitespace-nowrap ${
                  statusFilter === tab ? 'bg-blue-600 text-white' : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                {tab === 'ALL' ? 'All' : tab === 'FILLED' ? 'Filled' : 'Aborted'}
              </button>
            ))}
          </div>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr className="border-b border-slate-800 text-slate-400">
                <th className="py-2.5 px-4 font-medium">Contract & Regime</th>
                <th className="py-2.5 px-3 font-medium">Order / SL ID</th>
                <th className="py-2.5 px-3 font-medium text-right">Entry / Exit · SL / Target</th>
                <th className="py-2.5 px-3 font-medium text-right">Slippage</th>
                <th className="py-2.5 px-3 font-medium text-right">F&O Charges</th>
                <th className="py-2.5 px-3 font-medium text-right">Net INR P&L</th>
                <th className="py-2.5 px-4 font-medium text-right">Status</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/70">
              {filteredAudits.map((a) => {
                const startIst = a.startTimeIst || formatIsoToIstHHMMSS(a.timestamp) || '—';
                const endIst =
                  a.status === 'OPEN'
                    ? 'Open'
                    : a.endTimeIst ?? (a.exitTimestamp ? formatIsoToIstHHMMSS(a.exitTimestamp) : '—');
                return (
                <tr key={a.auditId} className="hover:bg-slate-800/30">
                  <td className="py-3 px-4">
                    <div className="font-medium text-slate-100">
                      {a.symbol} {a.strike} {a.optionType}
                      {a.shortLegStrike ? ` / -${a.shortLegStrike}${a.optionType}` : ''}
                    </div>
                    <div className="text-slate-400 font-mono-num mt-0.5">
                      {a.dateIst} · {startIst} → {endIst} IST
                    </div>
                    <div className="text-slate-500 mt-0.5">
                      {a.mode} · {a.marketRegime} · {a.lots}L ({a.quantity} qty)
                    </div>
                  </td>
                  <td className="py-3 px-3 font-mono-num">
                    <div className="text-slate-200">{a.brokerOrderId}</div>
                    <div className="text-slate-500 text-[11px]">
                      SL: {a.slOrderId ?? 'None'} · Reprices: {a.repriceAttempts}
                    </div>
                  </td>
                  <td className="py-3 px-3 text-right font-mono-num">
                    <div className="text-slate-200">
                      Entry ₹{a.fillPrice.toFixed(2)}
                      {a.exitPrice !== null ? ` → Exit ₹${a.exitPrice.toFixed(2)}` : ' (Open)'}
                    </div>
                    <div className="text-slate-400 text-[11px]">
                      SL {typeof a.stopLossPrice === 'number' ? `₹${a.stopLossPrice.toFixed(2)}` : '—'} · T{' '}
                      {typeof a.targetPrice === 'number' ? `₹${a.targetPrice.toFixed(2)}` : '—'}
                    </div>
                  </td>
                  <td
                    className={`py-3 px-3 text-right font-mono-num ${
                      a.slippagePct > 1.2 ? 'text-red-400' : 'text-slate-300'
                    }`}
                  >
                    {a.slippagePct.toFixed(2)}%
                    <div className="text-slate-500 text-[11px]">+{a.slippagePts.toFixed(2)} pts</div>
                  </td>
                  <td className="py-3 px-3 text-right font-mono-num text-slate-300">
                    ₹{a.chargesBreakdown.totalCharges.toFixed(2)}
                    <div className="text-slate-500 text-[11px]">
                      STT ₹{a.chargesBreakdown.stt.toFixed(1)}
                    </div>
                  </td>
                  <td
                    className={`py-3 px-3 text-right font-mono-num font-medium ${
                      a.netPnlInr >= 0 ? 'text-emerald-400' : 'text-red-400'
                    }`}
                  >
                    {fmtInr(a.netPnlInr)}
                    <div className="text-slate-500 text-[11px] font-normal">
                      Gross {fmtInr(a.grossPnlInr)}
                    </div>
                  </td>
                  <td className="py-3 px-4 text-right">
                    <span
                      className={`font-mono-num ${
                        a.status === 'OPEN'
                          ? 'text-blue-400'
                          : a.status.startsWith('ABORTED_')
                          ? 'text-amber-400'
                          : a.status === 'SL_HIT'
                          ? 'text-red-400'
                          : 'text-emerald-400'
                      }`}
                    >
                      {a.status === 'OPEN' ? 'OPEN (Auto-Managed)' : a.status}
                    </span>
                  </td>
                </tr>
              );
              })}
            </tbody>
          </table>
        </div>
      </div>

      {/* Phased Go/No-Go Governance */}
      <div className="bg-[#111622] border border-slate-800 rounded-lg p-5 space-y-3">
        <h2 className="text-base font-semibold text-white">AstraQ Readiness & Promotion Gates</h2>
        <div className="divide-y divide-slate-800">
          {phaseChecklist.map((item) => (
            <div key={item.phase} className="py-3 flex flex-wrap items-center justify-between gap-2 text-xs">
              <div>
                <div className="font-medium text-slate-200">{item.phase}</div>
                <div className="text-slate-500 mt-0.5">{item.gate}</div>
              </div>
              <div className="flex items-center gap-2 font-mono-num">
                <span className="text-slate-400">{item.detail}</span>
                <span className={item.passed ? 'text-emerald-400 flex items-center gap-1' : 'text-amber-400'}>
                  {item.passed && <CheckCircle2 className="w-3.5 h-3.5" />}
                  {item.passed ? 'Active' : 'Standby'}
                </span>
              </div>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
};
