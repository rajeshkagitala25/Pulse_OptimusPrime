import React, { useEffect, useMemo, useState } from 'react';
import { ChevronDown, ChevronRight, Download } from 'lucide-react';
import type { OrchestratorAssetQuote } from '../lib/autonomousDaemon.ts';

interface SimpleMarketsViewProps {
  universe: OrchestratorAssetQuote[];
  recorderBarsToday: number;
  recorderQualifiedDays: number;
  wsFeed?: {
    mode: string;
    connected: boolean;
    liveDataActive?: boolean;
    liveInstrumentsCount?: number;
    marketClosedPaused?: boolean;
    nextResumeIstLabel?: string | null;
    transportNotice?: string | null;
    lastError?: string | null;
  } | null;
}

type AssetTabFilter = 'ALL' | 'INDICES' | 'TOP10';

interface OptionChainRow {
  strike: number;
  callLtp: number;
  callOi: number;
  callDelta: number;
  putLtp: number;
  putOi: number;
  putDelta: number;
}

interface OptionChainPayload {
  spotPrice: number;
  indiaVix: number;
  atmStrike: number;
  pcr: number;
  maxPain: number;
  expiryLabel: string;
  rows: OptionChainRow[];
}

function getAssetStatusTone(status: OrchestratorAssetQuote['status']): string {
  switch (status) {
    case 'Trailing SL':
      return 'text-emerald-400';
    case 'Executing':
      return 'text-blue-400';
    case 'Filtered':
      return 'text-amber-400';
    default:
      return 'text-slate-400';
  }
}

