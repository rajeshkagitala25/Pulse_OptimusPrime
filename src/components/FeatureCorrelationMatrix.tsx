import React, { useEffect, useMemo, useState } from 'react';
import { Grid3X3, RefreshCw } from 'lucide-react';
import type {
  CorrelationFeatureGroup,
  FeatureCorrelationMatrixReport,
} from '../lib/mlDiagnostics.ts';

interface FeatureCorrelationMatrixProps {
  modelVersion: number;
}

function getCorrelationCellStyle(r: number, isDiag: boolean, isHighlighted: boolean): string {
  if (isDiag) {
    return 'bg-slate-800/80 text-slate-300';
  }
  const absR = Math.abs(r);
  const ring = isHighlighted ? 'ring-1 ring-amber-400/80' : '';
  if (absR < 0.12) {
    return `bg-[#0E131D] text-slate-500 ${ring}`;
  }
  if (r > 0) {
    if (absR >= 0.65) return `bg-blue-600/75 text-white font-semibold ${ring}`;
    if (absR >= 0.35) return `bg-blue-600/40 text-blue-100 ${ring}`;
    return `bg-blue-950/50 text-blue-300 ${ring}`;
  }
  if (absR >= 0.65) return `bg-rose-600/75 text-white font-semibold ${ring}`;
  if (absR >= 0.35) return `bg-rose-600/40 text-rose-100 ${ring}`;
  return `bg-rose-950/50 text-rose-300 ${ring}`;
}

function getCoSplitCellStyle(count: number, maxCount: number, isDiag: boolean): string {
  if (isDiag) return 'bg-slate-800/80 text-slate-300';
  if (count === 0) return 'bg-[#0E131D] text-slate-600';
  const ratio = maxCount > 0 ? count / maxCount : 0;
  if (ratio >= 0.65) return 'bg-emerald-600/70 text-white font-semibold';
  if (ratio >= 0.35) return 'bg-emerald-600/35 text-emerald-100';
  return 'bg-emerald-950/60 text-emerald-300';
}

