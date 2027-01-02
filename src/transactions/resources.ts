import { lookupBinding } from "../execution/lookup-binding.js";
import {
  compileTransaction,
  getBase64Decoder,
  getBase64EncodedWireTransaction,
  getTransactionMessageComputeUnitLimit,
  getTransactionMessageComputeUnitPrice,
  getTransactionMessageHeapSize,
  getTransactionMessageLoadedAccountsDataSizeLimit,
  setTransactionMessageComputeUnitLimit,
  setTransactionMessageComputeUnitPrice,
  setTransactionMessageConfig,
  type BlockhashLifetimeConstraint,
  type GetFeeForMessageApi,
  type Rpc,
  type SimulateTransactionApi,
  type TransactionMessageBytesBase64,
} from "@solana/kit";
import { BUDGET } from "../batch-layout.js";
import { planComputeBudget } from "../compute.js";
import type { LookupSnapshot } from "../lookup-tables.js";
import { inspectTransactionCapabilities, type CapabilityRpc, type RpcCapabilityEvidence } from "./capabilities.js";
import { TransactionCompatibilityError } from "./errors.js";
import { adaptiveTransactionBid, checkedLamports, marketPrice, planTransactionFees, type TransactionFeePlan } from "./fees.js";
import { exactLayout, instructionPolicy } from "./instruction-policy.js";
import { implicitUnits } from "./isolated.js";
import type { PolicyRequest } from "./resource-policy.js";
import { assertTransactionLimits, getTransactionLimits } from "./limits.js";
import { buildTransactionMessage, type BuiltTransactionMessage } from "./message.js";
import { estimateTransactionSize, type ExactTransactionSize } from "./size.js";
import type { TransactionRequest, TransactionResourcePlan } from "./types.js";

export type ResourceEstimationRpc = CapabilityRpc & Rpc<SimulateTransactionApi> & Partial<Rpc<GetFeeForMessageApi>>;
export type ResourceEstimationRequest = TransactionRequest & { readonly heapBytes?: number } & (
    { readonly version?: 0; readonly lookupSnapshot?: LookupSnapshot } | { readonly version: 1; readonly lookupSnapshot?: never }
  );
export interface ResourceEstimationOptions {
  readonly expectedGenesisHash: string;
  readonly rpcEvidence?: RpcCapabilityEvidence;
  /** Extra CU headroom in basis points. Default 1,000 (10%). */
  readonly marginBps?: number;
  readonly maxUnits?: number;
  readonly maxLoadedAccountsDataBytes?: number;
  readonly maxPriorityFeeLamports?: bigint;
  readonly minContextSlot?: bigint;
  readonly abortSignal?: AbortSignal;
}

export interface TransactionResourceEstimate {
  readonly resources: TransactionResourcePlan;
  readonly fees: TransactionFeePlan;
  readonly size: ExactTransactionSize;
  readonly unitsConsumed: number;
  readonly loadedAccountsDataSize: number | null;
  readonly marginClamped: boolean;
  readonly verificationSlot: bigint;
}

/** Probe with zero priority unless the budget is locked, then verify the exact priced message.
 * This operation discloses unsigned transactions to the supplied RPC. It never calls a signer. */
export async function estimateTransactionResources(
  rpc: ResourceEstimationRpc,
  request: ResourceEstimationRequest,
  lifetime: BlockhashLifetimeConstraint,
  options: ResourceEstimationOptions,
): Promise<TransactionResourceEstimate> {
  return (await estimateWithTransaction(rpc, request, lifetime, options)).estimate;
}

/** Preserve program failures for the generated simulate() result while preparation still rejects. */
export class SimulationFailure extends TransactionCompatibilityError {
  constructor(
    version: 0 | 1,
    phase: string,
    readonly value: { readonly err: unknown; readonly logs?: readonly string[] | null; readonly unitsConsumed?: bigint },
  ) {
    super("SIMULATION_FAILED", phase + " simulation failed", { version, field: phase }, { cause: value.err });
  }
}

