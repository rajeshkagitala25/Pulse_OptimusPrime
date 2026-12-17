import React, { useMemo, useState } from 'react';
import {
  ChevronDown,
  ChevronRight,
  ShieldCheck,
  ShieldAlert,
} from 'lucide-react';
import type {
  AutonomousDaemonStatus,
  OrchestratorAssetGroup,
  OrchestratorChannelSummary,
  TrackedOrderExecution,
} from '../lib/autonomousDaemon.ts';
import type { ExecutionMode, KillSwitchState } from '../lib/hybridBrainTypes.ts';

import NEURAL_CORE_IMG from '../assets/images/astraq_neural_core_1797360803978.jpg';
import SYNAPSE_FIELD_IMG from '../assets/images/astraq_synapse_field_1797360804070.jpg';

interface OrchestratorCanvasProps {
  autonomous: AutonomousDaemonStatus | null;
  executionMode: ExecutionMode;
  liveBrokerDispatchEnabled?: boolean;
  killSwitch: KillSwitchState;
  totals: {
    totalOrders: number;
    filledOrders: number;
    openPositions: number;
    closedPositions: number;
    abortedSlippageOrders: number;
    avgSlippagePct: number;
    grossPnlInr: number;
    totalChargesInr: number;
    realizedNetPnlInr?: number;
    unrealizedNetPnlInr?: number;
    netPnlInr: number;
    winRatePct: number;
  };
  mlVersion: number;
  oosNetPf: number;
  oosRocAuc: number;
  liveMicroWeightPct: number;
}

type GroupFilter = 'ALL' | OrchestratorAssetGroup;

const GROUP_FILTER_OPTIONS: Array<{ id: GroupFilter; label: string }> = [
  { id: 'ALL', label: 'All' },
  { id: 'NIFTY', label: 'NIFTY 50' },
  { id: 'BANKNIFTY', label: 'BANK NIFTY' },
  { id: 'SENSEX', label: 'SENSEX' },
  { id: 'TOP10', label: 'Top 10' },
];

const STEP_LABELS = ['Signal', 'Fill', 'SL Armed', 'Settled'] as const;

function formatInr(value: number): string {
  const abs = Math.abs(Math.round(value)).toLocaleString('en-IN');
  if (value > 0) return `+₹${abs}`;
  if (value < 0) return `-₹${abs}`;
  return '₹0';
}

function formatChannelState(state: OrchestratorChannelSummary['state']): {
  label: string;
  tone: string;
  ring: string;
  stroke: string;
} {
  switch (state) {
    case 'TRAILING_SL':
      return {
        label: 'Trailing',
        tone: 'text-emerald-400',
        ring: 'border-emerald-500/50',
        stroke: '#10B981',
      };
    case 'ACTIVE_ORDER':
      return {
        label: 'Active',
        tone: 'text-blue-400',
        ring: 'border-blue-500/60',
        stroke: '#3B82F6',
      };
    case 'VETOED':
      return {
        label: 'Filtered',
        tone: 'text-amber-400',
        ring: 'border-slate-700/80',
        stroke: '#64748B',
      };
    default:
      return {
        label: 'Ready',
        tone: 'text-slate-400',
        ring: 'border-slate-800',
        stroke: '#475569',
      };
  }
}

function formatRegimeShort(regime: string): string {
  switch (regime) {
    case 'OPENING_DRIVE':
      return 'Opening Drive';
    case 'TRENDING_EXPANSION':
      return 'Trending';
    case 'MEAN_REVERSION':
      return 'Mean Rev';
    case 'HIGH_VOL_SHOCK':
      return 'High Vol';
    case 'LUNCH_CHOP':
      return 'Lunch Chop';
    case 'EXHAUSTION_REVERSAL':
      return 'Exhaustion';
    default:
      return regime;
  }
}

function getStatusTextTone(order: TrackedOrderExecution): string {
  if (order.stage === 'ABORTED' || order.stage === 'SL_HIT') return 'text-rose-400';
  if (
    order.stage === 'TARGET_HIT' ||
    order.stage === 'TRAIL_PROFIT' ||
    order.stage === 'PROFIT_LOCKED' ||
    order.stage === 'TRAILING_BE'
  ) {
    return 'text-emerald-400';
  }
  if (order.stage === 'SL_ARMED') return 'text-blue-400';
  return 'text-slate-300';
}

