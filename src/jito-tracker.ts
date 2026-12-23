import { address, isSignature, type Address } from "@solana/kit";
import {
  attemptKey,
  evaluateJitoLanding,
  readJitoExecutions,
  readJitoLandings,
  type JitoAttempt,
  type JitoReceipt,
  type JitoObservation,
  type JitoTip,
} from "./jito.js";

type Pair = { inputMint: Address; outputMint: Address };
type Tracked = JitoObservation & JitoReceipt & { execution: "unverified" | "confirmed" | "failed"; checkedAt: number };
const DAY = 86400000;
const DEFAULT_WINDOW = 900000;
const INFLIGHT = 300000;
const RATE_MS = 1000;

export interface AdaptiveFeePolicy {
  /** Target for acknowledged bundles. This is a routing objective, not a guarantee. */
  targetLandingBps: number;
  /** Require this many resolved attempts before changing tiers. Defaults to ten. */
  minResolved?: number;
  /** Only use recent attempts for this pair. Defaults to fifteen minutes. */
  windowMs?: number;
  /** Never explore a higher tier. Defaults to 75. */
  maxPercentile?: JitoTip["percentile"];
  /** Allow a single lower-tier attempt after this much inactivity at that tier. Defaults to five minutes. */
  retryLowerAfterMs?: number;
}
function windowLength(value: number) {
  if (!Number.isSafeInteger(value) || value < 1 || value > DAY) throw new RangeError("Invalid tracking window");
  return value;
}
function wait(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    signal.throwIfAborted();
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", abort);
      resolve();
    }, ms);
    function abort() {
      clearTimeout(timer);
      reject(signal.reason);
    }
    signal.addEventListener("abort", abort, { once: true });
  });
}

