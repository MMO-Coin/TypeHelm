import type { Address, ReadonlyUint8Array } from "@solana/kit";

export type ProofFormat = "F1" | "F2";
export type MetadataProfile = "utf8" | "binary-v1";

/** Synthetic observation fields. The payload is opaque and may contain any bytes. */
export interface BinaryMetadata {
  readonly version: 1;
  readonly sourceId: bigint;
  readonly observationSequence: bigint;
  readonly observedSlot: bigint;
  readonly payload: ReadonlyUint8Array;
}

export interface ProofPath {
  readonly metadata: ReadonlyUint8Array;
  readonly siblings: readonly ReadonlyUint8Array[];
}

/** Canonical F1 fields after framing. Each context tag and sibling is 32 bytes.
 * Metadata retains its original bytes. Shape alone conveys no authority. */
export interface CompleteProof extends ProofPath {
  readonly network: ReadonlyUint8Array;
  readonly market: ReadonlyUint8Array;
  readonly checkpoint: ReadonlyUint8Array;
}

/** Test profile only. These selectors are scoped to one authenticated registry. */
export interface CompactHeader {
  readonly marketId: bigint;
  readonly checkpointSequence: bigint;
  readonly policyVersion: number;
}

export type CompactProof = CompactHeader & ProofPath;

/** Independent of an existing root so a publisher can compute a new tree. */
export interface BinaryLeafScope extends CompactHeader {
  readonly programAddress: Address;
  readonly treeId: ReadonlyUint8Array;
  readonly treeVersion: 1;
}

interface ProofBinding extends CompactHeader {
  readonly network: ReadonlyUint8Array;
  readonly treeId: ReadonlyUint8Array;
  readonly root: ReadonlyUint8Array;
}

/** Snapshot supplied by a trusted adapter after authenticating the account and its contents. */
export interface ProofContextRecord extends ProofBinding {
  readonly address: Address;
  readonly owner: Address;
  readonly domain: "market-evidence";
  readonly market: ReadonlyUint8Array;
  readonly checkpoint: ReadonlyUint8Array;
  readonly treeVersion: 1;
  readonly depth: number;
  readonly status: "pending" | "finalized" | "revoked";
  readonly validFromSlot: bigint;
  readonly validUntilSlot: bigint;
}

/** Pin these expectations independently of the proof and candidate records. */
export interface ProofContext {
  readonly expected: ProofBinding & { readonly programAddress: Address; readonly recordAddress: Address };
  readonly slot: bigint;
  /** All matches for the scoped selectors. Ambiguous lookups fail closed. */
  readonly records: readonly ProofContextRecord[];
}

/** Offsets start at the first proof byte, after the instruction discriminator. */
export interface ProofLayout {
  readonly metadataOffset: number;
  readonly depthOffset: number;
  readonly siblingsOffset: number;
  readonly proofBytes: number;
}

export interface F1Layout extends ProofLayout {
  readonly instructionBytes: number;
}
