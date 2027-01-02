import { sha256 } from "@noble/hashes/sha2.js";
import type { Address } from "@solana/kit";
import { isU64 } from "../proofs/metadata.js";
import { bytes, key, le, text } from "./policy.js";
import { OwnershipError, ownershipInstruction, permittedDestination, scope, signer, writable, type OwnershipState } from "./ownership.js";

export interface MigrationTarget {
  readonly destination: Address;
  readonly expiresAtSlot: bigint;
}

export function checkTarget(state: OwnershipState, target: MigrationTarget) {
  if (state.pending && state.pending.status !== "expired") throw new OwnershipError("MIGRATION_PENDING");
  if (
    !target ||
    !permittedDestination(state.policy, state.authority, target.destination) ||
    !isU64(target.expiresAtSlot) ||
    target.expiresAtSlot <= state.slot ||
    !isU64(state.generation + 1n)
  )
    throw new OwnershipError("INVALID_MIGRATION");
}

/** Immediate rotation. Protected accounts require the enrolled guardian as well. */
export function migrateAuthority(state: OwnershipState, target: MigrationTarget) {
  checkTarget(state, target);
  const { policy, programAddress, authority, address } = state;
  if (policy.profile === "institutional") throw new OwnershipError("UNAUTHORIZED_MIGRATION");
  const guardian = policy.profile === "protected" ? [signer(policy.guardian)] : [];
  return ownershipInstruction(
    programAddress,
    guardian.length ? "rotate_protected_v1" : "rotate_v1",
    [signer(authority), ...guardian, signer(target.destination), writable(address)],
    bytes(scope(state), le(target.expiresAtSlot)),
  );
}

/** Every review, cancellation and acceptance commits to the exact request, even after a restart. */
export function migrationDigest(state: OwnershipState) {
  if (!state.pending) throw new OwnershipError("INVALID_MIGRATION");
  return sha256(
    bytes(
      text.encode("typehelm:migration:v1"),
      key(state.address),
      scope(state),
      le(state.sequence),
      key(state.pending.destination),
      le(state.pending.expiresAtSlot),
    ),
  );
}

export function activateMigration(state: OwnershipState) {
  if (state.pending?.status !== "ready") throw new OwnershipError("INVALID_MIGRATION");
  return ownershipInstruction(state.programAddress, "activate_v1", [signer(state.pending.destination), writable(state.address)], migrationDigest(state));
}
