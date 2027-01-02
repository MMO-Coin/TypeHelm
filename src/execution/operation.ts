import { isAddress, isBlockhash, type Address } from "@solana/kit";
import { isU64 } from "../proofs/metadata.js";
import { executionMessageDigest } from "./identity.js";
import { OperationError } from "./operation-errors.js";
import type { ExecutionIntent } from "./types.js";

declare const businessOperationId: unique symbol;
export type BusinessOperationId = string & { readonly [businessOperationId]: true };

/** The host supplies a trusted scope (e.g. market), subject (e.g. order)
 * and economic nonce, independent of attempt, payer and proof transport.
 * The beneficiary is an invariant of the binding, never a new identity. */
export interface BusinessOperation {
  readonly genesisHash: string;
  readonly programAddress: Address;
  readonly scope: Address;
  readonly subject: Address;
  readonly action: string;
  readonly nonce: bigint;
  readonly beneficiary: Address;
}

export function snapshotOperation(input: BusinessOperation): BusinessOperation {
  if (!input) throw new OperationError("INVALID_OPERATION", "Missing operation");
  const { genesisHash, programAddress, scope, subject, action, nonce, beneficiary } = input;
  if (
    typeof genesisHash !== "string" ||
    !isBlockhash(genesisHash) ||
    ![programAddress, scope, subject, beneficiary].every((value) => typeof value === "string" && isAddress(value)) ||
    typeof action !== "string" ||
    action.length > 64 ||
    !/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(action) ||
    !isU64(nonce)
  )
    throw new OperationError("INVALID_OPERATION", "Expected a cluster, program, scope, subject, canonical action, u64 nonce and beneficiary");
  return Object.freeze({ genesisHash, programAddress, scope, subject, action, nonce, beneficiary });
}

export async function deriveBusinessOperationId(input: BusinessOperation): Promise<BusinessOperationId> {
  const { genesisHash, programAddress, scope, subject, action, nonce } = snapshotOperation(input);
  const tuple = ["typehelm:business-operation:v1", genesisHash, programAddress, scope, subject, action, nonce.toString()];
  const digest = await executionMessageDigest(new TextEncoder().encode(JSON.stringify(tuple)));
  return ("op:v1:" + digest) as BusinessOperationId;
}

// Scope checks and the journal must see the same data, including for objects
// with getters or mutable nested instructions.
export function operationIntent(operation: BusinessOperation, id: BusinessOperationId, input: ExecutionIntent): ExecutionIntent {
  let intent: ExecutionIntent;
  try {
    intent = structuredClone(input);
  } catch {
    throw new OperationError("INVALID_OPERATION", "Expected a data-only execution intent");
  }
  const program = intent?.kind === "transaction" ? intent.programAddress : intent?.kind === "claim" ? intent.claim?.programAddress : undefined;
  if (
    program !== operation.programAddress ||
    intent.genesisHash !== operation.genesisHash ||
    intent.operationId !== id ||
    intent.beneficiary !== operation.beneficiary
  )
    throw new OperationError("OPERATION_MISMATCH", "Execution differs from the original operation scope or beneficiary");
  return intent;
}
