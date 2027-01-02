import { BUDGET } from "../batch-layout.js";
import { TransactionCompatibilityError } from "./errors.js";
import { assertIsolated } from "./isolated.js";
import { validatePolicyResources, type PolicyRequest } from "./resource-policy.js";
import type { TransactionInstructionPolicy, TransactionRequest } from "./types.js";

type Review = TransactionInstructionPolicy & { readonly layout: string };

function invalid(): never {
  throw new TransactionCompatibilityError("INVALID_RESOURCE_CONFIG", "Invalid instruction policy", { field: "instructionPolicy" });
}

export function exactLayout(policy?: TransactionInstructionPolicy) {
  return policy?.kind === "isolated" || policy?.kind === "fixed-layout" || policy?.kind === "external-budget";
}

// Plain data survives coordinator snapshots. Never include signer callbacks
// or blockhashes. A new lifetime can still be reviewed after an unsent attempt.
function review(request: PolicyRequest, policy: TransactionInstructionPolicy): Review {
  if (!policy || Object.keys(policy).some((key) => !["kind", "protectedChannel", "requirePriorityFee", "layout"].includes(key))) invalid();
  const { kind, protectedChannel, requirePriorityFee = false } = policy;
  if (
    !["standard", "isolated", "fixed-layout", "external-budget", "protected"].includes(kind) ||
    typeof requirePriorityFee !== "boolean" ||
    ((kind === "protected" || protectedChannel !== undefined) && (typeof protectedChannel !== "string" || !protectedChannel.trim()))
  )
    invalid();
  const { instructions, feePayer, version = 0 } = request;
  if (kind === "isolated") assertIsolated(instructions);
  if (exactLayout(policy) && instructions.every((ix) => ix.programAddress === BUDGET)) invalid();
  validatePolicyResources(request, policy);
  const layout = JSON.stringify([
    kind,
    protectedChannel,
    requirePriorityFee,
    version,
    typeof feePayer === "string" ? feePayer : feePayer.address,
    instructions.map((ix) => [ix.programAddress, ix.accounts?.map((a) => [a.address, a.role]) ?? [], Array.from(ix.data ?? [])]),
    request.microLamportsPerCU?.toString(),
    request.priorityFeeLamports?.toString(),
    request.heapBytes,
    ...(kind === "external-budget" ? [request.computeUnitLimit, request.loadedAccountsDataSizeLimit] : []),
  ]);
  return Object.freeze({ ...policy, requirePriorityFee, layout });
}

/** Bind an ordered instruction list and delivery requirements before planning. */
export function withInstructionPolicy<T extends TransactionRequest>(
  request: T,
  policy: TransactionInstructionPolicy,
): T & { readonly instructionPolicy: Review } {
  if ("instructionPolicy" in request) invalid();
  const bound = { ...request, instructionPolicy: review(request, policy) };
  Object.freeze(bound);
  return bound;
}

export function instructionPolicy(request: TransactionRequest) {
  if (!("instructionPolicy" in request)) return;
  const policy = request.instructionPolicy as Review;
  const checked = review(request, policy);
  if (policy.layout !== checked.layout) throw new TransactionCompatibilityError("MESSAGE_CHANGED", "Instruction policy or reviewed layout changed");
  return checked;
}
