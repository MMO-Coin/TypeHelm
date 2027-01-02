import {
  appendTransactionMessageInstructions,
  createTransactionMessage,
  getTransactionMessageSize,
  isAdvanceNonceAccountInstruction,
  isBlockhash,
  isSignerRole,
  setTransactionMessageComputeUnitLimit,
  setTransactionMessageComputeUnitPrice,
  setTransactionMessageConfig,
  setTransactionMessageFeePayer,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageHeapSize,
  setTransactionMessageLifetimeUsingBlockhash,
  setTransactionMessageLoadedAccountsDataSizeLimit,
  type Address,
  type BlockhashLifetimeConstraint,
  type TransactionMessage,
  type TransactionMessageWithBlockhashLifetime,
  type TransactionMessageWithFeePayer,
} from "@solana/kit";
import { BUDGET, copyInstructions } from "../batch-layout.js";
import { compressAccounts, type LookupSnapshot } from "../lookup-tables.js";
import { TransactionCompatibilityError } from "./errors.js";
import { instructionPolicy } from "./instruction-policy.js";
import { checkLimit, getTransactionLimits } from "./limits.js";
import type { TransactionLimits, TransactionRequest, TransactionResourcePlan, TransactionVersion } from "./types.js";

type ResourceFields<V extends TransactionVersion> = Pick<
  Extract<TransactionResourcePlan, { version: V }>,
  "computeUnitLimit" | "heapBytes" | "loadedAccountsDataSizeLimit"
>;
type V0Request = Extract<TransactionRequest, { version?: 0 }> &
  Partial<ResourceFields<0>> & {
    /** Active keys for the requested tables, in the same order as lookupTables. */
    readonly lookupSnapshot?: LookupSnapshot;
  };
type V1Request = Extract<TransactionRequest, { version: 1 }> & ResourceFields<1> & { readonly lookupSnapshot?: never };
export type TransactionMessageRequest = V0Request | V1Request;
export type BuiltTransactionMessage<V extends TransactionVersion = TransactionVersion> = Extract<TransactionMessage, { version: V }> &
  TransactionMessageWithFeePayer &
  TransactionMessageWithBlockhashLifetime;

const U64_MAX = (1n << 64n) - 1n;

function validateResources(request: TransactionMessageRequest, limits: TransactionLimits) {
  const { version } = limits;
  const { computeUnitLimit, loadedAccountsDataSizeLimit, heapBytes, priorityFeeLamports, microLamportsPerCU } = request;
  function invalid(field: string): never {
    throw new TransactionCompatibilityError("INVALID_RESOURCE_CONFIG", "Invalid " + field + " for v" + version, { version, field });
  }
  if (version === 1 && microLamportsPerCU !== undefined) invalid("microLamportsPerCU");
  if (version === 0 && priorityFeeLamports !== undefined) invalid("priorityFeeLamports");
  const fee = version === 1 ? priorityFeeLamports : microLamportsPerCU;
  if (fee !== undefined && (typeof fee !== "bigint" || fee < 0n || fee > U64_MAX)) invalid(version === 1 ? "priorityFeeLamports" : "microLamportsPerCU");
  function bound(field: string, value: number | undefined, max: number) {
    if (value === undefined && version === 0) return;
    if (value === undefined || !Number.isSafeInteger(value) || value < 1 || value > max) invalid(field);
  }
  bound("computeUnitLimit", computeUnitLimit, limits.maxComputeUnits);
  bound("loadedAccountsDataSizeLimit", loadedAccountsDataSizeLimit, limits.maxLoadedAccountsDataBytes);
  if (
    heapBytes !== undefined &&
    (!Number.isSafeInteger(heapBytes) || heapBytes < limits.defaultHeapBytes || heapBytes > limits.maxHeapBytes || heapBytes % 1024 !== 0)
  )
    invalid("heapBytes");

  // A Kit setter can replace an existing instruction. Never overwrite a caller's budget.
  const budgetFields = [undefined, heapBytes, computeUnitLimit, microLamportsPerCU, loadedAccountsDataSizeLimit];
  const seen = new Set<number>();
  for (const ix of request.instructions) {
    if (ix.programAddress !== BUDGET) continue;
    const tag = ix.data?.[0];
    if (version === 1 || tag === undefined || tag < 1 || tag > 4 || seen.has(tag) || budgetFields[tag] !== undefined) invalid("computeBudget");
    seen.add(tag);
  }
}

