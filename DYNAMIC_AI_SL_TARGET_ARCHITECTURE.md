# Dynamic AI-Monitored SL / Target Re-Adjustment Architecture

> **Status:** Architecture & Implementation Blueprint (Design Only — Not Yet Implemented)  
> **Target System:** PulseOptimus Prime / AstraQ Engine (NSE & BSE F&O Option Buying)  
> **Recommended Pattern:** **Option C (Two-Tier Hybrid: Fast Deterministic Guard + Async AI Supervisor)** + **Option D (Automatic Multi-Lot Scale-Out when `lots >= 2`)**

---

## 1. Problem Statement & Core Motivation

In Indian F&O **option buying** (NIFTY, BANKNIFTY, SENSEX, and Top-10 NSE F&O stocks), entry-time Stop-Loss (SL) and Target levels are computed from a single snapshot of momentum, ATR, and India VIX. Holding an option position for 60+ minutes on static entry levels causes three structural failure modes:

1. **Theta & IV Decay Bleed:** Even if the underlying stays flat after an initial burst, weekly/monthly option premiums decay continuously. A stagnant trade held for >45 minutes often degrades into a slow stop-loss.
2. **Mid-Trade Momentum Reversals:** Institutional flow, strike OI buildup, or 5m VWAP/EMA9 structure frequently flips long before the original static SL is touched—turning winning or flat positions into full SL losses.
3. **Capped Trend Runners:** On genuine directional expansion days, a static entry target exits prematurely instead of converting into a dynamic trailing runner.

**Design Goal:** Continuously monitor every open position in parallel using live Upstox V3 ticks, 5m candle closes, and AstraQ/Gemini conviction re-scoring—while enforcing mathematically unbreakable risk invariants so AI latency, hallucinations, or whipsaws can **never** widen risk or cause double fills.

---

## 2. High-Level Architecture Diagram

```text
                Upstox V3 WebSocket (Live Spot + Active Option Ticks)
                                        │
                    ┌───────────────────┴───────────────────┐
                    ▼                                       ▼
    ┌─────────────────────────────────┐     ┌──────────────────────────────────┐
    │ TIER 1: FAST DETERMINISTIC GUARD│     │ TIER 2: ASYNC AI SUPERVISOR      │
    │ (In-Process · <50ms · Per Tick) │     │ (Non-Blocking · 5m Bar / Anomaly)│
    ├─────────────────────────────────┤     ├──────────────────────────────────┤
    │ • Update peakLtp & MFE/MAE      │     │ Stage 1: AstraQ v11 Re-Scoring   │
    │ • Ratchet Trailing SL Engine    │     │  - Score live 35 features (<1ms) │
    │ • Theta Time-Stop (Stagnation)  │     │  - Same-Dir vs Opposite-Dir Prob │
    │ • Hard 5m Structure Break Check │     │  - Compute Conviction Decay Δ    │
    │ • 15:15 IST Intraday Square-Off │     │                                  │
    │ • Multi-Lot T1 50% Scale-Out    │     │ Stage 2: Gemini Reversal Arbiter │
    └───────────────┬─────────────────┘     │  - Event-triggered ONLY (not     │
                    │                       │    every tick; ~5-15 calls/day)  │
                    │                       │  - Strict JSON bounded action:   │
                    │                       │    HOLD | TIGHTEN_SL |           │
                    │                       │    EXTEND_TARGET | EXIT_REVERSAL │
                    └───────────┬───────────┘
                                ▼
              ┌───────────────────────────────────┐
              │       RISK INVARIANT GATE         │
              │  (Unbreakable Server-Side Laws)   │
              ├───────────────────────────────────┤
              │ 1. SL Ratchet-Only (NEVER widen)  │
              │ 2. Net-After-Charges Floor Check  │
              │ 3. Per-Position Async Mutex Lock  │
              │ 4. Upstox Modify Rate Throttle    │
              │    (>=20s cooldown & >=₹1.50 Δ)   │
              │ 5. Tick Rounding (₹0.05 multiple) │
              │ 6. Atomic Cancel-SL-Before-Exit   │
              └─────────────────┬─────────────────┘
                                │
          ┌─────────────────────┼─────────────────────┐
          ▼                     ▼                     ▼
  Upstox Broker API      Persistent Audit &     Browser WebSocket
  (PUT /v2/order/modify  Counterfactual Log       (/ws/v3 Push to
   DELETE /cancel +      (Actual Exit P&L vs     Web & Mobile UI)
   Exit Order)           Static Baseline P&L)
```

