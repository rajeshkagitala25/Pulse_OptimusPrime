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
import { AlertTriangle, CheckCircle2, ShieldCheck } from 'lucide-react';
import type { HyperparameterDebugResult } from '../lib/mlDiagnostics.ts';

interface HyperparameterTunerDebuggerProps {
  championParams: {
    numTrees: number;
    maxDepth: number;
    learningRate: number;
    l2Lambda: number;
    minChildWeight: number;
    serializedBytes: number;
  };
  autoDiagnostics: HyperparameterDebugResult | null;
}

export const HyperparameterTunerDebugger: React.FC<HyperparameterTunerDebuggerProps> = ({
  championParams,
  autoDiagnostics,
}) => {
  const [fallbackResult, setFallbackResult] = useState<HyperparameterDebugResult | null>(null);

  useEffect(() => {
    if (autoDiagnostics) return;
    let cancelled = false;
    void (async () => {
      try {
        const res = await fetch('/api/ml/tune/evaluate', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            numTrees: championParams.numTrees,
            maxDepth: championParams.maxDepth,
            learningRate: championParams.learningRate,
            l2Lambda: championParams.l2Lambda,
            minChildWeight: championParams.minChildWeight,
            quantileBins: 12,
            approvalThresholdPct: 58,
          }),
        });
        if (res.ok && !cancelled) {
          setFallbackResult(await res.json());
        }
      } catch {
        // ignore transient boot error
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [autoDiagnostics, championParams]);

  const result = autoDiagnostics ?? fallbackResult;
  const serializedKb = result
    ? result.metrics.serializedBytes / 1024
    : championParams.serializedBytes / 1024;
  const firestorePct = Math.min(100, Math.round((serializedKb / 60) * 100));

  return (
    <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
      {/* Left 5 cols: Active Autonomous GBDT Regularization Profile (Read-Only) */}
      <div className="lg:col-span-5 bg-[#111622] border border-slate-800 rounded-lg p-5 space-y-5">
        <div>
          <h2 className="text-base font-semibold text-white flex items-center gap-2">
            <ShieldCheck className="w-4 h-4 text-blue-400" />
            Active AstraQ GBDT Configuration
          </h2>
          <p className="text-xs text-slate-400 mt-0.5">
            Self-governed hyperparameters validated automatically on every 15:31 IST EOD cycle
          </p>
        </div>

        <div className="divide-y divide-slate-800 text-xs">
          <div className="py-2.5 flex items-center justify-between">
            <span className="text-slate-400">Number of Shallow Trees</span>
            <span className="font-mono-num text-white font-medium">{championParams.numTrees}</span>
          </div>
          <div className="py-2.5 flex items-center justify-between">
            <span className="text-slate-400">Max Tree Depth</span>
            <span className="font-mono-num text-white font-medium">{championParams.maxDepth}</span>
          </div>
          <div className="py-2.5 flex items-center justify-between">
            <span className="text-slate-400">Learning Rate (Shrinkage)</span>
            <span className="font-mono-num text-white font-medium">{championParams.learningRate.toFixed(2)}</span>
          </div>
          <div className="py-2.5 flex items-center justify-between">
            <span className="text-slate-400">L2 Leaf Regularization (λ)</span>
            <span className="font-mono-num text-white font-medium">{championParams.l2Lambda.toFixed(1)}</span>
          </div>
          <div className="py-2.5 flex items-center justify-between">
            <span className="text-slate-400">Min Child Hessian Weight</span>
            <span className="font-mono-num text-white font-medium">{championParams.minChildWeight}</span>
          </div>
          <div className="py-2.5 flex items-center justify-between">
            <span className="text-slate-400">Recency Weighting Decay</span>
            <span className="font-mono-num text-blue-300 font-medium">exp(-age / 1.8)</span>
          </div>
        </div>

        {/* Firestore 60 KB Serialization Budget Meter */}
        <div className="bg-[#0B0E14] border border-slate-800 rounded-md p-3.5 space-y-2 text-xs">
          <div className="flex items-center justify-between font-mono-num">
            <span className="text-slate-400 font-sans">Firestore Vault Size Guardrail</span>
            <span className={serializedKb <= 60 ? 'text-emerald-400' : 'text-red-400'}>
              {serializedKb.toFixed(1)} KB / 60.0 KB
            </span>
          </div>
          <div className="w-full h-1.5 bg-slate-800 rounded overflow-hidden">
            <div
              className={`h-full transition-all ${serializedKb <= 60 ? 'bg-blue-500' : 'bg-red-500'}`}
              style={{ width: `${firestorePct}%` }}
            />
          </div>
          <p className="text-[11px] text-slate-500">
            Challenger models exceeding 60 KB or failing 12-fold OOS gates are automatically rolled back.
          </p>
        </div>
      </div>

      {/* Right 7 cols: Automated Overfit Diagnosis + Boosting Learning Curve */}
      <div className="lg:col-span-7 space-y-6">
        {result ? (
          <>
            <div className="bg-[#111622] border border-slate-800 rounded-lg p-5 space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  {result.diagnosis.fitState === 'WELL_REGULARIZED' ? (
                    <CheckCircle2 className="w-4 h-4 text-emerald-400" />
                  ) : (
                    <AlertTriangle className="w-4 h-4 text-amber-400" />
                  )}
                  <h3 className="text-sm font-semibold text-white">
                    Auto Fit Diagnosis: {result.diagnosis.fitState.replace(/_/g, ' ')}
                  </h3>
                </div>
                <span className="text-xs font-mono-num text-slate-400">
                  {result.metrics.totalNodes} nodes · {result.metrics.avgLeavesPerTree} avg leaves/tree
                </span>
              </div>

              <p className="text-xs text-slate-300">{result.diagnosis.headline}</p>

              <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 font-mono-num text-xs">
                <div className="bg-[#0B0E14] border border-slate-800 rounded-md p-3">
                  <div className="text-slate-500 font-sans text-[11px]">OOS ROC-AUC</div>
                  <div className="text-base font-semibold text-white mt-0.5">
                    {result.metrics.oosRocAuc.toFixed(3)}
                  </div>
                  <div className="text-[11px] text-slate-400">
                    Train {result.metrics.trainRocAuc.toFixed(3)}
                  </div>
                </div>
                <div className="bg-[#0B0E14] border border-slate-800 rounded-md p-3">
                  <div className="text-slate-500 font-sans text-[11px]">Overfit Gap (ΔAUC)</div>
                  <div
                    className={`text-base font-semibold mt-0.5 ${
                      result.metrics.overfitGapAuc > 0.08
                        ? 'text-red-400'
                        : result.metrics.overfitGapAuc > 0.055
                        ? 'text-amber-400'
                        : 'text-emerald-400'
                    }`}
                  >
                    {result.metrics.overfitGapAuc >= 0 ? '+' : ''}
                    {result.metrics.overfitGapAuc.toFixed(3)}
                  </div>
                  <div className="text-[11px] text-slate-400">Target &lt; +0.060</div>
                </div>
                <div className="bg-[#0B0E14] border border-slate-800 rounded-md p-3">
                  <div className="text-slate-500 font-sans text-[11px]">OOS Net PF</div>
                  <div className="text-base font-semibold text-emerald-400 mt-0.5">
                    {result.metrics.oosNetProfitFactor.toFixed(2)}
                  </div>
                  <div className="text-[11px] text-slate-400">
                    {result.metrics.oosApprovals} tr · {result.metrics.oosWinRatePct}% WR
                  </div>
                </div>
                <div className="bg-[#0B0E14] border border-slate-800 rounded-md p-3">
                  <div className="text-slate-500 font-sans text-[11px]">Calibrated Brier</div>
                  <div className="text-base font-semibold text-blue-300 mt-0.5">
                    {result.metrics.calibratedBrier.toFixed(4)}
                  </div>
                  <div className="text-[11px] text-slate-400">
                    Raw {result.metrics.rawBrier.toFixed(4)}
                  </div>
                </div>
              </div>
            </div>

            {/* Boosting Iteration Learning Curve */}
            <div className="bg-[#111622] border border-slate-800 rounded-lg p-5 space-y-3">
              <div>
                <h3 className="text-sm font-semibold text-white">
                  Boosting Learning Curve (Train vs Unseen OOS LogLoss)
                </h3>
                <p className="text-xs text-slate-400 mt-0.5">
                  Automatically audited across all boosting iterations to verify zero overfitting on unseen folds
                </p>
              </div>
              <div className="h-56 w-full">
                <ResponsiveContainer width="100%" height="100%">
                  <LineChart data={result.learningCurve} margin={{ top: 6, right: 12, left: 0, bottom: 0 }}>
                    <CartesianGrid stroke="#1E293B" strokeDasharray="3 3" vertical={false} />
                    <XAxis
                      dataKey="tree"
                      tick={{ fill: '#94A3B8', fontSize: 10 }}
                      axisLine={false}
                      tickLine={false}
                    />
                    <YAxis
                      domain={['auto', 'auto']}
                      tick={{ fill: '#94A3B8', fontSize: 10 }}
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
                    <Legend wrapperStyle={{ fontSize: '11px' }} />
                    <Line
                      type="monotone"
                      dataKey="trainLogLoss"
                      name="Train LogLoss"
                      stroke="#64748B"
                      strokeWidth={1.75}
                      strokeDasharray="4 4"
                      dot={false}
                    />
                    <Line
                      type="monotone"
                      dataKey="oosLogLoss"
                      name="Unseen OOS LogLoss"
                      stroke="#2563EB"
                      strokeWidth={2}
                      dot={false}
                    />
                  </LineChart>
                </ResponsiveContainer>
              </div>
            </div>
          </>
        ) : (
          <div className="bg-[#111622] border border-slate-800 rounded-lg py-16 text-center text-xs text-slate-400">
            Computing AstraQ boosting learning curve diagnostics…
          </div>
        )}
      </div>
    </div>
  );
};
