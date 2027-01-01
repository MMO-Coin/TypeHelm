import { fieldBytes, hashFields, sha256 } from "./digest.js";
import { HistoryError } from "./errors.js";
import type { CanonicalRecordId, HistoricalScope } from "./types.js";

export interface MerkleRoot {
  readonly schemaVersion: 1;
  readonly algorithm: "sha256";
  readonly treeId: string;
  readonly contextHash: string;
  readonly leafCount: bigint;
  readonly hash: string;
}

export interface MerkleSnapshot {
  readonly root: MerkleRoot;
  /** Complete subtrees from left to right, largest first. */
  readonly frontier: readonly string[];
}

export interface TreeContext {
  readonly treeId: string;
  readonly contextHash: string;
}

export const capacity = 1n << 64n;
export function assertTreeScope(identity: CanonicalRecordId, scope: HistoricalScope) {
  if (identity.genesisHash !== scope.genesisHash) throw new HistoryError("NETWORK_MISMATCH", "Wrong history tree network");
  if (identity.programId !== scope.programId || identity.slot < scope.startSlot || identity.slot >= scope.endSlotExclusive)
    throw new HistoryError("CONFLICTING_EVIDENCE", "Record outside history tree scope");
}
export function isDigest(value: unknown): value is string {
  return typeof value === "string" && value.length === 64 && /^[0-9a-f]+$/.test(value);
}

export function checkTreeId(treeId: string) {
  if (typeof treeId !== "string" || !/^[!-~]{1,256}$/.test(treeId)) throw new HistoryError("INVALID_RECORD", "Invalid history tree ID", { field: "treeId" });
}

export async function treeContext(treeId: string, scope: HistoricalScope, manifest: string | null) {
  checkTreeId(treeId);
  const bytes = fieldBytes([
    "THMR/1/context",
    treeId,
    scope.genesisHash,
    scope.programId,
    scope.commitment,
    scope.startSlot,
    scope.endSlotExclusive,
    scope.filterVersion,
    scope.orderingVersion,
    manifest,
  ]);
  return { treeId, contextHash: await sha256(bytes), bytes };
}

export function leafHash(index: bigint, position: bigint | undefined, frameDigest: string) {
  return hashFields(["THMR/1/leaf", index, position ?? null, frameDigest]);
}
export function nodeHash(left: string, right: string) {
  return hashFields(["THMR/1/node", left, right]);
}
export function rootHash(contextHash: string, count: bigint, top: string | null) {
  return hashFields(["THMR/1/root", contextHash, count, top]);
}

interface Path {
  index: bigint;
  siblings: string[];
}

// Each set bit in count owns one complete subtree. A carry merges adjacent
// trees. A final fold promotes an unpaired right subtree without duplication.
export class Frontier {
  private peaks: string[];
  private path: Path | undefined;
  private count: bigint;

  constructor(snapshot?: MerkleSnapshot, target?: bigint) {
    this.peaks = snapshot ? [...snapshot.frontier] : [];
    this.count = snapshot?.root.leafCount ?? 0n;
    this.path = target === undefined ? undefined : { index: target, siblings: [] };
  }

  get leafCount() {
    return this.count;
  }

  async append(frameDigest: string, position?: bigint) {
    if (this.count >= capacity) throw new HistoryError("LIMIT_EXCEEDED", "History tree is full");
    const end = this.count + 1n;
    let right = await leafHash(this.count, position, frameDigest);
    let used = 0;
    const path = this.path;
    const siblings: string[] = [];
    for (let size = 1n; (this.count & size) !== 0n; size <<= 1n) {
      const left = this.peaks[this.peaks.length - 1 - used]!;
      used++;
      if (path && path.index >= end - 2n * size && path.index < end) siblings.push(path.index < end - size ? right : left);
      right = await nodeHash(left, right);
    }
    // Commit only after all hashes succeed.
    this.peaks.length -= used;
    this.peaks.push(right);
    path?.siblings.push(...siblings);
    this.count = end;
  }

  async finish(context: TreeContext) {
    const count = this.count;
    const frontier = Object.freeze(this.peaks.slice());
    const path = this.path;
    const siblings = path?.siblings.slice() ?? [];
    let top: string | null = null;
    let start = count,
      i = frontier.length;
    for (let size = 1n; size <= count; size <<= 1n) {
      if (!(size & count)) continue;
      const left = frontier[--i]!;
      if (top === null) top = left;
      else {
        if (path && path.index >= start - size && path.index < count) siblings.push(path.index < start ? top : left);
        top = await nodeHash(left, top);
      }
      start -= size;
    }
    const root: MerkleRoot = Object.freeze({
      schemaVersion: 1,
      algorithm: "sha256",
      treeId: context.treeId,
      contextHash: context.contextHash,
      leafCount: count,
      hash: await rootHash(context.contextHash, count, top),
    });
    return { snapshot: Object.freeze({ root, frontier }), siblings: Object.freeze(siblings) };
  }
}

export function snapshotFields({ root, frontier }: MerkleSnapshot) {
  return [root.treeId, root.contextHash, root.hash, frontier] as const;
}

/** Verify the exact frontier shape and commitment before resuming a checkpoint. */
export async function restoreSnapshot(fields: unknown, count: bigint): Promise<MerkleSnapshot> {
  function invalid(): never {
    throw new HistoryError("STALE_CHECKPOINT", "Invalid history Merkle frontier");
  }
  if (!Array.isArray(fields) || fields.length !== 4) invalid();
  const [treeId, contextHash, hash, frontier] = fields;
  let peaks = 0;
  for (let n = count; n; n &= n - 1n) peaks++;
  if (
    typeof treeId !== "string" ||
    !/^[!-~]{1,256}$/.test(treeId) ||
    !isDigest(contextHash) ||
    !isDigest(hash) ||
    !Array.isArray(frontier) ||
    frontier.length !== peaks ||
    !frontier.every(isDigest)
  )
    invalid();
  const tree = new Frontier({ root: { schemaVersion: 1, algorithm: "sha256", treeId, contextHash, leafCount: count, hash }, frontier });
  const { snapshot } = await tree.finish({ treeId, contextHash });
  if (snapshot.root.hash !== hash) invalid();
  return snapshot;
}
