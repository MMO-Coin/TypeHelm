import {
  assertIsFullySignedTransaction,
  getBase64EncodedWireTransaction,
  getPublicKeyFromAddress,
  getSignatureFromTransaction,
  getTransactionDecoder,
  getTransactionEncoder,
  isSignature,
  isSolanaError,
  SOLANA_ERROR__JSON_RPC__SERVER_ERROR_NODE_UNHEALTHY,
  SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR,
  verifySignature,
  type Address,
  type Commitment,
  type GetSignatureStatusesApi,
  type SendTransactionApi,
  type Rpc,
  type Signature,
  type Transaction,
} from "@solana/kit";
import type { ProtectedRpc, ProtectedSwapPlan } from "./swap-protection.js";

type RetryRpc = Rpc<GetSignatureStatusesApi & SendTransactionApi>;
interface Binding {
  rpc: Partial<RetryRpc>;
  preflight: ProtectedSwapPlan["preflight"];
  expected: Transaction;
  commitment: Commitment;
  slot: bigint;
}
// Keep the original RPC, unsigned message and guards out of mutable plan fields.
// Private plans are never registered, even when a caller removes their submit method.
const bindings = new WeakMap<ProtectedSwapPlan, Binding>();
export function bindRpcSwap(plan: ProtectedSwapPlan, rpc: ProtectedRpc & Partial<RetryRpc>, expected: Transaction, commitment: Commitment) {
  bindings.set(plan, { rpc, expected, commitment, preflight: plan.preflight, slot: plan.newestSlot });
}

function supportsRetry(rpc: Partial<RetryRpc>): rpc is RetryRpc {
  return typeof rpc.getSignatureStatuses === "function" && typeof rpc.sendTransaction === "function";
}

export interface SwapRetryOptions {
  /** Maximum sends of the exact same bytes, including the first one. Default 2, maximum 3. */
  maxAttempts?: number;
  /** Initial delay before checking delivery. Doubles after each send. Default 400 ms. */
  delayMs?: number;
  /** Bound each transport send. On timeout, check the signature before deciding whether to retry. */
  sendTimeoutMs?: number;
  abortSignal?: AbortSignal;
}
type Observed = "processed" | "confirmed" | "failed";
export type SwapRetryResult = { signature: Signature; attempts: number } & (
  { status: Observed } | { status: "blocked" | "unknown"; reason: "preflight" | "status" | "send" | "limit" | "aborted" }
);

/** Read-only reconciliation after an uncertain submission. A missing signature proves nothing about delivery. */
export async function getSwapStatus(rpc: Rpc<GetSignatureStatusesApi>, signature: Signature, signal?: AbortSignal) {
  signal?.throwIfAborted();
  if (!isSignature(signature)) throw new Error("Invalid swap signature");
  const { context, value } = await rpc.getSignatureStatuses([signature], { searchTransactionHistory: true }).send({ abortSignal: signal });
  signal?.throwIfAborted();
  if (typeof context?.slot !== "bigint" || context.slot < 0n || !Array.isArray(value) || value.length !== 1) throw new Error("Invalid swap status response");
  const row = value[0];
  if (row === null) return { slot: context.slot, status: "unknown" as const };
  if (typeof row?.slot !== "bigint" || row.slot < 0n || row.slot > context.slot) throw new Error("Invalid swap status row");
  const err = row.err;
  if (err !== null && !(typeof err === "string" && err.length) && !(typeof err === "object" && !Array.isArray(err) && Object.keys(err).length === 1))
    throw new Error("Invalid swap status error");
  const level = row.confirmationStatus;
  if (level !== "processed" && level !== "confirmed" && level !== "finalized") throw new Error("Unknown swap commitment");
  const status: Observed = level === "processed" ? "processed" : row.err === null ? "confirmed" : "failed";
  return { slot: context.slot, status };
}

export function retryLimit(maxAttempts = 2) {
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 3) throw new RangeError("Invalid swap retry limits");
  return maxAttempts;
}

export function retryable(error: unknown) {
  if (isSolanaError(error, SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR)) return [408, 502, 503, 504].includes(error.context.statusCode);
  return (
    isSolanaError(error, SOLANA_ERROR__JSON_RPC__SERVER_ERROR_NODE_UNHEALTHY) ||
    error instanceof TypeError ||
    (error instanceof Error && error.name === "TimeoutError")
  );
}

