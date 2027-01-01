import type { ImmutableWindow } from "./importProgress.js";
import type { ImportCheckpoint } from "./importCheckpoint.js";
import type { MerkleRoot } from "./frontier.js";

type Awaitable<T> = T | Promise<T>;
export interface ImportHead {
  readonly bytes: Uint8Array;
  readonly published: boolean;
}
export interface ImportBatch {
  readonly frames: readonly Uint8Array[];
  readonly checkpoint: ImportCheckpoint;
  readonly bytes: Uint8Array;
}
export type ImportWriteResult = "committed" | "duplicate" | "conflict";

/** One private run per store. Bound reads before allocation. Atomically append
 * frames with their checkpoint only if previousDigest still names the head.
 * Publish only the exact current head, without exposing earlier staging rows. */
export interface ReconstructionStore {
  load(maxBytes: number): Awaitable<ImportHead | null>;
  /** Return null for absent ordinals, including the first ordinal past the staged prefix. */
  readFrame(ordinal: bigint, maxBytes: number): Awaitable<Uint8Array | null>;
  commit(batch: ImportBatch): Awaitable<ImportWriteResult>;
  publish(checkpoint: ImportCheckpoint, root: MerkleRoot): Awaitable<ImportWriteResult>;
}
export interface ImportControl {
  /** A host-retained head detects rollback. Null requires a new run. */
  readonly expectedDigest?: string | null;
  /** Omit for full source and storage verification. Never obtain this seal from an untrusted archive. */
  readonly immutableWindow?: ImmutableWindow;
  readonly maxBatches?: number;
}
export type ArchiveImportResult = {
  readonly checkpoint: ImportCheckpoint;
  readonly committedBatches: number;
} & ({ readonly status: "paused" } | { readonly status: "published"; readonly archiveIntegrity: "matched"; readonly root: MerkleRoot });
