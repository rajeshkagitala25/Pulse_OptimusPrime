import React, { useMemo, useState } from 'react';
import { ChevronDown, ChevronRight } from 'lucide-react';
import {
  CartesianGrid,
  Line,
  LineChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import type { AutonomousDaemonStatus } from '../lib/autonomousDaemon.ts';
import type {
  GbdtFeatureImportance,
  SpecialistBModelState,
  WalkForwardBenchmarkReport,
} from '../lib/hybridBrainTypes.ts';
import { FeatureCorrelationMatrix } from './FeatureCorrelationMatrix.tsx';

interface SimpleMlBrainViewProps {
  mlSummary: {
    modelId: string;
    version: number;
    specialistA: {
      numTrees: number;
      maxDepth: number;
      trainedSamples: number;
      serializedBytes: number;
      topFeatures: GbdtFeatureImportance[];
    };
    specialistB: SpecialistBModelState;
    guardrail: {
      lastRunIstDate: string | null;
      promoted: boolean;
      rolledBack: boolean;
    };
    walkForward: WalkForwardBenchmarkReport;
  };
  autonomous: AutonomousDaemonStatus | null;
}

export const SimpleMlBrainView: React.FC<SimpleMlBrainViewProps> = ({
  mlSummary,
  autonomous,
}) => {
  const [showCorrelation, setShowCorrelation] = useState<boolean>(false);

  const wf = mlSummary.walkForward;
  const gbdt = wf.aggregateGbdt;
  const linear = wf.aggregateLinearV9;

  const equityData = useMemo(() => {
    const raw = wf.monteCarlo?.equityCurveSamples ?? [];
    if (raw.length <= 45) return raw;
    const step = Math.ceil(raw.length / 45);
    return raw.filter((_, idx) => idx % step === 0 || idx === raw.length - 1);
  }, [wf.monteCarlo?.equityCurveSamples]);

  const topDrivers = useMemo(
    () => (mlSummary.specialistA.topFeatures ?? []).slice(0, 8),
    [mlSummary.specialistA.topFeatures]
  );

  const maxImportance = useMemo(
    () => Math.max(1, ...topDrivers.map((d) => d.gainSharePct)),
    [topDrivers]
  );

  return (
    <div className="space-y-8">
      {/* Header + 3 Calm Summary Metrics */}
      <section className="bg-[#10141E] border border-slate-800/80 rounded-xl p-6 sm:p-7">
        <div className="flex flex-wrap items-baseline justify-between gap-4 pb-6 border-b border-slate-800/80">
          <div>
            <h1 className="text-xl font-semibold text-white tracking-tight">
              AstraQ AI Model
            </h1>
            <p className="text-xs text-slate-400 mt-1">
              AstraQ v{mlSummary.version} Two-Specialist GBDT ({mlSummary.specialistA.numTrees} depth-
              {mlSummary.specialistA.maxDepth} trees) + Live Option Microstructure — self-trained automatically with 12-fold OOS rollback protection.
            </p>
          </div>
          <span className="text-xs font-mono-num text-slate-400">
            {(mlSummary.specialistA.serializedBytes / 1024).toFixed(1)} KB Vault ·{' '}
            {mlSummary.specialistA.trainedSamples.toLocaleString('en-IN')} samples
          </span>
        </div>

        <div className="mt-6 grid grid-cols-1 md:grid-cols-3 gap-6">
          <div className="space-y-1.5">
            <div className="text-xs text-slate-400">OOS Net Profit Factor</div>
            <div className="text-3xl font-semibold font-mono-num text-emerald-400">
              {gbdt.netProfitFactor.toFixed(2)}x
            </div>
            <div className="text-xs text-slate-500 font-mono-num">
              vs Linear v9 {linear.netProfitFactor.toFixed(2)}x · {wf.folds.length} OOS folds
            </div>
          </div>

          <div className="space-y-1.5 md:border-l md:border-slate-800/80 md:pl-6">
            <div className="text-xs text-slate-400">OOS ROC-AUC &amp; Calibration</div>
            <div className="text-3xl font-semibold font-mono-num text-white">
              {gbdt.rocAuc.toFixed(3)}
            </div>
            <div className="text-xs text-slate-500 font-mono-num">
              Brier {gbdt.brierScore.toFixed(3)} · P95 DD ₹
              {Math.round(wf.monteCarlo.p95MaxDrawdownInr).toLocaleString('en-IN')}
            </div>
          </div>

          <div className="space-y-1.5 md:border-l md:border-slate-800/80 md:pl-6">
            <div className="text-xs text-slate-400">AstraQ Self-Training</div>
            <div className="text-lg font-semibold text-blue-400 pt-1">
              Daily 15:31 IST + Live Incremental
            </div>
            <div className="text-xs text-slate-500 font-mono-num">
              Live blend {(mlSummary.specialistB.activeBlendWeight * 100).toFixed(1)}% ·{' '}
              {autonomous?.liveMicroSamplesCount ??
                mlSummary.specialistB.totalMicrostructureSamples}{' '}
              live samples
            </div>
          </div>
        </div>
      </section>

      {/* Equity Curve + Top 8 Signal Drivers */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
        <section className="lg:col-span-7 bg-[#10141E] border border-slate-800/80 rounded-xl p-6">
          <div className="flex flex-wrap items-baseline justify-between gap-2 mb-5">
            <div>
              <h2 className="text-base font-semibold text-white">
                Walk-Forward Net INR Equity
              </h2>
              <p className="text-xs text-slate-400 mt-0.5">
                Out-of-sample cumulative net P&amp;L after Indian F&amp;O charges &amp; slippage.
              </p>
            </div>
            <div className="flex items-center gap-4 text-[11px] font-mono-num">
              <span className="text-emerald-400">AstraQ v{mlSummary.version}</span>
              <span className="text-slate-500">Linear v9</span>
            </div>
          </div>

          <div className="h-[270px] w-full">
            <ResponsiveContainer width="100%" height="100%">
              <LineChart data={equityData} margin={{ top: 8, right: 8, left: 4, bottom: 0 }}>
                <CartesianGrid stroke="#1E293B" strokeDasharray="3 3" vertical={false} />
                <XAxis
                  dataKey="tradeIndex"
                  tick={{ fill: '#64748B', fontSize: 10 }}
                  tickLine={false}
                  axisLine={{ stroke: '#1E293B' }}
                  tickFormatter={(v) => `#${v}`}
                  minTickGap={32}
                />
                <YAxis
                  tick={{ fill: '#64748B', fontSize: 10 }}
                  tickLine={false}
                  axisLine={false}
                  tickFormatter={(v) => `₹${Math.round(Number(v) / 1000)}k`}
                  width={52}
                />
                <Tooltip
                  contentStyle={{
                    backgroundColor: '#0B0F17',
                    borderColor: '#334155',
                    borderRadius: 8,
                    fontSize: 12,
                  }}
                  labelFormatter={(label) => `OOS Trade #${label}`}
                  formatter={(value) =>
                    `₹${Math.round(Number(value ?? 0)).toLocaleString('en-IN')}`
                  }
                />
                <Line
                  type="monotone"
                  dataKey="gbdtNetInr"
                  name="AstraQ Net INR"
                  stroke="#10B981"
                  strokeWidth={2}
                  dot={false}
                />
                <Line
                  type="monotone"
                  dataKey="linearV9NetInr"
                  name="Linear v9 Net INR"
                  stroke="#64748B"
                  strokeWidth={1.5}
                  strokeDasharray="4 4"
                  dot={false}
                />
              </LineChart>
            </ResponsiveContainer>
          </div>
        </section>

        <section className="lg:col-span-5 bg-[#10141E] border border-slate-800/80 rounded-xl p-6">
          <div className="mb-5">
            <h2 className="text-base font-semibold text-white">Top 8 Signal Drivers</h2>
            <p className="text-xs text-slate-400 mt-0.5">
              Highest-gain split features guiding multi-asset orchestration.
            </p>
          </div>

          <div className="space-y-3.5">
            {topDrivers.map((item) => {
              const widthPct = Math.max(8, (item.gainSharePct / maxImportance) * 100);
              return (
                <div key={item.featureName} className="space-y-1.5">
                  <div className="flex items-baseline justify-between text-xs">
                    <span className="font-mono-num text-slate-200 truncate pr-3">
                      {item.featureName}
                    </span>
                    <span className="font-mono-num text-slate-400 shrink-0">
                      {item.gainSharePct.toFixed(1)}%
                    </span>
                  </div>
                  <div className="h-1.5 bg-[#090B10] rounded-full overflow-hidden">
                    <div
                      className="h-full bg-blue-500 rounded-full"
                      style={{ width: `${widthPct}%` }}
                    />
                  </div>
                </div>
              );
            })}
          </div>
        </section>
      </div>

      {/* Collapsible Advanced Feature Correlation Matrix (keeps default screen clean) */}
      <section className="bg-[#10141E] border border-slate-800/80 rounded-xl overflow-hidden">
        <button
          type="button"
          onClick={() => setShowCorrelation((prev) => !prev)}
          className="w-full px-6 py-4 flex items-center justify-between gap-4 text-left hover:bg-[#141A28] transition-colors"
        >
          <div className="flex items-center gap-2.5">
            {showCorrelation ? (
              <ChevronDown className="w-4 h-4 text-slate-400" />
            ) : (
              <ChevronRight className="w-4 h-4 text-slate-400" />
            )}
            <span className="text-sm font-medium text-white">
              Inspect 35-Feature Correlation Matrix
            </span>
          </div>
          <span className="text-xs text-slate-500">Optional deep diagnostics</span>
        </button>

        {showCorrelation && (
          <div className="p-6 border-t border-slate-800/80">
            <FeatureCorrelationMatrix modelVersion={mlSummary.version} />
          </div>
        )}
      </section>
    </div>
  );
};
