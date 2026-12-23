import { readRemoteJson } from "./remote-json.js";
import {
  AccountRole,
  address,
  assertIsFullySignedTransaction,
  getBase64EncodedWireTransaction,
  getSignatureFromTransaction,
  isSignature,
  getTransactionDecoder,
  getTransactionEncoder,
  type Address,
  type Instruction,
  type Transaction,
  type Signature,
  type GetGenesisHashApi,
  type Rpc,
} from "@solana/kit";
import type { ProtectedSwapOptions, ProtectedSwapPlan } from "./swap-protection.js";
import { verifySwapSignatures } from "./swap-retry.js";
import type { DynamicPriorityFeeOptions } from "./compute.js";

// Pin the published mainnet recipients. Never accept a payment address from a price feed.
// https://docs.jito.wtf/lowlatencytxnsend/#gettipaccounts
export const JITO_TIP_ACCOUNTS = Object.freeze(
  [
    "96gYZGLnJYVFmbjzopPSU6QiEV5fGqZNyN9nmNhvrZU5",
    "HFqU5x63VTqvQss8hp11i4wVV8bD44PvwucfZ2bU7gRe",
    "Cw8CFyM9FkoMi7K7Crf6HNQqf4uEMzpKw6QNghXLvLkY",
    "ADaUMid9yfUytqMBgopwjb2DTLSokTSzL1zt6iGPaS49",
    "DfXygSm4jCyNCybVYYK6DwvWqjKee8pbDmJGcLWNDXjh",
    "ADuUkR4vqLUMWXxW9gh6D6L8pMSawimctcNZ5pGwDcEt",
    "DttWaMuVvTiduZRnguLF7jNxTgiMBZ1hyAumKUiL2KRL",
    "3AVi9Tg9Uo68tJfuvoKvqKNWKkC5wPdSSdeBnizKZ6jT",
  ].map((a) => address(a)),
);
const engine = "https://mainnet.block-engine.jito.wtf/api/v1/bundles";
const minimum = 1000n;
const MAX = (1n << 64n) - 1n;
const levels = [25, 50, 75, 95, 99] as const;
type Percentile = (typeof levels)[number];
export interface JitoTipFloor {
  timestampMs: number;
  lamports: Readonly<Record<Percentile, bigint>>;
}
export interface JitoTipPolicy {
  tipFloor: JitoTipFloor;
  /** Defaults to the 25th percentile of recently landed tips. */
  tipPercentile?: Percentile;
  maxTipLamports: bigint;
}
export interface PrivateSwapOptions
  extends
    Omit<ProtectedSwapOptions, keyof DynamicPriorityFeeOptions | "recentSlots" | "jitoDontFront" | "maxPriorityFeeLamports" | "minMicroLamportsPerCU">,
    JitoTipPolicy {
  cluster: "mainnet";
  maxTotalCostLamports: bigint;
}
export interface JitoReceipt {
  bundleId: string;
  signature: Signature;
  /** Set only by adaptive swaps. False means the accepted receipt needs manual reconciliation. */
  tracked?: boolean;
}
export interface PrivateSwapPlan extends ProtectedSwapPlan {
  tip: JitoTip;
  /** Recheck the signed message and send one bundle, once. Never broadcasts through the simulation RPC. */
  submit: (signed: Transaction, signal?: AbortSignal) => Promise<JitoReceipt>;
}
export type JitoTip = ReturnType<typeof estimateJitoTip> & { account: Address };

function fresh(timestamp: number) {
  const age = Date.now() - timestamp;
  if (!Number.isSafeInteger(timestamp) || age < -5000 || age > 120000) throw new Error("Stale or invalid Jito tip timestamp");
}
function validateFloor(floor: JitoTipFloor) {
  fresh(floor.timestampMs);
  let last = 0n;
  for (const p of levels) {
    const value = floor.lamports[p];
    if (typeof value !== "bigint" || value < last || value > MAX) throw new Error("Invalid Jito tip distribution");
    last = value;
  }
}
export function estimateJitoTip({ tipFloor, tipPercentile = 25, maxTipLamports }: JitoTipPolicy) {
  validateFloor(tipFloor);
  if (!levels.includes(tipPercentile)) throw new RangeError("Invalid tip percentile");
  if (typeof maxTipLamports !== "bigint" || maxTipLamports < minimum || maxTipLamports > MAX) throw new RangeError("Invalid maxTipLamports");
  const observed = tipFloor.lamports[tipPercentile];
  const target = observed < minimum ? minimum : observed;
  return {
    timestampMs: tipFloor.timestampMs,
    percentile: tipPercentile,
    targetLamports: target,
    lamports: target > maxTipLamports ? maxTipLamports : target,
    capped: target > maxTipLamports,
  };
}

