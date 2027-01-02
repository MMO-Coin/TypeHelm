/** Opt-in planning for the recent-blockhash v0 messages used by TypeHelm's generated clients. */
import {
  type Address,
  type Commitment,
  type GetFeeForMessageApi,
  type GetGenesisHashApi,
  type GetLatestBlockhashApi,
  type GetMultipleAccountsApi,
  type GetRecentPrioritizationFeesApi,
  type GetSlotApi,
  type Instruction,
  type Rpc,
  type SimulateTransactionApi,
  type TransactionSigner,
  type TransactionMessageBytesBase64,
  assertIsTransactionWithinSizeLimit,
  compileTransaction,
  getBase64Decoder,
  getBase64EncodedWireTransaction,
  getTransactionMessageComputeUnitLimit,
  getTransactionMessageComputeUnitPrice,
  getTransactionMessageSize,
  getTransactionSize,
  isWritableRole,
  setTransactionMessageComputeUnitLimit,
  setTransactionMessageComputeUnitPrice,
  setTransactionMessageLifetimeUsingBlockhash,
} from "@solana/kit";
import { compressAccounts, loadLookupTables, type LookupSnapshot } from "./lookup-tables.js";
import { prepareSwap, type SwapIntent } from "./swap-routing.js";
import { bindRpcSwap } from "./swap-retry.js";
export { submitSwapWithRetry, getSwapStatus, type SwapRetryOptions, type SwapRetryResult } from "./swap-retry.js";
import { JitoLandingTracker, type AdaptiveFeePolicy } from "./jito-tracker.js";
export { JitoLandingTracker, type AdaptiveFeePolicy } from "./jito-tracker.js";
import {
  chooseTip,
  assertNoTip,
  tipInstruction,
  privatePlan,
  evaluateJitoLanding,
  estimateJitoTip,
  readJitoTipFloor,
  type LandingPolicy,
  type JitoTipFloor,
  type JitoTip,
  type PrivateSwapOptions,
  type PrivateSwapPlan,
} from "./jito.js";
export {
  readJitoLandings,
  evaluateJitoLanding,
  type JitoAttempt,
  type JitoObservation,
  type LandingPolicy,
  estimateJitoTip,
  readJitoTipFloor,
  getJitoBundleStatus,
  JitoSubmissionError,
  type JitoTip,
  type JitoTipFloor,
  type JitoTipPolicy,
  type JitoReceipt,
  type PrivateSwapOptions,
  type PrivateSwapPlan,
} from "./jito.js";
import {
  estimateSlippage,
  protectionSettings,
  markBudget,
  protectRoute,
  preflightFor,
  type ProtectedRpc,
  type ProtectedLiquidity,
  type ProtectedSwapOptions,
  type ProtectedSwapPlan,
  type SwapGuard,
} from "./swap-protection.js";
export {
  estimateSlippage,
  JITO_DONT_FRONT,
  type ProtectedLiquidity,
  type ProtectedSwapOptions,
  type ProtectedSwapPlan,
  type SlippagePolicy,
  type SlippageEstimate,
} from "./swap-protection.js";
export { buildSplitSwap, type SwapIntent } from "./swap-routing.js";
import {
  DEFAULT_ROUTES,
  EXTRA_SPLITS,
  venueRoutes,
  estimatePriceImpact,
  impactOrder,
  type PriceImpactPolicy,
  type DexVenue,
  type SwapAllocation,
} from "./multi-dex.js";
import type { SwapFeeOptions } from "./swap-protection.js";
export type { SwapFeeOptions } from "./swap-protection.js";
export { transferFee, mintTransferFee, validateVaultExtensions, withTransferFees, type TransferFee } from "./transfer-fees.js";
export type { AdaptiveQuote } from "./adaptive-fees.js";
import { hopRoutes, type IntermediateAccount, type HopOptions, type SwapHop } from "./multi-hop.js";
import type { DiscoveredPool } from "./liquidity-discovery.js";
export type { HopOptions, IntermediateAccount, SwapHop } from "./multi-hop.js";
export { constantProductQuote, bidBookQuote, estimatePriceImpact, type PriceImpactPolicy, type DexVenue, type SwapAllocation } from "./multi-dex.js";
export { concentratedLiquidityQuote, type ConcentratedLiquidity } from "./concentrated.js";
export { discoverLiquidity, type DiscoveredPool, type LiquidityOptions } from "./liquidity-discovery.js";

import { BUDGET, MAX_UNITS, batchBytes, batchLayout, BatchPrivilegeError, copyInstructions, messageFor } from "./batch-layout.js";
export { planLookupTable, planLookupRetirement, type LookupManagementOptions, type LookupManagementPlan, type LookupRetirementPlan } from "./alt-management.js";

type PlanningRpc = Rpc<GetLatestBlockhashApi & SimulateTransactionApi> & Partial<Rpc<GetRecentPrioritizationFeesApi & GetMultipleAccountsApi>>;

const MICRO = 1_000_000n;
const U64_MAX = (1n << 64n) - 1n;

export interface ComputeBudgetOptions {
  /** Extra headroom in basis points. Defaults to 1,000 (10%). */
  marginBps?: number;
  /** Hard ceiling. An existing explicit limit is also a ceiling. */
  maxUnits?: number;
  /** An explicit bid in micro-lamports per CU. Defaults to the existing price or zero. */
  microLamportsPerCU?: bigint;
  /** Reduce the bid, if necessary, to stay within this priority fee. Excludes the base fee. */
  maxPriorityFeeLamports?: bigint;
}

export interface TransactionOptions extends ComputeBudgetOptions {
  /** Existing v0 lookup table addresses. The planner reads them from the supplied RPC. */
  lookupTables?: readonly Address[];
  commitment?: Commitment;
  abortSignal?: AbortSignal;
  /** Opt in to a recent writable-account bid. Requires maxPriorityFeeLamports and replaces any price instruction. */
  dynamicPriorityFee?: DynamicPriorityFeeOptions;
  /** Refuse a plan if the final RPC fee is missing or exceeds this amount. Excludes transfers and rent. */
  maxTransactionFeeLamports?: bigint;
}

export interface DynamicPriorityFeeOptions {
  /** Nearest-rank percentile from 1 through 100. Defaults to the median. */
  percentile?: number;
  /** Number of slots ending at the blockhash context slot. Defaults to 40. */
  lookbackSlots?: number;
  /** Minimum distinct observations in the window. Defaults to 5. */
  minSamples?: number;
}

export interface PriorityFeeEstimate {
  percentile: number;
  sampleCount: number;
  newestSlot: bigint;
  contextSlot: bigint;
  /** Observed micro-lamports per compute unit, before applying the caller's limits. */
  microLamportsPerCU: bigint;
}

export interface PriorityFeeSample {
  slot: bigint;
  prioritizationFee: bigint;
}

function marketPolicy({ percentile = 50, lookbackSlots = 40, minSamples = 5 }: DynamicPriorityFeeOptions) {
  integer("percentile", percentile, 1, 100);
  integer("lookbackSlots", lookbackSlots, 1, 150);
  integer("minSamples", minSamples, 1, lookbackSlots);
  return { percentile, lookbackSlots, minSamples };
}

