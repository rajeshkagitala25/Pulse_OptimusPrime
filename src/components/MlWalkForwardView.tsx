import React, { useMemo, useState } from 'react';
import {
  Bar,
  BarChart,
  CartesianGrid,
  Legend,
  Line,
  LineChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import { BrainCircuit, CheckCircle2, Sparkles } from 'lucide-react';
import type { AutonomousDaemonStatus } from '../lib/autonomousDaemon.ts';
import type {
  AutoEodGuardrailState,
  GbdtFeatureImportance,
  PlattCalibrationParams,
  SpecialistBModelState,
  WalkForwardBenchmarkReport,
} from '../lib/hybridBrainTypes.ts';
import { FeatureCorrelationMatrix } from './FeatureCorrelationMatrix.tsx';
import { HyperparameterTunerDebugger } from './HyperparameterTunerDebugger.tsx';

interface MlWalkForwardViewProps {
  mlSummary: {
    modelId: string;
    version: number;
    specialistA: {
      numTrees: number;
      maxDepth: number;
      learningRate: number;
      l2Lambda: number;
      minChildWeight: number;
      trainedSamples: number;
      effectiveRecencyWeightSum: number;
      serializedBytes: number;
      topFeatures: GbdtFeatureImportance[];
    };
    specialistB: SpecialistBModelState;
    platt: PlattCalibrationParams;
    guardrail: AutoEodGuardrailState;
    walkForward: WalkForwardBenchmarkReport;
  };
  autonomous: AutonomousDaemonStatus | null;
}

function fmtInr(val: number): string {
  const sign = val >= 0 ? '+' : '-';
  return `${sign}₹${Math.abs(val).toLocaleString('en-IN', { maximumFractionDigits: 0 })}`;
}

export const MlWalkForwardView: React.FC<MlWalkForwardViewProps> = ({
  mlSummary,
  autonomous,
}) => {
  const [activeSubTab, setActiveSubTab] = useState<'walkforward' | 'correlation' | 'diagnostics'>(
    'walkforward'
  );

  const wf = mlSummary.walkForward;

  const featureBarData = useMemo(
    () =>
      mlSummary.specialistA.topFeatures.slice(0, 10).map((f) => ({
        name: f.featureName.replace('_norm', ''),
        gainPct: Number(f.gainSharePct.toFixed(1)),
      })),
    [mlSummary.specialistA.topFeatures]
  );

  return (
    <div className="space-y-8">
      {/* Page Header (Zero manual retrain buttons — 100% Autonomous ML) */}
      <div className="flex flex-wrap items-end justify-between gap-4 border-b border-slate-800 pb-5">
        <div>
          <h1 className="text-2xl font-semibold text-white tracking-tight">
            AstraQ Two-Specialist GBDT & Walk-Forward
          </h1>
          <p className="text-sm text-slate-400 mt-1">
            Specialist A ({mlSummary.specialistA.numTrees} depth-{mlSummary.specialistA.maxDepth} trees ·{' '}
            {(mlSummary.specialistA.serializedBytes / 1024).toFixed(1)} KB) + Specialist B (9 live option-chain features ·{' '}
            {Math.round(mlSummary.specialistB.activeBlendWeight * 100)}% blend) + Platt calibration
          </p>
        </div>

        <div className="text-xs font-mono-num text-emerald-400 flex items-center gap-1.5">
          <BrainCircuit className="w-4 h-4" />
          Self-Training Active · 15:31 IST + Live Trade Incremental
        </div>
      </div>

      {/* Autonomous Self-Training Status Banner */}
      <div className="bg-[#111622] border border-slate-800 rounded-lg p-4 space-y-2.5 text-xs">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="space-y-0.5">
            <div className="font-medium text-white">AstraQ Self-Training & Rollback Guardrail</div>
            <div className="text-slate-400">
              {autonomous?.lastMlTrainOutcome ??
                `Champion v${mlSummary.version} validated across ${wf.foldsCount} rolling unseen OOS folds.`}
            </div>
          </div>
          <div className="text-right font-mono-num text-slate-400">
            <div>Schedule: {autonomous?.nextAutoTrainSchedule ?? 'Daily 15:31 IST'}</div>
            <div className="text-slate-500 mt-0.5">
              Specialist B Live Samples: {mlSummary.specialistB.totalMicrostructureSamples} (Blend{' '}
              {Math.round(mlSummary.specialistB.activeBlendWeight * 100)}%)
            </div>
          </div>
        </div>
        {autonomous?.latestGeminiReflection && (
          <div className="pt-2.5 border-t border-slate-800 text-slate-300 flex items-start gap-2">
            <Sparkles className="w-3.5 h-3.5 text-blue-400 shrink-0 mt-0.5" />
            <span>{autonomous.latestGeminiReflection}</span>
          </div>
        )}
      </div>

      {/* 4-Column Head-to-Head Champion vs Challenger Metrics */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        <div className="bg-[#111622] border border-slate-800 rounded-lg p-5">
          <div className="text-xs text-slate-400">OOS Net Profit Factor</div>
          <div className="text-2xl font-semibold font-mono-num text-emerald-400 mt-1.5">
            {wf.aggregateGbdt.netProfitFactor.toFixed(2)}
          </div>
          <div className="text-xs text-slate-500 font-mono-num mt-2">
            Linear v9: {wf.aggregateLinearV9.netProfitFactor.toFixed(2)} (
            {wf.deltaVsLinearV9.netProfitFactorDelta >= 0 ? '+' : ''}
            {wf.deltaVsLinearV9.netProfitFactorDelta.toFixed(2)})
          </div>
        </div>

        <div className="bg-[#111622] border border-slate-800 rounded-lg p-5">
          <div className="text-xs text-slate-400">OOS ROC-AUC & Brier</div>
          <div className="text-2xl font-semibold font-mono-num text-white mt-1.5">
            {wf.aggregateGbdt.rocAuc.toFixed(3)}
          </div>
          <div className="text-xs text-slate-500 font-mono-num mt-2">
            Brier {wf.aggregateGbdt.brierScore.toFixed(4)} vs v9 {wf.aggregateLinearV9.brierScore.toFixed(4)}
          </div>
        </div>

        <div className="bg-[#111622] border border-slate-800 rounded-lg p-5">
          <div className="text-xs text-slate-400">Net-After-Charges Expectancy</div>
          <div
            className={`text-2xl font-semibold font-mono-num mt-1.5 ${
              wf.aggregateGbdt.netExpectancyInr >= 0 ? 'text-emerald-400' : 'text-red-400'
            }`}
          >
            {fmtInr(wf.aggregateGbdt.netExpectancyInr)}/tr
          </div>
          <div className="text-xs text-slate-500 font-mono-num mt-2">
            Total Net {fmtInr(wf.aggregateGbdt.totalNetPnlInr)} · {wf.aggregateGbdt.approvals} OOS trades
          </div>
        </div>

        <div className="bg-[#111622] border border-slate-800 rounded-lg p-5">
          <div className="text-xs text-slate-400">Monte Carlo 95th-Pct Max DD</div>
          <div className="text-2xl font-semibold font-mono-num text-amber-400 mt-1.5">
            ₹{wf.monteCarlo.p95MaxDrawdownInr.toLocaleString('en-IN')}
          </div>
          <div className="text-xs text-slate-500 font-mono-num mt-2">
            {wf.monteCarlo.p95MaxDrawdownPct.toFixed(2)}% of capital · {wf.monteCarlo.simulations.toLocaleString()} shuffles
          </div>
        </div>
      </div>

      {/* ML Read-Only Diagnostic Sub-Views */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-800 pb-3">
        <div className="flex items-center gap-1 p-1 bg-[#111622] border border-slate-800 rounded-md">
          {(
            [
              { id: 'walkforward', label: 'Walk-Forward Overview' },
              { id: 'correlation', label: 'Feature Correlation Matrix' },
              { id: 'diagnostics', label: 'AstraQ Model Diagnostics' },
            ] as const
          ).map((tab) => (
            <button
              key={tab.id}
              type="button"
              onClick={() => setActiveSubTab(tab.id)}
              className={`px-3.5 py-1.5 text-xs font-medium rounded transition-colors whitespace-nowrap shrink-0 ${
                activeSubTab === tab.id
                  ? 'bg-blue-600 text-white'
                  : 'text-slate-400 hover:text-slate-100'
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>
        <div className="text-xs text-slate-400 font-mono-num">
          Champion v{mlSummary.version} · {mlSummary.specialistA.numTrees}T / d{mlSummary.specialistA.maxDepth} / lr{' '}
          {mlSummary.specialistA.learningRate} / λ {mlSummary.specialistA.l2Lambda}
        </div>
      </div>

      {activeSubTab === 'correlation' && (
        <FeatureCorrelationMatrix modelVersion={mlSummary.version} />
      )}

      {activeSubTab === 'diagnostics' && (
        <HyperparameterTunerDebugger
          championParams={{
            numTrees: mlSummary.specialistA.numTrees,
            maxDepth: mlSummary.specialistA.maxDepth,
            learningRate: mlSummary.specialistA.learningRate,
            l2Lambda: mlSummary.specialistA.l2Lambda,
            minChildWeight: mlSummary.specialistA.minChildWeight,
            serializedBytes: mlSummary.specialistA.serializedBytes,
          }}
          autoDiagnostics={autonomous?.latestAutoDiagnostics ?? null}
        />
      )}

      {activeSubTab === 'walkforward' && (
        <div className="space-y-8">
          {/* Equity Curve + 35-Feature Gain Importance */}
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
            <div className="lg:col-span-7 bg-[#111622] border border-slate-800 rounded-lg p-5 space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <h2 className="text-base font-semibold text-white">
                    Rolling Walk-Forward OOS Equity Curve ({wf.foldsCount} Folds)
                  </h2>
                  <p className="text-xs text-slate-400 mt-0.5">
                    24-month training window → next 3-month unseen OOS fold · Net INR after STT, brokerage & GST
                  </p>
                </div>
              </div>

              <div className="h-64 w-full">
                <ResponsiveContainer width="100%" height="100%">
                  <LineChart data={wf.monteCarlo.equityCurveSamples} margin={{ top: 6, right: 12, left: 0, bottom: 0 }}>
                    <CartesianGrid stroke="#1E293B" strokeDasharray="3 3" vertical={false} />
                    <XAxis dataKey="tradeIndex" tick={{ fill: '#94A3B8', fontSize: 10 }} axisLine={false} tickLine={false} />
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
                    <Line type="monotone" dataKey="gbdtNetInr" name="GBDT v2 Net INR" stroke="#2563EB" strokeWidth={2} dot={false} />
                    <Line type="monotone" dataKey="linearV9NetInr" name="Linear v9 Net INR" stroke="#94A3B8" strokeWidth={1.5} strokeDasharray="4 4" dot={false} />
                    <Line type="monotone" dataKey="grossInr" name="GBDT Gross INR" stroke="#10B981" strokeWidth={1.25} dot={false} />
                  </LineChart>
                </ResponsiveContainer>
              </div>
            </div>

            <div className="lg:col-span-5 bg-[#111622] border border-slate-800 rounded-lg p-5 space-y-4">
              <div>
                <h2 className="text-base font-semibold text-white">Specialist A Top Feature Gain</h2>
                <p className="text-xs text-slate-400 mt-0.5">
                  26 price/time/structural/VIX features · Exponential recency decay exp(-age / 1.8)
                </p>
              </div>
              <div className="h-64 w-full">
                <ResponsiveContainer width="100%" height="100%">
                  <BarChart data={featureBarData} layout="vertical" margin={{ top: 0, right: 16, left: 16, bottom: 0 }}>
                    <CartesianGrid stroke="#1E293B" strokeDasharray="3 3" horizontal={false} />
                    <XAxis type="number" tick={{ fill: '#94A3B8', fontSize: 10 }} axisLine={false} tickLine={false} />
                    <YAxis
                      type="category"
                      dataKey="name"
                      width={108}
                      tick={{ fill: '#CBD5E1', fontSize: 10 }}
                      axisLine={false}
                      tickLine={false}
                    />
                    <Tooltip
                      contentStyle={{
                        backgroundColor: '#0B0E14',
                        borderColor: '#334155',
                        fontSize: '12px',
                        borderRadius: '6px',
                      }}
                    />
                    <Bar dataKey="gainPct" name="Gain %" fill="#2563EB" radius={[0, 3, 3, 0]} />
                  </BarChart>
                </ResponsiveContainer>
              </div>
            </div>
          </div>

          {/* Two-Specialist Architecture & Champion-Challenger Auto-Promotion Gate */}
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
            <div className="lg:col-span-7 bg-[#111622] border border-slate-800 rounded-lg p-5 space-y-4">
              <div>
                <h2 className="text-base font-semibold text-white">Two-Specialist Automatic Meta-Blending</h2>
                <p className="text-xs text-slate-400 mt-0.5">
                  Automatically combines Specialist A (5-year structural GBDT) with Specialist B (live option-chain microstructure) and Platt probability calibration on every AstraQ scan cycle.
                </p>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 text-xs font-mono-num">
                <div className="bg-[#0B0E14] border border-slate-800 rounded-md p-3.5">
                  <div className="text-slate-500 font-sans">Specialist A (GBDT)</div>
                  <div className="text-lg font-semibold text-white mt-1">
                    {Math.round((1 - mlSummary.specialistB.activeBlendWeight) * 100)}% weight
                  </div>
                  <div className="text-slate-400 text-[11px] mt-1">
                    {mlSummary.specialistA.trainedSamples.toLocaleString()} samples · 26 structural features
                  </div>
                </div>
                <div className="bg-[#0B0E14] border border-slate-800 rounded-md p-3.5">
                  <div className="text-slate-500 font-sans">Specialist B (Microstructure)</div>
                  <div className="text-lg font-semibold text-blue-300 mt-1">
                    {Math.round(mlSummary.specialistB.activeBlendWeight * 100)}% weight
                  </div>
                  <div className="text-slate-400 text-[11px] mt-1">
                    {mlSummary.specialistB.liveSamplesCount} live + {mlSummary.specialistB.shadowVetoSamplesCount} shadow vetoes
                  </div>
                </div>
                <div className="bg-[#0B0E14] border border-slate-800 rounded-md p-3.5">
                  <div className="text-slate-500 font-sans">Platt Calibration</div>
                  <div className="text-lg font-semibold text-emerald-400 mt-1">
                    {mlSummary.platt.calibratedBrierAfter.toFixed(4)} Brier
                  </div>
                  <div className="text-slate-400 text-[11px] mt-1">
                    a={mlSummary.platt.a.toFixed(2)} · b={mlSummary.platt.b.toFixed(2)} (raw {mlSummary.platt.rawBrierBefore.toFixed(4)})
                  </div>
                </div>
              </div>
            </div>

            {/* Champion-Challenger Promotion Gate */}
            <div className="lg:col-span-5 bg-[#111622] border border-slate-800 rounded-lg p-5 space-y-4">
              <div className="flex items-center justify-between">
                <h2 className="text-base font-semibold text-white">Auto Champion–Challenger Gate</h2>
                <span
                  className={`inline-flex items-center gap-1 text-xs font-mono-num font-medium ${
                    wf.promotionGate.passed ? 'text-emerald-400' : 'text-amber-400'
                  }`}
                >
                  {wf.promotionGate.passed && <CheckCircle2 className="w-3.5 h-3.5" />}
                  {wf.promotionGate.verdict}
                </span>
              </div>
              <div className="space-y-2 text-xs text-slate-300">
                {wf.promotionGate.reasons.map((r, i) => (
                  <div key={i} className="bg-[#0B0E14] border border-slate-800 rounded px-3 py-2">
                    {r}
                  </div>
                ))}
              </div>
            </div>
          </div>

          {/* 12+ Rolling Walk-Forward OOS Folds Table */}
          <div className="bg-[#111622] border border-slate-800 rounded-lg overflow-hidden">
            <div className="px-5 py-4 border-b border-slate-800 flex items-center justify-between">
              <h2 className="text-base font-semibold text-white">Rolling 24m → 3m Walk-Forward OOS Folds</h2>
              <span className="text-xs text-slate-400">
                {wf.corpusSamples.toLocaleString()} historical setups · Zero look-ahead leakage
              </span>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse text-xs">
                <thead>
                  <tr className="border-b border-slate-800 text-slate-400">
                    <th className="py-2.5 px-4 font-medium">Fold</th>
                    <th className="py-2.5 px-3 font-medium">Test OOS Window</th>
                    <th className="py-2.5 px-3 font-medium text-right">GBDT Trades</th>
                    <th className="py-2.5 px-3 font-medium text-right">GBDT Net PF</th>
                    <th className="py-2.5 px-3 font-medium text-right">Linear v9 PF</th>
                    <th className="py-2.5 px-3 font-medium text-right">GBDT AUC</th>
                    <th className="py-2.5 px-4 font-medium text-right">GBDT Net Exp</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/70">
                  {wf.folds.map((f) => (
                    <tr key={f.foldIndex} className="hover:bg-slate-800/30">
                      <td className="py-2.5 px-4 font-mono-num text-slate-300">F{f.foldIndex}</td>
                      <td className="py-2.5 px-3 font-mono-num text-slate-200">
                        {f.testStartDate} → {f.testEndDate}
                      </td>
                      <td className="py-2.5 px-3 text-right font-mono-num text-slate-300">
                        {f.gbdtApprovals} ({f.gbdtWinRatePct}%)
                      </td>
                      <td
                        className={`py-2.5 px-3 text-right font-mono-num font-medium ${
                          f.gbdtNetProfitFactor >= f.linearV9NetProfitFactor ? 'text-emerald-400' : 'text-amber-400'
                        }`}
                      >
                        {f.gbdtNetProfitFactor.toFixed(2)}
                      </td>
                      <td className="py-2.5 px-3 text-right font-mono-num text-slate-400">
                        {f.linearV9NetProfitFactor.toFixed(2)}
                      </td>
                      <td className="py-2.5 px-3 text-right font-mono-num text-slate-200">
                        {f.gbdtRocAuc.toFixed(3)}
                      </td>
                      <td
                        className={`py-2.5 px-4 text-right font-mono-num ${
                          f.gbdtNetExpectancyInr >= 0 ? 'text-emerald-400' : 'text-red-400'
                        }`}
                      >
                        {fmtInr(f.gbdtNetExpectancyInr)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