function record(x: unknown): x is Record<string, unknown> {
  return x !== null && typeof x === "object" && !Array.isArray(x);
}
async function request(url: string, signal?: AbortSignal, body?: string): Promise<unknown> {
  signal?.throwIfAborted();
  const timeout = AbortSignal.timeout(5000);
  const response = await fetch(url, {
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    redirect: "error",
    credentials: "omit",
    cache: "no-store",
    referrerPolicy: "no-referrer",
    ...(body ? { method: "POST", headers: { "Content-Type": "application/json" }, body } : {}),
  });
  if (!response.ok) throw new Error("Jito HTTP " + response.status);
  return readRemoteJson(response, 256 * 1024);
}
/** Read the public SOL-denominated tip feed without sending any swap data. */
export async function readJitoTipFloor(signal?: AbortSignal): Promise<JitoTipFloor> {
  const data = await request("https://bundles.jito.wtf/api/v1/bundles/tip_floor", signal);
  if (!Array.isArray(data) || data.length !== 1 || !record(data[0]) || typeof data[0].time !== "string") throw new Error("Invalid Jito tip response");
  const row = data[0];
  const lamports = {} as Record<Percentile, bigint>;
  for (const p of levels) {
    const sol = row["landed_tips_" + p + "th_percentile"];
    if (typeof sol !== "number" || !Number.isFinite(sol) || sol < 0 || sol > Number.MAX_SAFE_INTEGER / 1e9) throw new Error("Invalid Jito tip value");
    // The SOL feed contains floating point noise even for whole lamport values.
    const amount = sol * 1e9;
    const whole = Math.round(amount);
    lamports[p] = BigInt(Math.abs(amount - whole) <= Math.min(1e-6, amount * Number.EPSILON) ? whole : Math.ceil(amount));
  }
  const floor = { timestampMs: Date.parse(data[0].time), lamports };
  validateFloor(floor);
  return floor;
}

export function chooseTip(options: PrivateSwapOptions): JitoTip {
  if (options.cluster !== "mainnet") throw new Error("Jito requires explicit mainnet selection");
  if (typeof options.maxTotalCostLamports !== "bigint" || options.maxTotalCostLamports < minimum || options.maxTotalCostLamports > MAX)
    throw new RangeError("Invalid maxTotalCostLamports");
  const estimate = estimateJitoTip(options);
  const account = JITO_TIP_ACCOUNTS[crypto.getRandomValues(new Uint8Array(1))[0] % JITO_TIP_ACCOUNTS.length];
  return Object.freeze({ ...estimate, account });
}
export function assertNoTip(payer: Address, instructions: readonly Instruction[]) {
  if (
    JITO_TIP_ACCOUNTS.includes(payer) ||
    instructions.some((ix) => JITO_TIP_ACCOUNTS.includes(ix.programAddress) || ix.accounts?.some((a) => JITO_TIP_ACCOUNTS.includes(a.address)))
  )
    throw new Error("Unexpected Jito tip account in swap");
}
export function tipInstruction(payer: Address, instructions: readonly Instruction[], tip: JitoTip): Instruction {
  assertNoTip(payer, instructions);
  const data = new Uint8Array(12);
  const view = new DataView(data.buffer);
  view.setUint32(0, 2, true); // SystemInstruction::Transfer
  view.setBigUint64(4, tip.lamports, true);
  return {
    programAddress: address("11111111111111111111111111111111"),
    accounts: [
      { address: payer, role: AccountRole.WRITABLE_SIGNER },
      { address: tip.account, role: AccountRole.WRITABLE },
    ],
    data,
  };
}

async function call(method: "sendBundle" | "getBundleStatuses" | "getInflightBundleStatuses", params: unknown[], signal?: AbortSignal) {
  const reply = await request(engine, signal, JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }));
  if (!record(reply) || reply.jsonrpc !== "2.0" || reply.id !== 1 || "error" in reply || !("result" in reply))
    throw new Error("Invalid or rejected Jito response");
  return reply.result;
}
function validId(id: unknown): id is string {
  return typeof id === "string" && /^[a-f0-9]{64}$/i.test(id);
}

export interface JitoAttempt {
  bundleId: string;
  /** Local time of the original submission. Preserve it across status polls. */
  submittedAtMs: number;
  tip: Pick<JitoTip, "percentile" | "lamports" | "capped">;
}
export interface JitoObservation extends JitoAttempt {
  outcome: "landed" | "failed" | "unknown";
}
export interface LandingPolicy {
  observations: readonly JitoObservation[];
  minLandingBps: number;
  /** Minimum resolved attempts per tip percentile. Defaults to ten. */
  minResolved?: number;
  /** Rolling history window in milliseconds. Defaults to fifteen minutes. */
  windowMs?: number;
}

