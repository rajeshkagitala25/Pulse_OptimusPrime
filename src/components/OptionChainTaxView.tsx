import React, { useEffect, useState } from 'react';
import { Download, FileSpreadsheet } from 'lucide-react';
import type { OptionChainRow, TaxSummaryReport } from '../lib/quant.ts';

interface OptionChainPayload {
  spotPrice: number;
  indiaVix: number;
  atmStrike: number;
  rows: OptionChainRow[];
  updatedAt: string;
}

function fmtInr(val: number): string {
  const sign = val >= 0 ? '+' : '-';
  return `${sign}₹${Math.abs(val).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;
}

export const OptionChainTaxView: React.FC = () => {
  const [chain, setChain] = useState<OptionChainPayload | null>(null);
  const [taxReport, setTaxReport] = useState<TaxSummaryReport | null>(null);

  useEffect(() => {
    let active = true;
    const loadData = async () => {
      try {
        const [cRes, tRes] = await Promise.all([
          fetch('/api/v3/option-chain'),
          fetch('/api/v3/tax-report'),
        ]);
        if (!active) return;
        if (cRes.ok) setChain(await cRes.json());
        if (tRes.ok) {
          const tData = await tRes.json();
          setTaxReport(tData.report ?? null);
        }
      } catch {
        // silent background poll retry
      }
    };
    void loadData();
    const timer = setInterval(() => {
      void loadData();
    }, 10_000);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, []);

  return (
    <div className="space-y-8">
      {/* Header */}
      <div className="flex flex-wrap items-end justify-between gap-4 border-b border-slate-800 pb-5">
        <div>
          <h1 className="text-2xl font-semibold text-white tracking-tight">
            NIFTY Option Chain Matrix & Indian F&O Tax Ledger
          </h1>
          <p className="text-sm text-slate-400 mt-1">
            Auto-updating Black-Scholes Greeks & Section 44AB / ITR-3 non-speculative F&O business tax summary
          </p>
        </div>
        <a
          href="/api/reports/eod-v3.xlsx"
          className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium bg-[#161C2C] hover:bg-slate-800 text-slate-200 border border-slate-700 rounded-md transition-colors whitespace-nowrap"
        >
          <Download className="w-3.5 h-3.5" />
          Export EOD Workbook (.xlsx)
        </a>
      </div>

      {/* Live Black-Scholes Option Chain Matrix */}
      <div className="bg-[#111622] border border-slate-800 rounded-lg overflow-hidden">
        <div className="px-5 py-4 border-b border-slate-800 flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-base font-semibold text-white">Live NIFTY Option Chain & Greeks</h2>
            <p className="text-xs text-slate-400 mt-0.5 font-mono-num">
              Spot {chain ? chain.spotPrice.toFixed(2) : '—'} · ATM {chain ? chain.atmStrike : '—'} · India VIX{' '}
              {chain ? chain.indiaVix.toFixed(2) : '—'} · Auto-syncing every 10s
            </p>
          </div>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse text-xs font-mono-num">
            <thead>
              <tr className="border-b border-slate-800 text-slate-400">
                <th className="py-2.5 px-3 text-right">CE OI</th>
                <th className="py-2.5 px-3 text-right">CE Theta</th>
                <th className="py-2.5 px-3 text-right">CE Delta</th>
                <th className="py-2.5 px-3 text-right text-emerald-400">CE LTP</th>
                <th className="py-2.5 px-4 text-center text-white">Strike</th>
                <th className="py-2.5 px-3 text-left text-red-400">PE LTP</th>
                <th className="py-2.5 px-3 text-left">PE Delta</th>
                <th className="py-2.5 px-3 text-left">PE Theta</th>
                <th className="py-2.5 px-3 text-left">PE OI</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/70">
              {(chain?.rows ?? []).map((r) => (
                <tr key={r.strike} className={r.isAtm ? 'bg-blue-950/30' : 'hover:bg-slate-800/30'}>
                  <td className="py-2.5 px-3 text-right text-slate-400">{(r.ce.oi / 1000).toFixed(0)}k</td>
                  <td className="py-2.5 px-3 text-right text-slate-400">{r.ce.theta.toFixed(2)}</td>
                  <td className="py-2.5 px-3 text-right text-slate-200">{r.ce.delta.toFixed(2)}</td>
                  <td className="py-2.5 px-3 text-right font-medium text-emerald-400">₹{r.ce.premium.toFixed(2)}</td>
                  <td className="py-2.5 px-4 text-center font-semibold text-white">
                    {r.strike}
                    {r.isAtm ? ' · ATM' : ''}
                  </td>
                  <td className="py-2.5 px-3 text-left font-medium text-red-400">₹{r.pe.premium.toFixed(2)}</td>
                  <td className="py-2.5 px-3 text-left text-slate-200">{r.pe.delta.toFixed(2)}</td>
                  <td className="py-2.5 px-3 text-left text-slate-400">{r.pe.theta.toFixed(2)}</td>
                  <td className="py-2.5 px-3 text-left text-slate-400">{(r.pe.oi / 1000).toFixed(0)}k</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      {/* Indian F&O Tax Summary (ITR-3 / Section 44AB) */}
      {taxReport && (
        <div className="bg-[#111622] border border-slate-800 rounded-lg p-5 space-y-5">
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-800 pb-4">
            <div className="flex items-center gap-2">
              <FileSpreadsheet className="w-4 h-4 text-blue-400" />
              <div>
                <h2 className="text-base font-semibold text-white">
                  Indian F&O Tax Report ({taxReport.financialYear} · {taxReport.itrForm})
                </h2>
                <p className="text-xs text-slate-400 mt-0.5">{taxReport.classification}</p>
              </div>
            </div>
            <span
              className={`text-xs font-mono-num font-medium ${
                taxReport.auditRequired ? 'text-amber-400' : 'text-emerald-400'
              }`}
            >
              {taxReport.auditRequired ? 'Sec 44AB Tax Audit Required' : 'Below ₹10 Cr Digital Audit Threshold'}
            </span>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4 font-mono-num">
            <div className="bg-[#0B0E14] border border-slate-800 rounded-md p-4">
              <div className="text-xs text-slate-400 font-sans">ICAI F&O Turnover</div>
              <div className="text-xl font-semibold text-white mt-1">
                ₹{taxReport.fnoTurnoverInr.toLocaleString('en-IN')}
              </div>
              <div className="text-[11px] text-slate-500 mt-1">{taxReport.totalTrades} closed legs</div>
            </div>

            <div className="bg-[#0B0E14] border border-slate-800 rounded-md p-4">
              <div className="text-xs text-slate-400 font-sans">Gross Realized P&L</div>
              <div
                className={`text-xl font-semibold mt-1 ${
                  taxReport.netRealizedPnlInr >= 0 ? 'text-emerald-400' : 'text-red-400'
                }`}
              >
                {fmtInr(taxReport.netRealizedPnlInr)}
              </div>
              <div className="text-[11px] text-slate-500 mt-1">
                Win ₹{taxReport.grossProfitInr.toLocaleString('en-IN')} · Loss ₹{taxReport.grossLossInr.toLocaleString('en-IN')}
              </div>
            </div>

            <div className="bg-[#0B0E14] border border-slate-800 rounded-md p-4">
              <div className="text-xs text-slate-400 font-sans">Statutory F&O Expenses</div>
              <div className="text-xl font-semibold text-amber-300 mt-1">
                ₹{taxReport.totalExpensesInr.toLocaleString('en-IN')}
              </div>
              <div className="text-[11px] text-slate-500 mt-1">
                STT ₹{taxReport.totalStt} · Brk ₹{taxReport.totalBrokerage} · GST ₹{taxReport.totalGst}
              </div>
            </div>

            <div className="bg-[#0B0E14] border border-slate-800 rounded-md p-4">
              <div className="text-xs text-slate-400 font-sans">Net Taxable Income</div>
              <div
                className={`text-xl font-semibold mt-1 ${
                  taxReport.netTaxableBusinessIncome >= 0 ? 'text-emerald-400' : 'text-red-400'
                }`}
              >
                {fmtInr(taxReport.netTaxableBusinessIncome)}
              </div>
              <div className="text-[11px] text-slate-500 mt-1">Deductible under Sec 37(1)</div>
            </div>
          </div>

          <p className="text-xs text-slate-400">{taxReport.auditReason}</p>
        </div>
      )}
    </div>
  );
};
