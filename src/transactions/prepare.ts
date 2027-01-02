import { lookupBinding, invalidLookup, verifyActiveLookups } from "../execution/lookup-binding.js";
import { resolveLookupEntries } from "../execution/lookup-recovery.js";
import type { LookupRouteReview } from "../execution/route-review.js";
import {
  bytesEqual,
  type Address,
  type BlockhashLifetimeConstraint,
  type Commitment,
  type GetBlockHeightApi,
  type GetLatestBlockhashApi,
  type ReadonlyUint8Array,
  type Rpc,
  type TransactionMessageBytes,
} from "@solana/kit";
import { copyInstructions } from "../batch-layout.js";
import { TransactionCompatibilityError } from "./errors.js";
import { instructionPolicy } from "./instruction-policy.js";
import { getTransactionLimits } from "./limits.js";
import { estimateWithTransaction, type ResourceEstimationOptions, type ResourceEstimationRequest, type ResourceEstimationRpc } from "./resources.js";
import type { PreparedTransactionPlan } from "./types.js";

export type TransactionPreparationRpc = ResourceEstimationRpc & Rpc<GetBlockHeightApi> & Partial<Rpc<GetLatestBlockhashApi>>;
export interface TransactionPreparationOptions extends ResourceEstimationOptions {
  /** Omit to fetch a fresh blockhash from the simulation endpoint. */
  readonly lifetime?: BlockhashLifetimeConstraint;
}
export type PreparedTransaction = PreparedTransactionPlan & {
  readonly verificationSlot: bigint;
  readonly commitment: Commitment;
};

// Keep the reviewed plan process-local. A typed array remains writable even on a frozen object.
// The private transaction never goes to a wallet and no signer is retained here.
type VerifiedTransaction = Awaited<ReturnType<typeof estimateWithTransaction>>["transaction"];
const prepared = new WeakMap<
  PreparedTransactionPlan,
  { rpc: TransactionPreparationRpc; transaction: VerifiedTransaction; protectedChannel?: string; delivery?: object; route?: LookupRouteReview }
>();

export function copyMessageBytes(bytes: TransactionMessageBytes): TransactionMessageBytes {
  const copy: ReadonlyUint8Array = Uint8Array.from(bytes);
  return copy as TransactionMessageBytes;
}

export function verifiedPlan(plan: PreparedTransactionPlan) {
  const saved = prepared.get(plan);
  if (!saved || !bytesEqual(plan.messageBytes, saved.transaction.messageBytes))
    throw new TransactionCompatibilityError("MESSAGE_CHANGED", "Expected the original, unchanged prepared transaction");
  return saved;
}

/** Simulate and price a message for review. Signing is a separate, explicit operation. */
export async function prepareTransaction(
  rpc: TransactionPreparationRpc,
  request: ResourceEstimationRequest,
  options: TransactionPreparationOptions,
): Promise<PreparedTransaction> {
  const { input, result } = await simulateRequest(rpc, request, options);
  const { estimate, transaction, genesisHash } = result;
  const { version = 0, commitment = "confirmed", feePayer } = input;
  const signerAddresses = Object.freeze(Object.keys(transaction.signatures) as Address[]);
  const { size, resources, verificationSlot } = estimate;
  if (signerAddresses[0] !== feePayer || signerAddresses.length !== size.signatureCount || size.version !== version || resources.version !== version)
    throw new TransactionCompatibilityError("MESSAGE_CHANGED", "Inconsistent final simulation layout", { version });
  const plan = Object.freeze({
    version,
    genesisHash,
    commitment,
    verificationSlot,
    feePayer,
    signerAddresses,
    ...transaction.lifetimeConstraint,
    messageBytes: copyMessageBytes(transaction.messageBytes),
    resources,
    size,
    transactionFeeLamports: estimate.fees.transactionFeeLamports,
  }) as PreparedTransaction;
  let route: LookupRouteReview | undefined;
  if (input.lookupSnapshot && size.lookupBytes) {
    const resolved = resolveLookupEntries(transaction.messageBytes, input.lookupSnapshot);
    if (resolved.lookupBytes !== size.lookupBytes) invalidLookup("Lookup size changed");
    route = Object.freeze({ ...resolved, verificationSlot, bound: lookupBinding(input) !== undefined });
    await verifyActiveLookups(rpc, route, commitment, options.abortSignal);
  }
  prepared.set(plan, { rpc, transaction, route, protectedChannel: instructionPolicy(input)?.protectedChannel });
  return plan;
}

/** Share blockhash selection and the two simulation passes with generated views. */
export async function simulateRequest(
  rpc: ResourceEstimationRpc & Partial<Rpc<GetLatestBlockhashApi>>,
  request: ResourceEstimationRequest,
  options: TransactionPreparationOptions,
  mode: "transaction" | "view" = "transaction",
) {
  const settings = { ...options };
  const { abortSignal } = settings;
  abortSignal?.throwIfAborted();
  const { version } = getTransactionLimits(request.version, request.maxWireBytes);
  const { commitment = "confirmed" } = request;
  const feePayer = typeof request.feePayer === "string" ? request.feePayer : request.feePayer.address;
  const instructions = copyInstructions(request.instructions);
  const snapshot = request.lookupSnapshot;
  const input: ResourceEstimationRequest =
    request.version === 1
      ? { ...request, instructions, feePayer }
      : {
          ...request,
          instructions,
          feePayer,
          lookupTables: request.lookupTables?.slice(),
          lookupSnapshot: snapshot && { slot: snapshot.slot, tables: snapshot.tables.map((t) => ({ address: t.address, keys: t.keys.slice() })) },
        };
  const policy = instructionPolicy(input);
  if (policy) Object.assign(input, { instructionPolicy: policy });
  let lifetime = settings.lifetime;
  if (lifetime === undefined) {
    if (!rpc.getLatestBlockhash)
      throw new TransactionCompatibilityError("INVALID_TRANSACTION_LIFETIME", "Supply a lifetime or an RPC with getLatestBlockhash", { version });
    const minimum = settings.minContextSlot ?? 0n;
    if (typeof minimum !== "bigint" || minimum < 0n) throw new TransactionCompatibilityError("INVALID_RESOURCE_CONFIG", "Invalid minContextSlot", { version });
    const minContextSlot = snapshot && snapshot.slot > minimum ? snapshot.slot : minimum;
    const { context, value } = await rpc.getLatestBlockhash({ commitment, minContextSlot }).send({ abortSignal });
    abortSignal?.throwIfAborted();
    if (typeof context?.slot !== "bigint" || context.slot < minContextSlot)
      throw new TransactionCompatibilityError("INVALID_TRANSACTION_LIFETIME", "Missing or stale blockhash context", { version });
    lifetime = value;
    settings.minContextSlot = context.slot;
  }
  const result = await estimateWithTransaction(rpc, input, lifetime, settings, mode);
  abortSignal?.throwIfAborted();
  return { input, result };
}