export function attemptKey(attempt: JitoAttempt, now: number) {
  const { bundleId, submittedAtMs, tip } = attempt;
  if (
    !validId(bundleId) ||
    !Number.isSafeInteger(submittedAtMs) ||
    submittedAtMs < 0 ||
    submittedAtMs > now ||
    !levels.includes(tip.percentile) ||
    typeof tip.lamports !== "bigint" ||
    tip.lamports < minimum ||
    tip.lamports > MAX ||
    typeof tip.capped !== "boolean"
  ) {
    throw new Error("Invalid Jito attempt");
  }
  return bundleId.toLowerCase();
}

/** Poll one batch from Jito's five-minute in-flight window. This does not verify execution success. */
export async function readJitoLandings(attempts: readonly JitoAttempt[], signal?: AbortSignal): Promise<JitoObservation[]> {
  if (!attempts.length || attempts.length > 5) throw new RangeError("Expected one to five Jito attempts");
  const now = Date.now();
  const snapshots = attempts.map((a) => ({ ...a, tip: { ...a.tip } }));
  const ids = snapshots.map((a) => attemptKey(a, now));
  if (new Set(ids).size !== ids.length) throw new Error("Duplicate bundle ID");
  const result = await call("getInflightBundleStatuses", [ids], signal);
  if (result === null) return snapshots.map((a) => ({ ...a, outcome: "unknown" }));
  if (!record(result) || !Array.isArray(result.value) || result.value.length > ids.length) throw new Error("Invalid Jito landing response");
  const observed = new Map<string, JitoObservation["outcome"]>();
  for (const row of result.value as unknown[]) {
    if (row === null) continue;
    if (!record(row) || !validId(row.bundle_id)) throw new Error("Invalid bundle status");
    const id = row.bundle_id.toLowerCase();
    if (!ids.includes(id) || observed.has(id)) throw new Error("Unexpected bundle ID");
    const { status, landed_slot: slot } = row;
    if (status === "Landed") {
      if (typeof slot !== "number" || !Number.isSafeInteger(slot) || slot <= 0) throw new Error("Invalid landed slot");
      observed.set(id, "landed");
    } else if ((status === "Failed" || status === "Invalid" || status === "Pending") && slot == null) {
      observed.set(id, status === "Failed" ? "failed" : "unknown");
    } else throw new Error("Unexpected Jito landing status");
  }
  return snapshots.map((a, i) => ({ ...a, outcome: observed.get(ids[i]) ?? "unknown" }));
}

/** Compare uncapped attempts at the same percentile. An unresolved attempt cannot improve eligibility. */
export function evaluateJitoLanding(policy: LandingPolicy) {
  const { observations, minLandingBps, minResolved = 10, windowMs = 900000 } = policy;
  if (
    !Number.isSafeInteger(minLandingBps) ||
    minLandingBps < 0 ||
    minLandingBps > 10000 ||
    !Number.isSafeInteger(minResolved) ||
    minResolved < 1 ||
    minResolved > 10000 ||
    !Number.isSafeInteger(windowMs) ||
    windowMs < 1 ||
    windowMs > 86400000 ||
    !Array.isArray(observations) ||
    observations.length > 10000
  )
    throw new RangeError("Invalid landing policy");
  const now = Date.now();
  const unique = new Map<string, JitoObservation>();
  for (const a of observations as readonly JitoObservation[]) {
    const id = attemptKey(a, now);
    if (!["landed", "failed", "unknown"].includes(a.outcome)) throw new Error("Invalid landing outcome");
    if (now - a.submittedAtMs > windowMs) continue;
    const prev = unique.get(id);
    if (prev) {
      if (
        prev.submittedAtMs !== a.submittedAtMs ||
        prev.tip.percentile !== a.tip.percentile ||
        prev.tip.lamports !== a.tip.lamports ||
        prev.tip.capped !== a.tip.capped ||
        (prev.outcome !== "unknown" && a.outcome !== "unknown" && prev.outcome !== a.outcome)
      )
        throw new Error("Conflicting bundle observations");
      if (a.outcome === "unknown") continue;
    }
    unique.set(id, a);
  }
  return levels.map((percentile) => {
    let landed = 0,
      failed = 0,
      unknown = 0;
    for (const a of unique.values()) {
      if (a.tip.capped || a.tip.percentile !== percentile) continue;
      if (a.outcome === "landed") landed++;
      else if (a.outcome === "failed") failed++;
      else unknown++;
    }
    const resolved = landed + failed,
      total = resolved + unknown;
    const landingBps = resolved ? Math.floor((landed * 10000) / resolved) : null;
    const lowerBoundBps = total ? Math.floor((landed * 10000) / total) : null;
    const eligible = resolved >= minResolved && lowerBoundBps !== null && lowerBoundBps >= minLandingBps;
    return { percentile, landed, failed, unknown, landingBps, lowerBoundBps, eligible };
  });
}
function execution(row: unknown, { bundleId, signature }: JitoReceipt) {
  if (
    !record(row) ||
    row.bundle_id !== bundleId ||
    !Array.isArray(row.transactions) ||
    row.transactions.length !== 1 ||
    row.transactions[0] !== signature ||
    typeof row.slot !== "number" ||
    !Number.isSafeInteger(row.slot) ||
    row.slot < 0
  )
    throw new Error("Jito status does not match receipt");
  const status = row.confirmation_status;
  if (status !== "processed" && status !== "confirmed" && status !== "finalized") throw new Error("Unknown Jito confirmation status");
  const ok = row.err === null || (record(row.err) && Object.keys(row.err).length === 1 && row.err.Ok === null);
  if (!ok && !(record(row.err) && Object.keys(row.err).length === 1 && row.err.Err != null)) throw new Error("Jito bundle failed or returned an unknown error");
  return { status, slot: BigInt(row.slot), ok } as const;
}