---

## 3. Core Data Contracts & Lifecycle State

Every open position must maintain explicit lifecycle telemetry (persisted across restarts in the state store / database so trailing peaks are never lost on cold boots):

```ts
export type DynamicExitActionType =
  | 'HOLD'
  | 'TIGHTEN_SL'
  | 'EXTEND_TARGET'
  | 'PARTIAL_BOOK_50'
  | 'EXIT_REVERSAL'
  | 'EXIT_THETA_STALL';

export interface PositionLifecycleState {
  auditId: string;
  symbol: string;
  optionInstrumentKey: string;
  direction: 'BUY_CALL' | 'BUY_PUT';
  openedAtMs: number;
  entryPrice: number;
  initialSlPrice: number;
  currentSlPrice: number;
  initialTargetPrice: number;
  currentTargetPrice: number;
  remainingQty: number;
  initialQty: number;
  partialBooked: boolean;

  // Live excursion telemetry
  peakLtp: number;
  troughLtp: number;
  peakUnrealizedPct: number;        // MFE %
  maxAdversePct: number;            // MAE %
  entryConvictionPct: number;       // AstraQ prob at entry
  latestSameDirProbPct: number;     // Re-scored AstraQ prob (same dir)
  latestOppositeDirProbPct: number; // Re-scored AstraQ prob (opposite dir)

  // Execution & throttling locks
  mutationLock: boolean;            // Prevents concurrent modify/exit races
  lastSlModifyAtMs: number;
  slModifyCount: number;
  lastAiEvalAtMs: number;
  adjustmentLog: Array<{
    timestampIso: string;
    source: 'TIER1_GUARD' | 'ASTRAQ_ML' | 'GEMINI_ARBITER';
    action: DynamicExitActionType;
    prevSl: number;
    nextSl: number;
    prevTarget: number;
    nextTarget: number;
    ltpAtDecision: number;
    convictionDeltaPct: number;
    reason: string;
    acceptedByGate: boolean;
    gateRejectionReason?: string;
  }>;
}
```

---

## 4. Tier-1: Fast Deterministic Guard (<50ms, Always On)

Runs locally on live Upstox ticks and 5m candle closes with **zero external API dependency**.

### 4.1 Cost-Adjusted Breakeven Floor (Indian F&O Charges)
Because NSE/BSE option buying carries **₹40 round-trip brokerage + 0.15% STT on sell premium + exchange txn + SEBI + stamp duty + 18% GST**, "breakeven" is **never** `entryPrice`. Compute the true cost-adjusted floor:

$$\text{BreakevenLtp} = \text{entryPrice} + \frac{\text{EstimatedRoundTripChargesInr}}{\text{quantity}} + \text{tickBuffer}$$

### 4.2 Ratchet-Only Dynamic Trailing Ladder
| Milestone (`peakUnrealizedPct`) | Action | SL Placement |
| :--- | :--- | :--- |
| `+12%` to `+18%` | Lock Breakeven+Charges | `max(currentSl, BreakevenLtp)` |
| `+18%` to `+28%` | Profit Lock + Optional Scale-Out | If `lots >= 2` and `!partialBooked`: book 50% at market/limit, move remaining SL to `BreakevenLtp + 3%`. If `lots === 1`: trail SL to `entryPrice + 40% of peakGain`. |
| `+28%`+ | Runner Mode | Trail SL dynamically below `peakLtp - max(0.35 * peakGain, 1.2 * option5mAtr)` |

### 4.3 Theta Time-Stop (Anti-Stagnation Schedule)
Prevents trades from sitting dead for >60 minutes bleeding theta:
- **Stage 1 (`25–35 min open`):** If `peakUnrealizedPct < +6%` AND current unrealized P&L is between `-8%` and `+4%`, tighten SL by 35% of remaining risk distance.
- **Stage 2 (`40–50 min open`):** If trade has still not reached `+10%` AND `latestSameDirProbPct < 52%`, trigger `EXIT_THETA_STALL`.
- **Expiry-Day Accelerator (`isExpiryDay === true` or `dte === 0`):** Compress Stage 1 to `15–20 min` and Stage 2 to `25–30 min` due to accelerated afternoon gamma/theta decay.