function validateInputs(request: TransactionMessageRequest, lifetime: BlockhashLifetimeConstraint, limits: TransactionLimits, maxDataBytes: number) {
  const { version } = limits;
  if (
    typeof lifetime?.blockhash !== "string" ||
    !isBlockhash(lifetime.blockhash) ||
    typeof lifetime.lastValidBlockHeight !== "bigint" ||
    lifetime.lastValidBlockHeight < 0n ||
    lifetime.lastValidBlockHeight > U64_MAX ||
    request.instructions.some(isAdvanceNonceAccountInstruction)
  )
    throw new TransactionCompatibilityError("INVALID_TRANSACTION_LIFETIME", "Expected a recent blockhash lifetime", { version });
  const tables = request.lookupTables;
  const snapshot = request.lookupSnapshot;
  const hasRefs = request.instructions.some((ix) => ix.accounts?.some((meta) => "lookupTableAddress" in meta || "addressIndex" in meta));
  if (version === 1 && (tables !== undefined || snapshot !== undefined || hasRefs))
    throw new TransactionCompatibilityError("INVALID_LOOKUP_TABLE", "v1 requires static account addresses", { version });
  if (snapshot || tables?.length) {
    if (
      hasRefs ||
      !snapshot ||
      !tables ||
      snapshot.tables.length !== tables.length ||
      new Set(tables).size !== tables.length ||
      snapshot.tables.some((table, i) => table.address !== tables[i] || table.keys.length > 256)
    )
      throw new TransactionCompatibilityError("INVALID_LOOKUP_TABLE", "Expected fresh instructions and matching active lookup tables", { version });
  }
  checkLimit(version, "instructionCount", request.instructions.length, limits.maxInstructions, "INSTRUCTION_LIMIT_EXCEEDED");
  for (const ix of request.instructions) {
    checkLimit(version, "instructionAccounts", ix.accounts?.length ?? 0, limits.maxAccountsPerInstruction, "ACCOUNT_LIMIT_EXCEEDED");
    checkLimit(version, "instructionDataBytes", ix.data?.byteLength ?? 0, maxDataBytes, "TRANSACTION_TOO_LARGE");
  }
  instructionPolicy(request);
  validateResources(request, limits);
}

function checkMessage(message: BuiltTransactionMessage, limits: TransactionLimits) {
  const { version, instructions } = message;
  // Count distinct addresses including programs and loaded keys, after adding budget instructions.
  const accounts = new Set<Address>([message.feePayer.address]);
  const signers = new Set(accounts);
  for (const ix of instructions) {
    accounts.add(ix.programAddress);
    for (const meta of ix.accounts ?? []) {
      accounts.add(meta.address);
      if (isSignerRole(meta.role)) signers.add(meta.address);
    }
  }
  checkLimit(version, "instructionCount", instructions.length, limits.maxInstructions, "INSTRUCTION_LIMIT_EXCEEDED");
  checkLimit(version, "accountCount", accounts.size, limits.maxAccounts, "ACCOUNT_LIMIT_EXCEEDED");
  checkLimit(version, "signatureCount", signers.size, limits.maxSignatures, "SIGNATURE_LIMIT_EXCEEDED");
  return message;
}

/** Build an unsigned Kit message offline. Resource limits are caller supplied.
 * Cluster qualification, fee quotes and total fee caps belong to execution. */
export function buildTransactionMessage(request: V0Request, lifetime: BlockhashLifetimeConstraint): BuiltTransactionMessage<0>;
export function buildTransactionMessage(request: V1Request, lifetime: BlockhashLifetimeConstraint): BuiltTransactionMessage<1>;
export function buildTransactionMessage(request: TransactionMessageRequest, lifetime: BlockhashLifetimeConstraint): BuiltTransactionMessage;
export function buildTransactionMessage(request: TransactionMessageRequest, lifetime: BlockhashLifetimeConstraint): BuiltTransactionMessage {
  const limits = getTransactionLimits(request.version, request.maxWireBytes);
  const message = assembleTransactionMessage(request, lifetime, limits, limits.maxWireBytes);
  checkLimit(limits.version, "wireBytes", getTransactionMessageSize(message), limits.maxWireBytes, "TRANSACTION_TOO_LARGE");
  return message;
}

/** Internal assembly shared with sizing. Only the public builder returns a message for use. */
export function assembleTransactionMessage(
  request: TransactionMessageRequest,
  lifetime: BlockhashLifetimeConstraint,
  limits: TransactionLimits,
  maxDataBytes: number,
): BuiltTransactionMessage {
  validateInputs(request, lifetime, limits, maxDataBytes);
  const { feePayer, computeUnitLimit, loadedAccountsDataSizeLimit, heapBytes } = request;
  const empty = request.version === 1 ? createTransactionMessage({ version: 1 }) : createTransactionMessage({ version: 0 });
  const paid = typeof feePayer === "string" ? setTransactionMessageFeePayer(feePayer, empty) : setTransactionMessageFeePayerSigner(feePayer, empty);
  const base = setTransactionMessageLifetimeUsingBlockhash({ ...lifetime }, paid);
  const instructions = copyInstructions(request.instructions);
  if (base.version === 1) {
    const config = {
      computeUnitLimit,
      loadedAccountsDataSizeLimit,
      ...(heapBytes !== undefined && { heapSize: heapBytes }),
      ...(request.priorityFeeLamports !== undefined && { priorityFeeLamports: request.priorityFeeLamports }),
    };
    return checkMessage(setTransactionMessageConfig(config, appendTransactionMessageInstructions(instructions, base)), limits);
  }
  const resolved = request.lookupSnapshot ? compressAccounts(base.feePayer.address, instructions, request.lookupSnapshot).instructions : instructions;
  let message = appendTransactionMessageInstructions(resolved, base);
  if (computeUnitLimit !== undefined) message = setTransactionMessageComputeUnitLimit(computeUnitLimit, message);
  if (request.microLamportsPerCU !== undefined) message = setTransactionMessageComputeUnitPrice(request.microLamportsPerCU, message);
  if (loadedAccountsDataSizeLimit !== undefined) message = setTransactionMessageLoadedAccountsDataSizeLimit(loadedAccountsDataSizeLimit, message);
  if (heapBytes !== undefined) message = setTransactionMessageHeapSize(heapBytes, message);
  return checkMessage(message, limits);
}
