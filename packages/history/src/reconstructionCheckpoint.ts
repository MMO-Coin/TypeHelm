import { byteView } from "./canonical.js";
import { stale } from "./checkpoint.js";
import { fieldBytes, hashFields, sha256 } from "./digest.js";
import { capacity, isDigest, restoreSnapshot, snapshotFields, type MerkleSnapshot } from "./frontier.js";
import { assertWithinLimit, type VerificationLimits } from "./limits.js";
import { sameBytes } from "./signatures.js";
import type { ReconstructionCheckpoint } from "./reconstructionTypes.js";

export interface GlobalMerkleCheckpoint extends ReconstructionCheckpoint {
  readonly replayDigest: string;
  readonly nextLeafIndex: bigint;
  readonly lastPosition: bigint | null;
  readonly lastIdentity: string | null;
  readonly snapshot: MerkleSnapshot;
}
export interface SavedGlobalFrontier {
  /** Exact bytes delivered to the host's checkpoint writer. */
  readonly bytes: Uint8Array;
  /** A separately trusted checkpoint digest. */
  readonly digest: string;
}
export type Binding = Pick<GlobalMerkleCheckpoint, "replayDigest" | "contextHash" | "catalogDigest" | "manifestDigest">;
type State = Omit<GlobalMerkleCheckpoint, "schemaVersion" | "operationId" | "digest">;

export async function sealFrontier(state: State, limits: VerificationLimits) {
  const { generation, previousDigest, replayDigest, nextLeafIndex, lastPosition, lastIdentity, snapshot } = state;
  const fields = ["THMR/replay/1", replayDigest, generation, previousDigest, nextLeafIndex, lastPosition, lastIdentity, snapshotFields(snapshot)];
  const operationId = await hashFields(fields);
  const bytes = fieldBytes([...fields, operationId]);
  assertWithinLimit("maxCheckpointBytes", bytes.length, limits);
  const digest = await sha256(bytes);
  const checkpoint: GlobalMerkleCheckpoint = Object.freeze({ schemaVersion: 1, ...state, operationId, digest });
  return { bytes, checkpoint };
}

function counter(value: unknown) {
  if (typeof value !== "string" || !/^(0|[1-9][0-9]{0,19})$/.test(value) || BigInt(value) >= capacity) stale("Invalid reconstruction counter");
  return BigInt(value);
}

export function copyFrontier(saved: SavedGlobalFrontier, limits: VerificationLimits) {
  const { digest, bytes } = saved;
  if (!isDigest(digest)) stale("Missing trusted global checkpoint digest");
  const view = byteView(bytes, "checkpoint");
  assertWithinLimit("maxCheckpointBytes", view.length, limits);
  return { digest, bytes: view.slice() };
}

// Authenticate before decoding. Re-sealing also rejects noncanonical JSON,
// extra fields, and an operation ID copied from another generation.
export async function restoreFrontier(saved: SavedGlobalFrontier, binding: Binding, limits: VerificationLimits) {
  const { bytes, digest } = saved;
  if ((await sha256(bytes)) !== digest) stale("Global reconstruction checkpoint changed");
  let text = "";
  for (let i = 0; i < bytes.length; i += 4096) text += String.fromCharCode(...bytes.subarray(i, i + 4096));
  let row: unknown;
  try {
    row = JSON.parse(text);
  } catch {
    stale("Invalid reconstruction checkpoint JSON");
  }
  if (!Array.isArray(row) || row.length !== 9 || row[0] !== "THMR/replay/1" || row[1] !== binding.replayDigest) stale("Wrong global reconstruction context");
  const generation = counter(row[2]),
    previousDigest = row[3],
    nextLeafIndex = counter(row[4]);
  const lastPosition = row[5] === null ? null : counter(row[5]),
    lastIdentity = row[6];
  if (!generation || generation > (nextLeafIndex || 1n) || (generation === 1n ? previousDigest !== null : !isDigest(previousDigest)))
    stale("Invalid reconstruction lineage");
  if (
    (nextLeafIndex === 0n || binding.manifestDigest === null) !== (lastPosition === null) ||
    (nextLeafIndex === 0n
      ? lastIdentity !== null
      : typeof lastIdentity !== "string" || lastIdentity.length > 132042 || !/^(?:[0-9a-f]{2})+$/.test(lastIdentity))
  )
    stale("Invalid reconstruction boundary");
  const snapshot = await restoreSnapshot(row[7], nextLeafIndex);
  if (snapshot.root.contextHash !== binding.contextHash) stale("Wrong global Merkle context");
  const sealed = await sealFrontier({ ...binding, generation, previousDigest, nextLeafIndex, lastPosition, lastIdentity, snapshot }, limits);
  if (!sameBytes(bytes, sealed.bytes)) stale("Noncanonical reconstruction checkpoint");
  return sealed.checkpoint;
}
