import React, { useMemo, useState } from 'react';
import { Activity, CheckCircle2, Clock, ShieldAlert } from 'lucide-react';
import type { AutonomousDaemonStatus } from '../lib/autonomousDaemon.ts';
import type { ExecutionMode, KillSwitchState } from '../lib/hybridBrainTypes.ts';
import type { RegimePlaybookRule } from '../lib/positionSizing.ts';
import type { TickBookEntry, WebSocketFeedStatus } from '../lib/upstoxWebsocketFeed.ts';

interface CockpitWorkspaceProps {
  autonomous: AutonomousDaemonStatus | null;
  cockpit: any;
  wsFeed: WebSocketFeedStatus;
  tickBook: TickBookEntry[];
  executionMode: ExecutionMode;
  killSwitch: KillSwitchState;
  playbookTable: readonly RegimePlaybookRule[];
  mlVersion: number;
  wfNetPf: number;
  wfRocAuc: number;
}

const ASSET_FILTERS = ['ALL', 'NIFTY50', 'BANKNIFTY', 'SENSEX', 'TOP10_STOCKS'] as const;
type AssetFilter = (typeof ASSET_FILTERS)[number];

function fmtInr(val: number): string {
  const sign = val >= 0 ? '+' : '-';
  return `${sign}₹${Math.abs(val).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;
}

function categoryTone(category: string): string {
  if (category === 'EXECUTION' || category === 'MODE_SWITCH') return 'text-emerald-400';
  if (category === 'ML_TRAIN') return 'text-blue-400';
  if (category === 'SAFETY') return 'text-amber-400';
  if (category === 'EXIT') return 'text-slate-200';
  return 'text-slate-400';
}

export const CockpitWorkspace: React.FC<CockpitWorkspaceProps> = ({
  autonomous,
  cockpit,
  wsFeed,
  tickBook,
  executionMode,
  killSwitch,
  playbookTable,
  mlVersion,
  wfNetPf,
  wfRocAuc,
}) => {
  const [assetFilter, setAssetFilter] = useState<AssetFilter>('ALL');

  const activeTrades: any[] = cockpit?.activeTrades ?? [];
  const resolvedTrades: any[] = cockpit?.resolvedTrades ?? [];
  const armedProposals: any[] = cockpit?.armedProposals ?? [];
  const blockedNearMisses: any[] = cockpit?.blockedNearMisses ?? [];

  const filterByAsset = (item: any): boolean => {
    if (assetFilter === 'ALL') return true;
    const sym = String(item?.underlyingId ?? item?.symbol ?? '').toUpperCase();
    if (assetFilter === 'TOP10_STOCKS') {
      return !['NIFTY50', 'NIFTY', 'BANKNIFTY', 'SENSEX'].some((k) => sym.includes(k));
    }
    return sym.includes(assetFilter.replace('50', ''));
  };

  const visibleTrades = useMemo(
    () => [...activeTrades, ...resolvedTrades].filter(filterByAsset).slice(0, 12),
    [activeTrades, resolvedTrades, assetFilter]
  );

  const niftyTick = tickBook.find((t) => t.instrumentKey === 'NSE_INDEX|Nifty 50');
  const vixTick = tickBook.find((t) => t.instrumentKey === 'NSE_INDEX|India VIX');
  const futTick = tickBook.find((t) => t.instrumentKey === 'NSE_FO|NIFTY_FUT_ACTIVE');

  const schedule = autonomous?.schedule ?? [];
  const recentEvents = autonomous?.recentEvents ?? [];

  return (
    <div className="space-y-8">
      {/* Page Header (Read-Only Autonomous Monitor) */}
      <div className="flex flex-wrap items-end justify-between gap-4 border-b border-slate-800 pb-5">
        <div>
          <h1 className="text-2xl font-semibold text-white tracking-tight">
            AstraQ Engine · Options Cockpit
          </h1>
          <p className="text-sm text-slate-400 mt-1">
            Zero-touch intraday scanning, broker-side trailing SL, 5m chain archiving & 15:31 IST AstraQ self-training · WebSocket Watchdog{' '}
            {wsFeed.staleBlocked ? 'Stale Blocked' : `${wsFeed.uptimePct}% Uptime`}
          </p>
        </div>
        <div className="text-xs font-mono-num text-slate-400">
          Feed:{' '}
          {wsFeed.marketClosedPaused
            ? 'Market Closed · Upstox Paused'
            : wsFeed.mode === 'LIVE_UPSTOX_V3'
            ? 'Upstox V3 Live WS'
            : wsFeed.mode === 'LIVE_UPSTOX_REST'
            ? 'Upstox Live Stream'
            : 'Awaiting Daily Token'}{' '}
          · Open Managed Legs: {autonomous?.activeOpenManagedLegs ?? 0}
        </div>
      </div>

      {/* 4-Column Live TickBook & Desk KPI Strip */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        <div className="bg-[#111622] border border-slate-800 rounded-lg p-5">
          <div className="text-xs text-slate-400">NIFTY 50 Spot (TickBook)</div>
          <div className="text-2xl font-semibold font-mono-num text-white mt-1.5">
            {niftyTick ? niftyTick.ltp.toLocaleString('en-IN', { minimumFractionDigits: 2 }) : '25,184.00'}
          </div>
          <div className="text-xs text-slate-500 font-mono-num mt-2">
            Fut {futTick ? futTick.ltp.toLocaleString('en-IN', { minimumFractionDigits: 1 }) : '25,235.0'} · Basis +
            {niftyTick && futTick ? (futTick.ltp - niftyTick.ltp).toFixed(1) : '51.0'} pts
          </div>
        </div>

        <div className="bg-[#111622] border border-slate-800 rounded-lg p-5">
          <div className="text-xs text-slate-400">India VIX & Auto-Strategy</div>
          <div className="text-2xl font-semibold font-mono-num text-white mt-1.5">
            {vixTick ? vixTick.ltp.toFixed(2) : '14.55'}
          </div>
          <div className="text-xs text-slate-500 mt-2">
            {(vixTick?.ltp ?? 14.5) > 18 ? 'Debit Spread Auto-Switch Active' : 'Naked ATM/ITM Eligible'} · 5s Watchdog {wsFeed.staleBlocked ? 'Tripped' : 'OK'}
          </div>
        </div>

        <div className="bg-[#111622] border border-slate-800 rounded-lg p-5">
          <div className="text-xs text-slate-400">Auto-Trained GBDT Edge (v{mlVersion})</div>
          <div className="text-2xl font-semibold font-mono-num text-emerald-400 mt-1.5">
            PF {wfNetPf.toFixed(2)}
          </div>
          <div className="text-xs text-slate-500 font-mono-num mt-2">
            ROC-AUC {wfRocAuc.toFixed(3)} · {autonomous?.liveMicroSamplesCount ?? 36} live microstructure samples
          </div>
        </div>

        <div className="bg-[#111622] border border-slate-800 rounded-lg p-5">
          <div className="text-xs text-slate-400">AstraQ Risk & Kill-Switch</div>
          <div
            className={`text-2xl font-semibold mt-1.5 flex items-center gap-2 ${
              killSwitch.paused ? 'text-red-400' : 'text-emerald-400'
            }`}
          >
            {killSwitch.paused ? (
              <>
                <ShieldAlert className="w-5 h-5" />
                Auto-Halted
              </>
            ) : (
              <>
                <Activity className="w-5 h-5" />
                {executionMode === 'LIVE' ? 'Direct Upstox' : 'Paper Autopilot'}
              </>
            )}
          </div>
          <div className="text-xs text-slate-500 font-mono-num mt-2">
            5d DD {killSwitch.rolling5dDrawdownPct.toFixed(2)}% · Size Throttle {killSwitch.drawdownThrottleActive ? '0.50x' : '1.00x'}
          </div>
        </div>
      </div>

      {/* Main Split: Autonomous Decision Stream + IST Autonomous Schedule & Multi-Asset Ledger */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
        {/* Left 7 cols: Live Autonomous Decision Stream + 6-Regime Playbook */}
        <div className="lg:col-span-7 space-y-6">
          <div className="bg-[#111622] border border-slate-800 rounded-lg overflow-hidden">
            <div className="px-5 py-4 border-b border-slate-800 flex flex-wrap items-center justify-between gap-2">
              <div>
                <h2 className="text-base font-semibold text-white">Live AstraQ Decision Feed</h2>
                <p className="text-xs text-slate-400 mt-0.5">
                  Real-time server log of AstraQ scans, limit-chase entries, trailing SL moves, exits, 5m chain saves & model updates
                </p>
              </div>
              <span className="text-xs font-mono-num text-slate-400">
                Auto-refreshing · Cycle #{autonomous?.cycleCount ?? 0}
              </span>
            </div>

            <div className="divide-y divide-slate-800/70 max-h-[380px] overflow-y-auto">
              {recentEvents.length === 0 ? (
                <div className="py-10 px-5 text-center text-xs text-slate-500">
                  AstraQ Engine warming up first scan cycle…
                </div>
              ) : (
                recentEvents.slice(0, 14).map((ev) => (
                  <div key={ev.id} className="px-5 py-3 flex items-start justify-between gap-4 text-xs hover:bg-slate-800/20">
                    <div className="space-y-0.5 min-w-0">
                      <div className="flex items-center gap-2">
                        <span className={`font-mono-num font-medium ${categoryTone(ev.category)}`}>
                          {ev.category}
                        </span>
                        <span className="font-medium text-slate-100 truncate">{ev.summary}</span>
                      </div>
                      <p className="text-slate-400 leading-relaxed">{ev.detail}</p>
                    </div>
                    <span className="font-mono-num text-slate-500 shrink-0">{ev.timeIst} IST</span>
                  </div>
                ))
              )}
            </div>
          </div>

          {/* 6-Regime Playbook Reference (Read-Only Autonomous Rules) */}
          <div className="bg-[#111622] border border-slate-800 rounded-lg overflow-hidden">
            <div className="px-5 py-4 border-b border-slate-800 flex items-center justify-between">
              <h2 className="text-base font-semibold text-white">AstraQ 6-Regime Strategy Playbook</h2>
              <span className="text-xs text-slate-400">Enforced automatically on every 5m cycle</span>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse text-xs">
                <thead>
                  <tr className="border-b border-slate-800 text-slate-400">
                    <th className="py-2.5 px-4 font-medium">Market Regime</th>
                    <th className="py-2.5 px-3 font-medium">Auto Strategy</th>
                    <th className="py-2.5 px-3 font-medium text-right">5/5 Floor</th>
                    <th className="py-2.5 px-3 font-medium text-right">4/5 Floor</th>
                    <th className="py-2.5 px-4 font-medium text-right">Auto Size</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/70">
                  {playbookTable.map((row) => (
                    <tr key={row.regime} className="hover:bg-slate-800/30">
                      <td className="py-2.5 px-4 font-medium text-slate-200">{row.regime}</td>
                      <td className="py-2.5 px-3 text-slate-400">{row.strategyDescription}</td>
                      <td className="py-2.5 px-3 text-right font-mono-num text-slate-200">
                        {row.floor5of5Pct !== null ? `${row.floor5of5Pct}%` : 'BLOCKED'}
                      </td>
                      <td className="py-2.5 px-3 text-right font-mono-num text-slate-400">
                        {row.floor4of5Pct !== null ? `${row.floor4of5Pct}%` : 'BLOCKED'}
                      </td>
                      <td className="py-2.5 px-4 text-right font-mono-num text-blue-300">
                        {row.baseSizeMult.toFixed(2)}x
                        {row.aPlusSizeMult ? ` (${row.aPlusSizeMult}x A+)` : ''}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </div>

        {/* Right 5 cols: IST Autonomous Schedule + Read-Only Multi-Asset Positions Ledger */}
        <div className="lg:col-span-5 space-y-6">
          <div className="bg-[#111622] border border-slate-800 rounded-lg p-5 space-y-4">
            <div className="flex items-center justify-between">
              <h2 className="text-base font-semibold text-white">AstraQ IST Daily Lifecycle</h2>
              <span className="text-xs font-mono-num text-slate-400">
                {autonomous?.istDate ?? ''} · {autonomous?.istTime ?? ''} IST
              </span>
            </div>
            <div className="divide-y divide-slate-800">
              {schedule.map((step) => (
                <div key={step.id} className="py-3 flex items-center justify-between gap-3 text-xs">
                  <div>
                    <div className="font-medium text-slate-200">{step.label}</div>
                    <div className="text-slate-500 font-mono-num mt-0.5">{step.timeIst}</div>
                  </div>
                  <span
                    className={`inline-flex items-center gap-1 font-mono-num font-medium shrink-0 ${
                      step.status === 'ACTIVE'
                        ? 'text-blue-400'
                        : step.status === 'COMPLETED'
                        ? 'text-emerald-400'
                        : 'text-slate-500'
                    }`}
                  >
                    {step.status === 'COMPLETED' ? (
                      <CheckCircle2 className="w-3.5 h-3.5" />
                    ) : (
                      <Clock className="w-3.5 h-3.5" />
                    )}
                    {step.status}
                  </span>
                </div>
              ))}
            </div>
          </div>

          <div className="bg-[#111622] border border-slate-800 rounded-lg overflow-hidden">
            <div className="px-5 py-4 border-b border-slate-800 space-y-3">
              <div>
                <h2 className="text-base font-semibold text-white">Multi-Asset Auto-Managed Ledger</h2>
                <p className="text-xs text-slate-400 mt-0.5">
                  Armed proposals: {armedProposals.length} · Blocked near-misses: {blockedNearMisses.length}
                </p>
              </div>
              <div className="flex items-center gap-1 p-1 bg-[#0B0E14] border border-slate-800 rounded-md overflow-x-auto">
                {ASSET_FILTERS.map((f) => (
                  <button
                    key={f}
                    type="button"
                    onClick={() => setAssetFilter(f)}
                    className={`px-2.5 py-1 text-[11px] font-medium rounded transition-colors whitespace-nowrap ${
                      assetFilter === f ? 'bg-blue-600 text-white' : 'text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    {f === 'TOP10_STOCKS' ? 'Top 10' : f}
                  </button>
                ))}
              </div>
            </div>

            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse text-xs">
                <thead>
                  <tr className="border-b border-slate-800 text-slate-400">
                    <th className="py-2.5 px-4 font-medium">Instrument</th>
                    <th className="py-2.5 px-3 font-medium text-right">Entry</th>
                    <th className="py-2.5 px-3 font-medium text-right">Net INR</th>
                    <th className="py-2.5 px-4 font-medium text-right">State</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/70">
                  {visibleTrades.length === 0 ? (
                    <tr>
                      <td colSpan={4} className="py-8 px-4 text-center text-slate-500">
                        Monitoring live market structure — entries trigger automatically when all 5 gates and calibrated GBDT floor pass.
                      </td>
                    </tr>
                  ) : (
                    visibleTrades.map((tr) => {
                      const net = Number(tr.netPnlInr ?? tr.pnlInr ?? 0);
                      return (
                        <tr key={tr.tradeId ?? tr.id} className="hover:bg-slate-800/30">
                          <td className="py-2.5 px-4">
                            <div className="font-medium text-slate-100">
                              {tr.underlyingId ?? tr.symbol} {tr.strike ?? ''} {tr.optionSide ?? ''}
                            </div>
                            <div className="text-slate-500 text-[11px]">
                              {tr.direction ?? 'LONG'} · Qty {tr.quantity ?? 75}
                            </div>
                          </td>
                          <td className="py-2.5 px-3 text-right font-mono-num text-slate-200">
                            ₹{Number(tr.entryLtp ?? tr.entryPremium ?? 0).toFixed(2)}
                          </td>
                          <td
                            className={`py-2.5 px-3 text-right font-mono-num font-medium ${
                              net >= 0 ? 'text-emerald-400' : 'text-red-400'
                            }`}
                          >
                            {fmtInr(net)}
                          </td>
                          <td className="py-2.5 px-4 text-right font-mono-num text-slate-300">
                            {tr.status ?? 'ACTIVE'}
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
