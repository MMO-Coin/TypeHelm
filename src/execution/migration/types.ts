import type { Address, Signature } from "@solana/kit";
import type { BusinessOperation, BusinessOperationId } from "../operation.js";
import type { EvidenceReport } from "../evidence/types.js";

export type LegacyStatus = "created" | "prepared" | "signed" | "uncertain" | "confirmed" | "finalized" | "failed" | "expired" | "disputed" | "corrupt";
export type MigrationDecision =
  "approve-again" | "rebuild" | "reconcile" | "verify-effects" | "verify-failure" | "verified" | "failed" | "disputed" | "quarantined";
export interface LegacyExecution {
  /** Stable key in the source snapshot. Only the digest is retained. */
  readonly key: string;
  readonly status: LegacyStatus;
  readonly operation?: BusinessOperation;
  readonly signature?: string;
  readonly receiptDigest?: string;
  readonly feeLamports?: bigint;
}

export interface MigrationQuery {
  readonly signature: Signature;
  readonly operationId: BusinessOperationId;
  readonly beneficiary: Address;
}

export interface MigrationEvidence extends EvidenceReport, MigrationQuery {
  readonly commitment: "confirmed" | "finalized";
  readonly receiptDigest: string;
  readonly feeLamports: bigint;
}
export type MigrationReader = (query: MigrationQuery) => Promise<MigrationEvidence | null>;

export interface MigrationEntry {
  readonly ref: string;
  readonly status: LegacyStatus;
  readonly decision: MigrationDecision;
  readonly signature?: Signature;
  readonly operationId?: BusinessOperationId;
  readonly beneficiary?: Address;
  readonly receiptDigest?: string;
  readonly feeLamports?: string;
  readonly verifiedReceiptDigest?: string;
}

export interface ExecutionMigration {
  readonly schema: 1;
  readonly sourceDigest: string;
  readonly entries: readonly MigrationEntry[];
}