/** Match every returned status to both the requested ID and its single signed transaction. */
export async function readJitoExecutions(receipts: readonly JitoReceipt[], signal?: AbortSignal) {
  const requested = new Map<string, JitoReceipt>();
  if (!receipts.length || receipts.length > 5) throw new RangeError("Expected one to five Jito receipts");
  for (const { bundleId, signature } of receipts) {
    if (!validId(bundleId) || !isSignature(signature) || requested.has(bundleId)) throw new Error("Invalid Jito receipt");
    requested.set(bundleId, { bundleId, signature });
  }
  const result = await call("getBundleStatuses", [[...requested.keys()]], signal);
  const statuses = new Map<string, ReturnType<typeof execution>>();
  if (result === null) return statuses;
  if (!record(result) || !Array.isArray(result.value) || result.value.length > requested.size) throw new Error("Invalid Jito status response");
  for (const row of result.value as unknown[]) {
    if (row === null) continue;
    if (!record(row) || !validId(row.bundle_id)) throw new Error("Jito status does not match receipt");
    const receipt = requested.get(row.bundle_id);
    if (!receipt || statuses.has(receipt.bundleId)) throw new Error("Jito status does not match receipt");
    statuses.set(receipt.bundleId, execution(row, receipt));
  }
  return statuses;
}
export async function getJitoBundleStatus({ bundleId, signature }: JitoReceipt, signal?: AbortSignal) {
  const row = (await readJitoExecutions([{ bundleId, signature }], signal)).get(bundleId);
  if (!row) return null;
  if (!row.ok) throw new Error("Jito bundle failed or returned an unknown error");
  return { status: row.status, slot: row.slot } as const;
}
export class JitoSubmissionError extends Error {
  readonly signature: Signature;
  constructor(signature: Signature) {
    super("Jito submission unconfirmed. Check the transaction signature before retrying.");
    this.signature = signature;
  }
}
export function privatePlan(rpc: Rpc<GetGenesisHashApi>, plan: ProtectedSwapPlan, tip: JitoTip): PrivateSwapPlan {
  const check = plan.preflight;
  const preflight: ProtectedSwapPlan["preflight"] = async (signal) => {
    signal?.throwIfAborted();
    fresh(tip.timestampMs);
    const genesis = await rpc.getGenesisHash().send({ abortSignal: signal });
    if (genesis !== "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d") throw new Error("Expected Solana mainnet-beta");
    const result = await check(signal);
    fresh(tip.timestampMs);
    return result;
  };
  let attempted = false;
  const submit: PrivateSwapPlan["submit"] = async (signed, signal) => {
    signal?.throwIfAborted();
    if (attempted) throw new Error("Bundle submission already attempted");
    // Snapshot wallet bytes before awaiting anything. Never send signed bytes to the simulation RPC.
    assertIsFullySignedTransaction(signed);
    const copy = getTransactionDecoder().decode(getTransactionEncoder().encode(signed));
    assertIsFullySignedTransaction(copy);
    const { transaction } = await preflight(signal);
    await verifySwapSignatures(copy, transaction);
    const signature = getSignatureFromTransaction(copy);
    const wire = getBase64EncodedWireTransaction(copy);
    signal?.throwIfAborted();
    fresh(tip.timestampMs);
    if (attempted) throw new Error("Bundle submission already attempted");
    attempted = true;
    try {
      const bundleId = await call("sendBundle", [[wire], { encoding: "base64" }], signal);
      if (!validId(bundleId)) throw new Error("Invalid Jito bundle ID");
      return { signature, bundleId };
    } catch {
      // Timeouts and malformed replies can follow a successful send. Never retry or fall back to public RPC.
      throw new JitoSubmissionError(signature);
    }
  };
  return { ...plan, tip, preflight, submit };
}
