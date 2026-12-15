import { calculateIndianFnOCharges, round2 } from '../core/quant.ts';
import { DEFAULT_RISK_BUDGET_CONFIG } from '../core/riskBudgetGate.ts';
import { getIstDateString } from '../core/sessionClock.ts';
import type {
  DynamicExitPlan,
  HumanOrderTicket,
  MultiAssetSpec,
  OptionQuoteLive,
  RiskBudgetConfig,
  TimeMachineResult,
  TrackedBotTrade,
  TradeExitReason,
  TradeMode,
} from '../core/v2Types.ts';

export interface OpenPaperTradeInput {
  readonly asset: MultiAssetSpec;
  readonly direction: 'LONG' | 'SHORT';
  readonly option: OptionQuoteLive;
  readonly exitPlan: DynamicExitPlan;
  readonly lots: number;
  readonly entrySpot: number;
  readonly decisionScorePct: number;
  readonly gatesPassed: number;
  readonly timeMachine: TimeMachineResult;
  readonly newsBadges?: string[];
  readonly mode?: TradeMode;
  readonly now?: Date;
}

export interface SettleTradeInput {
  readonly exitPremium: number;
  readonly exitReason: TradeExitReason;
  readonly slippagePerUnitRs?: number;
  readonly resolvedAt?: string;
}

export interface FlatHumanTicketInput {
  readonly tradeId: string;
  readonly instrumentKey: string;
  readonly symbol: string;
  readonly lots: number;
  readonly quantity: number;
  readonly limitPrice: number;
  readonly stopLoss: number;
  readonly target: number;
  readonly riskGatePassed: boolean;
}

export interface BrokerExecutionHook {
  submitSingleApprovedOrder(ticket: HumanOrderTicket): Promise<{ brokerOrderId: string }>;
}

/**
 * Paper-First Order Ledger + Optional SEBI April 2026 3-Gate Human-in-the-Loop Ticket Manager.
 * Strictly enforces per-order single approval (no bulk approval methods exist).
 */
export class PaperOrderLedger {
  private readonly tickets = new Map<string, HumanOrderTicket>();
  private readonly brokerHook?: BrokerExecutionHook;
  private readonly riskConfig: RiskBudgetConfig;
  private nextSeq = 1;

  constructor(
    optionsOrRiskConfig?:
      | (Partial<RiskBudgetConfig> & { brokerHook?: BrokerExecutionHook })
      | { brokerHook?: BrokerExecutionHook }
  ) {
    this.brokerHook = optionsOrRiskConfig?.brokerHook;
    this.riskConfig = {
      ...DEFAULT_RISK_BUDGET_CONFIG,
      ...(optionsOrRiskConfig ?? {}),
    };
  }

  isPaperMode(): boolean {
    return this.riskConfig.paperMode !== false;
  }

  openPaperTrade(input: OpenPaperTradeInput): TrackedBotTrade {
    const now = input.now ?? new Date();
    const { asset, option, exitPlan, lots } = input;
    const quantity = lots * option.lotSize;
    const halfSpread =
      option.ask > option.bid ? Math.max(0.05, (option.ask - option.bid) / 2) : option.ltp * 0.002;
    const slippageInr = round2(halfSpread * quantity);

    const id = `PO2-${now.getTime()}-${this.nextSeq++}`;
    return {
      id,
      mode: input.mode ?? 'LIVE_BOT',
      istDate: getIstDateString(now),
      underlyingId: asset.id,
      symbol: asset.symbol,
      assetClass: asset.assetClass,
      sectorCluster: asset.sectorCluster,
      direction: input.direction,
      optionType: option.optionType,
      instrumentKey: option.instrumentKey,
      exchangeSegment: option.exchangeSegment,
      expiryIso: option.expiryIso,
      strike: option.strike,
      lotSize: option.lotSize,
      lots,
      quantity,
      entrySpot: round2(input.entrySpot),
      entryPremium: round2(option.ltp),
      currentPremium: round2(option.ltp),
      peakPremium: round2(option.ltp),
      worstPremium: round2(option.ltp),
      initialStopLoss: exitPlan.premiumStopLoss,
      activeStopLoss: exitPlan.premiumStopLoss,
      targetPremium: exitPlan.premiumTarget,
      trailingBreakevenTrigger: exitPlan.trailingBreakevenTrigger,
      trailingBreakevenSl: exitPlan.trailingBreakevenSl,
      trailingLockTrigger: exitPlan.trailingLockTrigger,
      trailingLockSl: exitPlan.trailingLockSl,
      trailingStage: 'INITIAL',
      status: 'TRIGGERED',
      decisionScorePct: input.decisionScorePct,
      gatesPassed: input.gatesPassed,
      timeMachine: input.timeMachine,
      newsBadges: [...(input.newsBadges ?? [])],
      triggeredAt: now.toISOString(),
      lastTickAtMs: now.getTime(),
      slippageInr,
    };
  }

  computeNetPnl(
    entryPremium: number,
    exitPremium: number,
    quantity: number,
    slippageInr = 0
  ): { grossPnlInr: number; chargesInr: number; netPnlInr: number } {
    const charges = calculateIndianFnOCharges(entryPremium, exitPremium, quantity);
    const grossPnlInr = round2((exitPremium - entryPremium) * quantity);
    const netPnlInr = round2(grossPnlInr - charges.totalCharges - slippageInr);
    return { grossPnlInr, chargesInr: charges.totalCharges, netPnlInr };
  }

