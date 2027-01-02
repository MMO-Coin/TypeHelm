import type { Address } from "@solana/kit";
import { isU64 } from "../proofs/metadata.js";
import { bytes, key, le } from "./policy.js";
import { checkTarget, migrationDigest, type MigrationTarget } from "./migration.js";
import { OwnershipError, ownershipInstruction, scope, signer, writable, type OwnershipState } from "./ownership.js";

/** A guardian initiates protected recovery. An institutional owner requests a separate member review. */
export function requestMigration(state: OwnershipState, target: MigrationTarget) {
  checkTarget(state, target);
  const { policy, sequence } = state;
  if (policy.profile === "standard") throw new OwnershipError("UNAUTHORIZED_MIGRATION");
  if (!isU64(sequence + 1n) || state.slot + policy.delaySlots >= target.expiresAtSlot) throw new OwnershipError("INVALID_MIGRATION");
  const initiator = policy.profile === "protected" ? policy.guardian : state.authority;
  return ownershipInstruction(
    state.programAddress,
    "request_v1",
    [signer(initiator), writable(state.address)],
    bytes(scope(state), le(sequence + 1n), key(target.destination), le(target.expiresAtSlot)),
  );
}

export function reviewMigration(state: OwnershipState, reviewer: Address) {
  const { policy, pending } = state;
  if (policy.profile !== "institutional" || !policy.members.includes(reviewer)) throw new OwnershipError("UNAUTHORIZED_MIGRATION");
  if (!pending || pending.reviewers.includes(reviewer) || state.slot + policy.delaySlots >= pending.expiresAtSlot)
    throw new OwnershipError("INVALID_MIGRATION");
  return ownershipInstruction(state.programAddress, "review_v1", [signer(reviewer), writable(state.address)], migrationDigest(state));
}

export function cancelMigration(state: OwnershipState, caller: Address) {
  if (caller !== state.authority && (state.policy.profile !== "protected" || caller !== state.policy.guardian))
    throw new OwnershipError("UNAUTHORIZED_MIGRATION");
  return ownershipInstruction(state.programAddress, "cancel_v1", [signer(caller), writable(state.address)], migrationDigest(state));
}