### 4.4 Hard Microstructure Reversal Guard (5m Candle Close Confirmed)
To avoid single-tick stop-hunt whipsaws, structural reversal exits require **5m candle close confirmation** (unless an extreme crash hits the broker-resting SL):
- **For `BUY_CALL` (CE):** Underlying closes 5m bar below `VWAP` **and** below `5m EMA-9`, with negative `adxSlope` or bearish strike OI buildup (`oiVelocityDir < -0.5`).
- **For `BUY_PUT` (PE):** Underlying closes 5m bar above `VWAP` **and** above `5m EMA-9`, with positive upward breakout velocity.

---

## 5. Tier-2: Async AI Supervisor (Non-Blocking)

Runs strictly **off the tick hot path** so it never adds latency to Upstox WebSocket ingestion or UI updates.

### 5.1 Stage 1 — Local AstraQ v11 Conviction Re-Scoring (Every 5m Bar Close, <1ms)
For each open position:
1. Build the fresh 35-feature vector from live underlying 5m bars + live NSE_FO option-chain snapshot.
2. Run `predictTwoSpecialistBrainV2()` for **both** the active direction (`sameDir`) and opposite direction (`oppDir`).
3. Compute `convictionDelta = liveSameDirProbPct - entryConvictionPct`.

**Decision Matrix:**
- **Conviction Flip (`liveSameDirProbPct < 44%` AND `liveOppDirProbPct >= 60%`):** Emit `EXIT_REVERSAL` (or tighten SL aggressively to `LTP - 0.5 * optionAtr` if trade is still in small green and above VWAP).
- **Conviction Erosion (`convictionDelta <= -18%`):** Emit `TIGHTEN_SL` halfway between `currentSlPrice` and `LTP`.
- **Conviction Expansion (`liveSameDirProbPct >= 78%` AND `unrealizedPct >= +15%` AND rising ADX/RVOL):** Emit `EXTEND_TARGET` (+25% to +40% upside room) and convert trade into a trailing runner so winners aren't capped early.

### 5.2 Stage 2 — Event-Triggered Gemini Reversal Arbiter (Optional)
Do **NOT** poll Gemini every cycle. Invoke Gemini **only** when an anomaly trigger fires (approx. 5–15 calls/day):
- Trigger A: Trade open `>= 25 min` with stagnant/fading profit (`peakUnrealizedPct >= 10%` retraced by `>= 40%`).
- Trigger B: AstraQ `convictionDelta <= -15%` OR `liveOppDirProbPct >= 58%`.
- Trigger C: India VIX intraday jump `>= +4%` while holding an option.

**Strict Structured JSON Output Contract:**
```json
{
  "action": "HOLD | TIGHTEN_SL | EXTEND_TARGET | EXIT_REVERSAL",
  "suggestedSlPrice": 142.50,
  "suggestedTargetPrice": 215.00,
  "confidencePct": 82,
  "reasoning": "5m close lost VWAP with Call OI surge at 24500 strike; momentum thesis invalidated."
}
```
- **Timeout:** Hard `3500ms` timeout (`AbortSignal.timeout(3500)`). On timeout/429/error, gracefully fall back to Tier-1 + AstraQ ML with zero disruption.

### 5.3 Stage 3 — Future Dedicated Exit-Specialist ML Model
Once 300–500+ trades are archived with per-minute MFE/MAE trajectories, train a lightweight second GBDT (`Specialist C: Exit/Hold Classifier`) incorporating **position-aware features**:
`minutesHeld`, `unrealizedPnlPct`, `drawdownFromPeakPct`, `liveSameDirProb`, `liveOppDirProb`, `convictionDelta`, `dte`, `vixDeltaSinceEntry`, `optionIvChange`.

---

## 6. Critical Edge Cases & Implementation Guardrails (Must Be Enforced)

