import type { EconomicPlan, EconomicObservation } from "../effects/types.js";
import type { Address, Signature } from "@solana/kit";
import type { ProofArchive } from "../../proofs/history.js";
import type { SessionAnchor, SessionHistoryOptions, SessionHistoryRecord, SessionHistoryRpc, SessionPosition } from "../../proofs/session-history.js";
import type { BusinessOperationId } from "../operation.js";
import type { TransactionCoordinatorOptions } from "../transaction-coordinator.js";

export type EvidenceLevel = "E0" | "E1" | "E2" | "E3" | "E4" | "E5";
export type CoverageState = "unknown" | "incomplete" | "complete" | "disputed";
export interface EvidenceReport {
  readonly operationId: BusinessOperationId;
  readonly level: EvidenceLevel;
  readonly status: "unresolved" | "disputed" | "failed" | "verified";
  readonly coverage: CoverageState;
}

// Structural contracts allow hosts to use their own @typehelm/history installation.
type SessionVerification = Awaited<ReturnType<NonNullable<SessionHistoryOptions["verifyRecord"]>>>;
export interface RecordEvidence {
  readonly verification: SessionVerification & {
    readonly schemaVersion: number;
    readonly archiveIntegrity: string;
    readonly coverage: string;
    readonly policy: {
      readonly requireSignature: boolean;
      readonly requireInclusion: boolean;
      readonly requireExecutionEvidence: boolean;
      readonly requireIndependentEvidence: boolean;
    };
  };
  readonly summary?: {
    readonly manifestRef: string;
    readonly complete: boolean;
    readonly expectedRecords: bigint | null;
    readonly readyRecords: bigint;
    readonly missingRecords: bigint;
    readonly disputedRecords: bigint;
  };
  readonly position?: {
    readonly manifestRef: string;
    readonly position: bigint;
    readonly slot: bigint;
    readonly record: string;
    readonly dependency: string;
    readonly availability: string;
  };
}

export interface AccountChange {
  readonly address: Address;
  /** Native units or a canonical account state digest. */
  readonly before: bigint | string;
  readonly after: bigint | string;
}
export interface EffectQuery {
  readonly operationId: BusinessOperationId;
  readonly signature: Signature;
  readonly slot: bigint;
  readonly blockHash: string;
  readonly transactionIndex: number;
}
export interface ObservedEffects extends EffectQuery {
  readonly authority: Address;
  readonly authorityGeneration?: bigint;
  readonly beneficiary: Address;
  readonly changes: readonly AccountChange[];
}
export type ProofEvidence =
  | { readonly route: "direct" | "checkpoint"; readonly instructionIndex: number; readonly archive?: ProofArchive }
  | {
      readonly route: "temporary" | "incremental";
      readonly instructionIndex: number;
      readonly anchor: SessionAnchor;
      readonly positions: readonly SessionPosition[];
      readonly archives: readonly ProofArchive[];
    };

export interface EvidencePolicy {
  readonly manifestRef: string;
  readonly minimum?: "E4" | "E5";
  readonly changes: readonly AccountChange[];
  readonly proof?: ProofEvidence;
  readonly timeoutMs?: number;
}
export type EvidenceBinding = Pick<TransactionCoordinatorOptions, "operation" | "authority" | "authorityGeneration" | "store" | "request" | "policy">;
export interface EvidenceReaders {
  readonly rpc: SessionHistoryRpc;
  /** Verify these exact bytes with host-selected readers and an authenticated manifest. */
  verifyRecord(record: SessionHistoryRecord, signal: AbortSignal): Promise<RecordEvidence | null>;
  readEffects(query: EffectQuery, signal: AbortSignal): Promise<readonly ObservedEffects[]>;
}

export interface EconomicEvidencePolicy extends EvidencePolicy {
  readonly economic: EconomicPlan;
}
export interface ObservedEconomicEffects extends ObservedEffects {
  readonly economic?: EconomicObservation;
}
export interface EconomicEvidenceReaders extends EvidenceReaders {
  readEffects(query: EffectQuery, signal: AbortSignal): Promise<readonly ObservedEconomicEffects[]>;
}