export function pause(ms: number, signal?: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    signal?.throwIfAborted();
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", cancel);
      resolve();
    }, ms);
    function cancel() {
      clearTimeout(timer);
      reject(signal!.reason);
    }
    signal?.addEventListener("abort", cancel, { once: true });
  });
}

export async function verifySwapSignatures(copy: Transaction, expected: Transaction) {
  const message = copy.messageBytes;
  if (message.length !== expected.messageBytes.length || message.some((x, i) => x !== expected.messageBytes[i]))
    throw new Error("Wallet changed the swap message or signers");
  for (const key of Object.keys(expected.signatures) as Address[]) {
    if (!(await verifySignature(await getPublicKeyFromAddress(key), copy.signatures[key]!, message))) throw new Error("Invalid wallet signature");
  }
}

/** Consume one wallet-approved public plan. Never refresh the blockhash, raise fees or fall back from Jito. */
export async function submitSwapWithRetry(plan: ProtectedSwapPlan, signed: Transaction, options: SwapRetryOptions = {}): Promise<SwapRetryResult> {
  const { maxAttempts = 2, delayMs = 400, sendTimeoutMs = 1500, abortSignal: signal } = options;
  signal?.throwIfAborted();
  if (!Number.isInteger(sendTimeoutMs) || sendTimeoutMs < 200 || sendTimeoutMs > 10000) throw new RangeError("Invalid send timeout");
  retryLimit(maxAttempts);
  if (!Number.isInteger(delayMs) || delayMs < 200 || delayMs > 2000) throw new RangeError("Invalid swap retry limits");
  const binding = bindings.get(plan);
  if (!binding) throw new Error("Expected an unused original public RPC swap plan");
  const { rpc, preflight, expected, commitment } = binding;
  if (!supportsRetry(rpc)) throw new Error("Swap retries require status and send RPCs");
  assertIsFullySignedTransaction(signed);
  const copy = getTransactionDecoder().decode(getTransactionEncoder().encode(signed));
  assertIsFullySignedTransaction(copy);
  await verifySwapSignatures(copy, expected);
  signal?.throwIfAborted();
  if (!bindings.delete(plan)) throw new Error("Swap submission already attempted");
  const signature = getSignatureFromTransaction(copy);
  const wire = getBase64EncodedWireTransaction(copy);
  let attempts = 0;
  let minSlot = binding.slot;
  let statusSlot = minSlot;
  let phase: "preflight" | "status" | "send" = "status";
  let stop = false;
  try {
    for (;;) {
      phase = "status";
      if (attempts) await pause(delayMs * 2 ** (attempts - 1), signal);
      const observed = await getSwapStatus(rpc, signature, signal);
      if (observed.slot < minSlot || observed.slot < statusSlot) throw new Error("Stale signature status");
      statusSlot = observed.slot;
      if (observed.status !== "unknown") return { signature, attempts, status: observed.status };
      if (stop || attempts >= maxAttempts) return { signature, attempts, status: "unknown", reason: stop ? "send" : "limit" };

      phase = "preflight";
      const checked = await preflight(signal);
      signal?.throwIfAborted();
      if (checked.slot < minSlot) throw new Error("Preflight slot regressed");
      minSlot = checked.slot;
      phase = "send";
      const request = rpc.sendTransaction(wire, {
        encoding: "base64",
        skipPreflight: false,
        preflightCommitment: commitment,
        minContextSlot: minSlot,
        maxRetries: 0n,
      });
      const deadline = AbortSignal.timeout(sendTimeoutMs);
      const abortSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
      abortSignal.throwIfAborted();
      attempts++;
      try {
        stop = (await request.send({ abortSignal })) !== signature;
      } catch (error) {
        // A lost reply can follow a successful broadcast. Always reconcile before another send.
        stop = !deadline.aborted && !retryable(error);
      }
    }
  } catch {
    return { signature, attempts, status: attempts ? "unknown" : "blocked", reason: signal?.aborted ? "aborted" : phase };
  }
}
