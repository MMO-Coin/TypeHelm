import { byteView } from "./canonical.js";
import { prefixLimit, type ArchiveCompression } from "./compression.js";
import { ascii, hashFields } from "./digest.js";
import { HistoryError } from "./errors.js";
import { capacity, isDigest, restoreSnapshot, snapshotFields, type MerkleSnapshot } from "./frontier.js";
import { assertWithinLimit, resolveVerificationLimits, type VerificationLimits } from "./limits.js";
import { sameBytes } from "./signatures.js";
import { readKey } from "./manifest.js";
import type { ReconstructionCheckpoint } from "./reconstructionTypes.js";

export interface ImportCheckpoint extends ReconstructionCheckpoint {
  readonly rootHash: string;
  readonly partDigest: string;
  readonly archivePart: number;
  readonly compression: ArchiveCompression;
  /** Local byte counts include the header and exclude the footer. */
  readonly nextByteOffset: bigint;
  readonly decodedBytes: bigint;
  readonly partRecordCount: bigint;
  readonly nextRecordOrdinal: bigint;
  readonly lastIdentity: string | null;
  readonly previousFramePrefix: string;
  readonly merkleFrontier: MerkleSnapshot;
  readonly globalFrontier: MerkleSnapshot;
}

export function staleImport(field: string): never {
  throw new HistoryError("STALE_CHECKPOINT", "Invalid archive import checkpoint: " + field, { field });
}
function counter(value: unknown) {
  if (typeof value !== "string" || !/^(0|[1-9][0-9]{0,19})$/.test(value) || BigInt(value) >= capacity) staleImport("counter");
  return BigInt(value);
}

type State = Omit<ImportCheckpoint, "operationId" | "digest">;

export async function sealImportCheckpoint(state: State, limits: VerificationLimits) {
  const payload = {
    schemaVersion: 1,
    contextHash: state.contextHash,
    catalogDigest: state.catalogDigest,
    manifestDigest: state.manifestDigest,
    rootHash: state.rootHash,
    partDigest: state.partDigest,
    archivePart: state.archivePart,
    compression: state.compression,
    nextByteOffset: String(state.nextByteOffset),
    decodedBytes: String(state.decodedBytes),
    partRecordCount: String(state.partRecordCount),
    nextRecordOrdinal: String(state.nextRecordOrdinal),
    lastIdentity: state.lastIdentity,
    previousFramePrefix: state.previousFramePrefix,
    merkleFrontier: snapshotFields(state.merkleFrontier),
    globalFrontier: snapshotFields(state.globalFrontier),
    generation: String(state.generation),
    previousDigest: state.previousDigest,
  };
  const operationId = await hashFields(["THAI/operation/1", payload]);
  const digest = await hashFields(["THAI/checkpoint/1", operationId]);
  const text = JSON.stringify({ ...payload, operationId, digest });
  assertWithinLimit("maxCheckpointBytes", text.length, limits);
  return { checkpoint: Object.freeze({ ...state, operationId, digest }), bytes: ascii(text) };
}

/** The checksum detects damage. The importer separately checks the pinned source and durable frames. */
export async function decodeImportCheckpoint(input: Uint8Array, overrides?: Partial<VerificationLimits>): Promise<ImportCheckpoint> {
  const limits = resolveVerificationLimits(overrides);
  const view = byteView(input, "checkpoint");
  assertWithinLimit("maxCheckpointBytes", view.length, limits);
  const bytes = view.slice();
  let text = "";
  for (let i = 0; i < bytes.length; i += 4096) text += String.fromCharCode(...bytes.subarray(i, i + 4096));
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    staleImport("json");
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) staleImport("shape");
  const row = raw as Record<string, unknown>;
  if (row.schemaVersion !== 1) throw new HistoryError("UNSUPPORTED_SCHEMA", "Unsupported archive import checkpoint");
  const { contextHash, catalogDigest, manifestDigest, rootHash, partDigest, archivePart, compression, lastIdentity, previousFramePrefix, previousDigest } = row;
  if (
    !isDigest(contextHash) ||
    !isDigest(rootHash) ||
    !isDigest(partDigest) ||
    (catalogDigest !== null && !isDigest(catalogDigest)) ||
    (manifestDigest !== null && !isDigest(manifestDigest)) ||
    (previousDigest !== null && !isDigest(previousDigest))
  )
    staleImport("binding");
  if (typeof archivePart !== "number" || !Number.isSafeInteger(archivePart) || archivePart < 0 || (compression !== "none" && compression !== "prefix-rle"))
    staleImport("part");
  const nextByteOffset = counter(row.nextByteOffset),
    decodedBytes = counter(row.decodedBytes),
    partRecordCount = counter(row.partRecordCount),
    nextRecordOrdinal = counter(row.nextRecordOrdinal),
    generation = counter(row.generation);
  if (
    !generation ||
    (generation === 1n) !== (previousDigest === null) ||
    partRecordCount > nextRecordOrdinal ||
    (!archivePart && partRecordCount !== nextRecordOrdinal) ||
    (catalogDigest === null && (archivePart !== 0 || rootHash !== partDigest)) ||
    (catalogDigest !== null && !manifestDigest) ||
    generation > (nextRecordOrdinal || 1n)
  )
    staleImport("lineage");
  if (nextByteOffset < 10n || decodedBytes < 10n || (compression === "none" && decodedBytes !== nextByteOffset)) staleImport("offset");
  if (
    typeof previousFramePrefix !== "string" ||
    previousFramePrefix.length > prefixLimit * 2 ||
    !/^([0-9a-f]{2})*$/.test(previousFramePrefix) ||
    !!previousFramePrefix !== (compression === "prefix-rle" && partRecordCount > 0n)
  )
    staleImport("prefix");
  if (lastIdentity !== null && typeof lastIdentity !== "string") staleImport("identity");
  if ((lastIdentity === null) !== (nextRecordOrdinal === 0n) || (!partRecordCount && nextRecordOrdinal)) staleImport("identity");
  if (lastIdentity !== null) {
    try {
      readKey(lastIdentity, { limits, bytes: 0 });
    } catch {
      staleImport("identity");
    }
  }
  const merkleFrontier = await restoreSnapshot(row.merkleFrontier, partRecordCount);
  const globalFrontier = await restoreSnapshot(row.globalFrontier, nextRecordOrdinal);
  if (
    merkleFrontier.root.treeId !== globalFrontier.root.treeId ||
    merkleFrontier.root.contextHash !== contextHash ||
    globalFrontier.root.contextHash !== contextHash ||
    (!archivePart && merkleFrontier.root.hash !== globalFrontier.root.hash)
  )
    staleImport("frontier");
  const result = await sealImportCheckpoint(
    {
      schemaVersion: 1,
      contextHash,
      catalogDigest,
      manifestDigest,
      rootHash,
      partDigest,
      archivePart,
      compression,
      nextByteOffset,
      decodedBytes,
      partRecordCount,
      nextRecordOrdinal,
      lastIdentity,
      previousFramePrefix,
      merkleFrontier,
      globalFrontier,
      generation,
      previousDigest,
    },
    limits,
  );
  if (!sameBytes(result.bytes, bytes)) staleImport("checksum");
  return result.checkpoint;
}
