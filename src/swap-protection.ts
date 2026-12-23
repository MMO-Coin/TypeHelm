import {
  address,
  AccountRole,
  getBase64Decoder,
  getBase64Encoder,
  getBase64EncodedWireTransaction,
  getTransactionDecoder,
  type Address,
  type Instruction,
  type Transaction,
  type Rpc,
  type GetBlockHeightApi,
  type GetSlotApi,
  type SimulateTransactionApi,
  type GetFeeForMessageApi,
  type Commitment,
  type TransactionMessageBytesBase64,
} from "@solana/kit";
import type { SwapIntent } from "./swap-routing.js";
import { prepareSwap } from "./swap-routing.js";
import type { LookupSnapshot } from "./lookup-tables.js";
import type { TransactionRoute, RouteOptions, SwapRoutePlan } from "./compute.js";
import type { SwapAllocation, DexVenue, PriceImpactPolicy, estimatePriceImpact } from "./multi-dex.js";
import type { DiscoveredPool } from "./liquidity-discovery.js";
import type { HopOptions, SwapHop } from "./multi-hop.js";
import { BUDGET } from "./batch-layout.js";

export const JITO_DONT_FRONT = address("jitodontfront111111111111111111111111111111");
const MAX = (1n << 64n) - 1n;
const SCALE = 10000n;
function numberIn(n: number, lo: number, hi: number, label: string) {
  if (!Number.isSafeInteger(n) || n < lo || n > hi) throw new RangeError("Invalid " + label);
  return n;
}
function unsigned(n: bigint, label: string) {
  if (typeof n !== "bigint" || n < 0n || n > MAX) throw new RangeError("Invalid " + label);
  return n;
}

export interface SlippagePolicy {
  /** Oldest first. Use the same pair, input amount and net-of-token-fees convention throughout. */
  quotes: readonly { slot: bigint; amountOut: bigint }[];
  /** Hard tolerance in basis points relative to the stronger of the latest reference and the path estimate. */
  maxSlippageBps: number;
  /** Added to the 90th percentile of adverse moves. Defaults to five basis points, subject to the cap. */
  bufferBps?: number;
  /** Optional tighter limit on output loss, using the intent's conversion rate. */
  maxSlippageLamports?: bigint;
}
export interface SwapFeeOptions {
  /** Compare up to four additional splits on RPC, including alternatives that avoid the leading pools. */
  optimizeRoutingFees?: boolean;
  /** Re-simulate a smaller CU margin on stable paid RPC swaps. Requires the default margin. */
  optimizeComputeMargin?: boolean;
}
export interface ProtectedSwapOptions extends RouteOptions, SlippagePolicy, SwapFeeOptions {
  /** Additional absolute output floor based on a trusted reference spot quote. */
  priceImpact?: PriceImpactPolicy;
  /** Enabled by default only on the protected planner. Requires Jito submission for ordering protection. */
  jitoDontFront?: boolean;
  /** Max age of the last reference and dated venue snapshots. Default eight slots. */
  maxQuoteAgeSlots?: number;
  /** Required quote lifetime after verification. Defaults to two slots. */
  minRemainingSlots?: number;
  /** Required blockhash lifetime at preflight. Defaults to ten blocks. */
  minRemainingBlocks?: number;
}
export type ProtectedLiquidity =
  { kind: "split"; venues: readonly DexVenue[]; maxLegs?: 2 | 3 } | ({ kind: "path"; pools: readonly (DexVenue | DiscoveredPool)[] } & HopOptions);

export interface PriceBounds {
  minimum: (estimated: bigint) => bigint;
  maxAge: bigint;
}
export function quoteDeadline(venues: readonly DexVenue[], bounds?: PriceBounds) {
  let expires = MAX;
  for (const venue of venues) {
    if (venue.expiresAtSlot < expires) expires = venue.expiresAtSlot;
    if (bounds && venue.validFromSlot !== undefined && venue.validFromSlot + bounds.maxAge < expires) expires = venue.validFromSlot + bounds.maxAge;
  }
  return expires;
}

export interface SlippageEstimate {
  referenceSlot: bigint;
  referenceAmountOut: bigint;
  observedBps: number;
  toleranceBps: number;
  minimumAmountOut: bigint;
}

