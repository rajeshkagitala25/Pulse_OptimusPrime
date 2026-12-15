import { getIstDateString } from '../core/sessionClock.ts';
import type {
  BulkBlockDeal,
  InstitutionalFlowContext,
  ParticipantOiSnapshot,
} from '../core/v2Types.ts';

export interface InstitutionalFlowFetcher {
  fetchParticipantOi?(istDate: string): Promise<ParticipantOiSnapshot[] | null>;
  fetchBulkBlockDeals?(istDate: string): Promise<BulkBlockDeal[] | null>;
}

export interface InstitutionalFlowResult extends InstitutionalFlowContext {
  readonly participantOi: ParticipantOiSnapshot[];
  readonly institutionalBias: 'BULLISH' | 'BEARISH' | 'NEUTRAL';
}

/**
 * Ingests daily FII/DII F&O Participant OI and NSE Bulk/Block deals (Spec §8)
 * with graceful NEUTRAL fallback when upstream NSE endpoints fail.
 */
export class InstitutionalFlowService {
  private readonly fetcher?: InstitutionalFlowFetcher;
  private latestContext: InstitutionalFlowResult | null = null;

  constructor(fetcher?: InstitutionalFlowFetcher) {
    this.fetcher = fetcher;
  }

  getLatest(): InstitutionalFlowResult | null {
    return this.latestContext;
  }

  async loadDailyContext(istDateOrNow?: string | Date): Promise<InstitutionalFlowResult> {
    const now = istDateOrNow instanceof Date ? istDateOrNow : new Date();
    const istDate = typeof istDateOrNow === 'string' ? istDateOrNow : getIstDateString(now);

    let participants: ParticipantOiSnapshot[] = [];
    let bulkBlockDeals: BulkBlockDeal[] = [];
    let isLive = false;
    let failed = false;

    try {
      if (this.fetcher?.fetchParticipantOi) {
        const res = await this.fetcher.fetchParticipantOi(istDate);
        if (Array.isArray(res)) {
          participants = res;
          if (res.length > 0) isLive = true;
        }
      }
      if (this.fetcher?.fetchBulkBlockDeals) {
        const res = await this.fetcher.fetchBulkBlockDeals(istDate);
        if (Array.isArray(res)) {
          bulkBlockDeals = res;
          if (res.length > 0) isLive = true;
        }
      }
    } catch {
      failed = true;
    }

    const fii = participants.find((p) => p.participant === 'FII');
    const dii = participants.find((p) => p.participant === 'DII');
    const fiiNet =
      fii?.futureIndexNet ??
      (fii ? (fii.futureIndexLong ?? 0) - (fii.futureIndexShort ?? 0) : 0);
    const diiNet =
      dii?.futureIndexNet ??
      (dii ? (dii.futureIndexLong ?? 0) - (dii.futureIndexShort ?? 0) : 0);
    const combined = fiiNet + diiNet;

    const directionalBias: 'BULLISH' | 'BEARISH' | 'NEUTRAL' =
      failed || !isLive
        ? 'NEUTRAL'
        : combined >= 5_000
          ? 'BULLISH'
          : combined <= -5_000
            ? 'BEARISH'
            : 'NEUTRAL';

    const ctx: InstitutionalFlowResult = {
      istDate,
      fetchedAt: now.toISOString(),
      isLive,
      source: isLive
        ? 'NSE F&O Participant OI & Bulk/Block Deals'
        : 'Institutional Flow Fallback (NEUTRAL)',
      participants,
      participantOi: participants,
      bulkBlockDeals,
      fiiIndexFuturesNet: fiiNet,
      diiIndexFuturesNet: diiNet,
      directionalBias,
      institutionalBias: directionalBias,
      notes: [
        `FII Index Futures Net: ${fiiNet >= 0 ? '+' : ''}${fiiNet}`,
        `DII Index Futures Net: ${diiNet >= 0 ? '+' : ''}${diiNet}`,
        `Bulk/Block Deals tracked: ${bulkBlockDeals.length}`,
      ],
    };

    this.latestContext = ctx;
    return ctx;
  }

  async fetchDailyContext(now: Date = new Date()): Promise<InstitutionalFlowResult> {
    return this.loadDailyContext(now);
  }
}