| # | Risk / Edge Case | Mandatory Implementation Safeguard |
| :--- | :--- | :--- |
| 1 | **AI Widens Stop-Loss ("Hope Mode")** | **Ratchet-Only Law:** `RiskInvariantGate` unconditionally rejects any `nextSl < currentSlPrice` (or `nextSl < initialSlPrice`). Max risk at entry can ONLY shrink, never grow. |
| 2 | **Order Race Condition (Double Fill / Short Position)** | **Per-Position Async Mutex + Broker Status Check:** If `EXIT_REVERSAL` fires at the exact millisecond the resting Upstox SL triggers, a naive cancel+sell could create an unintended **naked short option**! Always acquire `position.mutationLock`, cancel resting SL, verify cancel confirmation / filled qty via Upstox order status (`GET /v2/order/details`), and only sell the **confirmed remaining open qty**. |
| 3 | **Upstox API Rate Limits / Modify Rejection** | Enforce **20–30 second minimum cooldown** between `PUT /v2/order/modify` calls per order, require a minimum price step (`max(₹1.50, 1.5% of premium)`), cap max modifications per order (e.g., 12), and round all prices strictly to **₹0.05 tick size**. |
| 4 | **SL-Limit Execution Slippage (Unfilled SL)** | On NSE/BSE F&O options, `SL-M` orders are restricted/disallowed on many illiquid option strikes. Use `SL` (Stop-Loss Limit) with a protective limit buffer below `trigger_price` (e.g., `limitPrice = roundToTick(triggerPrice * 0.985)` or `triggerPrice - 2.0`) so fast drops still fill cleanly. |
| 5 | **Whipsaw / Death by 0.15% STT Churn** | Never trigger `EXIT_REVERSAL` inside the first **5 minutes** after entry (grace window, except hard broker SL). Require **5m bar close** confirmation for structure breaks, and require minimum `confidencePct >= 75` for Gemini early exits. |
| 6 | **Container Restart / State Loss Mid-Trade** | Persist `peakLtp`, `currentSlPrice`, `currentTargetPrice`, `partialBooked`, and `adjustmentLog` to the backing database on every mutation so a server restart never resets a trailed SL back to entry SL. |
| 7 | **Stale Feed / Network Disconnect** | Never fire `EXIT_REVERSAL` or `TIGHTEN_SL` using stale ticks (`tickAgeMs > 5000`). Rely on the broker-resting SL order sitting directly on Upstox/NSE servers during any outage. |
| 8 | **15:15 IST Intraday Auto-Square-Off Precedence** | Hard `15:15 IST` intraday flatten always overrides AI `HOLD` or `EXTEND_TARGET` decisions to prevent broker RMS auto-square-off penalties. |

---

## 7. Proof of Alpha: Shadow Counterfactual Validation Framework

Before letting dynamic exits govern real capital, **prove** they beat static entry SL/Target mathematically:

1. **Phase 1 — Shadow Telemetry Mode (Days 1–5):**
   - Run Tier-1 + Tier-2 in **observation-only mode** while static SL/Target manages the trade (or vice versa in Live Shadow Paper mode).
   - Record every virtual dynamic decision (`virtualExitPrice`, `virtualSl`, `reason`) alongside the actual static outcome.
2. **Phase 2 — Counterfactual Post-Exit Tracker (Always On):**
   - Whenever Dynamic AI exits early or tightens SL, keep subscribing to that option contract for **+30 minutes** (or until 15:15 IST) to compute:
     - `actualDynamicNetPnlInr` (after 0.15% STT + charges)
     - `counterfactualStaticNetPnlInr` (what would have happened under static entry SL/Target)
     - `dynamicAlphaInr = actualDynamicNetPnlInr - counterfactualStaticNetPnlInr`
3. **Promotion Criteria:** Promote from Shadow to Active only when rolling `dynamicAlphaInr > 0`, win-rate/Profit Factor improves, and average holding time of losing trades drops materially.

---

## 8. Planned Codebase Touchpoints (For Future Implementation)

- `src/lib/hybridBrainTypes.ts` — Add `PositionLifecycleState`, `DynamicExitActionType`, and `CounterfactualExitRecord` interfaces.
- `src/lib/positionSupervisor.ts` *(new module)* — Implement Tier-1 Fast Guard, Tier-2 AstraQ Re-Scoring, optional Gemini Reversal Arbiter, and `RiskInvariantGate`.
- `src/lib/executionEngine.ts` — Wire per-position `mutationLock`, atomic cancel-verify-exit sequence, throttled `upstoxModifyOrder()`, and multi-lot 50% scale-out (`lots >= 2`).
- `src/lib/autonomousDaemon.ts` — Invoke `PositionSupervisor` on tick stream (Tier-1) and 5m candle close / anomaly events (Tier-2) in parallel across open positions.
- `src/lib/astraqStateStore.ts` + Production DB — Persist `PositionLifecycleState` & `CounterfactualExitRecord` for crash recovery and admin analytics.
- `src/components/OrchestratorCanvas.tsx` — Display live dynamic SL/Target ratchet badge, live AstraQ conviction trend (`72% → 58%`), and adjustment audit timeline per open position.