export const OrchestratorCanvas: React.FC<OrchestratorCanvasProps> = ({
  autonomous,
  executionMode,
  liveBrokerDispatchEnabled = false,
  killSwitch,
  totals,
  mlVersion,
  oosNetPf,
  oosRocAuc,
  liveMicroWeightPct,
}) => {
  const [selectedGroup, setSelectedGroup] = useState<GroupFilter>('ALL');
  const [expandedOrderId, setExpandedOrderId] = useState<string | null>(null);
  const [coreImgFailed, setCoreImgFailed] = useState(false);
  const [fieldImgFailed, setFieldImgFailed] = useState(false);

  const channels = autonomous?.channels ?? [];
  const trackedOrders = autonomous?.trackedOrders ?? [];
  const recentEvents = autonomous?.recentEvents ?? [];
  const parallelMeta = autonomous?.parallelOrchestrator;

  const filteredOrders = useMemo(() => {
    if (selectedGroup === 'ALL') return trackedOrders;
    return trackedOrders.filter((o) => o.group === selectedGroup);
  }, [trackedOrders, selectedGroup]);

  const openOrdersCount = useMemo(
    () => trackedOrders.filter((o) => o.isOpen).length,
    [trackedOrders]
  );

  const trailingOrdersCount = useMemo(
    () =>
      trackedOrders.filter(
        (o) => o.isOpen && (o.stage === 'TRAILING_BE' || o.stage === 'PROFIT_LOCKED')
      ).length,
    [trackedOrders]
  );

  const toggleChannelFilter = (group: OrchestratorAssetGroup) => {
    setSelectedGroup((prev) => (prev === group ? 'ALL' : group));
  };

  const routingShortLabel =
    executionMode === 'LIVE'
      ? liveBrokerDispatchEnabled
        ? 'Live Broker'
        : 'Shadow Paper'
      : executionMode === 'SEMI_AUTO'
      ? 'Semi-Auto'
      : 'Paper';

  const routingTone =
    executionMode === 'LIVE' && liveBrokerDispatchEnabled
      ? 'text-emerald-400'
      : executionMode !== 'PAPER'
      ? 'text-amber-300'
      : 'text-blue-300';

  const pipelineNodes = [
    {
      id: 'signal',
      step: '01',
      label: 'Signal',
      metric: `${parallelMeta?.realCandlesAssetsLoaded ?? 13}/${parallelMeta?.workerCount ?? 13}`,
      metricTone: 'text-blue-400',
      active: true,
      stroke: '#3B82F6',
    },
    {
      id: 'fill',
      step: '02',
      label: 'Filled',
      metric: `${totals.filledOrders}`,
      metricTone: totals.filledOrders > 0 ? 'text-blue-300' : 'text-slate-400',
      active: totals.filledOrders > 0,
      stroke: '#38BDF8',
    },
    {
      id: 'sl',
      step: '03',
      label: 'SL Armed',
      metric: `${openOrdersCount} open`,
      metricTone: openOrdersCount > 0 ? 'text-emerald-400' : 'text-slate-400',
      active: openOrdersCount > 0,
      stroke: '#10B981',
    },
    {
      id: 'settled',
      step: '04',
      label: 'Settled',
      metric: `${totals.closedPositions}`,
      metricTone:
        trailingOrdersCount > 0 || totals.closedPositions > 0
          ? 'text-emerald-400'
          : 'text-slate-400',
      active: trailingOrdersCount > 0 || totals.closedPositions > 0,
      stroke: '#34D399',
    },
  ];

  // Shared Circular AstraQ Neural Core Orb (renders identically across Desktop, Tablet & Mobile)
  const renderNeuralCoreOrb = () => (
    <div className="relative mx-auto flex items-center justify-center w-[216px] h-[216px] sm:w-[236px] sm:h-[236px] lg:w-[244px] lg:h-[244px] shrink-0">
      {/* Synchronized harmonic brain-wave pulse rings */}
      <span
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 rounded-full border border-blue-400/25 animate-wave-ripple"
      />
      <span
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 rounded-full border border-emerald-400/20 animate-wave-ripple"
        style={{ animationDelay: '1.8s' }}
      />

      {/* Slow rotating neural harmonic SVG ring */}
      <svg
        viewBox="0 0 260 260"
        className="pointer-events-none absolute -inset-2.5 w-[calc(100%+20px)] h-[calc(100%+20px)] animate-orbit-slow"
        aria-hidden="true"
      >
        <defs>
          <linearGradient id="astraqRingGrad" x1="0%" y1="0%" x2="100%" y2="100%">
            <stop offset="0%" stopColor="#3B82F6" stopOpacity="0.85" />
            <stop offset="50%" stopColor="#10B981" stopOpacity="0.65" />
            <stop offset="100%" stopColor="#3B82F6" stopOpacity="0.15" />
          </linearGradient>
        </defs>
        <circle
          cx="130"
          cy="130"
          r="122"
          fill="none"
          stroke="url(#astraqRingGrad)"
          strokeWidth="1.25"
          strokeDasharray="10 8 3 8"
        />
        <circle cx="130" cy="8" r="2.8" fill="#60A5FA" />
        <circle cx="252" cy="130" r="2.5" fill="#34D399" />
        <circle cx="130" cy="252" r="2.5" fill="#60A5FA" />
        <circle cx="8" cy="130" r="2.2" fill="#34D399" />
      </svg>

      {/* Main Circular Neural Core Container */}
      <div className="relative w-full h-full rounded-full overflow-hidden border border-blue-400/45 bg-[#090D16] shadow-[0_0_48px_rgba(59,130,246,0.18)] flex flex-col items-center justify-center text-center px-5">
        {!coreImgFailed ? (
          <img
            src={NEURAL_CORE_IMG}
            alt="AstraQ Neural Brain Core"
            referrerPolicy="no-referrer"
            onError={() => setCoreImgFailed(true)}
            className="pointer-events-none absolute inset-0 w-full h-full object-cover opacity-55 animate-brainwave-core"
          />
        ) : (
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-0 bg-[radial-gradient(circle_at_center,rgba(59,130,246,0.32),rgba(16,185,129,0.12)_52%,rgba(9,13,22,0.96)_78%)]"
          />
        )}

        {/* Measured readability scrim */}
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 bg-[radial-gradient(circle_at_center,rgba(9,11,16,0.72)_0%,rgba(9,11,16,0.52)_58%,rgba(9,11,16,0.82)_100%)]"
        />

        {/* Minimalist Core Readout */}
        <div className="relative z-10 flex flex-col items-center space-y-1.5">
          <div className="text-[11px] font-medium tracking-wider text-blue-300/90 font-mono-num">
            AstraQ v{mlVersion}
          </div>

          <div className="text-base font-semibold text-white tracking-tight leading-none">
            Neural Core
          </div>

          <div className="pt-1 flex items-center gap-2 text-xs font-mono-num">
            <span className="text-emerald-400 font-semibold">{oosNetPf.toFixed(2)}x</span>
            <span className="text-slate-600">·</span>
            <span className="text-slate-200">{oosRocAuc.toFixed(3)}</span>
          </div>

          <div className="text-[11px] font-mono-num text-slate-300">
            {parallelMeta?.workerCount ?? 13} Async · {parallelMeta?.maxConcurrentPositions ?? 6} Slots
          </div>

          <div className={`pt-0.5 text-[11px] font-semibold ${routingTone}`}>
            {routingShortLabel}
          </div>

          <div className="text-[10px] font-mono-num text-slate-400">
            Lot {parallelMeta?.activeLotSizes?.NIFTY ?? 65} · Micro {liveMicroWeightPct.toFixed(0)}%
          </div>
        </div>
      </div>
    </div>
  );

  // Shared Oval Channel Node
  const renderChannelOval = (ch: OrchestratorChannelSummary) => {
    const isSelected = selectedGroup === ch.group;
    const st = formatChannelState(ch.state);
    return (
      <button
        key={ch.group}
        type="button"
        onClick={() => toggleChannelFilter(ch.group)}
        title={ch.subtitle}
        className={`group relative w-full min-h-[58px] px-5 py-2.5 rounded-full border transition-all duration-200 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-400/70 ${
          isSelected
            ? 'bg-[#131C30]/95 border-blue-400/80 shadow-[0_0_24px_rgba(59,130,246,0.18)]'
            : `bg-[#0B101B]/90 ${st.ring} hover:border-blue-400/50 hover:bg-[#101829]/95`
        }`}
      >
        <div className="flex items-center justify-between gap-2">
          <span className="text-xs sm:text-sm font-semibold text-white truncate">
            {ch.label}
          </span>
          <span className={`text-[11px] font-medium shrink-0 ${st.tone}`}>{st.label}</span>
        </div>

        <div className="mt-1 flex items-center justify-between gap-2 text-[11px] font-mono-num">
          <span className="text-slate-300 truncate">
            {ch.spotPrice > 0 ? ch.spotPrice.toLocaleString('en-IN') : '—'}
            <span className="text-slate-600 mx-1.5">·</span>
            <span className="text-slate-400">
              {ch.mlScorePct > 0 ? `${ch.mlScorePct.toFixed(0)}%` : '—'}
            </span>
          </span>
          <span
            className={`shrink-0 font-medium ${
              ch.netPnlInr > 0
                ? 'text-emerald-400'
                : ch.netPnlInr < 0
                ? 'text-rose-400'
                : 'text-slate-400'
            }`}
          >
            {formatInr(ch.netPnlInr)}
          </span>
        </div>
      </button>
    );
  };

  // Shared Oval Execution Pipeline Node
  const renderPipelineOval = (node: (typeof pipelineNodes)[number]) => (
    <div
      key={node.id}
      className={`w-full min-h-[54px] px-5 py-2.5 rounded-full border flex items-center justify-between gap-3 transition-colors ${
        node.active
          ? 'bg-[#0E1626]/92 border-slate-700/90'
          : 'bg-[#0B101B]/85 border-slate-800/80'
      }`}
    >
      <div className="flex items-center gap-2.5 min-w-0">
        <span className="text-[11px] font-mono-num text-slate-500 shrink-0">{node.step}</span>
        <span className="text-xs sm:text-sm font-medium text-white truncate">{node.label}</span>
      </div>
      <span className={`text-xs font-mono-num font-semibold shrink-0 ${node.metricTone}`}>
        {node.metric}
      </span>
    </div>
  );

  return (
    <div className="space-y-8">
      {/* SECTION 1: SYNCHRONIZED NEURAL ORCHESTRATION TOPOLOGY (Desktop, Tablet & Mobile) */}
      <section
        aria-label="AstraQ Parallel Neural Orchestrator"
        className="relative overflow-hidden bg-[#0D121D] border border-slate-800/80 rounded-2xl p-5 sm:p-6 lg:p-7"
      >
        {/* Subtle Nano Banana Synchronized Brain-Wave Field Backdrop */}
        {!fieldImgFailed && (
          <img
            src={SYNAPSE_FIELD_IMG}
            alt=""
            aria-hidden="true"
            referrerPolicy="no-referrer"
            onError={() => setFieldImgFailed(true)}
            className="pointer-events-none absolute inset-0 w-full h-full object-cover opacity-25 mix-blend-screen"
          />
        )}
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 bg-gradient-to-b from-[#0D121D]/85 via-[#0D121D]/45 to-[#0D121D]/90"
        />

        {/* Compact Header */}
        <div className="relative z-10 flex flex-wrap items-baseline justify-between gap-3 pb-5 border-b border-slate-800/70">
          <h1 className="text-lg sm:text-xl font-semibold text-white tracking-tight">
            AstraQ Parallel Orchestrator
          </h1>
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs font-mono-num">
            <span className="text-slate-400">
              Net{' '}
              <strong
                className={`ml-1 font-semibold ${
                  totals.netPnlInr >= 0 ? 'text-emerald-400' : 'text-rose-400'
                }`}
              >
                {formatInr(totals.netPnlInr)}
              </strong>
              {openOrdersCount > 0 &&
                typeof totals.realizedNetPnlInr === 'number' &&
                typeof totals.unrealizedNetPnlInr === 'number' && (
                  <span className="ml-1.5 text-[11px] text-slate-500">
                    (Closed {formatInr(totals.realizedNetPnlInr)} · Open{' '}
                    {formatInr(totals.unrealizedNetPnlInr)})
                  </span>
                )}
            </span>
            <span className="text-slate-700">·</span>
            <span className="text-slate-400">
              Open <strong className="ml-1 text-white">{openOrdersCount}</strong>
            </span>
            <span className="text-slate-700">·</span>
            <span
              className={
                killSwitch.paused || killSwitch.feedStaleBlocked
                  ? 'text-rose-400'
                  : 'text-emerald-400'
              }
            >
              {killSwitch.paused
                ? 'Paused'
                : killSwitch.feedStaleBlocked
                ? 'Feed Stale'
                : 'Guardrails Armed'}
            </span>
          </div>
        </div>

        {/* DESKTOP & LANDSCAPE TABLET (md+): Horizontal Neural Network Flow */}
        <div className="relative z-10 hidden md:grid md:grid-cols-12 items-center mt-6 gap-0">
          {/* LEFT: 4 Oval Channel Nodes */}
          <div className="md:col-span-4 flex flex-col justify-between gap-3.5">
            <div className="text-[11px] font-medium text-slate-500 pl-3">
              Channels
            </div>
            {channels.map((ch) => renderChannelOval(ch))}
          </div>

          {/* LEFT-TO-CENTER SYNAPTIC BRAIN-WAVE CONDUITS */}
          <div className="md:col-span-1 flex items-center justify-center">
            <svg
              viewBox="0 0 90 320"
              className="w-full h-[290px]"
              aria-hidden="true"
              preserveAspectRatio="none"
            >
              {[38, 118, 200, 282].map((y, idx) => {
                const ch = channels[idx];
                const isActive =
                  ch && (ch.state === 'ACTIVE_ORDER' || ch.state === 'TRAILING_SL');
                const isFiltered = selectedGroup === 'ALL' || selectedGroup === ch?.group;
                const d = `M 0 ${y} C 42 ${y}, 46 160, 90 160`;
                return (
                  <g key={y} opacity={isFiltered ? 1 : 0.25}>
                    <path d={d} fill="none" stroke="#1E293B" strokeWidth="1.5" />
                    <path
                      d={d}
                      fill="none"
                      stroke={isActive ? '#3B82F6' : '#38BDF8'}
                      strokeOpacity={isActive ? '0.9' : '0.45'}
                      strokeWidth={isActive ? '2.2' : '1.4'}
                      pathLength={180}
                      className="animate-synapse-in"
                      style={{ animationDelay: `${idx * 0.28}s` }}
                    />
                  </g>
                );
              })}
            </svg>
          </div>

          {/* CENTER: Circular Neural Core Orb */}
          <div className="md:col-span-3 flex items-center justify-center py-2">
            {renderNeuralCoreOrb()}
          </div>

          {/* CENTER-TO-RIGHT SYNAPTIC BRAIN-WAVE CONDUITS */}
          <div className="md:col-span-1 flex items-center justify-center">
            <svg
              viewBox="0 0 90 320"
              className="w-full h-[290px]"
              aria-hidden="true"
              preserveAspectRatio="none"
            >
              {[38, 118, 200, 282].map((y, idx) => {
                const stage = pipelineNodes[idx];
                const d = `M 0 160 C 44 160, 48 ${y}, 90 ${y}`;
                return (
                  <g key={y}>
                    <path d={d} fill="none" stroke="#1E293B" strokeWidth="1.5" />
                    <path
                      d={d}
                      fill="none"
                      stroke={stage?.active ? stage.stroke : '#34D399'}
                      strokeOpacity={stage?.active ? '0.92' : '0.35'}
                      strokeWidth={stage?.active ? '2.2' : '1.3'}
                      pathLength={180}
                      className="animate-synapse-out"
                      style={{ animationDelay: `${1.1 + idx * 0.28}s` }}
                    />
                  </g>
                );
              })}
            </svg>
          </div>

          {/* RIGHT: 4 Oval Execution Pipeline Nodes */}
          <div className="md:col-span-3 flex flex-col justify-between gap-3.5">
            <div className="text-[11px] font-medium text-slate-500 pl-3">
              Execution Pipeline
            </div>
            {pipelineNodes.map((node) => renderPipelineOval(node))}
          </div>
        </div>

        {/* MOBILE & PORTRAIT TABLET (<md): Full Vertical Neural Synchronization Topology */}
        <div className="relative z-10 flex flex-col items-center mt-5 md:hidden">
          <div className="w-full text-[11px] font-medium text-slate-500 mb-2 pl-2">
            Channels
          </div>
          <div className="w-full grid grid-cols-2 gap-2.5">
            {channels.map((ch) => renderChannelOval(ch))}
          </div>

          {/* Vertical Converging Brain-Wave SVG Conduits */}
          <svg
            viewBox="0 0 320 56"
            className="w-full max-w-[360px] h-14 -my-0.5"
            aria-hidden="true"
            preserveAspectRatio="none"
          >
            {[48, 118, 202, 272].map((x, idx) => {
              const ch = channels[idx];
              const isActive =
                ch && (ch.state === 'ACTIVE_ORDER' || ch.state === 'TRAILING_SL');
              const d = `M ${x} 0 C ${x} 28, 160 26, 160 56`;
              return (
                <g key={x}>
                  <path d={d} fill="none" stroke="#1E293B" strokeWidth="1.4" />
                  <path
                    d={d}
                    fill="none"
                    stroke={isActive ? '#3B82F6' : '#38BDF8'}
                    strokeOpacity={isActive ? '0.95' : '0.5'}
                    strokeWidth={isActive ? '2' : '1.3'}
                    pathLength={180}
                    className="animate-synapse-in"
                    style={{ animationDelay: `${idx * 0.25}s` }}
                  />
                </g>
              );
            })}
          </svg>

          {/* Center Circular Neural Core Orb */}
          <div className="my-1">{renderNeuralCoreOrb()}</div>

          {/* Vertical Diverging Brain-Wave SVG Conduits */}
          <svg
            viewBox="0 0 320 56"
            className="w-full max-w-[360px] h-14 -my-0.5"
            aria-hidden="true"
            preserveAspectRatio="none"
          >
            {[48, 118, 202, 272].map((x, idx) => {
              const stage = pipelineNodes[idx];
              const d = `M 160 0 C 160 30, ${x} 28, ${x} 56`;
              return (
                <g key={x}>
                  <path d={d} fill="none" stroke="#1E293B" strokeWidth="1.4" />
                  <path
                    d={d}
                    fill="none"
                    stroke={stage?.active ? stage.stroke : '#34D399'}
                    strokeOpacity={stage?.active ? '0.95' : '0.45'}
                    strokeWidth={stage?.active ? '2' : '1.3'}
                    pathLength={180}
                    className="animate-synapse-out"
                    style={{ animationDelay: `${1.1 + idx * 0.25}s` }}
                  />
                </g>
              );
            })}
          </svg>

          <div className="w-full text-[11px] font-medium text-slate-500 mb-2 pl-2">
            Execution Pipeline
          </div>
          <div className="w-full grid grid-cols-2 gap-2.5">
            {pipelineNodes.map((node) => renderPipelineOval(node))}
          </div>
        </div>
      </section>

      {/* SECTION 2: LIVE ORDER EXECUTION VS STATUS TRACKER */}
      <section
        aria-label="Live Order Execution and Status Tracker"
        className="bg-[#10141E] border border-slate-800/80 rounded-2xl overflow-hidden"
      >
        <div className="px-5 sm:px-6 py-4 border-b border-slate-800/80 flex flex-wrap items-center justify-between gap-4">
          <div>
            <h2 className="text-base font-semibold text-white">
              Order Execution vs Live Status
            </h2>
            <p className="text-[11px] text-slate-500 mt-0.5">
              Today&apos;s IST trades only · Persisted in Cloud SQL PostgreSQL
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-1 bg-[#090B10] border border-slate-800 rounded-full p-1">
            {GROUP_FILTER_OPTIONS.map((opt) => {
              const active = selectedGroup === opt.id;
              return (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => setSelectedGroup(opt.id)}
                  className={`px-3 py-1.5 text-xs font-medium rounded-full transition-colors whitespace-nowrap ${
                    active
                      ? 'bg-[#1B2336] text-white'
                      : 'text-slate-400 hover:text-slate-200'
                  }`}
                >
                  {opt.label}
                </button>
              );
            })}
          </div>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="border-b border-slate-800/80 text-[11px] text-slate-500">
                <th className="py-3 pl-6 pr-3 font-medium">Contract &amp; Time (IST)</th>
                <th className="py-3 px-3 font-medium">Score</th>
                <th className="py-3 px-3 font-medium">Execution Stage</th>
                <th className="py-3 px-3 font-medium text-right">Entry / Exit · SL / Target</th>
                <th className="py-3 pl-3 pr-6 font-medium text-right">Net P&amp;L</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/60 text-xs">
              {filteredOrders.length === 0 ? (
                <tr>
                  <td colSpan={5} className="py-10 text-center text-slate-500">
                    No live orders today yet. Parallel workers evaluate real Upstox setups during NSE hours (09:25–14:45 IST).
                  </td>
                </tr>
              ) : (
                filteredOrders.map((order) => {
                  const isExpanded = expandedOrderId === order.auditId;
                  const statusTone = getStatusTextTone(order);
                  const currentOrExit = order.exitPrice ?? order.liveLtp;
                  const startIst = order.startTimeIst || order.timeIst;
                  const endIst = order.endTimeIst;
                  const hasEntryFill = order.entryPrice > 0;
                  const slTrailed =
                    order.initialStopLoss !== null &&
                    order.stopLossPrice !== null &&
                    Math.abs(order.stopLossPrice - order.initialStopLoss) >= 0.05;

                  return (
                    <React.Fragment key={order.auditId}>
                      <tr
                        onClick={() =>
                          setExpandedOrderId((prev) =>
                            prev === order.auditId ? null : order.auditId
                          )
                        }
                        className="cursor-pointer hover:bg-[#141A28] transition-colors"
                      >
                        <td className="py-3.5 pl-6 pr-3 align-middle whitespace-nowrap">
                          <div className="flex items-center gap-2">
                            {isExpanded ? (
                              <ChevronDown className="w-3.5 h-3.5 text-slate-500 shrink-0" />
                            ) : (
                              <ChevronRight className="w-3.5 h-3.5 text-slate-500 shrink-0" />
                            )}
                            <div>
                              <div className="font-semibold text-white font-mono-num">
                                {order.contract}
                                <span className="text-[11px] font-normal text-slate-400 ml-2">
                                  {order.lots}L ({order.quantity})
                                </span>
                              </div>
                              <div className="text-[11px] text-slate-400 font-mono-num mt-0.5">
                                {order.isOpen ? (
                                  <>
                                    Start <span className="text-slate-200">{startIst}</span> IST
                                    <span className="text-slate-600"> · </span>
                                    <span className="text-blue-400">Open {order.durationLabel}</span>
                                  </>
                                ) : (
                                  <>
                                    <span className="text-slate-200">{startIst}</span>
                                    <span className="text-slate-600"> → </span>
                                    <span className="text-slate-200">{endIst ?? '—'}</span> IST
                                    {order.durationLabel && (
                                      <span className="text-slate-500"> · {order.durationLabel}</span>
                                    )}
                                  </>
                                )}
                              </div>
                            </div>
                          </div>
                        </td>

                        <td className="py-3.5 px-3 align-middle whitespace-nowrap">
                          <div className="font-mono-num font-semibold text-slate-100">
                            {order.mlScorePct.toFixed(1)}%
                          </div>
                          <div className="text-[11px] text-slate-500 mt-0.5">
                            {formatRegimeShort(order.regime)}
                          </div>
                        </td>

                        <td className="py-3.5 px-3 align-middle min-w-[240px]">
                          <div className="flex items-center gap-1.5 mb-1.5">
                            {STEP_LABELS.map((stepName, idx) => {
                              const stepNum = idx + 1;
                              const reached = stepNum <= order.stageStep;
                              const aborted = order.stage === 'ABORTED';
                              const barColor = aborted
                                ? stepNum === 1
                                  ? 'bg-rose-500'
                                  : 'bg-slate-800'
                                : reached
                                ? order.isOpen
                                  ? stepNum === order.stageStep
                                    ? 'bg-blue-500'
                                    : 'bg-emerald-500/80'
                                  : order.netPnlInr >= 0
                                  ? 'bg-emerald-500'
                                  : 'bg-rose-500/80'
                                : 'bg-slate-800';

                              return (
                                <div key={stepName} className="flex-1" title={stepName}>
                                  <div className={`h-1.5 rounded-full ${barColor}`} />
                                </div>
                              );
                            })}
                          </div>
                          <div className="flex items-center justify-between gap-2 text-[11px]">
                            <span className={`font-medium ${statusTone}`}>
                              {order.statusLabel}
                            </span>
                            <span className="text-slate-500 font-mono-num shrink-0">
                              {order.isOpen ? 'Open' : 'Settled'}
                            </span>
                          </div>
                        </td>

                        <td className="py-3.5 px-3 align-middle text-right font-mono-num whitespace-nowrap">
                          <div className="text-slate-200">
                            {hasEntryFill ? (
                              <>
                                <span className="text-[10px] text-slate-500 mr-1">Entry</span>
                                ₹{order.entryPrice.toFixed(2)}{' '}
                                <span className="text-slate-600">→</span>{' '}
                                <span className="text-[10px] text-slate-500 mr-0.5">
                                  {order.isOpen ? 'LTP' : 'Exit'}
                                </span>
                                ₹{currentOrExit.toFixed(2)}
                              </>
                            ) : (
                              <>
                                <span className="text-[10px] text-slate-500 mr-1">Signal</span>
                                ₹{(order.signalPrice || 0).toFixed(2)}
                              </>
                            )}
                          </div>
                          <div className="text-[11px] text-slate-400 mt-0.5">
                            <span className="text-rose-300/90">
                              SL{' '}
                              {order.stopLossPrice !== null
                                ? `₹${order.stopLossPrice.toFixed(2)}`
                                : '—'}
                            </span>
                            <span className="text-slate-600"> · </span>
                            <span className="text-emerald-300/90">
                              Target{' '}
                              {order.targetPrice !== null
                                ? `₹${order.targetPrice.toFixed(2)}`
                                : '—'}
                            </span>
                          </div>
                        </td>

                        <td className="py-3.5 pl-3 pr-6 align-middle text-right font-mono-num whitespace-nowrap">
                          <div
                            className={`font-semibold ${
                              order.netPnlInr > 0
                                ? 'text-emerald-400'
                                : order.netPnlInr < 0
                                ? 'text-rose-400'
                                : 'text-slate-400'
                            }`}
                          >
                            {formatInr(order.netPnlInr)}
                          </div>
                          <div className="text-[11px] text-slate-500 mt-0.5">
                            Fee ₹{Math.round(order.chargesInr)}
                          </div>
                        </td>
                      </tr>

                      {isExpanded && (
                        <tr className="bg-[#0B0F17]">
                          <td colSpan={5} className="px-6 py-3.5 text-[11px] text-slate-400 space-y-2.5">
                            <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-7 gap-2.5 font-mono-num">
                              <div className="bg-[#090B10] border border-slate-800/80 rounded-lg px-2.5 py-1.5">
                                <div className="text-[10px] text-slate-500">Start (IST)</div>
                                <div className="text-slate-100 font-medium">{startIst} IST</div>
                              </div>
                              <div className="bg-[#090B10] border border-slate-800/80 rounded-lg px-2.5 py-1.5">
                                <div className="text-[10px] text-slate-500">End (IST)</div>
                                <div className="text-slate-100 font-medium">
                                  {endIst ? `${endIst} IST` : 'Active (Open)'}
                                </div>
                              </div>
                              <div className="bg-[#090B10] border border-slate-800/80 rounded-lg px-2.5 py-1.5">
                                <div className="text-[10px] text-slate-500">Entry Price</div>
                                <div className="text-white font-medium">
                                  {hasEntryFill ? `₹${order.entryPrice.toFixed(2)}` : 'Not Filled'}
                                </div>
                              </div>
                              <div className="bg-[#090B10] border border-slate-800/80 rounded-lg px-2.5 py-1.5">
                                <div className="text-[10px] text-slate-500">
                                  {order.isOpen ? 'Live LTP' : 'Exit Price'}
                                </div>
                                <div className="text-white font-medium">
                                  ₹{currentOrExit.toFixed(2)}
                                </div>
                              </div>
                              <div className="bg-[#090B10] border border-slate-800/80 rounded-lg px-2.5 py-1.5">
                                <div className="text-[10px] text-slate-500">Initial SL</div>
                                <div className="text-rose-300 font-medium">
                                  {order.initialStopLoss !== null
                                    ? `₹${order.initialStopLoss.toFixed(2)}`
                                    : '—'}
                                </div>
                              </div>
                              <div className="bg-[#090B10] border border-slate-800/80 rounded-lg px-2.5 py-1.5">
                                <div className="text-[10px] text-slate-500">
                                  {slTrailed ? 'Trailed SL' : 'Final / Active SL'}
                                </div>
                                <div className={slTrailed ? 'text-emerald-300 font-medium' : 'text-rose-300 font-medium'}>
                                  {order.stopLossPrice !== null
                                    ? `₹${order.stopLossPrice.toFixed(2)}`
                                    : '—'}
                                </div>
                              </div>
                              <div className="bg-[#090B10] border border-slate-800/80 rounded-lg px-2.5 py-1.5">
                                <div className="text-[10px] text-slate-500">Target Price</div>
                                <div className="text-emerald-300 font-medium">
                                  {order.targetPrice !== null
                                    ? `₹${order.targetPrice.toFixed(2)}`
                                    : '—'}
                                </div>
                              </div>
                            </div>

                            <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-1.5">
                              <div className="flex flex-wrap items-center gap-x-4 gap-y-1 font-mono-num">
                                <span>
                                  Order <strong className="text-slate-200">{order.brokerOrderId}</strong>
                                </span>
                                <span className="text-slate-700">·</span>
                                <span>
                                  SL ID{' '}
                                  <strong className="text-slate-200">
                                    {order.slOrderId ?? 'None'}
                                  </strong>
                                </span>
                                <span className="text-slate-700">·</span>
                                <span>
                                  Slip{' '}
                                  <strong className="text-slate-200">
                                    {order.slippagePct.toFixed(2)}%
                                  </strong>
                                </span>
                                <span className="text-slate-700">·</span>
                                <span>
                                  Gross{' '}
                                  <strong className="text-slate-200">
                                    {formatInr(order.grossPnlInr)}
                                  </strong>
                                </span>
                              </div>
                              <div className="text-slate-400">{order.notes}</div>
                            </div>
                          </td>
                        </tr>
                      )}
                    </React.Fragment>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </section>

      {/* SECTION 3: QUIET RECENT ORCHESTRATOR FEED */}
      <section
        aria-label="Recent Orchestrator Decisions"
        className="bg-[#10141E] border border-slate-800/80 rounded-2xl px-5 sm:px-6 py-4"
      >
        <div className="flex items-center justify-between gap-3 pb-3 border-b border-slate-800/80">
          <div className="flex items-center gap-2">
            {killSwitch.paused ? (
              <ShieldAlert className="w-4 h-4 text-rose-400" />
            ) : (
              <ShieldCheck className="w-4 h-4 text-emerald-400" />
            )}
            <h3 className="text-xs font-semibold text-slate-200">
              Latest Decisions
            </h3>
          </div>
          <span className="text-[11px] text-slate-500 font-mono-num truncate">
            {autonomous?.lastMlTrainOutcome
              ? autonomous.lastMlTrainOutcome.slice(0, 64)
              : 'AstraQ active'}
          </span>
        </div>

        <div className="divide-y divide-slate-800/50">
          {recentEvents.length === 0 ? (
            <div className="py-4 text-xs text-slate-500">
              Awaiting live Upstox market ticks.
            </div>
          ) : (
            recentEvents.slice(0, 5).map((ev) => (
              <div
                key={ev.id}
                className="py-2.5 flex flex-wrap items-baseline justify-between gap-3 text-xs"
              >
                <div className="flex items-baseline gap-3 min-w-0">
                  <span className="font-mono-num text-[11px] text-slate-500 shrink-0">
                    {ev.timeIst}
                  </span>
                  <span className="text-[11px] font-medium text-blue-400 shrink-0 w-16">
                    {ev.category.replace('_', ' ')}
                  </span>
                  <span className="text-slate-200 truncate">{ev.summary}</span>
                </div>
                <span className="text-[11px] text-slate-500 truncate max-w-md">
                  {ev.detail}
                </span>
              </div>
            ))
          )}
        </div>
      </section>
    </div>
  );
};