/** One local, bounded receipt history per market and execution strategy. No automatic network or disk access. */
export class JitoLandingTracker {
  readonly #market: Pair;
  readonly #entries = new Map<string, Tracked>();
  readonly #signatures = new Set<string>();
  #nextRequest = 0;
  #busy = false;
  constructor({ inputMint, outputMint }: Pair) {
    if (inputMint === outputMint) throw new Error("Expected different swap mints");
    this.#market = { inputMint: address(inputMint), outputMint: address(outputMint) };
  }
  matches({ inputMint, outputMint }: Pair) {
    return inputMint === this.#market.inputMint && outputMint === this.#market.outputMint;
  }
  #trim(now: number) {
    for (const [id, r] of this.#entries)
      if (now - r.submittedAtMs > DAY) {
        this.#entries.delete(id);
        this.#signatures.delete(r.signature);
      }
  }
  #add(receipt: JitoReceipt, tip: JitoAttempt["tip"], submittedAtMs: number, now: number) {
    const { percentile, lamports, capped } = tip;
    const bid = { percentile, lamports, capped };
    const bundleId = attemptKey({ bundleId: receipt.bundleId, tip: bid, submittedAtMs }, now);
    const signature = receipt.signature;
    if (!isSignature(signature) || now - submittedAtMs > DAY) throw new Error("Invalid or expired receipt");
    const prev = this.#entries.get(bundleId);
    if (prev) {
      if (prev.signature !== signature || prev.tip.lamports !== lamports || prev.tip.percentile !== percentile || prev.tip.capped !== capped)
        throw new Error("Conflicting receipt");
      return;
    }
    if (this.#signatures.has(signature)) throw new Error("Duplicate transaction signature");
    if (this.#entries.size >= 10000) throw new Error("Receipt history is full");
    const entry: Tracked = { bundleId, signature, submittedAtMs, tip: bid, outcome: "unknown", execution: "unverified", checkedAt: 0 };
    this.#entries.set(bundleId, entry);
    this.#signatures.add(signature);
    return entry;
  }
  /** Add an accepted submission once. Repeated receipts keep the original submission time. */
  record(receipt: JitoReceipt, tip: JitoAttempt["tip"], submittedAtMs = Date.now()) {
    const now = Date.now();
    this.#trim(now);
    const added = this.#add(receipt, tip, submittedAtMs, now);
    if (added) this.#nextRequest = Math.max(this.#nextRequest, submittedAtMs + RATE_MS);
    return Boolean(added);
  }
  #recent(windowMs: number) {
    const now = Date.now();
    this.#trim(now);
    const since = now - windowLength(windowMs);
    return [...this.#entries.values()].filter((a) => a.submittedAtMs >= since);
  }
  report(windowMs = DEFAULT_WINDOW) {
    const entries = this.#recent(windowMs);
    let landed = 0,
      failed = 0,
      confirmed = 0,
      executionFailed = 0,
      confirmedTipsLamports = 0n;
    for (const row of entries) {
      if (row.outcome === "landed") landed++;
      if (row.outcome === "failed") failed++;
      if (row.execution === "confirmed") {
        confirmed++;
        confirmedTipsLamports += row.tip.lamports;
      }
      if (row.execution === "failed") executionFailed++;
    }
    const accepted = entries.length,
      resolved = landed + failed;
    return {
      accepted,
      landed,
      failed,
      unknown: accepted - resolved,
      confirmed,
      executionFailed,
      confirmedTipsLamports,
      landingBps: resolved ? Math.floor((landed * 10000) / resolved) : null,
      lowerBoundBps: accepted ? Math.floor((landed * 10000) / accepted) : null,
    };
  }
  /** Poll at most five receipts per call. Rotate by last check and never re-submit. */
  async refresh(signal?: AbortSignal) {
    signal?.throwIfAborted();
    const now = Date.now();
    if (this.#busy || now < this.#nextRequest) return 0;
    const pending = this.#recent(DAY)
      .filter((r) => r.execution === "unverified" && r.outcome !== "failed" && now - r.submittedAtMs < DEFAULT_WINDOW)
      .sort((a, b) => a.checkedAt - b.checkedAt || a.submittedAtMs - b.submittedAtMs);
    if (!pending.length) return 0;
    const inFlight = (r: Tracked) => r.outcome === "unknown" && now - r.submittedAtMs < INFLIGHT;
    const landing = inFlight(pending[0]);
    const batch = pending.filter((r) => inFlight(r) === landing).slice(0, 5);
    this.#busy = true;
    this.#nextRequest = now + RATE_MS;
    try {
      if (landing) {
        const updates = await readJitoLandings(batch, signal);
        signal?.throwIfAborted();
        for (const [i, r] of batch.entries()) r.outcome = updates[i].outcome;
      } else {
        const updates = await readJitoExecutions(batch, signal);
        signal?.throwIfAborted();
        for (const r of batch) {
          const update = updates.get(r.bundleId);
          if (!update || update.status === "processed") continue;
          r.outcome = "landed";
          r.execution = update.ok ? "confirmed" : "failed";
        }
      }
      return batch.length;
    } finally {
      this.#busy = false;
      for (const r of batch) r.checkedAt = now;
    }
  }
  /** Explicit, cancellable status polling. A transport error stops the loop without changing the outcome. */
  async monitor(signal: AbortSignal) {
    for (;;) {
      await this.refresh(signal);
      await wait(RATE_MS, signal);
    }
  }
  /** Start at the lowest tier. Only resolved misses can justify a higher bid. */
  recommend({ targetLandingBps, minResolved = 10, windowMs = DEFAULT_WINDOW, maxPercentile = 75, retryLowerAfterMs = 300000 }: AdaptiveFeePolicy) {
    if (!Number.isSafeInteger(retryLowerAfterMs) || retryLowerAfterMs < 1000 || retryLowerAfterMs > DAY) throw new RangeError("Invalid tier cooldown");
    const observations = this.#recent(windowMs);
    const tiers = evaluateJitoLanding({ observations, minLandingBps: targetLandingBps, minResolved, windowMs });
    if (!tiers.some((t) => t.percentile === maxPercentile) || targetLandingBps === 0) throw new RangeError("Invalid adaptive fee policy");
    const allowed = tiers.filter((t) => t.percentile <= maxPercentile);
    // Pending polls can lower the conservative bound without adding a single miss.
    // Keep a cheaper tier with sufficient resolved evidence in that case.
    const proven = allowed.find((t) => t.landed + t.failed >= minResolved && t.landingBps !== null && t.landingBps >= targetLandingBps);
    if (proven) {
      if (!proven.eligible) return { percentile: proven.percentile, reason: "hold", tiers } as const;
      const lower = allowed[allowed.indexOf(proven) - 1];
      const since = Date.now() - retryLowerAfterMs;
      if (lower && !observations.some((o) => o.tip.percentile === lower.percentile && o.submittedAtMs >= since))
        return { percentile: lower.percentile, reason: "retry-lower", tiers } as const;
      return { percentile: proven.percentile, reason: "target-met", tiers } as const;
    }
    for (const t of allowed) {
      if (t.landed + t.failed < minResolved) {
        return { percentile: t.percentile, reason: t.percentile === 25 ? "baseline" : "step-up", tiers } as const;
      }
    }
    return { percentile: null, reason: "no-eligible-tier", tiers } as const;
  }
  /** Private application data. Store only in trusted storage, never in logs or source control. */
  snapshot() {
    this.#trim(Date.now());
    return JSON.stringify({
      version: 1,
      ...this.#market,
      entries: [...this.#entries.values()].map((r) => ({
        bundleId: r.bundleId,
        signature: r.signature,
        submittedAtMs: r.submittedAtMs,
        tip: { ...r.tip, lamports: String(r.tip.lamports) },
        outcome: r.outcome,
        execution: r.execution,
      })),
    });
  }
  static restore(snapshot: string) {
    if (typeof snapshot !== "string" || snapshot.length > 5000000) throw new Error("Invalid tracker snapshot");
    const data = JSON.parse(snapshot);
    if (data?.version !== 1 || !Array.isArray(data.entries) || data.entries.length > 10000) throw new Error("Invalid tracker snapshot");
    const tracker = new JitoLandingTracker(data);
    const now = Date.now();
    for (const r of data.entries) {
      if (!Number.isSafeInteger(r?.submittedAtMs) || r.submittedAtMs < 0 || r.submittedAtMs > now) throw new Error("Invalid submission time");
      if (now - r.submittedAtMs > DAY) continue;
      if (
        typeof r.tip?.lamports !== "string" ||
        !/^\d{1,20}$/.test(r.tip.lamports) ||
        !["landed", "failed", "unknown"].includes(r.outcome) ||
        !["unverified", "confirmed", "failed"].includes(r.execution) ||
        (r.execution !== "unverified" && r.outcome !== "landed")
      )
        throw new Error("Invalid tracked outcome");
      const row = tracker.#add(r, { ...r.tip, lamports: BigInt(r.tip.lamports) }, r.submittedAtMs, now);
      if (!row) throw new Error("Duplicate receipt");
      row.outcome = r.outcome;
      row.execution = r.execution;
      tracker.#nextRequest = Math.max(tracker.#nextRequest, row.submittedAtMs + RATE_MS);
    }
    return tracker;
  }
}