/** Keep the exact final simulation bytes for preparation without rebuilding the message. */
export async function estimateWithTransaction(
  rpc: ResourceEstimationRpc,
  request: ResourceEstimationRequest,
  lifetime: BlockhashLifetimeConstraint,
  options: ResourceEstimationOptions & { readonly [marketPrice]?: bigint },
  mode: "transaction" | "view" = "transaction",
) {
  lookupBinding(request);
  const limits = getTransactionLimits(request.version, request.maxWireBytes);
  const { version } = limits;
  const { marginBps = 1000, maxPriorityFeeLamports, abortSignal, expectedGenesisHash, rpcEvidence } = options;
  const { commitment = "confirmed", maxTransactionFeeLamports } = request;
  abortSignal?.throwIfAborted();
  function invalid(field: string): never {
    throw new TransactionCompatibilityError("INVALID_RESOURCE_CONFIG", "Invalid " + field, { version, field });
  }
  function bound(field: string, value: number, max: number) {
    if (!Number.isSafeInteger(value) || value < 1 || value > max) invalid(field);
    return value;
  }
  if (!Number.isSafeInteger(marginBps) || marginBps < 0 || marginBps > 10_000) invalid("marginBps");
  const { maxUnits = limits.maxComputeUnits, maxLoadedAccountsDataBytes = limits.maxLoadedAccountsDataBytes } = options;
  bound("maxUnits", maxUnits, limits.maxComputeUnits);
  bound("maxLoadedAccountsDataBytes", maxLoadedAccountsDataBytes, limits.maxLoadedAccountsDataBytes);
  if (maxPriorityFeeLamports !== undefined) checkedLamports(maxPriorityFeeLamports, "maxPriorityFeeLamports", version);
  if (maxTransactionFeeLamports !== undefined) checkedLamports(maxTransactionFeeLamports, "maxTransactionFeeLamports", version);
  let minContextSlot = 0n;
  for (const slot of [options.minContextSlot, request.lookupSnapshot?.slot]) {
    if (slot === undefined) continue;
    if (typeof slot !== "bigint" || slot < 0n) invalid("minContextSlot");
    if (slot > minContextSlot) minContextSlot = slot;
  }

  // Build and copy all mutable inputs before the first await. Existing v0 budgets keep their indices.
  const feePayer = typeof request.feePayer === "string" ? request.feePayer : request.feePayer.address;
  const tags = new Set<number>();
  for (const ix of request.instructions) {
    if (ix.programAddress !== BUDGET) continue;
    const tag = ix.data?.[0];
    if (tag === undefined || ix.data?.length !== (tag === 3 ? 9 : 5) || ix.accounts?.length) invalid("computeBudget");
    tags.add(tag);
  }
  if (request.instructions.every((ix) => ix.programAddress === BUDGET)) invalid("instructions");
  const policy = instructionPolicy(request);
  const locked = policy?.kind === "external-budget" || (version === 0 && exactLayout(policy));
  const reviewed: PolicyRequest = request;
  if (locked && options[marketPrice] !== undefined) invalid("marketPrice");
  if (version === 1 && exactLayout(policy) && !locked && (reviewed.computeUnitLimit !== undefined || reviewed.loadedAccountsDataSizeLimit !== undefined))
    invalid("Use external-budget for explicit v1 limits");
  let draft =
    request.version === 1
      ? buildTransactionMessage(
          {
            ...request,
            feePayer,
            computeUnitLimit: locked ? reviewed.computeUnitLimit! : maxUnits,
            loadedAccountsDataSizeLimit: locked ? reviewed.loadedAccountsDataSizeLimit! : maxLoadedAccountsDataBytes,
          },
          lifetime,
        )
      : buildTransactionMessage(
          {
            ...request,
            feePayer,
            computeUnitLimit: locked || tags.has(2) ? undefined : maxUnits,
            loadedAccountsDataSizeLimit: locked || tags.has(4) ? undefined : options.maxLoadedAccountsDataBytes,
          },
          lifetime,
        );
  // A later budget instruction clears the program's return data. Only a generated
  // view has a single known call and no caller-supplied instruction indices to preserve.
  if (mode === "view" && draft.version === 0 && !locked) {
    if (request.instructions.length !== 1 || tags.size) invalid("view");
    const [view, ...budget] = draft.instructions;
    draft = { ...draft, instructions: [...budget, view!] };
  }
  const unitsOnWire = getTransactionMessageComputeUnitLimit(draft);
  const ceiling = unitsOnWire ?? implicitUnits(draft.instructions, limits.maxComputeUnits);
  if (locked && ceiling > maxUnits) invalid("maxUnits");
  const probeLimit = Math.min(maxUnits, bound("computeUnitLimit", ceiling, limits.maxComputeUnits));
  const dataLimit = getTransactionMessageLoadedAccountsDataSizeLimit(draft);
  if (locked && dataLimit === undefined && maxLoadedAccountsDataBytes < limits.maxLoadedAccountsDataBytes) invalid("maxLoadedAccountsDataBytes");
  if (dataLimit !== undefined) bound("loadedAccountsDataSizeLimit", dataLimit, maxLoadedAccountsDataBytes);
  const heapBytes = getTransactionMessageHeapSize(draft);
  if (heapBytes !== undefined && (heapBytes < limits.defaultHeapBytes || heapBytes > limits.maxHeapBytes || heapBytes % 1024)) invalid("heapBytes");
  const market = options[marketPrice];
  let price = draft.version === 0 ? getTransactionMessageComputeUnitPrice(draft) : undefined;
  let totalBid = draft.version === 1 ? draft.config?.priorityFeeLamports : undefined;
  function configure(units: number, loaded: number | undefined, probe: boolean): BuiltTransactionMessage {
    if (locked) return draft;
    if (draft.version === 1)
      return setTransactionMessageConfig(
        {
          computeUnitLimit: units,
          loadedAccountsDataSizeLimit: loaded,
          ...(totalBid !== undefined && { priorityFeeLamports: probe ? 0n : totalBid }),
        },
        draft,
      );
    const limited = setTransactionMessageComputeUnitLimit(units, draft);
    return price !== undefined && (probe || market !== undefined) ? setTransactionMessageComputeUnitPrice(probe ? 0n : price, limited) : limited;
  }

  const capabilities = await inspectTransactionCapabilities(rpc, { expectedGenesisHash, version, rpcEvidence, maxWireBytes: limits.maxWireBytes, abortSignal });
  if (capabilities.sdk !== "supported" || capabilities.cluster !== "supported")
    throw new TransactionCompatibilityError("CLUSTER_VERSION_UNSUPPORTED", "Transaction format is not active", { version });
  // An unknown endpoint can demonstrate support through the actual unsigned probe.
  if (capabilities.rpc.simulate === "unsupported") throw new TransactionCompatibilityError("RPC_VERSION_UNSUPPORTED", "Simulation is unavailable", { version });
  const maxWireBytes = capabilities.limits.maxWireBytes;
  function observe(slot: bigint) {
    if (typeof slot !== "bigint" || slot < minContextSlot)
      throw new TransactionCompatibilityError("INVALID_SIMULATION_RESULT", "Missing or stale RPC slot", { version, field: "slot" });
    minContextSlot = slot;
  }
  async function simulate(message: BuiltTransactionMessage, phase: "probe" | "final") {
    abortSignal?.throwIfAborted();
    const size = estimateTransactionSize(message, maxWireBytes);
    assertTransactionLimits(size, version, maxWireBytes);
    const transaction = compileTransaction(message);
    const wire = getBase64EncodedWireTransaction(transaction);
    const { context, value } = await rpc.simulateTransaction(wire, { encoding: "base64", commitment, minContextSlot, sigVerify: false }).send({ abortSignal });
    abortSignal?.throwIfAborted();
    observe(context?.slot);
    if (value?.err !== undefined && value.err !== null) throw new SimulationFailure(version, phase, value);
    if (value?.err === undefined)
      throw new TransactionCompatibilityError("SIMULATION_FAILED", phase + " simulation failed", { version, field: phase }, { cause: value?.err });
    const units = value.unitsConsumed;
    const loaded = value.loadedAccountsDataSize;
    if (typeof units !== "bigint" || units <= 0n || units > BigInt(getTransactionMessageComputeUnitLimit(message) ?? ceiling))
      throw new TransactionCompatibilityError("INVALID_SIMULATION_RESULT", "Invalid unitsConsumed", { version, field: "unitsConsumed" });
    if (
      (version === 1 || loaded !== undefined) &&
      (typeof loaded !== "number" ||
        !Number.isSafeInteger(loaded) ||
        loaded < (version === 1 ? 1 : 0) ||
        loaded > (getTransactionMessageLoadedAccountsDataSizeLimit(message) ?? limits.maxLoadedAccountsDataBytes))
    )
      throw new TransactionCompatibilityError("INVALID_SIMULATION_RESULT", "Invalid loadedAccountsDataSize", { version, field: "loadedAccountsDataSize" });
    const fee = value.fee == null ? null : checkedLamports(value.fee, "transactionFeeLamports", version);
    return { units: Number(units), loaded, fee, size, transaction, slot: context.slot, value };
  }

  const probe = await simulate(configure(probeLimit, dataLimit, true), "probe");
  const { unitLimit: automatic, marginClamped } = planComputeBudget(probe.units, { marginBps, maxUnits: probeLimit });
  if (locked && marginClamped) invalid("marginBps");
  const unitLimit = locked ? probeLimit : automatic;
  if (market !== undefined) {
    if ((price ?? totalBid) !== 0n || maxPriorityFeeLamports === undefined || maxTransactionFeeLamports === undefined) return invalid("marketPrice");
    const dynamic = adaptiveTransactionBid(version, unitLimit, market, maxPriorityFeeLamports);
    if (dynamic.version === 1) totalBid = dynamic.priorityFeeLamports;
    else price = dynamic.microLamportsPerCU;
  }
  const bid = draft.version === 1 ? ({ version: 1, priorityFeeLamports: totalBid } as const) : ({ version: 0, microLamportsPerCU: price } as const);
  // A locked probe already includes its bid. Subtract it once before comparing quotes.
  const included = locked ? planTransactionFees({ ...bid, computeUnitLimit: unitLimit, maxPriorityFeeLamports }).priorityFeeLamports : 0n;
  if (probe.fee !== null && probe.fee < included) throw new TransactionCompatibilityError("INVALID_FEE_QUOTE", "Probe fee below reviewed bid", { version });
  const planned = planTransactionFees({
    ...bid,
    computeUnitLimit: unitLimit,
    maxPriorityFeeLamports,
    ...(probe.fee !== null && { baseFeeLamports: probe.fee - included, maxTransactionFeeLamports }),
  });
  // Even without the base quote, the bid alone can already exceed the total cap.
  if (probe.fee === null && maxTransactionFeeLamports !== undefined && planned.priorityFeeLamports > maxTransactionFeeLamports)
    throw new TransactionCompatibilityError("FEE_CAP_EXCEEDED", "Priority fee exceeds the total fee cap", {
      version,
      field: "maxTransactionFeeLamports",
      actual: planned.priorityFeeLamports,
      allowed: maxTransactionFeeLamports,
    });
  const loadedLimit = version === 1 && !locked ? probe.loaded : dataLimit;
  const final = await simulate(configure(unitLimit, loadedLimit, false), "final");
  if (final.units > probe.units)
    throw new TransactionCompatibilityError("INVALID_SIMULATION_RESULT", "Compute usage increased during verification", { version, field: "unitsConsumed" });
  let quote = final.fee;
  if (quote === null && rpc.getFeeForMessage) {
    const bytes = getBase64Decoder().decode(final.transaction.messageBytes) as TransactionMessageBytesBase64;
    const response = await rpc.getFeeForMessage(bytes, { commitment, minContextSlot }).send({ abortSignal });
    abortSignal?.throwIfAborted();
    observe(response.context?.slot);
    if (response.value !== null) quote = checkedLamports(response.value, "transactionFeeLamports", version);
  }
  if (quote !== null && quote < planned.priorityFeeLamports)
    throw new TransactionCompatibilityError("INVALID_FEE_QUOTE", "Final fee disagrees with the planned bid", { version, actual: quote });
  const fees = planTransactionFees({
    ...bid,
    computeUnitLimit: unitLimit,
    maxPriorityFeeLamports,
    maxTransactionFeeLamports,
    ...(quote !== null && { baseFeeLamports: quote - planned.priorityFeeLamports }),
  });
  if (quote !== null && planned.transactionFeeLamports !== null && quote !== planned.transactionFeeLamports)
    throw new TransactionCompatibilityError("INVALID_FEE_QUOTE", "Base fee changed during verification", {
      version,
      actual: quote,
      allowed: planned.transactionFeeLamports,
    });
  const common = { computeUnitLimit: unitLimit, priorityFeeLamports: fees.priorityFeeLamports, ...(heapBytes !== undefined && { heapBytes }) };
  const resources: TransactionResourcePlan =
    version === 1
      ? { ...common, version, loadedAccountsDataSizeLimit: loadedLimit! }
      : { ...common, version, microLamportsPerCU: price ?? 0n, ...(dataLimit !== undefined && { loadedAccountsDataSizeLimit: dataLimit }) };
  const estimate: TransactionResourceEstimate = Object.freeze({
    resources: Object.freeze(resources),
    fees,
    size: final.size,
    unitsConsumed: probe.units,
    loadedAccountsDataSize: probe.loaded ?? null,
    marginClamped,
    verificationSlot: final.slot,
  });
  return { estimate, transaction: final.transaction, genesisHash: capabilities.genesisHash, simulation: final.value };
}
