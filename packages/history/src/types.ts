/** In-memory contracts. Wire versions and schema versions evolve separately. */
export type SchemaVersion = number;

export interface HistoricalTransactionId {
  readonly transactionVersion: "legacy" | number;
  readonly scheme: string;
  readonly bytes: Uint8Array;
}

export interface CanonicalRecordId {
  readonly identityVersion: SchemaVersion;
  readonly genesisHash: string;
  readonly programId: string;
  readonly slot: bigint;
  readonly blockHash: string;
  readonly transactionIndex: number;
  readonly transactionId: HistoricalTransactionId;
  /** An empty path identifies the whole transaction. */
  readonly instructionPath: readonly number[];
  readonly eventOrdinal?: number;
}

/** Finalized slots in [startSlot, endSlotExclusive). */
export interface HistoricalScope {
  readonly genesisHash: string;
  readonly programId: string;
  readonly commitment: "finalized";
  readonly startSlot: bigint;
  readonly endSlotExclusive: bigint;
  readonly filterVersion: SchemaVersion;
  readonly orderingVersion: SchemaVersion;
}

/** A missing count cannot be inferred from the number of records retrieved. */
export type CoverageExpectation =
  | { readonly status: "unknown"; readonly scope: HistoricalScope }
  | { readonly status: "known"; readonly scope: HistoricalScope; readonly expectedRecords: bigint; readonly manifestRef: string };

export type HistoricalAvailability = "unknown" | "skipped" | "unavailable" | "verified-empty" | "available";
export type RecordStatus = "missing" | "retrieved" | "verified" | "disputed";
export type DependencyStatus = "ready" | "blocked";

export interface HistoricalRecord {
  readonly schemaVersion: SchemaVersion;
  readonly identity: CanonicalRecordId;
  /** Original bytes. Callers retain ownership and must keep them stable. */
  readonly transactionBytes: Uint8Array;
  readonly executionMetadataBytes?: Uint8Array;
}

export interface VerificationEvidence {
  readonly schemaVersion: SchemaVersion;
  readonly sourceId: string;
  readonly kind: "rpc" | "archive" | "checkpoint" | "ledger";
  readonly reference: string;
}

export interface VerificationPolicy {
  readonly version: SchemaVersion;
  readonly scope: HistoricalScope;
  readonly requireSignature: boolean;
  readonly requireInclusion: boolean;
  readonly requireExecutionEvidence: boolean;
  readonly requireIndependentEvidence: boolean;
}

export type EvidenceConflict =
  | "skipped-slot"
  | "block-hash"
  | "parent-slot"
  | "previous-blockhash"
  | "transaction-list"
  | "missing-transaction"
  | "transaction-id"
  | "transaction-bytes"
  | "execution";

export type ProviderFinding = Readonly<
  { sourceId: string; group: string } & (
    | { status: "unreachable" }
    | { status: "unknown" | "unavailable"; reason: string }
    | { status: "skipped"; childSlot: bigint; childBlockHash: string; parentSlot: bigint; previousBlockhash: string }
    | {
        status: "available";
        blockHash: string;
        parentSlot: bigint | null;
        previousBlockhash: string | null;
        transactionsHash: string;
        matchesRecord: boolean;
        execution: VerificationResult["execution"];
        executionConflict: boolean;
      }
  )
>;

export interface SourceReport {
  readonly minIndependentSources: number;
  readonly matchingGroups: readonly string[];
  readonly conflicts: readonly EvidenceConflict[];
  readonly providers: readonly ProviderFinding[];
}

/** Each observation has its own evidence requirements. No payment authority is implied. */
export interface VerificationResult {
  readonly schemaVersion: SchemaVersion;
  readonly policy: VerificationPolicy;
  readonly evidence: readonly VerificationEvidence[];
  readonly structure: "valid" | "invalid" | "unsupported";
  readonly identity: "matched" | "mismatched" | "unknown";
  readonly signature: "valid" | "invalid" | "unavailable" | "unsupported";
  readonly inclusion: "verified" | "unverified" | "disputed";
  readonly execution: "successful" | "failed" | "unknown";
  readonly archiveIntegrity: "matched" | "mismatched" | "unknown";
  readonly coverage: "complete" | "incomplete" | "unknown";
  readonly sourceAgreement: "agreed" | "disputed" | "insufficient";
  readonly sourceReport?: SourceReport;
  readonly dependency: DependencyStatus;
}
