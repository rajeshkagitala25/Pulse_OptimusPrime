import { parentPort } from 'node:worker_threads';

/**
 * Pure ESM worker_threads Monte Carlo kernel for PulseOptimus Time Machine.
 * Uses Float64Array buffers and Mulberry32 PRNG to simulate 10,000 3-bar block-bootstrap
 * trajectories + 60-session real historical replay in ~5–15 ms off the main WS event loop.
 */
function createPrng(seed) {
  let s = (seed >>> 0) || 0x12345678;
  return () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function round2(n) {
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : 0;
}

function runSimulation(msg) {
  const t0 = performance.now();
  const {
    returns, // Float64Array of 5m percentage returns
    remainingBars,
    entrySpot,
    entryLtp,
    premiumTarget,
    premiumStopLoss,
    delta,
    gamma,
    theta,
    lotSize,
    lots,
    optionType,
    roundTripChargesInr,
    paths,
    blockSizeBars,
    fanPathCount,
    seed,
    barsPerSession,
  } = msg;

  const nRet = returns.length;
  const horizon = Math.max(0, Math.min(200, Math.floor(remainingBars)));
  const numPaths = Math.max(100, Math.floor(paths));
  const blockSize = Math.max(1, Math.min(10, Math.floor(blockSizeBars)));
  const maxFan = Math.max(1, Math.min(100, Math.floor(fanPathCount)));
  const qty = Math.max(1, lotSize * lots);

  const dirSign = optionType === 'CE' ? 1 : -1;
  const signedDelta = Math.abs(delta) * dirSign;
  const absGamma = Math.abs(gamma);
  const thetaPerBar = Math.abs(theta) / Math.max(1, barsPerSession);

  const rand = createPrng(seed);
  const maxStart = Math.max(1, nRet - blockSize);

  let targetHits = 0;
  let stopHits = 0;
  let flatCloses = 0;
  let totalNetPnl = 0;

  const fanPaths = [];
  const fanStride = Math.max(1, Math.floor(numPaths / maxFan));
  const sampleStride = Math.max(1, Math.floor(horizon / 16));

  for (let p = 0; p < numPaths; p++) {
    const captureFan = fanPaths.length < maxFan && p % fanStride === 0;
    const fanPoints = captureFan ? [round2(entryLtp)] : null;

    let spot = entrySpot;
    let outcome = 'FLAT';
    let exitPrem = entryLtp;
    let barIdx = 0;

    while (barIdx < horizon) {
      const start = Math.floor(rand() * maxStart);
      const stepsInBlock = Math.min(blockSize, horizon - barIdx);

      for (let b = 0; b < stepsInBlock; b++) {
        const ret = nRet > 0 ? returns[(start + b) % nRet] : 0;
        spot = spot * (1 + ret);
        barIdx++;

        const dS = spot - entrySpot;
        const prem = Math.max(
          0.05,
          entryLtp + signedDelta * dS + 0.5 * absGamma * dS * dS - thetaPerBar * barIdx
        );

        if (captureFan && (barIdx % sampleStride === 0 || barIdx === horizon)) {
          fanPoints.push(round2(prem));
        }

        if (prem >= premiumTarget) {
          outcome = 'WIN';
          exitPrem = premiumTarget;
          if (captureFan) fanPoints.push(round2(premiumTarget));
          barIdx = horizon;
          break;
        }
        if (prem <= premiumStopLoss) {
          outcome = 'STOP';
          exitPrem = premiumStopLoss;
          if (captureFan) fanPoints.push(round2(premiumStopLoss));
          barIdx = horizon;
          break;
        }
        exitPrem = prem;
      }
    }

    if (outcome === 'WIN') targetHits++;
    else if (outcome === 'STOP') stopHits++;
    else flatCloses++;

    totalNetPnl += (exitPrem - entryLtp) * qty - roundTripChargesInr;

    if (captureFan) {
      if (fanPoints.length < 2) {
        fanPoints.push(round2(exitPrem));
      }
      fanPaths.push({ outcome, points: fanPoints });
    }
  }

  // 60-Session Real Historical Match Replay over rolling historical blocks
  const bps = Math.max(10, Math.floor(barsPerSession));
  const totalSessions = Math.min(60, Math.max(1, Math.floor(nRet / bps)));
  let histFired = 0;
  let histTargets = 0;
  let histStops = 0;
  let histFlats = 0;

  if (horizon > 0 && nRet >= horizon + 5) {
    for (let sIdx = 0; sIdx < totalSessions; sIdx++) {
      const sessionStart = nRet - (totalSessions - sIdx) * bps;
      const entryOffset = Math.max(3, Math.min(sessionStart + 6, nRet - horizon - 1));
      if (entryOffset < 3 || entryOffset + horizon > nRet) continue;

      // Simple directional ignition filter matching the candidate's side
      const r1 = returns[entryOffset - 1];
      const r2 = returns[entryOffset - 2];
      const momentumMatch = dirSign > 0 ? r1 + r2 > 0 : r1 + r2 < 0;
      if (!momentumMatch) continue;

      histFired++;
      let spot = entrySpot;
      let resolved = false;
      for (let step = 1; step <= horizon; step++) {
        spot = spot * (1 + returns[entryOffset + step - 1]);
        const dS = spot - entrySpot;
        const prem = Math.max(
          0.05,
          entryLtp + signedDelta * dS + 0.5 * absGamma * dS * dS - thetaPerBar * step
        );
        if (prem >= premiumTarget) {
          histTargets++;
          resolved = true;
          break;
        }
        if (prem <= premiumStopLoss) {
          histStops++;
          resolved = true;
          break;
        }
      }
      if (!resolved) histFlats++;
    }
  }

  const targetFirstPct = round2((targetHits / numPaths) * 100);
  const stopFirstPct = round2((stopHits / numPaths) * 100);
  const openAtClosePct = round2((flatCloses / numPaths) * 100);
  const expectedValueInr = round2(totalNetPnl / numPaths);
  const histWinRatePct = histFired > 0 ? round2((histTargets / histFired) * 100) : 0;

  return {
    pathsSimulated: numPaths,
    computeMs: round2(performance.now() - t0),
    targetFirstPct,
    stopFirstPct,
    openAtClosePct,
    expectedValueInr,
    fanPaths,
    historicalMatch: {
      sessionsEvaluated: totalSessions,
      firedCount: histFired,
      targetHits: histTargets,
      stopHits: histStops,
      flatCloses: histFlats,
      winRatePct: histWinRatePct,
    },
  };
}

if (parentPort) {
  parentPort.on('message', (payload) => {
    try {
      const result = runSimulation(payload.data);
      parentPort.postMessage({ id: payload.id, ok: true, result });
    } catch (err) {
      parentPort.postMessage({
        id: payload.id,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });
}