/** A one-sided nearest-rank estimate. A single sample uses just the buffer. */
export function estimateSlippage(intent: SwapIntent, policy: SlippagePolicy, estimatedAmountOut?: bigint): SlippageEstimate {
  const { lamports, units } = prepareSwap(intent);
  const cap = numberIn(policy.maxSlippageBps, 0, 9999, "maxSlippageBps");
  const buffer = numberIn(policy.bufferBps ?? 5, 0, 9999, "bufferBps");
  const { maxSlippageLamports } = policy;
  if (!Array.isArray(policy.quotes) || policy.quotes.length < 1 || policy.quotes.length > 64) throw new RangeError("Supply one to 64 reference quotes");
  const quotes: SlippagePolicy["quotes"] = policy.quotes;
  const moves: number[] = [];
  for (let i = 0; i < quotes.length; i++) {
    const q = quotes[i]!;
    unsigned(q.slot, "reference slot");
    if (!unsigned(q.amountOut, "reference output")) throw new RangeError("Empty reference quote");
    if (i > 0) {
      const prior = quotes[i - 1]!;
      if (q.slot <= prior.slot || q.slot - quotes[0]!.slot > 64n) throw new Error("Reference slots must increase within a 64-slot window");
      const drop = unsigned(prior.amountOut, "previous output") - unsigned(q.amountOut, "reference output");
      moves.push(drop > 0n ? Number((drop * SCALE + prior.amountOut - 1n) / prior.amountOut) : 0);
    }
  }
  moves.sort((a, b) => a - b);
  const observedBps = moves[Math.ceil(moves.length * 0.9) - 1] ?? 0;
  const toleranceBps = Math.min(cap, observedBps + buffer);
  const last = quotes.at(-1)!;
  const estimate = unsigned(estimatedAmountOut ?? last.amountOut, "estimated amount");
  const anchor = estimate > last.amountOut ? estimate : last.amountOut;
  // Round the allowed loss down so a one-unit trade cannot exceed the limit.
  let loss = (anchor * BigInt(toleranceBps)) / SCALE;
  if (maxSlippageLamports !== undefined) {
    const maxUnits = (unsigned(maxSlippageLamports, "maxSlippageLamports") * units) / lamports;
    if (loss > maxUnits) loss = maxUnits;
  }
  const floor = anchor - loss;
  return {
    referenceSlot: last.slot,
    referenceAmountOut: last.amountOut,
    observedBps,
    toleranceBps,
    minimumAmountOut: floor > intent.minimumAmountOut ? floor : intent.minimumAmountOut,
  };
}

export function markBudget(instructions: readonly Instruction[]): Instruction[] {
  let marked = false;
  const result = instructions.map((ix) => {
    if (ix.programAddress !== BUDGET || ix.data?.[0] !== 2) return ix;
    if (marked || ix.accounts?.length) throw new Error("Ambiguous compute limit");
    marked = true;
    return { ...ix, accounts: [{ address: JITO_DONT_FRONT, role: AccountRole.READONLY }] };
  });
  if (!marked) throw new Error("Missing compute limit");
  return result;
}

export type ProtectedRpc = Rpc<GetBlockHeightApi & GetSlotApi & SimulateTransactionApi> & Partial<Rpc<GetFeeForMessageApi>>;
interface Verified {
  transaction: Transaction;
  tables?: LookupSnapshot;
  lastValidBlockHeight: bigint;
}
export interface SwapGuard {
  jito: boolean;
  minSlots: bigint;
  minimums: Map<string, bigint>;
  verified: Map<string, Verified>;
}
export interface ProtectedSwapPlan extends SwapRoutePlan {
  priceImpact?: ReturnType<typeof estimatePriceImpact>;
  protection: SlippageEstimate & { jitoDontFront: boolean; expiresAtSlot: bigint; lastValidBlockHeight: bigint };
  legs: readonly (SwapAllocation | SwapHop)[];
  /** Recheck the exact unsigned message immediately before wallet review. Never signs or submits. */
  preflight: (signal?: AbortSignal) => Promise<{ transaction: Transaction; slot: bigint; amountOut: bigint; transactionFeeLamports: bigint }>;
}