/** Quote per-slot minimum bids, retaining zeroes. A duplicated slot cannot increase its own weight. */
export function estimatePriorityFee(samples: readonly PriorityFeeSample[], contextSlot: bigint, options: DynamicPriorityFeeOptions = {}): PriorityFeeEstimate {
  u64("contextSlot", contextSlot);
  const { percentile, lookbackSlots, minSamples } = marketPolicy(options);
  const bySlot = new Map<bigint, bigint>();
  let newestSlot = 0n;
  for (const { slot, prioritizationFee } of samples) {
    u64("slot", slot);
    u64("prioritizationFee", prioritizationFee);
    if (slot > contextSlot || contextSlot - slot >= BigInt(lookbackSlots)) continue;
    if (bySlot.has(slot) && bySlot.get(slot) !== prioritizationFee) throw new Error("Conflicting fees for the same slot");
    bySlot.set(slot, prioritizationFee);
    if (slot > newestSlot) newestSlot = slot;
  }
  if (bySlot.size < minSamples) throw new Error("Insufficient recent priority fee samples");
  if (contextSlot - newestSlot > 10n) throw new Error("Stale priority fee samples");
  const bids = [...bySlot.values()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const microLamportsPerCU = bids[Math.ceil((bids.length * percentile) / 100) - 1]!;
  return { percentile, sampleCount: bids.length, newestSlot, contextSlot, microLamportsPerCU };
}

function writableAccounts(payer: Address, instructions: readonly Instruction[]): Address[] {
  const keys = new Set<Address>([payer]);
  for (const ix of instructions) {
    for (const meta of ix.accounts ?? []) if (isWritableRole(meta.role)) keys.add(meta.address);
  }
  if (keys.size > 128) throw new RangeError("Fee estimation supports at most 128 writable accounts");
  return [...keys];
}

export interface ComputeBudget {
  unitsConsumed: number;
  unitLimit: number;
  marginClamped: boolean;
  microLamportsPerCU: bigint;
  priorityFeeLamports: bigint;
}

function integer(name: string, n: number, min: number, max: number): number {
  if (!Number.isSafeInteger(n) || n < min || n > max) throw new RangeError(`${name} must be an integer from ${min} to ${max}`);
  return n;
}

function u64(name: string, n: bigint): bigint {
  if (typeof n !== "bigint" || n < 0n || n > U64_MAX) throw new RangeError(`${name} must be an unsigned 64-bit bigint`);
  return n;
}

/** The priority portion of a v0 fee, rounded up once on the whole transaction. */
export function priorityFeeLamports(unitLimit: number, microLamportsPerCU: bigint): bigint {
  const units = BigInt(integer("unitLimit", unitLimit, 1, MAX_UNITS));
  return u64("priority fee", (units * u64("microLamportsPerCU", microLamportsPerCU) + MICRO - 1n) / MICRO);
}

function policy({ marginBps = 1000, maxUnits = MAX_UNITS, microLamportsPerCU = 0n, maxPriorityFeeLamports }: ComputeBudgetOptions) {
  integer("marginBps", marginBps, 0, 10_000);
  integer("maxUnits", maxUnits, 1, MAX_UNITS);
  u64("microLamportsPerCU", microLamportsPerCU);
  if (maxPriorityFeeLamports !== undefined) u64("maxPriorityFeeLamports", maxPriorityFeeLamports);
  return { marginBps, maxUnits, microLamportsPerCU, maxPriorityFeeLamports };
}

/** Pure budget calculation for a measurement that includes the budget instructions themselves. */
export function planComputeBudget(unitsConsumed: number, options: ComputeBudgetOptions = {}): ComputeBudget {
  const limits = policy(options);
  integer("unitsConsumed", unitsConsumed, 1, MAX_UNITS);
  if (unitsConsumed > limits.maxUnits) throw new RangeError("Simulation exceeded maxUnits");
  const requested = Math.ceil((unitsConsumed * (10_000 + limits.marginBps)) / 10_000);
  const unitLimit = Math.min(requested, limits.maxUnits);
  let { microLamportsPerCU } = limits;
  if (limits.maxPriorityFeeLamports !== undefined) {
    // Round the maximum bid down so even a fee rounded up to the next lamport fits.
    const cap = (limits.maxPriorityFeeLamports * MICRO) / BigInt(unitLimit);
    if (cap < microLamportsPerCU) microLamportsPerCU = cap;
  }
  return {
    unitsConsumed,
    unitLimit,
    marginClamped: requested > unitLimit,
    microLamportsPerCU,
    priorityFeeLamports: priorityFeeLamports(unitLimit, microLamportsPerCU),
  };
}

// Keep every CU that fits in the lower rounded fee. Never accept less than 5% or 500 spare units.
function smallerSwapBudget(current: ComputeBudget) {
  const { unitsConsumed, unitLimit, microLamportsPerCU: price } = current;
  const floor = unitsConsumed + Math.max(500, Math.ceil(unitsConsumed / 20));
  if (!price || floor >= unitLimit || current.marginClamped) return;
  const fee = priorityFeeLamports(floor, price);
  if (fee >= current.priorityFeeLamports) return;
  const limit = Number((fee * MICRO) / price);
  return { ...current, unitLimit: limit, priorityFeeLamports: fee };
}

export interface SwapCostReceipt {
  /** Total transaction cost from meta.fee, excluding separate transfers and tips. */
  feeLamports: bigint;
  signatures: number;
  unitsConsumed: number;
  /** Effective explicit CU limit, or null for an implicit limit with a zero bid. */
  unitLimit: number | null;
  microLamportsPerCU: bigint;
}

/** Model the entire successful transaction at its original price. Historical CU consumption is hindsight. */
export function replaySwapCost(receipt: SwapCostReceipt) {
  const { unitsConsumed, unitLimit, microLamportsPerCU: price } = receipt;
  integer("unitsConsumed", unitsConsumed, 1, MAX_UNITS);
  const paid = u64("feeLamports", receipt.feeLamports);
  const base = BigInt(integer("signatures", receipt.signatures, 1, 12)) * 5000n;
  if (unitLimit === null && price !== 0n) throw new Error("A priced replay needs an explicit CU limit");
  if (unitLimit !== null) integer("unitLimit", unitLimit, unitsConsumed, MAX_UNITS);
  const priority = priorityFeeLamports(unitLimit ?? unitsConsumed, price);
  if (paid !== base + priority) throw new Error("Unsupported fee breakdown");
  const standard = planComputeBudget(unitsConsumed, { microLamportsPerCU: price });
  const smaller = smallerSwapBudget(standard);
  const model = (budget: ComputeBudget) => {
    const changes = budget.priorityFeeLamports < priority;
    const feeLamports = changes ? base + budget.priorityFeeLamports : paid;
    return { unitLimit: changes ? budget.unitLimit : unitLimit, feeLamports, savedLamports: paid - feeLamports };
  };
  return { paidLamports: paid, baseFeeLamports: base, priorityFeeLamports: priority, standard: model(standard), optimized: model(smaller ?? standard) };
}

export interface TransactionPlan extends ComputeBudget {
  /** Only present after a second, cheaper swap message passed verification. */
  computeSavings?: { previousUnitLimit: number; lamports: bigint };
  /** Present only if lookup tables were requested. Savings are serialized bytes, not lamports. */
  lookup?: { tables: readonly Address[]; loadedAccounts: number; bytesSaved: number; slot: bigint };
  /** Present only in dynamic mode. Compare the observed bid with the actual capped bid. */
  market?: PriorityFeeEstimate & { capped: boolean };
  /** Pass this list to the existing sendInstructions helper after reviewing the quote. */
  instructions: readonly Instruction[];
  /** Serialized v0 size, including all required signature slots. */
  wireBytes: number;
  /** Total fee from the final simulation, if the RPC supplied it. Includes the priority fee. */
  transactionFeeLamports: bigint | null;
  /** Only available when the caller supplied a limit instruction in the original transaction. */
  originalPriorityFeeLamports: bigint | null;
}

export interface BatchPlan extends TransactionPlan {
  /** Index of each group's first instruction in the returned list. */
  groupOffsets: readonly number[];
  /** Required v0 transaction signatures with a shared payer, before and after batching. */
  separateSignatureCount: number;
  signatureCount: number;
}

/**
 * Plan one atomic v0 transaction from ordered groups with a common payer and a single fee policy.
 * A failed plan never sends, drops or splits operations. Only combine calls intended to execute together.
 */
export async function optimizeBatch(
  rpc: PlanningRpc,
  feePayer: Address | TransactionSigner,
  groups: readonly (readonly Instruction[])[],
  options: TransactionOptions = {},
): Promise<BatchPlan> {
  options.abortSignal?.throwIfAborted();
  if (groups.length < 2) throw new Error("A batch requires at least two instruction groups");
  const payer = typeof feePayer === "string" ? feePayer : feePayer.address;
  const { instructions, groupOffsets, separateSignatureCount, signatureCount } = batchLayout(payer, groups);
  const plan = await optimizeTransaction(rpc, feePayer, instructions, options);
  return { ...plan, groupOffsets, separateSignatureCount, signatureCount };
}

export interface NextBatchPlan extends BatchPlan {
  /** Only this prefix was simulated. Replan from this index after confirming it. */
  groupCount: number;
  remainingGroups: number;
  boundary: "complete" | "groups" | "accounts" | "instructions" | "signatures" | "bytes" | "privileges";
}

/**
 * Plan the next transaction when the caller explicitly permits a break between groups.
 * Keep dependent steps inside one group. Never split on simulation or fee errors.
 */
export async function planNextBatch(
  rpc: PlanningRpc,
  feePayer: Address | TransactionSigner,
  groups: readonly (readonly Instruction[])[],
  options: TransactionOptions & { maxGroups?: number; maxWireBytes?: number } = {},
): Promise<NextBatchPlan> {
  const { maxGroups = 64, maxWireBytes = 1232, commitment = "confirmed", abortSignal } = options;
  abortSignal?.throwIfAborted();
  integer("maxGroups", maxGroups, 1, 64);
  integer("maxWireBytes", maxWireBytes, 1, 1232);
  if (!groups.length) throw new Error("Expected at least one batch group");
  const payer = typeof feePayer === "string" ? feePayer : feePayer.address;
  const total = groups.length;
  const input = groups.slice(0, maxGroups).map(copyInstructions);
  const settings = options.dynamicPriorityFee;
  if (settings !== undefined && (!settings || typeof settings !== "object" || Array.isArray(settings)))
    throw new TypeError("dynamicPriorityFee must be an options object");
  const policyOptions = { ...options, dynamicPriorityFee: settings && { ...settings } };
  if (input.some((group) => group.some((ix) => ix.accounts?.some((a) => "lookupTableAddress" in a || "addressIndex" in a))))
    throw new Error("Provide fresh instructions for batch planning");
  const tables = await loadLookupTables(rpc, options.lookupTables, commitment, abortSignal);
  // Reserve a price slot for dynamic bids, including the case where the eventual bid turns out to be zero.
  const priceSlot = policyOptions.dynamicPriorityFee !== undefined || (policyOptions.microLamportsPerCU ?? 0n) > 0n;
  let chosen: ReturnType<typeof batchLayout> | undefined;
  let boundary: NextBatchPlan["boundary"] = total > maxGroups ? "groups" : "complete";
  for (let count = 1; count <= input.length; count++) {
    let layout: ReturnType<typeof batchLayout>;
    try {
      layout = batchLayout(payer, input.slice(0, count));
    } catch (error) {
      if (!(error instanceof BatchPrivilegeError)) throw error;
      boundary = "privileges";
      break;
    }
    if (layout.accountCount + 1 > 64) {
      boundary = "accounts";
      break;
    }
    if (layout.signatureCount > 12) {
      boundary = "signatures";
      break;
    }
    if (layout.instructions.length + 1 + Number(priceSlot) > 64) {
      boundary = "instructions";
      break;
    }
    const ixs = tables ? compressAccounts(payer, layout.instructions, tables).instructions : layout.instructions;
    if (batchBytes(payer, ixs, priceSlot) > maxWireBytes) {
      boundary = "bytes";
      break;
    }
    chosen = layout;
  }
  if (!chosen) throw new RangeError("First group cannot fit in one v0 transaction: " + boundary);
  const { instructions, groupOffsets, separateSignatureCount, signatureCount } = chosen;
  const plan = await planTransaction(rpc, payer, instructions, policyOptions, tables);
  if (plan.wireBytes > maxWireBytes) throw new RangeError("Verified transaction exceeded maxWireBytes");
  return {
    ...plan,
    groupOffsets,
    separateSignatureCount,
    signatureCount,
    groupCount: groupOffsets.length,
    remainingGroups: total - groupOffsets.length,
    boundary,
  };
}

function checkInstructions(instructions: readonly Instruction[]) {
  const seen = new Set<number>();
  for (const ix of instructions) {
    if (ix.programAddress !== BUDGET) continue;
    const tag = ix.data?.[0];
    if (tag === undefined || tag < 1 || tag > 4 || ix.data?.length !== (tag === 3 ? 9 : 5))
      throw new Error("Unsupported or malformed compute budget instruction");
    if (seen.has(tag)) throw new Error("Duplicate compute budget instruction " + tag);
    seen.add(tag);
    // Kit replaces limit and price instructions. Never silently drop custom account metas.
    if ((tag === 2 || tag === 3) && ix.accounts?.length) throw new Error("Unexpected accounts on a compute limit or price instruction");
  }
  if (seen.size === instructions.length) throw new Error("Expected at least one non-budget instruction");
}

/**
 * Simulate without signing, then verify the exact proposed instructions against the same blockhash.
 * This never sends a transaction. Market bids require explicit opt-in and a priority fee cap.
 */
export async function optimizeTransaction(
  rpc: PlanningRpc,
  feePayer: Address | TransactionSigner,
  instructions: readonly Instruction[],
  options: TransactionOptions = {},
): Promise<TransactionPlan> {
  return planTransaction(rpc, feePayer, instructions, options);
}

async function planTransaction(
  rpc: PlanningRpc,
  feePayer: Address | TransactionSigner,
  instructions: readonly Instruction[],
  options: TransactionOptions,
  loaded?: LookupSnapshot,
  route?: RouteContext,
): Promise<TransactionPlan> {
  const { commitment = "confirmed", abortSignal, maxTransactionFeeLamports, dynamicPriorityFee } = options;
  abortSignal?.throwIfAborted();
  if (maxTransactionFeeLamports !== undefined) u64("maxTransactionFeeLamports", maxTransactionFeeLamports);
  // Keep signer references but isolate mutable account metas and bytes across RPC calls.
  const snapshot = copyInstructions(instructions);
  checkInstructions(snapshot);
  const payer = typeof feePayer === "string" ? feePayer : feePayer.address;
  const original = messageFor(payer, snapshot);
  const priorLimit = getTransactionMessageComputeUnitLimit(original);
  const priorPrice = getTransactionMessageComputeUnitPrice(original);
  const originalPriorityFeeLamports = priorLimit === undefined ? null : priorityFeeLamports(priorLimit, priorPrice ?? 0n);
  const { microLamportsPerCU = priorPrice } = options;
  const limits = policy({ ...options, microLamportsPerCU });
  if (priorLimit !== undefined) limits.maxUnits = Math.min(limits.maxUnits, priorLimit);
  let market: PriorityFeeEstimate | undefined;
  const latest = () => route?.lifetime ?? rpc.getLatestBlockhash({ commitment }).send({ abortSignal });
  async function loadLifetime() {
    if (dynamicPriorityFee === undefined) return latest();
    if (!dynamicPriorityFee || typeof dynamicPriorityFee !== "object" || Array.isArray(dynamicPriorityFee))
      throw new TypeError("dynamicPriorityFee must be an options object");
    if (options.microLamportsPerCU !== undefined) throw new Error("Choose either a fixed bid or dynamicPriorityFee");
    if (limits.maxPriorityFeeLamports === undefined) throw new Error("dynamicPriorityFee requires maxPriorityFeeLamports");
    if (typeof rpc.getRecentPrioritizationFees !== "function") throw new Error("RPC does not support getRecentPrioritizationFees");
    const settings = marketPolicy(dynamicPriorityFee);
    const accounts = writableAccounts(payer, snapshot);
    const [blockhash, samples] = await Promise.all([latest(), rpc.getRecentPrioritizationFees(accounts).send({ abortSignal })]);
    abortSignal?.throwIfAborted();
    market = estimatePriorityFee(samples, blockhash.context.slot, settings);
    limits.microLamportsPerCU = market.microLamportsPerCU;
    return blockhash;
  }
  const [lifetime, tables] = await Promise.all([loadLifetime(), loaded ?? loadLookupTables(rpc, options.lookupTables, commitment, abortSignal)]);
  const compressed = tables ? compressAccounts(payer, snapshot, tables, route?.staticTip) : undefined;
  const selected = compressed?.count ? messageFor(payer, compressed.instructions) : original;
  const base = setTransactionMessageLifetimeUsingBlockhash(lifetime.value, selected);
  const includePrice = priorPrice !== undefined || limits.microLamportsPerCU > 0n;
  let observedSlot = route?.slot;

  async function measure(unitLimit: number, price: bigint, phase: string) {
    abortSignal?.throwIfAborted();
    // Kit updates existing slots in place in the list, or appends, keeping application instruction indices stable.
    const limited = setTransactionMessageComputeUnitLimit(unitLimit, base);
    const priced = includePrice ? setTransactionMessageComputeUnitPrice(price, limited) : limited;
    // Add the marker after Kit replaces budget instructions, before size checks and both simulations.
    const message = route?.jito ? { ...priced, instructions: markBudget(priced.instructions) } : priced;
    const transaction = compileTransaction(message);
    assertIsTransactionWithinSizeLimit(transaction);
    const wire = getBase64EncodedWireTransaction(transaction);
    const tableSlot = tables && compressed?.count ? tables.slot : undefined;
    const minContextSlot = observedSlot !== undefined && (tableSlot === undefined || tableSlot < observedSlot) ? observedSlot : tableSlot;
    const { value, context } = await rpc
      .simulateTransaction(wire, { commitment, encoding: "base64", sigVerify: false, ...(minContextSlot !== undefined ? { minContextSlot } : {}) })
      .send({ abortSignal });
    abortSignal?.throwIfAborted();
    if (route) {
      route.observe(context.slot, minContextSlot!);
      observedSlot = context.slot;
    }
    if (value.err !== null) throw new Error(`${phase} simulation failed`, { cause: value.err });
    // A cap-bound retry also compares the token credit on both zero-bid probes.
    const checkCredit = phase === "Final" || (route?.optimizeRoutingFees && route.optimizeComputeMargin && limits.microLamportsPerCU > 0n);
    const amountOut = checkCredit ? route?.checkSwap?.(transaction, tables, value) : undefined;
    const units = value.unitsConsumed;
    if (typeof units !== "bigint" || units <= 0n || units > BigInt(unitLimit)) throw new Error(`${phase} simulation returned invalid unitsConsumed`);
    let fee = value.fee;
    if (route && (phase === "Final" || (route.optimizeComputeMargin && limits.microLamportsPerCU > 0n)) && fee == null && route.rpc.getFeeForMessage) {
      const bytes = getBase64Decoder().decode(transaction.messageBytes) as TransactionMessageBytesBase64;
      const response = await route.rpc.getFeeForMessage(bytes, { commitment, minContextSlot: context.slot }).send({ abortSignal });
      abortSignal?.throwIfAborted();
      route.observe(response.context.slot, context.slot);
      fee = response.value;
    }
    return { instructions: message.instructions, wireBytes: getTransactionSize(transaction), units: Number(units), fee, amountOut };
  }

  // A zero bid avoids checking the payer against the cost of the full probe limit.
  const probe = await measure(limits.maxUnits, 0n, "Probe");
  if (market && maxTransactionFeeLamports !== undefined) {
    // The probe has a zero bid, so its fee is the base cost of this exact signer set.
    if (probe.fee == null) throw new Error("RPC did not provide the transaction fee");
    const available = maxTransactionFeeLamports - u64("transaction fee", probe.fee);
    if (available < 0n) throw new RangeError("Base fee exceeded maxTransactionFeeLamports");
    if (available < limits.maxPriorityFeeLamports!) limits.maxPriorityFeeLamports = available;
  }
  let budget = planComputeBudget(probe.units, limits);
  // When only the default headroom puts the target over the cap, check
  // the smaller limit at a zero bid first. Never simulate an over-cap bid.
  const capBound = route && budget.microLamportsPerCU < limits.microLamportsPerCU;
  if (capBound) {
    const smaller =
      route.optimizeComputeMargin && route.optimizeRoutingFees
        ? smallerSwapBudget(planComputeBudget(probe.units, { ...limits, maxPriorityFeeLamports: undefined }))
        : undefined;
    if (!smaller || smaller.priorityFeeLamports > limits.maxPriorityFeeLamports!) throw new Error("Target bid exceeds priority fee cap");
    const check = await measure(smaller.unitLimit, 0n, "Probe");
    if (check.units !== probe.units || check.amountOut !== probe.amountOut || probe.fee == null || check.fee !== probe.fee)
      throw new Error("Swap changed during compute optimization. Simulate again.");
    budget = smaller;
  }
  let final = await measure(budget.unitLimit, budget.microLamportsPerCU, "Final");
  if (capBound && (final.units !== probe.units || final.amountOut !== probe.amountOut || final.fee !== probe.fee! + budget.priorityFeeLamports))
    throw new Error("Swap changed during compute optimization. Simulate again.");
  if (final.units > probe.units) throw new Error("Compute consumption increased during verification. Simulate again.");
  let computeSavings: TransactionPlan["computeSavings"];
  if (!capBound && route?.optimizeComputeMargin && final.units === probe.units && final.amountOut !== undefined && probe.fee != null && final.fee != null) {
    const smaller = smallerSwapBudget(budget);
    if (smaller) {
      if (final.fee !== u64("base fee", probe.fee) + budget.priorityFeeLamports) throw new Error("Inconsistent route fee between simulations");
      const checked = await measure(smaller.unitLimit, smaller.microLamportsPerCU, "Final");
      if (checked.units !== final.units || checked.amountOut !== final.amountOut || checked.fee !== probe.fee + smaller.priorityFeeLamports)
        throw new Error("Swap changed during compute optimization. Simulate again.");
      computeSavings = { previousUnitLimit: budget.unitLimit, lamports: final.fee - checked.fee };
      budget = smaller;
      final = checked;
    }
  }
  const fee = final.fee == null ? null : u64("transaction fee", final.fee);
  if (fee !== null && fee < budget.priorityFeeLamports) throw new Error("Simulated total fee is below the priority fee");
  if (route && fee !== null && probe.fee != null && fee !== u64("base fee", probe.fee) + budget.priorityFeeLamports)
    throw new Error("Inconsistent route fee between simulations");
  if (maxTransactionFeeLamports !== undefined) {
    if (fee === null) throw new Error("RPC did not provide the transaction fee");
    if (fee > maxTransactionFeeLamports) throw new RangeError("Simulated fee exceeded maxTransactionFeeLamports");
  }
  return {
    ...budget,
    ...(computeSavings && { computeSavings }),
    ...(tables && compressed
      ? {
          lookup: {
            tables: compressed.used,
            loadedAccounts: compressed.count,
            slot: tables.slot,
            bytesSaved: getTransactionMessageSize(original) - getTransactionMessageSize(selected),
          },
        }
      : {}),
    ...(market && { market: { ...market, capped: budget.microLamportsPerCU < market.microLamportsPerCU } }),
    unitsConsumed: final.units,
    instructions: final.instructions,
    wireBytes: final.wireBytes,
    transactionFeeLamports: fee,
    originalPriorityFeeLamports,
  };
}

type RouteRpc = PlanningRpc & Partial<Rpc<GetFeeForMessageApi & GetSlotApi>>;
function routeLifetime(rpc: RouteRpc, commitment: Commitment, abortSignal?: AbortSignal) {
  return rpc.getLatestBlockhash({ commitment }).send({ abortSignal });
}
interface RouteContext {
  optimizeComputeMargin?: boolean;
  optimizeRoutingFees?: boolean;
  staticTip?: Address;
  jito?: boolean;
  lifetime: ReturnType<typeof routeLifetime>;
  rpc: RouteRpc;
  slot: bigint;
  observe(slot: bigint, minimum: bigint): void;
  checkSwap?: ReturnType<typeof prepareSwap>["check"];
}

export interface TransactionRoute {
  id: string;
  /** One complete, caller-approved alternative for the same trade. Keep slippage checks in the instructions. */
  instructions: readonly Instruction[];
  lookupTables?: readonly Address[];
  /** Extra economic cost relative to the best quote, including any difference in proceeds. Exclude network fees. */
  additionalCostLamports: bigint;
  /** Last slot for which the caller considers the quote valid. */
  expiresAtSlot?: bigint;
  /** Reject an RPC bank older than the liquidity snapshot. */
  validFromSlot?: bigint;
  /** Swap planning verifies that the route does not consume existing bridge balances. */
  intermediateAccounts?: readonly IntermediateAccount[];
}

export interface RouteFeeOptions extends DynamicPriorityFeeOptions {
  /** Prefer this recent window when it has enough distinct observations. Defaults to the last ten slots. */
  recentSlots?: number;
  /** Lower bound on the price for every RPC candidate. */
  minMicroLamportsPerCU?: bigint;
  /** Opt in to a bounded reduction after sustained cooling. Zero keeps the full percentile bid. */
  adaptivePriorityFeeBps?: number;
}

export interface RouteOptions extends RouteFeeOptions {
  commitment?: Commitment;
  abortSignal?: AbortSignal;
  maxPriorityFeeLamports: bigint;
  maxTransactionFeeLamports?: bigint;
  maxTotalCostLamports?: bigint;
  marginBps?: number;
  maxUnits?: number;
  /** Maximum distance from the common blockhash slot to the latest RPC observation. */
  maxSlotDrift?: number;
}

export interface RouteQuote {
  id: string;
  additionalCostLamports: bigint;
  transactionFeeLamports: bigint;
  totalCostLamports: bigint;
  priorityFeeLamports: bigint;
  microLamportsPerCU: bigint;
  market: PriorityFeeEstimate;
  windowSlots: number;
  /** Present only when adaptivePriorityFeeBps was specified for this RPC quote. */
  congestion?: RouteCongestion;
}

export interface RouteCongestion {
  baselineMicroLamportsPerCU: bigint;
  longWindowMicroLamportsPerCU: bigint;
  /** Highest minimum in the last three consecutive slots, or null when history is insufficient. */
  recentCeilingMicroLamportsPerCU: bigint | null;
  reductionMicroLamportsPerCU: bigint;
}

function routeFeePolicy(options: RouteFeeOptions) {
  const settings = marketPolicy(options);
  const recentSlots = integer(
    "recentSlots",
    options.recentSlots ?? Math.max(settings.minSamples, Math.min(10, settings.lookbackSlots)),
    settings.minSamples,
    settings.lookbackSlots,
  );
  const reduction = options.adaptivePriorityFeeBps;
  if (reduction !== undefined) integer("adaptivePriorityFeeBps", reduction, 0, 10000);
  const floor = u64("minMicroLamportsPerCU", options.minMicroLamportsPerCU === undefined ? 0n : options.minMicroLamportsPerCU);
  return { settings, recentSlots, reduction, floor };
}

/** Reproduce an RPC route bid from writable-account slot minima without contacting an RPC. */
export function estimateRoutePriorityFee(samples: readonly PriorityFeeSample[], contextSlot: bigint, options: RouteFeeOptions = {}) {
  return routeBid(samples, contextSlot, routeFeePolicy(options), false);
}

function routeBid(samples: readonly PriorityFeeSample[], slot: bigint, policy: ReturnType<typeof routeFeePolicy>, legacyAdaptive: boolean) {
  const { settings, recentSlots, reduction, floor } = policy;
  const full = estimatePriorityFee(samples, slot, settings);
  const recent = new Set(samples.filter((s) => s.slot <= slot && slot - s.slot < BigInt(recentSlots)).map((s) => s.slot));
  const useRecent = recent.size >= settings.minSamples;
  const market = useRecent ? estimatePriorityFee(samples, slot, { ...settings, lookbackSlots: recentSlots }) : full;
  const windowSlots = useRecent ? recentSlots : settings.lookbackSlots;
  const baseline = market.microLamportsPerCU > floor ? market.microLamportsPerCU : floor;
  let bid = baseline;
  let ceiling: bigint | null = null;
  // Sparse histories and a single quiet slot cannot justify lowering a bid.
  const enough = full.sampleCount >= Math.max(20, Math.ceil(settings.lookbackSlots * 0.75)) && recentSlots < settings.lookbackSlots;
  if ((reduction !== undefined ? enough : legacyAdaptive) && useRecent && market.sampleCount >= 5 && slot - market.newestSlot <= 1n) {
    const end = market.newestSlot;
    const tail = samples.filter((s) => s.slot <= end && end - s.slot < 3n);
    if (new Set(tail.map((s) => s.slot)).size === 3) {
      ceiling = tail.reduce((n, s) => (s.prioritizationFee > n ? s.prioritizationFee : n), 0n);
      let target = ceiling > floor ? ceiling : floor;
      if (reduction !== undefined) {
        // Round the discount down. Never discount again on the legacy adaptive path.
        const lower = baseline - (baseline * BigInt(reduction)) / 10000n;
        if (target < lower) target = lower;
        if (target < full.microLamportsPerCU) target = full.microLamportsPerCU;
      }
      if (target < bid) bid = target;
    }
  }
  return {
    market,
    windowSlots,
    microLamportsPerCU: bid,
    ...(reduction !== undefined && {
      congestion: {
        baselineMicroLamportsPerCU: baseline,
        longWindowMicroLamportsPerCU: full.microLamportsPerCU,
        recentCeilingMicroLamportsPerCU: ceiling,
        reductionMicroLamportsPerCU: baseline - bid,
      },
    }),
  };
}

export interface TransactionRoutePlan {
  selected: RouteQuote;
  plan: TransactionPlan;
  /** Successful quotes in ascending cost order. Exact ties keep the caller's order. */
  quotes: RouteQuote[];
  rejected: { id: string; reason: string }[];
  contextSlot: bigint;
  newestSlot: bigint;
}

/**
 * Compare complete alternatives on one RPC. Never sign, send, reorder or split.
 * The caller verifies economic equivalence, token amounts and program identities.
 */
export async function planTransactionRoute(
  rpc: RouteRpc,
  feePayer: Address | TransactionSigner,
  routes: readonly TransactionRoute[],
  options: RouteOptions,
): Promise<TransactionRoutePlan> {
  const { valid, rejected, contextSlot, newestSlot } = await compareRoutes(rpc, feePayer, routes, options);
  const { quote: selected, plan } = valid[0]!;
  return { selected, plan, quotes: valid.map((r) => r.quote), rejected, contextSlot, newestSlot };
}

export interface SwapQuote extends RouteQuote {
  /** Simulated destination credit, after token-level fees. */
  amountOut: bigint;
  /** Output value less network and additional costs, rounded down for display. */
  netOutputLamports: bigint;
}
export interface SwapRoutePlan extends Omit<TransactionRoutePlan, "quotes" | "selected"> {
  selected: SwapQuote;
  /** Highest net proceeds first. Exact ties favor lower costs, then caller order. */
  quotes: SwapQuote[];
}

/** Rank trusted exact-input alternatives by simulated proceeds after costs. Never signs or sends. */
export async function planSwapRoute(
  rpc: RouteRpc,
  feePayer: Address | TransactionSigner,
  routes: readonly TransactionRoute[],
  intent: SwapIntent,
  options: RouteOptions,
): Promise<SwapRoutePlan> {
  return rankSwaps(rpc, feePayer, routes, intent, options);
}

function swapFees({ optimizeRoutingFees, optimizeComputeMargin, marginBps }: SwapFeeOptions & RouteOptions): SwapFeeOptions {
  if (optimizeRoutingFees !== undefined && typeof optimizeRoutingFees !== "boolean") throw new TypeError("Expected a boolean optimizeRoutingFees");
  if (optimizeComputeMargin !== undefined && typeof optimizeComputeMargin !== "boolean") throw new TypeError("Expected a boolean optimizeComputeMargin");
  if (optimizeComputeMargin && marginBps !== undefined) throw new Error("Choose optimizeComputeMargin or marginBps");
  return { optimizeRoutingFees, optimizeComputeMargin };
}

type SwapComparison = SwapGuard & { tips: ReadonlyMap<string, JitoTip>; mode?: SmartSwapOptions["mode"]; adaptive: boolean };
async function rankSwaps(
  rpc: RouteRpc,
  feePayer: Address | TransactionSigner,
  routes: readonly TransactionRoute[],
  intent: SwapIntent,
  options: RouteOptions,
  guard?: SwapComparison,
  fees?: SwapFeeOptions,
): Promise<SwapRoutePlan> {
  const swap = prepareSwap(intent);
  const { valid, rejected, contextSlot, newestSlot } = await compareRoutes(rpc, feePayer, routes, options, swap, guard, fees);
  const ranked = valid.map(({ quote, plan, amountOut }) => {
    if (amountOut === undefined) throw new Error("Missing final swap simulation");
    const value = amountOut * swap.lamports;
    const netOutputLamports = value / swap.units - quote.totalCostLamports;
    return { plan, quote: { ...quote, amountOut, netOutputLamports }, score: value - quote.totalCostLamports * swap.units };
  });
  // Compare before rounding. A tie retains the lower cost and then the caller's order.
  ranked.sort((a, b) => (a.score > b.score ? -1 : a.score < b.score ? 1 : 0));
  const { quote: selected, plan } = ranked[0]!;
  return { selected, plan, quotes: ranked.map((r) => r.quote), rejected, contextSlot, newestSlot };
}

export interface MultiDexQuote extends SwapQuote {
  priceImpact?: ReturnType<typeof estimatePriceImpact>;
  allocations: readonly SwapAllocation[];
}

export interface MultiDexSwapPlan extends Omit<SwapRoutePlan, "selected" | "quotes"> {
  selected: MultiDexQuote;
  quotes: MultiDexQuote[];
}

/** Search local liquidity snapshots, then compare simulated net proceeds on one blockhash. */
export async function planMultiDexSwap(
  rpc: RouteRpc,
  feePayer: Address | TransactionSigner,
  venues: readonly DexVenue[],
  intent: SwapIntent,
  options: RouteOptions & SwapFeeOptions & { maxLegs?: 2 | 3; priceImpact?: PriceImpactPolicy },
): Promise<MultiDexSwapPlan> {
  options.abortSignal?.throwIfAborted();
  const payer = typeof feePayer === "string" ? feePayer : feePayer.address;
  const order = impactOrder(intent, options.priceImpact);
  const spot = options.priceImpact?.spotAmountOut;
  const fees = swapFees(options);
  const { routes, allocations, skipped } = venueRoutes(payer, venues, order, options.maxLegs, undefined, spot !== undefined, fees.optimizeRoutingFees);
  const result = await rankSwaps(rpc, feePayer, routes, order, options, undefined, fees);
  const quotes = result.quotes.map((q) => ({
    ...q,
    allocations: allocations.get(q.id)!,
    ...(spot !== undefined && { priceImpact: estimatePriceImpact(spot, q.amountOut) }),
  }));
  return { ...result, selected: quotes[0]!, quotes, rejected: [...skipped, ...result.rejected] };
}

export interface MultiHopQuote extends SwapQuote {
  hops: readonly SwapHop[];
}
export interface MultiHopPlan extends Omit<SwapRoutePlan, "selected" | "quotes"> {
  selected: MultiHopQuote;
  quotes: MultiHopQuote[];
}

/** Compare direct and atomic, exact-input paths using existing trader accounts. */
export async function planMultiHopSwap(
  rpc: RouteRpc,
  feePayer: Address | TransactionSigner,
  pools: readonly (DexVenue | DiscoveredPool)[],
  intent: SwapIntent,
  options: RouteOptions & HopOptions,
): Promise<MultiHopPlan> {
  options.abortSignal?.throwIfAborted();
  const { routes, paths, skipped } = hopRoutes(typeof feePayer === "string" ? feePayer : feePayer.address, pools, intent, options);
  const result = await planSwapRoute(rpc, feePayer, routes, intent, options);
  const quotes = result.quotes.map((q) => ({ ...q, hops: paths.get(q.id)! }));
  return { ...result, quotes, selected: quotes[0]!, rejected: [...skipped, ...result.rejected] };
}

/** Build protected on-chain minimums, simulate all alternatives and retain the exact winning message for preflight. */
export async function planProtectedSwap(
  rpc: RouteRpc & ProtectedRpc,
  feePayer: Address | TransactionSigner,
  liquidity: ProtectedLiquidity,
  intent: SwapIntent,
  options: ProtectedSwapOptions,
): Promise<ProtectedSwapPlan> {
  return protectedSwap(rpc, feePayer, liquidity, intent, options);
}

/** Plan a single-transaction Jito bundle. No signed bytes leave the wallet until submit is called. */
export async function planPrivateSwap(
  rpc: RouteRpc & ProtectedRpc & Rpc<GetGenesisHashApi>,
  feePayer: Address | TransactionSigner,
  liquidity: ProtectedLiquidity,
  intent: SwapIntent,
  options: PrivateSwapOptions,
): Promise<PrivateSwapPlan> {
  options.abortSignal?.throwIfAborted();
  const tip = chooseTip(options);
  const plan = await protectedSwap(
    rpc,
    feePayer,
    liquidity,
    intent,
    { ...options, maxPriorityFeeLamports: 0n, minMicroLamportsPerCU: 0n, jitoDontFront: true },
    tip,
  );
  return privatePlan(rpc, plan, tip);
}

export interface SmartSwapOptions extends Omit<PrivateSwapOptions, "tipFloor" | "tipPercentile">, DynamicPriorityFeeOptions {
  /** Only compare with an ordinary RPC transaction when the caller explicitly opts in. */
  mode: "private-only" | "compare";
  maxPriorityFeeLamports: bigint;
  minMicroLamportsPerCU?: bigint;
  recentSlots?: number;
  /** Omit to read the public Jito tip feed. */
  tipFloor?: JitoTipFloor;
  /** Omit to use the default 25th percentile without a landing-rate claim. */
  landing?: LandingPolicy;
}
export type SmartSwapPlan = {
  landing: ReturnType<typeof evaluateJitoLanding> | null;
  /** The bid considered, even if the RPC plan won. */
  bid: JitoTip | null;
} & ({ channel: "jito"; swap: PrivateSwapPlan } | { channel: "rpc"; swap: ProtectedSwapPlan });

/** Compare protected v0 swaps using one liquidity snapshot, blockhash and observation window. Never submits. */
export async function planSmartSwap(
  rpc: RouteRpc & ProtectedRpc & Rpc<GetGenesisHashApi>,
  feePayer: Address | TransactionSigner,
  liquidity: ProtectedLiquidity,
  intent: SwapIntent,
  options: SmartSwapOptions,
): Promise<SmartSwapPlan> {
  return smartSwap(rpc, feePayer, liquidity, intent, options);
}

export interface AdaptiveSwapOptions extends Omit<SmartSwapOptions, "landing">, AdaptiveFeePolicy {
  tracker: JitoLandingTracker;
}
type TipDecision = ReturnType<JitoLandingTracker["recommend"]>;
export type AdaptiveSwapPlan = SmartSwapPlan & { decision: TipDecision };

/** Use the local history of this pair. Only an explicit wallet-approved submit records a receipt. */
export async function planAdaptiveSwap(
  rpc: RouteRpc & ProtectedRpc & Rpc<GetGenesisHashApi>,
  feePayer: Address | TransactionSigner,
  liquidity: ProtectedLiquidity,
  intent: SwapIntent,
  options: AdaptiveSwapOptions,
): Promise<AdaptiveSwapPlan> {
  options.abortSignal?.throwIfAborted();
  const { tracker } = options;
  if (!tracker.matches(intent)) throw new Error("Jito tracker mint pair mismatch");
  const decision = tracker.recommend(options);
  const result = await smartSwap(rpc, feePayer, liquidity, intent, options, decision);
  if (result.channel === "rpc") return { ...result, decision };
  const { tip, submit } = result.swap;
  const tracked: PrivateSwapPlan = {
    ...result.swap,
    submit: async (signed, signal) => {
      const submittedAtMs = Date.now();
      const receipt = await submit(signed, signal);
      // Logging must never turn an accepted submission into a retryable error.
      try {
        tracker.record(receipt, tip, submittedAtMs);
        return { ...receipt, tracked: true };
      } catch {
        return { ...receipt, tracked: false };
      }
    },
  };
  return { ...result, swap: tracked, decision };
}

async function smartSwap(
  rpc: RouteRpc & ProtectedRpc & Rpc<GetGenesisHashApi>,
  feePayer: Address | TransactionSigner,
  liquidity: ProtectedLiquidity,
  intent: SwapIntent,
  options: SmartSwapOptions,
  decision?: TipDecision,
): Promise<SmartSwapPlan> {
  const settings = { ...options, quotes: options.quotes.map((q) => ({ ...q })) };
  if (settings.priceImpact !== undefined) settings.priceImpact = { ...settings.priceImpact };
  const { mode, cluster, abortSignal } = settings;
  abortSignal?.throwIfAborted();
  if (cluster !== "mainnet" || (mode !== "private-only" && mode !== "compare")) throw new Error("Select mainnet and an explicit routing mode");
  u64("maxTotalCostLamports", settings.maxTotalCostLamports);
  u64("maxPriorityFeeLamports", settings.maxPriorityFeeLamports);
  if (u64("maxTipLamports", settings.maxTipLamports) < 1000n) throw new RangeError("Tip cap below Jito minimum");
  const order = { ...intent, ...(intent.outputValue && { outputValue: { ...intent.outputValue } }) };
  const payer = typeof feePayer === "string" ? feePayer : feePayer.address;
  const landing = decision?.tiers ?? (settings.landing === undefined ? null : evaluateJitoLanding(settings.landing));
  const tipPercentile = decision ? (decision.percentile ?? undefined) : landing ? landing.find((x) => x.eligible)?.percentile : 25;
  const [genesis, tipFloor] = await Promise.all([
    rpc.getGenesisHash().send({ abortSignal }),
    tipPercentile !== undefined ? (settings.tipFloor ?? readJitoTipFloor(abortSignal)) : undefined,
  ]);
  abortSignal?.throwIfAborted();
  if (genesis !== "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d") throw new Error("Expected Solana mainnet-beta");
  // Percentiles are ordered by price. A clipped bid cannot inherit an uncapped tier's history.
  let tip: JitoTip | undefined;
  if (tipFloor && tipPercentile !== undefined) {
    const policy = { ...settings, tipFloor, tipPercentile };
    if (!landing || !estimateJitoTip(policy).capped) tip = chooseTip(policy);
  }
  if (!tip && mode === "private-only") throw new Error("No affordable Jito tier meets the landing policy");
  const plan = await protectedSwap(rpc, payer, liquidity, order, { ...settings, jitoDontFront: true }, tip, mode, decision !== undefined);
  const info = { landing, bid: tip ?? null };
  if (tip && plan.selected.id.startsWith("jito:")) return { ...info, channel: "jito", swap: privatePlan(rpc, plan, tip) };
  if (mode === "private-only") throw new Error("Missing private route");
  return { ...info, channel: "rpc", swap: plan };
}

async function protectedSwap(
  rpc: RouteRpc & ProtectedRpc,
  feePayer: Address | TransactionSigner,
  liquidity: ProtectedLiquidity,
  intent: SwapIntent,
  options: ProtectedSwapOptions,
  tip?: JitoTip,
  mode?: SmartSwapOptions["mode"],
  adaptive = false,
): Promise<ProtectedSwapPlan> {
  options.abortSignal?.throwIfAborted();
  if (typeof rpc.getSlot !== "function" || typeof rpc.getBlockHeight !== "function") throw new Error("Protected swaps require slot and block height RPCs");
  const settings = { ...options, quotes: options.quotes.map((q) => ({ ...q })) };
  const { guard, maxAge, minBlocks } = protectionSettings(settings);
  const fees = swapFees(settings);
  const payer = typeof feePayer === "string" ? feePayer : feePayer.address;
  const spot = settings.priceImpact?.spotAmountOut;
  const order = impactOrder({ ...intent, ...(intent.outputValue && { outputValue: { ...intent.outputValue } }) }, settings.priceImpact);
  const reference = estimateSlippage(order, settings);
  const protectedOrder = { ...order, minimumAmountOut: reference.minimumAmountOut };
  const bounds = { maxAge, minimum: (out: bigint) => estimateSlippage(order, settings, out).minimumAmountOut };
  const split = liquidity.kind === "split";
  const generated = split
    ? venueRoutes(
        payer,
        liquidity.venues,
        protectedOrder,
        liquidity.maxLegs,
        bounds,
        spot !== undefined,
        fees.optimizeRoutingFees && (!tip || mode === "compare"),
      )
    : hopRoutes(payer, liquidity.pools, protectedOrder, liquidity, bounds);
  const { skipped } = generated;
  const parts = "allocations" in generated ? generated.allocations : generated.paths;
  const routes: TransactionRoute[] = [];
  const tips = new Map<string, JitoTip>();
  const estimates = new Map<string, ReturnType<typeof estimateSlippage>>();
  // Generate the DEX instructions once. Each submission channel needs a separate
  // verification entry because the transfer changes the message, fee and CU limit.
  const channels: string[] = [];
  if (mode === undefined) channels.push("");
  else {
    if (mode === "compare") channels.push("rpc:");
    if (tip) channels.push("jito:");
  }
  const originalIds = new Map<string, string>();
  for (const route of generated.routes) {
    const legs = parts.get(route.id)!;
    const expected = split ? legs.reduce((sum, l) => sum + l.estimatedAmountOut, 0n) : legs.at(-1)!.estimatedAmountOut;
    const estimate = estimateSlippage(order, settings, expected);
    for (const channel of channels) {
      if (channel === "jito:" && tips.size >= DEFAULT_ROUTES) continue;
      const candidate = { ...route, id: channel + route.id };
      if (tip && channel !== "rpc:") tips.set(candidate.id, tip);
      originalIds.set(candidate.id, route.id);
      estimates.set(candidate.id, estimate);
      protectRoute(candidate, payer, guard, estimate, maxAge);
      routes.push(candidate);
    }
  }
  const result = await rankSwaps(
    rpc,
    payer,
    routes,
    protectedOrder,
    settings,
    {
      ...guard,
      tips,
      mode,
      adaptive,
    },
    fees,
  );
  const id = result.selected.id;
  const route = routes.find((r) => r.id === id)!;
  const verified = guard.verified.get(id)!;
  const protection = {
    ...estimates.get(id)!,
    jitoDontFront: guard.jito,
    expiresAtSlot: route.expiresAtSlot!,
    lastValidBlockHeight: verified.lastValidBlockHeight,
  };
  const preflight = preflightFor(
    rpc,
    verified,
    route,
    { ...order, minimumAmountOut: protection.minimumAmountOut },
    result.selected.transactionFeeLamports,
    result.plan.unitLimit,
    result.newestSlot,
    guard.minSlots,
    minBlocks,
    settings.commitment ?? "confirmed",
  );
  const plan = {
    ...result,
    rejected: [...skipped, ...result.rejected],
    legs: parts.get(originalIds.get(id)!)!,
    protection,
    preflight,
    ...(spot !== undefined && { priceImpact: estimatePriceImpact(spot, result.selected.amountOut) }),
  };
  if (!tips.has(id)) bindRpcSwap(plan, rpc, verified.transaction, settings.commitment ?? "confirmed");
  return plan;
}

async function compareRoutes(
  rpc: RouteRpc,
  feePayer: Address | TransactionSigner,
  routes: readonly TransactionRoute[],
  options: RouteOptions,
  swap?: ReturnType<typeof prepareSwap>,
  guard?: SwapComparison,
  fees?: SwapFeeOptions,
) {
  const {
    commitment = "confirmed",
    abortSignal,
    maxPriorityFeeLamports,
    maxTransactionFeeLamports,
    maxTotalCostLamports,
    maxSlotDrift = 4,
    marginBps,
    maxUnits,
  } = options;
  abortSignal?.throwIfAborted();
  const baseCount = guard?.mode === "compare" ? 2 * DEFAULT_ROUTES : DEFAULT_ROUTES;
  integer("route count", routes.length, 1, baseCount + (fees?.optimizeRoutingFees ? EXTRA_SPLITS : 0));
  integer("maxSlotDrift", maxSlotDrift, 0, 32);
  policy({ marginBps, maxUnits, maxPriorityFeeLamports });
  u64("maxPriorityFeeLamports", maxPriorityFeeLamports);
  if (maxTransactionFeeLamports !== undefined) u64("maxTransactionFeeLamports", maxTransactionFeeLamports);
  if (maxTotalCostLamports !== undefined) u64("maxTotalCostLamports", maxTotalCostLamports);
  const feePolicy = routeFeePolicy(options);
  if (guard?.tips.size !== routes.length && typeof rpc.getRecentPrioritizationFees !== "function")
    throw new Error("RPC does not support getRecentPrioritizationFees");
  const payer = typeof feePayer === "string" ? feePayer : feePayer.address;
  const names = new Set<string>();
  const candidates = routes.map(({ id, instructions, additionalCostLamports, lookupTables, expiresAtSlot, validFromSlot, intermediateAccounts }) => {
    if (typeof id !== "string" || !id.trim() || names.has(id)) throw new Error("Expected unique, nonempty route IDs");
    names.add(id);
    u64("additionalCostLamports", additionalCostLamports);
    if (expiresAtSlot !== undefined) u64("expiresAtSlot", expiresAtSlot);
    if (validFromSlot !== undefined) u64("validFromSlot", validFromSlot);
    if (!swap && intermediateAccounts?.length) throw new Error("Bridge accounts require swap simulation");
    return {
      id,
      additionalCostLamports,
      expiresAtSlot,
      validFromSlot,
      intermediateAccounts: intermediateAccounts?.map((b) => ({ ...b })),
      instructions: copyInstructions(instructions),
      lookupTables: lookupTables?.slice(),
    };
  });
  const lifetime = routeLifetime(rpc, commitment, abortSignal);
  const { context: bank, value: lifetimeValue } = await lifetime;
  const slot = u64("context slot", bank.slot);
  abortSignal?.throwIfAborted();
  let newestSlot = slot;
  const context: RouteContext = {
    rpc,
    lifetime,
    slot,
    observe(observed, minimum) {
      if (u64("observation slot", observed) < minimum) throw new Error("Stale route RPC response");
      if (observed > newestSlot) newestSlot = observed;
    },
  };
  // A shared writable set gets exactly one sample set, even if instruction ordering differs.
  const markets = new Map<string, ReturnType<typeof readMarket>>();
  async function readMarket(keys: Address[]) {
    const samples = await rpc.getRecentPrioritizationFees!(keys).send({ abortSignal });
    abortSignal?.throwIfAborted();
    return routeBid(samples, slot, feePolicy, guard?.adaptive === true);
  }
  const results = await Promise.allSettled(
    candidates.map(async ({ id, instructions, lookupTables, additionalCostLamports, expiresAtSlot, validFromSlot, intermediateAccounts }) => {
      const tip = guard?.tips.get(id);
      if (validFromSlot !== undefined && slot < validFromSlot) throw new Error("RPC predates liquidity snapshot");
      if (expiresAtSlot !== undefined && expiresAtSlot < slot + (guard?.minSlots ?? 0n)) throw new Error("Route expired");
      if (tip) {
        instructions = [...instructions, tipInstruction(payer, instructions, tip)];
        additionalCostLamports = u64("route cost including tip", additionalCostLamports + tip.lamports);
      } else if (guard?.mode) assertNoTip(payer, instructions);
      const layout = batchLayout(payer, [instructions]);
      if (layout.accountCount + (guard?.jito ? 2 : 1) > 64 || layout.signatureCount > 12 || instructions.length + 1 > 64)
        throw new RangeError("Route exceeds v0 transaction limits");
      if (instructions.some((ix) => ix.accounts?.some((a) => "lookupTableAddress" in a || "addressIndex" in a)))
        throw new Error("Provide fresh route instructions");
      const keys = writableAccounts(payer, instructions);
      const key = keys.slice().sort().join(",");
      // sendBundle auctions use tips. Deliberately skip the public priority-fee market.
      if (!tip && !markets.has(key)) markets.set(key, readMarket(keys));
      const {
        market,
        windowSlots,
        microLamportsPerCU: bid,
        congestion,
      } = tip
        ? {
            market: { percentile: 0, sampleCount: 0, contextSlot: slot, newestSlot: slot, microLamportsPerCU: 0n },
            windowSlots: 0,
            microLamportsPerCU: 0n,
            congestion: undefined,
          }
        : await markets.get(key)!;
      if (bid > 0n && instructions.length + 2 > 64) throw new RangeError("Route exceeds instruction limit");
      let amountOut: bigint | undefined;
      const checkSwap: RouteContext["checkSwap"] = swap
        ? (tx, tables, value) => {
            amountOut = swap.check(tx, tables, value, intermediateAccounts);
            if (guard) {
              if (amountOut < guard.minimums.get(id)!) throw new Error("Simulated credit below protected route minimum");
              guard.verified.set(id, { transaction: tx, tables, lastValidBlockHeight: lifetimeValue.lastValidBlockHeight });
            }
            return amountOut;
          }
        : undefined;
      const plan = await planTransaction(
        rpc,
        payer,
        instructions,
        { commitment, abortSignal, marginBps, maxUnits, lookupTables, microLamportsPerCU: bid, maxPriorityFeeLamports, maxTransactionFeeLamports },
        undefined,
        checkSwap
          ? {
              ...context,
              checkSwap,
              jito: guard?.jito,
              staticTip: tip?.account,
              optimizeComputeMargin: !tip && fees?.optimizeComputeMargin,
              optimizeRoutingFees: fees?.optimizeRoutingFees,
            }
          : context,
      );
      const fee = plan.transactionFeeLamports;
      if (fee === null) throw new Error("RPC did not provide the transaction fee");
      const totalCostLamports = u64("total route cost", fee + additionalCostLamports);
      if (maxTotalCostLamports !== undefined && totalCostLamports > maxTotalCostLamports) throw new RangeError("Route exceeds maxTotalCostLamports");
      const quote: RouteQuote = {
        id,
        additionalCostLamports,
        transactionFeeLamports: fee,
        totalCostLamports,
        priorityFeeLamports: plan.priorityFeeLamports,
        microLamportsPerCU: bid,
        market,
        windowSlots,
        ...(congestion && { congestion }),
      };
      return { quote, plan, amountOut };
    }),
  );
  abortSignal?.throwIfAborted();
  // A slow or failed alternative may finish well after the winning simulation.
  if (rpc.getSlot && results.some((r) => r.status === "fulfilled")) {
    const current = await rpc.getSlot({ commitment, minContextSlot: newestSlot }).send({ abortSignal });
    abortSignal?.throwIfAborted();
    context.observe(current, newestSlot);
  }
  if (newestSlot - slot > BigInt(maxSlotDrift)) throw new Error("Route comparison exceeded maxSlotDrift. Refresh all quotes.");
  const rejected: TransactionRoutePlan["rejected"] = [];
  const valid: { quote: RouteQuote; plan: TransactionPlan; amountOut: bigint | undefined }[] = [];
  results.forEach((result, i) => {
    const { id, expiresAtSlot } = candidates[i]!;
    if (result.status === "rejected") rejected.push({ id, reason: result.reason instanceof Error ? result.reason.message : "Route planning failed" });
    else if (expiresAtSlot !== undefined && expiresAtSlot < newestSlot + (guard?.minSlots ?? 0n)) rejected.push({ id, reason: "Route expired" });
    else valid.push(result.value);
  });
  if (!valid.length)
    throw new AggregateError(
      rejected.map(({ id, reason }) => new Error(id + ": " + reason)),
      "No eligible transaction route",
    );
  valid.sort((a, b) => (a.quote.totalCostLamports < b.quote.totalCostLamports ? -1 : a.quote.totalCostLamports > b.quote.totalCostLamports ? 1 : 0));
  return { valid, rejected, contextSlot: slot, newestSlot };
}
