import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import { round2 } from './quant.ts';
import type {
  TimeMachineInput,
  TimeMachineResult,
  TimeMachineVerdict,
} from './v2Types.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const WORKER_SCRIPT = path.join(__dirname, 'timeMachineWorker.mjs');

/**
 * Spec §6.3 strict Time Machine Verdict Precedence:
 * 1. `NEGATIVE_EV` if `expectedValueInr < 0 || stopFirstPct >= targetFirstPct`
 * 2. `COIN_FLIP` if `Math.abs(targetFirstPct - stopFirstPct) <= 3 || expectedValueInr <= 0`
 * 3. `EDGE` otherwise (`targetFirstPct - stopFirstPct > 3 && expectedValueInr > 0`)
 */
export function classifyTimeMachineVerdict(
  targetFirstPct: number,
  stopFirstPct: number,
  expectedValueInr: number
): TimeMachineVerdict {
  if (expectedValueInr < 0 || stopFirstPct >= targetFirstPct) {
    return 'NEGATIVE_EV';
  }
  if (Math.abs(targetFirstPct - stopFirstPct) <= 3 || expectedValueInr <= 0) {
    return 'COIN_FLIP';
  }
  return 'EDGE';
}

function classifyTimeMachineVerdictWithReason(
  targetFirstPct: number,
  stopFirstPct: number,
  expectedValueInr: number
): { verdict: TimeMachineVerdict; blockReason: string | null } {
  const verdict = classifyTimeMachineVerdict(targetFirstPct, stopFirstPct, expectedValueInr);
  if (verdict === 'NEGATIVE_EV') {
    return {
      verdict,
      blockReason: `Time Machine NEGATIVE_EV: Target ${targetFirstPct.toFixed(1)}% vs Stop ${stopFirstPct.toFixed(1)}%, EV ₹${expectedValueInr.toFixed(2)}`,
    };
  }
  if (verdict === 'COIN_FLIP') {
    return {
      verdict,
      blockReason: `Time Machine COIN_FLIP: Target ${targetFirstPct.toFixed(1)}% vs Stop ${stopFirstPct.toFixed(1)}% (spread <= 3% or EV <= 0)`,
    };
  }
  return { verdict: 'EDGE', blockReason: null };
}

interface PendingJob {
  resolve: (value: Omit<TimeMachineResult, 'verdict' | 'blockReason'>) => void;
  reject: (err: Error) => void;
}

/**
 * Warm persistent `worker_threads` pool running 10,000-path 3-bar Block-Bootstrap Monte Carlo
 * + 60-session real replay in < 40 ms off the main WebSocket event loop.
 */
export class TimeMachineEngine {
  private readonly poolSize: number;
  private readonly workers: Worker[] = [];
  private readonly pending = new Map<number, PendingJob>();
  private nextJobId = 1;
  private rrIndex = 0;
  private initialized = false;
  private closed = false;

  constructor(options?: { poolSize?: number }) {
    this.poolSize = Math.max(1, Math.min(4, options?.poolSize ?? 2));
  }

  private ensurePool(): void {
    if (this.closed) {
      throw new Error('TimeMachineEngine has been closed.');
    }
    if (this.initialized) return;
    this.initialized = true;

    for (let i = 0; i < this.poolSize; i++) {
      // Spawn pure ESM worker with execArgv: [] so tsx/--test flags never slow or break worker boot
      const worker = new Worker(WORKER_SCRIPT, { execArgv: [] });
      worker.unref();
      worker.on('message', (msg: { id: number; ok: boolean; result?: any; error?: string }) => {
        const job = this.pending.get(msg.id);
        if (!job) return;
        this.pending.delete(msg.id);
        if (msg.ok && msg.result) {
          job.resolve(msg.result);
        } else {
          job.reject(new Error(msg.error ?? 'TimeMachine worker failure'));
        }
      });
      worker.on('error', (err) => {
        for (const [id, job] of this.pending.entries()) {
          this.pending.delete(id);
          job.reject(err instanceof Error ? err : new Error(String(err)));
        }
      });
      this.workers.push(worker);
    }
  }

  async evaluate(input: TimeMachineInput): Promise<TimeMachineResult> {
    this.ensurePool();
    const t0 = performance.now();

    const bars = input.bars5m;
    const retCount = Math.max(0, bars.length - 1);
    const returns = new Float64Array(retCount);
    for (let i = 1; i < bars.length; i++) {
      const prevClose = bars[i - 1].close;
      returns[i - 1] = prevClose > 0 ? (bars[i].close - prevClose) / prevClose : 0;
    }

    const jobId = this.nextJobId++;
    const worker = this.workers[this.rrIndex % this.workers.length];
    this.rrIndex = (this.rrIndex + 1) % this.workers.length;

    const payload = {
      returns,
      remainingBars: input.remainingBars,
      entrySpot: input.entrySpot,
      entryLtp: input.entryLtp,
      premiumTarget: input.premiumTarget,
      premiumStopLoss: input.premiumStopLoss,
      delta: input.delta,
      gamma: input.gamma,
      theta: input.theta,
      lotSize: input.lotSize,
      lots: input.lots ?? 1,
      optionType: input.optionType,
      roundTripChargesInr: input.roundTripChargesInr,
      paths: input.paths ?? 10_000,
      blockSizeBars: input.blockSizeBars ?? 3,
      fanPathCount: input.fanPathCount ?? 35,
      seed: input.seed ?? 20261205,
      barsPerSession: input.barsPerSession ?? 75,
    };

    const raw = await new Promise<Omit<TimeMachineResult, 'verdict' | 'blockReason'>>(
      (resolve, reject) => {
        this.pending.set(jobId, { resolve, reject });
        worker.postMessage({ id: jobId, data: payload }, [returns.buffer]);
      }
    );

    const { verdict, blockReason } = classifyTimeMachineVerdictWithReason(
      raw.targetFirstPct,
      raw.stopFirstPct,
      raw.expectedValueInr
    );

    return {
      ...raw,
      computeMs: round2(performance.now() - t0),
      verdict,
      blockReason,
    };
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await Promise.all(this.workers.map((w) => w.terminate()));
    this.workers.length = 0;
    this.pending.clear();
  }
}