export function protectionSettings(options: ProtectedSwapOptions) {
  const maxAge = BigInt(numberIn(options.maxQuoteAgeSlots ?? 8, 1, 64, "maxQuoteAgeSlots"));
  const minSlots = BigInt(numberIn(options.minRemainingSlots ?? 2, 0, Number(maxAge), "minRemainingSlots"));
  const minBlocks = BigInt(numberIn(options.minRemainingBlocks ?? 10, 1, 150, "minRemainingBlocks"));
  const jito = options.jitoDontFront ?? true;
  if (typeof jito !== "boolean") throw new TypeError("Invalid jitoDontFront flag");
  const guard: SwapGuard = { jito, minSlots, minimums: new Map(), verified: new Map() };
  return { guard, maxAge, minBlocks };
}

export function protectRoute(route: TransactionRoute, payer: Address, guard: SwapGuard, estimate: SlippageEstimate, maxAge: bigint) {
  if (
    guard.jito &&
    (payer === JITO_DONT_FRONT ||
      route.instructions.some((ix) => ix.programAddress === JITO_DONT_FRONT || ix.accounts?.some((a) => a.address === JITO_DONT_FRONT)))
  )
    throw new Error("Conflicting Jito marker");
  guard.minimums.set(route.id, estimate.minimumAmountOut);
  const from = route.validFromSlot ?? 0n;
  route.validFromSlot = from > estimate.referenceSlot ? from : estimate.referenceSlot;
  const expiry = estimate.referenceSlot + maxAge;
  if (route.expiresAtSlot === undefined || route.expiresAtSlot > expiry) route.expiresAtSlot = expiry;
}

export function preflightFor(
  rpc: ProtectedRpc,
  verified: Verified,
  route: TransactionRoute,
  intent: SwapIntent,
  expectedFee: bigint,
  limit: number,
  latestSlot: bigint,
  minSlots: bigint,
  minBlocks: bigint,
  commitment: Commitment,
): ProtectedSwapPlan["preflight"] {
  const { transaction, tables, lastValidBlockHeight } = verified;
  const wire = getBase64EncodedWireTransaction(transaction);
  const swap = prepareSwap(intent);
  const expires = route.expiresAtSlot!;
  return async (signal) => {
    signal?.throwIfAborted();
    const config = { commitment, minContextSlot: latestSlot };
    const { context, value } = await rpc.simulateTransaction(wire, { ...config, encoding: "base64", sigVerify: false }).send({ abortSignal: signal });
    signal?.throwIfAborted();
    let observed = unsigned(context.slot, "simulation slot");
    if (observed < latestSlot || observed + minSlots > expires) throw new Error("Quote expired or too close to expiry");
    if (value.err !== null) throw new Error("Preflight simulation failed", { cause: value.err });
    if (!unsigned(value.unitsConsumed!, "unitsConsumed") || value.unitsConsumed! > BigInt(limit)) throw new Error("Preflight exceeded compute budget");
    const amountOut = swap.check(transaction, tables, value, route.intermediateAccounts);
    let fee = value.fee;
    if (fee == null && rpc.getFeeForMessage) {
      const bytes = getBase64Decoder().decode(transaction.messageBytes) as TransactionMessageBytesBase64;
      const reply = await rpc.getFeeForMessage(bytes, { commitment, minContextSlot: observed }).send({ abortSignal: signal });
      if (unsigned(reply.context.slot, "fee slot") < observed) throw new Error("Stale fee check");
      observed = reply.context.slot;
      fee = reply.value;
    }
    if (fee !== expectedFee) throw new Error("Transaction fee changed or unavailable");
    const request = { commitment, minContextSlot: observed };
    const [height, slot] = await Promise.all([rpc.getBlockHeight(request).send({ abortSignal: signal }), rpc.getSlot(request).send({ abortSignal: signal })]);
    signal?.throwIfAborted();
    if (unsigned(slot, "current slot") < observed || slot + minSlots > expires) throw new Error("Quote expired or too close to expiry");
    if (unsigned(height, "block height") + minBlocks > unsigned(lastValidBlockHeight, "blockhash lifetime")) throw new Error("Blockhash too close to expiry");
    // Decode a fresh copy so callers cannot change a later preflight by mutating this result.
    return { transaction: getTransactionDecoder().decode(getBase64Encoder().encode(wire)), slot, amountOut, transactionFeeLamports: fee };
  };
}