export const FeatureCorrelationMatrix: React.FC<FeatureCorrelationMatrixProps> = ({
  modelVersion,
}) => {
  const [group, setGroup] = useState<CorrelationFeatureGroup>('top12');
  const [displayMode, setDisplayMode] = useState<'pearson' | 'cosplits'>('pearson');
  const [collinearityFloor, setCollinearityFloor] = useState<number>(0.55);
  const [report, setReport] = useState<FeatureCorrelationMatrixReport | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);
  const [selectedCell, setSelectedCell] = useState<{ row: number; col: number }>({
    row: 0,
    col: 1,
  });

  const fetchMatrix = async (targetGroup: CorrelationFeatureGroup) => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetch(`/api/ml/correlation-matrix?group=${encodeURIComponent(targetGroup)}`);
      if (!res.ok) throw new Error(`Correlation API returned ${res.status}`);
      const data: FeatureCorrelationMatrixReport = await res.json();
      setReport(data);
      setSelectedCell({ row: 0, col: data.features.length > 1 ? 1 : 0 });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load feature correlation matrix');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void fetchMatrix(group);
  }, [group, modelVersion]);

  const maxOffDiagCoSplit = useMemo(() => {
    if (!report) return 1;
    let best = 1;
    const m = report.coSplitMatrix.length;
    for (let i = 0; i < m; i += 1) {
      for (let j = 0; j < m; j += 1) {
        if (i !== j && report.coSplitMatrix[i][j] > best) {
          best = report.coSplitMatrix[i][j];
        }
      }
    }
    return best;
  }, [report]);

  const inspectedPair = useMemo(() => {
    if (!report || report.features.length === 0) return null;
    const rIdx = Math.min(selectedCell.row, report.features.length - 1);
    const cIdx = Math.min(selectedCell.col, report.features.length - 1);
    const fA = report.features[rIdx];
    const fB = report.features[cIdx];
    const pearsonR = report.matrix[rIdx]?.[cIdx] ?? 0;
    const coSplits = report.coSplitMatrix[rIdx]?.[cIdx] ?? 0;
    const absR = Math.abs(pearsonR);

    let diagnosis = 'Self-diagonal feature variance (r = 1.00).';
    if (rIdx !== cIdx) {
      if (absR >= collinearityFloor) {
        diagnosis = `Collinear pair (|r| = ${absR.toFixed(2)} >= ${collinearityFloor.toFixed(2)}): GBDT gain may split across both features. Keep L2 regularization active to stabilize leaf weights.`;
      } else if (absR < 0.3 && coSplits >= 2) {
        diagnosis = `Complementary non-linear interaction (r = ${pearsonR >= 0 ? '+' : ''}${pearsonR.toFixed(2)}, ${coSplits} shared depth-3 trees): both features add orthogonal edge.`;
      } else {
        diagnosis = `Balanced feature coupling (r = ${pearsonR >= 0 ? '+' : ''}${pearsonR.toFixed(2)}) with ${coSplits} depth-3 tree co-occurrences.`;
      }
    }
    return { fA, fB, pearsonR, coSplits, isSelf: rIdx === cIdx, diagnosis };
  }, [report, selectedCell, collinearityFloor]);

  const jumpToFeaturePair = (nameA: string, nameB: string) => {
    if (!report) return;
    const i = report.features.findIndex((f) => f.name === nameA);
    const j = report.features.findIndex((f) => f.name === nameB);
    if (i >= 0 && j >= 0) {
      setSelectedCell({ row: i, col: j });
    }
  };

  return (
    <div className="space-y-6">
      {/* Toolbar & Controls */}
      <div className="bg-[#111622] border border-slate-800 rounded-lg p-5 flex flex-wrap items-center justify-between gap-4">
        <div>
          <h2 className="text-base font-semibold text-white flex items-center gap-2">
            <Grid3X3 className="w-4 h-4 text-blue-400" />
            Feature-Importance Correlation Matrix
          </h2>
          <p className="text-xs text-slate-400 mt-0.5">
            Recency-weighted Pearson r paired with GBDT Gain % and depth-3 tree split co-occurrence · Click any cell to inspect
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-3">
          {/* Feature Slice Segmented Control */}
          <div className="flex items-center gap-1 p-1 bg-[#0B0E14] border border-slate-800 rounded-md">
            {(
              [
                { id: 'top12', label: 'Top 12 Gain' },
                { id: 'structural10', label: '10 Structural' },
                { id: 'top16', label: 'Top 16 Spec A' },
              ] as const
            ).map((tab) => (
              <button
                key={tab.id}
                type="button"
                onClick={() => setGroup(tab.id)}
                className={`px-2.5 py-1 text-xs font-medium rounded transition-colors whitespace-nowrap shrink-0 ${
                  group === tab.id ? 'bg-blue-600 text-white' : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                {tab.label}
              </button>
            ))}
          </div>

          {/* Display Mode Toggle */}
          <div className="flex items-center gap-1 p-1 bg-[#0B0E14] border border-slate-800 rounded-md">
            <button
              type="button"
              onClick={() => setDisplayMode('pearson')}
              className={`px-2.5 py-1 text-xs font-medium rounded transition-colors whitespace-nowrap shrink-0 ${
                displayMode === 'pearson' ? 'bg-[#161C2C] text-white' : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              Pearson r
            </button>
            <button
              type="button"
              onClick={() => setDisplayMode('cosplits')}
              className={`px-2.5 py-1 text-xs font-medium rounded transition-colors whitespace-nowrap shrink-0 ${
                displayMode === 'cosplits' ? 'bg-[#161C2C] text-white' : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              Tree Co-Splits
            </button>
          </div>

          <label className="flex items-center gap-2 text-xs text-slate-400 font-mono-num">
            <span>Flag |r| ≥ {collinearityFloor.toFixed(2)}</span>
            <input
              type="range"
              min={0.35}
              max={0.85}
              step={0.05}
              value={collinearityFloor}
              onChange={(e) => setCollinearityFloor(Number(e.target.value))}
              className="w-20 accent-amber-400"
            />
          </label>
        </div>
      </div>

      {error && (
        <div className="bg-[#111622] border border-red-900/60 rounded-lg p-4 text-xs text-red-300 flex items-center justify-between">
          <span>{error}</span>
          <button
            type="button"
            onClick={() => void fetchMatrix(group)}
            className="px-3 py-1 bg-slate-800 hover:bg-slate-700 text-white rounded"
          >
            Retry
          </button>
        </div>
      )}

      {loading && !report ? (
        <div className="bg-[#111622] border border-slate-800 rounded-lg py-16 flex items-center justify-center gap-2 text-xs text-slate-400">
          <RefreshCw className="w-4 h-4 animate-spin text-blue-400" />
          Computing recency-weighted Pearson matrix across 5-year corpus…
        </div>
      ) : report ? (
        <>
          {/* Summary Strip */}
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
            <div className="bg-[#111622] border border-slate-800 rounded-lg p-4">
              <div className="text-xs text-slate-400">Avg Off-Diagonal |r|</div>
              <div className="text-xl font-semibold font-mono-num text-white mt-1">
                {report.summary.avgAbsOffDiagonalR.toFixed(3)}
              </div>
              <div className="text-xs text-slate-500 mt-1">
                {report.sampleCount.toLocaleString()} weighted setups
              </div>
            </div>
            <div className="bg-[#111622] border border-slate-800 rounded-lg p-4">
              <div className="text-xs text-slate-400">Peak Pairwise |r|</div>
              <div
                className={`text-xl font-semibold font-mono-num mt-1 ${
                  report.summary.maxAbsOffDiagonalR >= 0.7 ? 'text-amber-400' : 'text-emerald-400'
                }`}
              >
                {report.summary.maxAbsOffDiagonalR.toFixed(3)}
              </div>
              <div className="text-xs text-slate-500 mt-1">
                {report.summary.redundantPairCount} pairs ≥ 0.65 collinearity
              </div>
            </div>
            <div className="bg-[#111622] border border-slate-800 rounded-lg p-4">
              <div className="text-xs text-slate-400">Orthogonal Tree Interactions</div>
              <div className="text-xl font-semibold font-mono-num text-emerald-400 mt-1">
                {report.summary.orthogonalInteractionCount}
              </div>
              <div className="text-xs text-slate-500 mt-1">
                Pairs with |r| &lt; 0.35 &amp; ≥2 co-splits
              </div>
            </div>
            <div className="bg-[#111622] border border-slate-800 rounded-lg p-4">
              <div className="text-xs text-slate-400">Matrix Dimensions</div>
              <div className="text-xl font-semibold font-mono-num text-white mt-1">
                {report.features.length} × {report.features.length}
              </div>
              <div className="text-xs text-slate-500 mt-1">
                {displayMode === 'pearson' ? 'Blue (+r) / Rose (-r)' : 'Emerald (Co-Splits)'}
              </div>
            </div>
          </div>

          {/* Main Split: Interactive Heatmap (8 cols) + Pairwise Diagnostic Inspector (4 cols) */}
          <div className="grid grid-cols-1 xl:grid-cols-12 gap-6 items-start">
            <div className="xl:col-span-8 bg-[#111622] border border-slate-800 rounded-lg overflow-hidden">
              <div className="px-5 py-3.5 border-b border-slate-800 flex flex-wrap items-center justify-between gap-2 text-xs text-slate-400">
                <span>
                  {displayMode === 'pearson'
                    ? 'Weighted Pearson Correlation Matrix (r ∈ [-1.00, +1.00])'
                    : 'Depth-3 GBDT Tree Co-Occurrence Matrix (Shared Trees)'}
                </span>
                <span className="font-mono-num">
                  Rows ordered by GBDT Gain % · Highlighted ring: |r| ≥ {collinearityFloor.toFixed(2)}
                </span>
              </div>

              <div className="overflow-x-auto p-4">
                <table className="border-collapse text-[11px] font-mono-num w-full">
                  <thead>
                    <tr>
                      <th className="py-2 pr-3 text-left text-slate-400 font-sans font-medium min-w-[165px]">
                        Feature · Gain% · r(y)
                      </th>
                      {report.features.map((colF, cIdx) => (
                        <th
                          key={colF.name}
                          title={`${colF.name} (Gain ${colF.gainSharePct}%)`}
                          className={`px-1 py-2 text-center font-normal min-w-[44px] ${
                            selectedCell.col === cIdx ? 'text-blue-300 font-semibold' : 'text-slate-400'
                          }`}
                        >
                          <div className="truncate max-w-[48px] mx-auto">{colF.shortName.slice(0, 6)}</div>
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {report.features.map((rowF, rIdx) => (
                      <tr key={rowF.name} className="border-t border-slate-800/50">
                        <td
                          className={`py-1.5 pr-3 whitespace-nowrap ${
                            selectedCell.row === rIdx ? 'text-blue-300' : 'text-slate-200'
                          }`}
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span className="truncate max-w-[104px]" title={rowF.name}>
                              {rowF.shortName}
                            </span>
                            <span className="text-[10px] text-slate-500">
                              {rowF.gainSharePct.toFixed(1)}% ·{' '}
                              <span
                                className={
                                  rowF.targetCorrelation >= 0 ? 'text-emerald-400' : 'text-rose-400'
                                }
                              >
                                {rowF.targetCorrelation >= 0 ? '+' : ''}
                                {rowF.targetCorrelation.toFixed(2)}
                              </span>
                            </span>
                          </div>
                        </td>
                        {report.features.map((colF, cIdx) => {
                          const r = report.matrix[rIdx][cIdx];
                          const co = report.coSplitMatrix[rIdx][cIdx];
                          const isDiag = rIdx === cIdx;
                          const isSelected = selectedCell.row === rIdx && selectedCell.col === cIdx;
                          const isFlagged = !isDiag && Math.abs(r) >= collinearityFloor;
                          const cellClass =
                            displayMode === 'pearson'
                              ? getCorrelationCellStyle(r, isDiag, isFlagged)
                              : getCoSplitCellStyle(co, maxOffDiagCoSplit, isDiag);

                          return (
                            <td key={`${rowF.name}-${colF.name}`} className="p-0.5">
                              <button
                                type="button"
                                onClick={() => setSelectedCell({ row: rIdx, col: cIdx })}
                                title={`${rowF.name} × ${colF.name} | r=${r.toFixed(3)} | co-splits=${co}`}
                                className={`w-full h-8 rounded text-[10px] transition-transform focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-400 ${cellClass} ${
                                  isSelected ? 'ring-2 ring-white scale-[1.03]' : 'hover:opacity-90'
                                }`}
                              >
                                {displayMode === 'pearson'
                                  ? isDiag
                                    ? '1.00'
                                    : `${r >= 0 ? '+' : ''}${r.toFixed(2)}`
                                  : co}
                              </button>
                            </td>
                          );
                        })}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>

            {/* Right 4 cols: Selected Pair Diagnostic Inspector */}
            <div className="xl:col-span-4 bg-[#111622] border border-slate-800 rounded-lg p-5 space-y-4">
              <div>
                <h3 className="text-sm font-semibold text-white">Pairwise Cell Inspector</h3>
                <p className="text-xs text-slate-400 mt-0.5">
                  Quant breakdown for the active heatmap intersection
                </p>
              </div>

              {inspectedPair && (
                <div className="space-y-4 text-xs">
                  <div className="bg-[#0B0E14] border border-slate-800 rounded-md p-3.5 space-y-2">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-slate-400">Row Feature</span>
                      <span className="font-mono-num text-white font-medium truncate">
                        {inspectedPair.fA.name}
                      </span>
                    </div>
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-slate-400">Column Feature</span>
                      <span className="font-mono-num text-white font-medium truncate">
                        {inspectedPair.fB.name}
                      </span>
                    </div>
                  </div>

                  <div className="grid grid-cols-2 gap-3 font-mono-num">
                    <div className="bg-[#0B0E14] border border-slate-800 rounded-md p-3">
                      <div className="text-slate-500 font-sans text-[11px]">Weighted Pearson r</div>
                      <div
                        className={`text-lg font-semibold mt-0.5 ${
                          Math.abs(inspectedPair.pearsonR) >= collinearityFloor && !inspectedPair.isSelf
                            ? 'text-amber-400'
                            : inspectedPair.pearsonR >= 0
                            ? 'text-blue-300'
                            : 'text-rose-300'
                        }`}
                      >
                        {inspectedPair.pearsonR >= 0 ? '+' : ''}
                        {inspectedPair.pearsonR.toFixed(3)}
                      </div>
                    </div>
                    <div className="bg-[#0B0E14] border border-slate-800 rounded-md p-3">
                      <div className="text-slate-500 font-sans text-[11px]">Depth-3 Co-Splits</div>
                      <div className="text-lg font-semibold text-emerald-400 mt-0.5">
                        {inspectedPair.coSplits} trees
                      </div>
                    </div>
                  </div>

                  <div className="divide-y divide-slate-800 border-t border-b border-slate-800 py-1 font-mono-num">
                    <div className="py-2 flex items-center justify-between">
                      <span className="text-slate-400 font-sans">Gain Importance Share</span>
                      <span className="text-slate-200">
                        {inspectedPair.fA.gainSharePct.toFixed(1)}% · {inspectedPair.fB.gainSharePct.toFixed(1)}%
                      </span>
                    </div>
                    <div className="py-2 flex items-center justify-between">
                      <span className="text-slate-400 font-sans">Target Win Corr r(y)</span>
                      <span className="text-slate-200">
                        {inspectedPair.fA.targetCorrelation >= 0 ? '+' : ''}
                        {inspectedPair.fA.targetCorrelation.toFixed(3)} ·{' '}
                        {inspectedPair.fB.targetCorrelation >= 0 ? '+' : ''}
                        {inspectedPair.fB.targetCorrelation.toFixed(3)}
                      </span>
                    </div>
                    <div className="py-2 flex items-center justify-between">
                      <span className="text-slate-400 font-sans">GBDT Split Counts</span>
                      <span className="text-slate-200">
                        {inspectedPair.fA.splitCount} · {inspectedPair.fB.splitCount}
                      </span>
                    </div>
                  </div>

                  <p className="text-xs text-slate-300 leading-relaxed bg-[#0B0E14] border border-slate-800 rounded-md p-3">
                    {inspectedPair.diagnosis}
                  </p>
                </div>
              )}
            </div>
          </div>

          {/* Bottom Split: High Collinearity Watchlist & Orthogonal Tree Interactions */}
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
            <div className="bg-[#111622] border border-slate-800 rounded-lg overflow-hidden">
              <div className="px-5 py-3.5 border-b border-slate-800 flex items-center justify-between">
                <h3 className="text-sm font-semibold text-white">High Collinearity Watchlist</h3>
                <span className="text-xs text-slate-400">Click row to highlight cell</span>
              </div>
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse text-xs">
                  <thead>
                    <tr className="border-b border-slate-800 text-slate-400">
                      <th className="py-2 px-4 font-medium">Feature Pair</th>
                      <th className="py-2 px-3 font-medium text-right">Pearson r</th>
                      <th className="py-2 px-3 font-medium text-right">Co-Splits</th>
                      <th className="py-2 px-4 font-medium text-right">Combined Gain</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-800/70">
                    {report.highCollinearityPairs.length === 0 ? (
                      <tr>
                        <td colSpan={4} className="py-6 px-4 text-center text-slate-500">
                          No feature pairs exceed |r| ≥ 0.45 in this subset. Feature set is well orthogonalized.
                        </td>
                      </tr>
                    ) : (
                      report.highCollinearityPairs.map((pair) => (
                        <tr
                          key={`${pair.featureA}-${pair.featureB}`}
                          onClick={() => jumpToFeaturePair(pair.featureA, pair.featureB)}
                          className="hover:bg-slate-800/40 cursor-pointer"
                        >
                          <td className="py-2.5 px-4 font-mono-num text-slate-200">
                            {pair.shortA} × {pair.shortB}
                          </td>
                          <td
                            className={`py-2.5 px-3 text-right font-mono-num font-medium ${
                              Math.abs(pair.pearsonR) >= 0.65 ? 'text-amber-400' : 'text-blue-300'
                            }`}
                          >
                            {pair.pearsonR >= 0 ? '+' : ''}
                            {pair.pearsonR.toFixed(3)}
                          </td>
                          <td className="py-2.5 px-3 text-right font-mono-num text-slate-300">
                            {pair.treeCoSplits}
                          </td>
                          <td className="py-2.5 px-4 text-right font-mono-num text-slate-400">
                            {pair.combinedGainPct.toFixed(1)}%
                          </td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>
            </div>

            <div className="bg-[#111622] border border-slate-800 rounded-lg overflow-hidden">
              <div className="px-5 py-3.5 border-b border-slate-800 flex items-center justify-between">
                <h3 className="text-sm font-semibold text-white">Top Orthogonal Tree Interactions</h3>
                <span className="text-xs text-slate-400">Low |r| (&lt;0.35) with high co-splits</span>
              </div>
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse text-xs">
                  <thead>
                    <tr className="border-b border-slate-800 text-slate-400">
                      <th className="py-2 px-4 font-medium">Feature Pair</th>
                      <th className="py-2 px-3 font-medium text-right">Pearson r</th>
                      <th className="py-2 px-3 font-medium text-right">Shared Trees</th>
                      <th className="py-2 px-4 font-medium text-right">Combined Gain</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-800/70">
                    {report.topOrthogonalInteractions.length === 0 ? (
                      <tr>
                        <td colSpan={4} className="py-6 px-4 text-center text-slate-500">
                          No orthogonal co-split pairs found in this subset.
                        </td>
                      </tr>
                    ) : (
                      report.topOrthogonalInteractions.map((pair) => (
                        <tr
                          key={`${pair.featureA}-${pair.featureB}`}
                          onClick={() => jumpToFeaturePair(pair.featureA, pair.featureB)}
                          className="hover:bg-slate-800/40 cursor-pointer"
                        >
                          <td className="py-2.5 px-4 font-mono-num text-slate-200">
                            {pair.shortA} × {pair.shortB}
                          </td>
                          <td className="py-2.5 px-3 text-right font-mono-num text-slate-300">
                            {pair.pearsonR >= 0 ? '+' : ''}
                            {pair.pearsonR.toFixed(3)}
                          </td>
                          <td className="py-2.5 px-3 text-right font-mono-num text-emerald-400 font-medium">
                            {pair.treeCoSplits}
                          </td>
                          <td className="py-2.5 px-4 text-right font-mono-num text-slate-300">
                            {pair.combinedGainPct.toFixed(1)}%
                          </td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>
            </div>
          </div>
        </>
      ) : null}
    </div>
  );
};
