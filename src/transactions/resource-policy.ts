import { BUDGET } from "../batch-layout.js";
import { TransactionCompatibilityError } from "./errors.js";
import { getTransactionLimits } from "./limits.js";
import type { TransactionInstructionPolicy, TransactionRequest } from "./types.js";

export type PolicyRequest = TransactionRequest & {
  readonly computeUnitLimit?: number;
  readonly loadedAccountsDataSizeLimit?: number;
  readonly heapBytes?: number;
};

export function validatePolicyResources(request: PolicyRequest, policy: TransactionInstructionPolicy) {
  const limits = getTransactionLimits(request.version, request.maxWireBytes);
  const { version } = limits;
  function invalid(field: string): never {
    throw new TransactionCompatibilityError("INVALID_RESOURCE_CONFIG", "Instruction policy conflicts with " + field, { version, field });
  }
  const { kind } = policy;
  const external = kind === "external-budget";
  const fixed = kind === "fixed-layout" || external || kind === "isolated";
  let price = request.microLamportsPerCU ?? request.priorityFeeLamports;
  if (fixed && version === 0) {
    for (const field of ["computeUnitLimit", "loadedAccountsDataSizeLimit", "heapBytes", "microLamportsPerCU", "priorityFeeLamports"] as const)
      if (request[field] !== undefined) invalid(field);
    const seen = new Set<number>();
    for (const ix of request.instructions) {
      if (ix.programAddress !== BUDGET) continue;
      const data = ix.data;
      if (!data || ix.accounts?.length || data.length !== (data[0] === 3 ? 9 : 5) || seen.has(data[0])) return invalid("computeBudget");
      const tag = data[0];
      const view = new DataView(data.buffer, data.byteOffset, data.length);
      const n = view.getUint32(1, true);
      if (tag === 3) price = view.getBigUint64(1, true);
      else if (tag === 1) {
        if (n < limits.defaultHeapBytes || n > limits.maxHeapBytes || n % 1024) invalid("heapBytes");
      } else if (tag === 2 || tag === 4) {
        if (!n || n > (tag === 2 ? limits.maxComputeUnits : limits.maxLoadedAccountsDataBytes)) invalid("computeBudget");
      } else invalid("computeBudget");
      seen.add(tag);
    }
    if ((external || seen.size) && !seen.has(2)) invalid("computeUnitLimit");
  }
  if (version === 1 && external && (request.computeUnitLimit === undefined || request.loadedAccountsDataSizeLimit === undefined)) invalid("external-budget");
  if (policy.requirePriorityFee && (typeof price !== "bigint" || price <= 0n)) invalid("requirePriorityFee");
}