export const SimpleMarketsView: React.FC<SimpleMarketsViewProps> = ({
  universe,
  recorderBarsToday,
  recorderQualifiedDays,
  wsFeed,
}) => {
  const [filter, setFilter] = useState<AssetTabFilter>('ALL');
  const [showChain, setShowChain] = useState<boolean>(false);
  const [chain, setChain] = useState<OptionChainPayload | null>(null);

  useEffect(() => {
    if (!showChain) return;
    let active = true;

    const loadChain = async () => {
      if (typeof document !== 'undefined' && document.hidden) return;
      try {
        const res = await fetch('/api/v3/option-chain');
        if (!res.ok) return;
        const data = (await res.json()) as OptionChainPayload;
        if (active) setChain(data);
      } catch {
        // Silent retry on next interval
      }
    };

    void loadChain();
    const timer = setInterval(() => {
      void loadChain();
    }, 10_000);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [showChain]);

  const filteredAssets = useMemo(() => {
    if (filter === 'INDICES') return universe.filter((a) => a.group !== 'TOP10');
    if (filter === 'TOP10') return universe.filter((a) => a.group === 'TOP10');
    return universe;
  }, [universe, filter]);

  const atmSlice = useMemo(() => {
    if (!chain || !Array.isArray(chain.rows)) return [];
    const atmIdx = chain.rows.findIndex((r) => r.strike === chain.atmStrike);
    if (atmIdx === -1) return chain.rows.slice(0, 5);
    const start = Math.max(0, atmIdx - 2);
    return chain.rows.slice(start, start + 5);
  }, [chain]);

  return (
    <div className="space-y-8">
      {/* Main 13-Asset Watchlist */}
      <section className="bg-[#10141E] border border-slate-800/80 rounded-xl overflow-hidden">
        <div className="px-6 py-5 border-b border-slate-800/80 flex flex-wrap items-center justify-between gap-4">
          <div>
            <h1 className="text-xl font-semibold text-white tracking-tight">
              Orchestrated Markets
            </h1>
            <p className="text-xs text-slate-400 mt-1">
              {wsFeed?.marketClosedPaused
                ? `Market Closed · Upstox Paused (08:30–15:50 IST trading days only). Showing last real closing prices from PostgreSQL${wsFeed.nextResumeIstLabel ? ` · Resumes ${wsFeed.nextResumeIstLabel}` : ''}.`
                : wsFeed?.liveDataActive
                ? `Streaming real-time Upstox quotes across ${wsFeed.liveInstrumentsCount ?? 13} instruments (active in Paper & Live modes).`
                : 'NIFTY 50, BANK NIFTY, BSE SENSEX, and Top 10 NSE stocks scanned continuously by the AstraQ AI model.'}
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-3">
            <div className="inline-flex items-center gap-1 bg-[#090B10] border border-slate-800 rounded-lg p-1">
              {(
                [
                  { id: 'ALL', label: `All (${universe.length})` },
                  { id: 'INDICES', label: 'Indices (3)' },
                  { id: 'TOP10', label: 'Top 10 Stocks' },
                ] as const
              ).map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => setFilter(opt.id)}
                  className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap ${
                    filter === opt.id
                      ? 'bg-[#1B2336] text-white'
                      : 'text-slate-400 hover:text-slate-200'
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </div>

            <a
              href="/api/reports/eod-v3.xlsx"
              className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-slate-200 bg-[#161D2D] hover:bg-slate-800 border border-slate-700/80 rounded-lg transition-colors whitespace-nowrap"
            >
              <Download className="w-3.5 h-3.5 text-slate-400" />
              EOD Excel
            </a>
          </div>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="border-b border-slate-800/80 text-[11px] uppercase tracking-wider text-slate-500">
                <th className="py-3 pl-6 pr-3 font-medium">Instrument</th>
                <th className="py-3 px-3 font-medium">Cycle</th>
                <th className="py-3 px-3 font-medium text-right">Live Spot</th>
                <th className="py-3 px-3 font-medium text-right">ATM Strike</th>
                <th className="py-3 px-3 font-medium text-right">Lot Size</th>
                <th className="py-3 px-3 font-medium text-right">AstraQ Score</th>
                <th className="py-3 px-3 font-medium text-center">Bias</th>
                <th className="py-3 pl-3 pr-6 font-medium text-right">Orchestrator</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/60 text-xs">
              {filteredAssets.map((asset) => (
                <tr key={asset.id} className="hover:bg-[#141A28] transition-colors">
                  <td className="py-3.5 pl-6 pr-3 whitespace-nowrap">
                    <div className="font-semibold text-white">{asset.symbol}</div>
                    <div className="text-[11px] text-slate-500 mt-0.5">
                      {asset.activeContract ? asset.activeContract : asset.name}
                    </div>
                  </td>
                  <td className="py-3.5 px-3 text-slate-400 whitespace-nowrap">
                    {asset.expiryCycle}
                  </td>
                  <td className="py-3.5 px-3 text-right font-mono-num whitespace-nowrap">
                    <div className="text-slate-100">
                      {asset.spotPrice > 0
                        ? asset.spotPrice.toLocaleString('en-IN', {
                            minimumFractionDigits: 1,
                            maximumFractionDigits: 1,
                          })
                        : '—'}
                    </div>
                    {typeof asset.dayChangePct === 'number' && asset.isLiveQuote && asset.spotPrice > 0 && (
                      <div
                        className={`text-[10px] mt-0.5 ${
                          asset.dayChangePct > 0
                            ? 'text-emerald-400'
                            : asset.dayChangePct < 0
                            ? 'text-rose-400'
                            : 'text-slate-500'
                        }`}
                      >
                        {asset.dayChangePct > 0 ? '+' : ''}
                        {asset.dayChangePct.toFixed(2)}%
                      </div>
                    )}
                  </td>
                  <td className="py-3.5 px-3 text-right font-mono-num text-slate-300 whitespace-nowrap">
                    {asset.atmStrike > 0 ? asset.atmStrike.toLocaleString('en-IN') : '—'}
                  </td>
                  <td className="py-3.5 px-3 text-right font-mono-num text-slate-400 whitespace-nowrap">
                    {asset.lotSize}
                  </td>
                  <td className="py-3.5 px-3 text-right font-mono-num whitespace-nowrap">
                    <span
                      className={
                        asset.mlScorePct >= 66
                          ? 'text-emerald-400 font-semibold'
                          : asset.mlScorePct >= 58
                          ? 'text-blue-300'
                          : 'text-slate-400'
                      }
                    >
                      {asset.mlScorePct > 0 ? `${asset.mlScorePct.toFixed(1)}%` : '—'}
                    </span>
                  </td>
                  <td className="py-3.5 px-3 text-center font-mono-num whitespace-nowrap">
                    <span
                      className={
                        asset.bias === 'CE'
                          ? 'text-emerald-400 font-medium'
                          : asset.bias === 'PE'
                          ? 'text-rose-400 font-medium'
                          : 'text-slate-600'
                      }
                    >
                      {asset.bias === 'NEUTRAL' ? '—' : asset.bias}
                    </span>
                  </td>
                  <td className="py-3.5 pl-3 pr-6 text-right whitespace-nowrap">
                    <span className={`font-medium ${getAssetStatusTone(asset.status)}`}>
                      {asset.status}
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      {/* Quiet Collapsible 5-Strike Live NIFTY ATM Option Chain + Recorder Footnote */}
      <section className="bg-[#10141E] border border-slate-800/80 rounded-xl overflow-hidden">
        <button
          type="button"
          onClick={() => setShowChain((prev) => !prev)}
          className="w-full px-6 py-4 flex flex-wrap items-center justify-between gap-4 text-left hover:bg-[#141A28] transition-colors"
        >
          <div className="flex items-center gap-2.5">
            {showChain ? (
              <ChevronDown className="w-4 h-4 text-slate-400" />
            ) : (
              <ChevronRight className="w-4 h-4 text-slate-400" />
            )}
            <span className="text-sm font-medium text-white">
              Live NIFTY ATM Option Chain (5 Strikes)
            </span>
          </div>
          <span className="text-xs text-slate-500 font-mono-num">
            5m Auto-Recorder · {recorderBarsToday} bars today · {recorderQualifiedDays} qualified days
          </span>
        </button>

        {showChain && (
          <div className="border-t border-slate-800/80">
            {!chain ? (
              <div className="px-6 py-8 text-xs text-slate-500 text-center">
                Loading live ATM strikes…
              </div>
            ) : chain.spotPrice <= 0 || atmSlice.length === 0 ? (
              <div className="px-6 py-8 text-xs text-slate-500 text-center">
                Awaiting live Upstox NIFTY 50 quote to derive ATM option strikes.
              </div>
            ) : (
              <>
                <div className="px-6 py-3 bg-[#0B0F17] flex flex-wrap items-center gap-x-6 gap-y-1 text-xs font-mono-num text-slate-400">
                  <span>
                    Spot <strong className="text-white">{chain.spotPrice.toFixed(1)}</strong>
                  </span>
                  <span>
                    VIX <strong className="text-white">{chain.indiaVix.toFixed(2)}</strong>
                  </span>
                  <span>
                    PCR <strong className="text-white">{chain.pcr.toFixed(2)}</strong>
                  </span>
                  <span>
                    Max Pain <strong className="text-white">{chain.maxPain}</strong>
                  </span>
                  <span>
                    Expiry <strong className="text-slate-200">{chain.expiryLabel}</strong>
                  </span>
                </div>

                <div className="overflow-x-auto">
                  <table className="w-full text-xs border-collapse font-mono-num">
                    <thead>
                      <tr className="border-b border-slate-800/80 text-[11px] text-slate-500 uppercase">
                        <th className="py-2.5 pl-6 pr-3 text-right font-medium">CE OI</th>
                        <th className="py-2.5 px-3 text-right font-medium">CE Delta</th>
                        <th className="py-2.5 px-3 text-right font-medium">CE LTP</th>
                        <th className="py-2.5 px-4 text-center font-medium text-slate-300">
                          Strike
                        </th>
                        <th className="py-2.5 px-3 text-left font-medium">PE LTP</th>
                        <th className="py-2.5 px-3 text-left font-medium">PE Delta</th>
                        <th className="py-2.5 pl-3 pr-6 text-left font-medium">PE OI</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-800/50">
                      {atmSlice.map((row) => {
                        const isAtm = row.strike === chain.atmStrike;
                        return (
                          <tr
                            key={row.strike}
                            className={isAtm ? 'bg-blue-950/25' : 'hover:bg-[#141A28]'}
                          >
                            <td className="py-2.5 pl-6 pr-3 text-right text-slate-400">
                              {Math.round(row.callOi / 1000)}k
                            </td>
                            <td className="py-2.5 px-3 text-right text-slate-400">
                              {row.callDelta.toFixed(2)}
                            </td>
                            <td className="py-2.5 px-3 text-right text-emerald-400 font-medium">
                              ₹{row.callLtp.toFixed(1)}
                            </td>
                            <td className="py-2.5 px-4 text-center font-semibold text-white">
                              {row.strike}
                              {isAtm ? ' · ATM' : ''}
                            </td>
                            <td className="py-2.5 px-3 text-left text-rose-400 font-medium">
                              ₹{row.putLtp.toFixed(1)}
                            </td>
                            <td className="py-2.5 px-3 text-left text-slate-400">
                              {row.putDelta.toFixed(2)}
                            </td>
                            <td className="py-2.5 pl-3 pr-6 text-left text-slate-400">
                              {Math.round(row.putOi / 1000)}k
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </>
            )}
          </div>
        )}
      </section>
    </div>
  );
};
