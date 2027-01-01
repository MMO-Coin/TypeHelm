import type { ArchiveSource } from "./archiveReader.js";
import { HistoryError } from "./errors.js";
import type { MerkleRoot } from "./frontier.js";
import type { VerificationLimits } from "./limits.js";
import type { ReconstructionLimits } from "./reconstructionLimits.js";
import type { HistoricalReadOptions } from "./rpc.js";
import type { VerificationPolicy } from "./types.js";

/** Operator-supplied pins. The manifest digest is the normalized THCP/manifest/1 fingerprint. */
export interface ReconstructionOptions {
  readonly schemaVersion: 1;
  readonly policy: VerificationPolicy;
  readonly expectedRoot: MerkleRoot;
  readonly manifestDigest: string | null;
  /** Null for a standalone archive. */
  readonly catalogDigest: string | null;
  readonly limits?: Partial<ReconstructionLimits>;
  readonly verificationLimits?: Partial<VerificationLimits>;
}

/** Ordinals are zero-based. A sequential source always reopens at byte zero. */
export type ReconstructionSource =
  | {
      readonly seekable: false;
      openPart(part: number, options?: HistoricalReadOptions): ArchiveSource | Promise<ArchiveSource>;
    }
  | {
      readonly seekable: true;
      openPart(part: number, byteOffset: bigint, options?: HistoricalReadOptions): ArchiveSource | Promise<ArchiveSource>;
    };

/** A reference to durable progress. Import offsets and partition heads belong to their respective stores. */
export interface ReconstructionCheckpoint {
  readonly schemaVersion: 1;
  readonly generation: bigint;
  readonly previousDigest: string | null;
  readonly digest: string;
  readonly operationId: string;
  readonly contextHash: string;
  readonly catalogDigest: string | null;
  readonly manifestDigest: string | null;
}

interface Progress {
  readonly schemaVersion: 1;
  readonly retrievedRecords: bigint;
  readonly readyRecords: bigint;
  readonly missingRecords: bigint;
  readonly checkpoint: ReconstructionCheckpoint | null;
}

type PendingCounts = { readonly disputedRecords: bigint } & (
  { readonly expectedRecords: bigint; readonly remainingRecords: bigint } | { readonly expectedRecords: null; readonly remainingRecords: null }
);

/** Matching archived bytes alone never establishes complete historical coverage. */
export type ReconstructionSummary = Progress &
  (
    | {
        readonly status: "verified";
        readonly root: MerkleRoot;
        readonly expectedRecords: bigint;
        readonly missingRecords: 0n;
        readonly remainingRecords: 0n;
        readonly disputedRecords: 0n;
      }
    | (PendingCounts & {
        readonly status: "created" | "importing" | "verifying" | "paused" | "incomplete" | "disputed" | "failed";
        readonly root: MerkleRoot | null;
      })
    | (PendingCounts & {
        readonly status: "reconstructed";
        readonly root: MerkleRoot;
      })
  );

export type ReconstructionStatus = ReconstructionSummary["status"];

/** In-memory observer claim. A receipt cannot supply a verifier's local evidence. */
export interface ReconstructionReceipt {
  readonly schemaVersion: 1;
  readonly observerRef: string;
  readonly policy: VerificationPolicy;
  readonly evidenceRef: string;
  readonly catalogDigest: string | null;
  readonly manifestDigest: string | null;
  readonly summary: ReconstructionSummary;
  readonly digest: string;
}

export function invalidReconstruction(field: string): never {
  throw new HistoryError("INVALID_RECONSTRUCTION", "Invalid reconstruction field: " + field, { field });
}

/** Read only own data properties. The caller validates each field's value. */
export function reconstructionFields(value: unknown, allowed: readonly string[], field: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) invalidReconstruction(field);
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) invalidReconstruction(field);
  const copy = Object.create(null);
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== "string" || !allowed.includes(key)) invalidReconstruction(field);
    const entry = Object.getOwnPropertyDescriptor(value, key);
    if (!entry || !("value" in entry)) invalidReconstruction(key);
    copy[key] = entry.value;
  }
  return copy;
}
