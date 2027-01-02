import type { Address } from "@solana/kit";
import type { BusinessOperationBinding } from "./operation-binding.js";
import { OperationError } from "./operation-errors.js";

export function assertSameBeneficiary(current: Address, original: Address) {
  if (current !== original) throw new OperationError("OPERATION_MISMATCH", "Operation already has another beneficiary");
}

export function assertSameOperation(current: BusinessOperationBinding, original: BusinessOperationBinding) {
  // Check the stored fields too. A copied ID must not disguise a changed record.
  for (const key of ["operationId", "genesisHash", "programAddress", "scope", "subject", "action", "nonce"] as const)
    if (current[key] !== original[key]) throw new OperationError("OPERATION_MISMATCH", "Economic operation differs from its original binding");
  assertSameBeneficiary(current.beneficiary, original.beneficiary);
}
