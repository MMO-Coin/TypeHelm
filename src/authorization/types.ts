import type { Address, ReadonlyUint8Array } from "@solana/kit";

export type ApprovalProfile = "development" | "governance" | "council";

export interface ApprovalPolicy {
  readonly programAddress: Address;
  readonly genesisHash: string;
  readonly admin: Address;
  readonly profile: ApprovalProfile;
  readonly members: readonly Address[];
  readonly version: bigint;
  readonly authorityGeneration: bigint;
  readonly delaySlots: bigint;
}

export type ApprovalOperation = {
  readonly nonce: bigint;
  readonly expiresAtSlot: bigint;
  readonly beneficiary: Address;
} & ({ readonly action: "credit"; readonly amount: bigint } | { readonly action: "pause"; readonly amount: 0n });

export interface ApprovalAccount {
  readonly address: Address;
  readonly programAddress: Address;
  readonly data: ReadonlyUint8Array;
}

/** Supply a consistent, authenticated read from the pinned cluster. */
export interface ApprovalSnapshot {
  readonly genesisHash: string;
  readonly slot: bigint;
  readonly policy: ApprovalAccount;
  readonly proposal: ApprovalAccount;
  readonly approvals: readonly ApprovalAccount[];
}

export type ApprovalStatus = "pending" | "timelocked" | "ready" | "consumed" | "expired" | "revoked";

export class ApprovalError extends Error {
  readonly name = "ApprovalError";
  constructor(
    readonly code: "INVALID_POLICY" | "INVALID_OPERATION" | "NOT_A_MEMBER" | "INVALID_APPROVAL_EVIDENCE",
    message: string,
  ) {
    super(message);
  }
}