  settleTrade(trade: TrackedBotTrade, input: SettleTradeInput): TrackedBotTrade {
    const slippageInr = round2((input.slippagePerUnitRs ?? 0) * trade.quantity);
    const pnl = this.computeNetPnl(
      trade.entryPremium,
      input.exitPremium,
      trade.quantity,
      slippageInr
    );
    const status: TrackedBotTrade['status'] =
      input.exitReason === 'TARGET_HIT'
        ? 'SUCCESS'
        : input.exitReason === 'TRAIL_BE_HIT' || input.exitReason === 'TRAIL_LOCK_HIT'
          ? 'CLOSED_PROFIT'
          : input.exitReason === 'AUTO_FLAT_EOD'
            ? 'CLOSED_FLAT'
            : 'FAILED_SL';

    return {
      ...trade,
      status,
      currentPremium: round2(input.exitPremium),
      exitPremium: round2(input.exitPremium),
      exitReason: input.exitReason,
      resolvedAt: input.resolvedAt ?? new Date().toISOString(),
      grossPnlInr: pnl.grossPnlInr,
      chargesInr: pnl.chargesInr,
      slippageInr,
      netPnlInr: pnl.netPnlInr,
    };
  }

  createHumanOrderTicket(
    tradeOrFlat: TrackedBotTrade | FlatHumanTicketInput,
    riskConfigArg?: RiskBudgetConfig,
    riskGatePassedArg?: boolean
  ): HumanOrderTicket {
    const cfg = riskConfigArg ?? this.riskConfig;
    const isFlat = 'tradeId' in tradeOrFlat;
    const riskGatePassed = isFlat ? tradeOrFlat.riskGatePassed : Boolean(riskGatePassedArg);

    if (cfg.paperMode) {
      throw new Error('Cannot create live broker HumanOrderTicket while paperMode is enabled.');
    }
    if (!riskGatePassed) {
      throw new Error('SEBI Gate 1 failed: Server RiskBudgetGate must PASS before creating order ticket.');
    }
    if (!cfg.staticIpVerified) {
      throw new Error('SEBI Gate 3 failed: Static Egress IP is not verified.');
    }
    if (cfg.brokerApiKeyRegistered === false && !riskConfigArg) {
      throw new Error('SEBI Gate 3 failed: Broker-registered API key is required.');
    }
    if (!cfg.exchangeAlgoId || cfg.exchangeAlgoId.trim().length === 0) {
      throw new Error('SEBI Gate 3 failed: Exchange Algo ID is required for live execution.');
    }

    const ticket: HumanOrderTicket = {
      ticketId: `TKT-${Date.now()}-${this.nextSeq++}`,
      tradeId: isFlat ? tradeOrFlat.tradeId : tradeOrFlat.id,
      instrumentKey: tradeOrFlat.instrumentKey,
      symbol: tradeOrFlat.symbol,
      side: 'BUY',
      lots: tradeOrFlat.lots,
      quantity: tradeOrFlat.quantity,
      limitPrice: isFlat ? tradeOrFlat.limitPrice : tradeOrFlat.entryPremium,
      stopLoss: isFlat ? tradeOrFlat.stopLoss : tradeOrFlat.initialStopLoss,
      target: isFlat ? tradeOrFlat.target : tradeOrFlat.targetPremium,
      riskGatePassed: true,
      staticIpVerified: true,
      exchangeAlgoId: cfg.exchangeAlgoId.trim(),
      status: 'AWAITING_HUMAN_APPROVAL',
      createdAt: new Date().toISOString(),
    };
    this.tickets.set(ticket.ticketId, ticket);
    return { ...ticket };
  }

  approveTicket(ticketId: string, riskConfigArg?: RiskBudgetConfig): HumanOrderTicket {
    const cfg = riskConfigArg ?? this.riskConfig;
    const ticket = this.tickets.get(ticketId);
    if (!ticket) {
      throw new Error(`Order ticket "${ticketId}" not found.`);
    }
    if (ticket.status !== 'AWAITING_HUMAN_APPROVAL') {
      throw new Error(`Order ticket "${ticketId}" is already ${ticket.status}.`);
    }
    if (!ticket.riskGatePassed || !cfg.staticIpVerified || !cfg.exchangeAlgoId?.trim()) {
      throw new Error('SEBI 3-Gate pre-submit verification failed.');
    }
    ticket.status = 'APPROVED_SUBMITTED';
    ticket.decidedAt = new Date().toISOString();
    return { ...ticket };
  }

  async approveSingleTicket(
    ticketId: string,
    riskConfigArg?: RiskBudgetConfig
  ): Promise<HumanOrderTicket> {
    const approved = this.approveTicket(ticketId, riskConfigArg);
    if (this.brokerHook) {
      await this.brokerHook.submitSingleApprovedOrder(approved);
    }
    return approved;
  }

  rejectTicket(ticketId: string): HumanOrderTicket {
    return this.rejectSingleTicket(ticketId);
  }

  rejectSingleTicket(ticketId: string): HumanOrderTicket {
    const ticket = this.tickets.get(ticketId);
    if (!ticket) {
      throw new Error(`Order ticket "${ticketId}" not found.`);
    }
    if (ticket.status !== 'AWAITING_HUMAN_APPROVAL') {
      throw new Error(`Order ticket "${ticketId}" is already ${ticket.status}.`);
    }
    ticket.status = 'REJECTED';
    ticket.decidedAt = new Date().toISOString();
    return { ...ticket };
  }

  listPendingTickets(): HumanOrderTicket[] {
    return Array.from(this.tickets.values())
      .filter((t) => t.status === 'AWAITING_HUMAN_APPROVAL')
      .map((t) => ({ ...t }));
  }

  getTicket(ticketId: string): HumanOrderTicket | undefined {
    const found = this.tickets.get(ticketId);
    return found ? { ...found } : undefined;
  }
}
