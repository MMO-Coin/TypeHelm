import { mismatch } from "./archive.js";
import { frameIdentity } from "./canonical.js";
import { stale } from "./checkpoint.js";
import { hashFields, hex, manifestDigest, sha256 } from "./digest.js";
import { HistoryError } from "./errors.js";
import type { MerkleRoot, MerkleSnapshot } from "./frontier.js";
import { encodeRecordIdentity } from "./identity.js";
import { assertWithinLimit, resolveVerificationLimits } from "./limits.js";
import { acceptedManifest, directoryBinding, readKey } from "./manifest.js";
import { createMerkleBuilder, type MerkleOptions, type MerkleProof } from "./merkle.js";
import { frameSource, orderedFrames, type GlobalMerkleSource, type ReceiptFindings, type OrderedSource } from "./orderedFrames.js";
import { checkRead } from "./partitionHeads.js";
import { copyFrontier, restoreFrontier, sealFrontier, type GlobalMerkleCheckpoint, type SavedGlobalFrontier } from "./reconstructionCheckpoint.js";
import { validateReconstructionOptions } from "./reconstructionOptions.js";
import type { ReconstructionOptions, ReconstructionSummary } from "./reconstructionTypes.js";
import type { HistoricalReadOptions } from "./rpc.js";
import type { CanonicalRecordId } from "./types.js";

export interface GlobalMerkleControl extends HistoricalReadOptions {
  readonly resume?: SavedGlobalFrontier;
  /** Only for an independently pinned, immutable published archive. */
  readonly immutableArchive?: boolean;
  readonly maxBatches?: number;
  /** Persist these bytes atomically. Keep the returned digest separately. */
  readonly onCheckpoint?: (checkpoint: GlobalMerkleCheckpoint, bytes: Uint8Array) => void | Promise<void>;
}

export type GlobalMerkleResult = ReconstructionSummary & {
  readonly checkpoint: GlobalMerkleCheckpoint;
  readonly bytes: Uint8Array;
} & (
    | { readonly status: "paused"; readonly root: null }
    | { readonly status: "reconstructed" | "verified"; readonly root: MerkleRoot; readonly archiveIntegrity: "matched" }
  );

async function open(input: GlobalMerkleSource, options: ReconstructionOptions, read: HistoricalReadOptions) {
  checkRead(read);
  return openPinned(frameSource(input), await validateReconstructionOptions(options), read);
}

type Pins = Awaited<ReturnType<typeof validateReconstructionOptions>>;
export async function openPinned(source: OrderedSource, pins: Pins, read: HistoricalReadOptions) {
  checkRead(read);
  const { verificationLimits: limits, expectedRoot: root, policy } = pins;
  const { coverage } = source;
  const total = coverage?.status === "known" ? coverage.expectedRecords : null;
  // Unresolved ranges may conceal more records. Still account for every
  // known block, including reservations beyond the indexed prefix.
  let known = total ?? (coverage && directoryBinding(coverage)?.known) ?? 0n;
  if (coverage && total === null)
    for (const range of acceptedManifest(coverage).ranges) {
      if ("blocks" in range) for (const block of range.blocks) known += block.expectedRecords;
    }
  if (total !== null && root.leafCount > total) mismatch("leafCount");
  if ((await manifestDigest(coverage, limits, () => checkRead(read))) !== pins.manifestDigest) mismatch("manifestDigest");
  const tree: MerkleOptions = { ...read, treeId: root.treeId, scope: policy.scope, limits, ...(coverage ? { coverage } : {}) };
  const builder = createMerkleBuilder(tree);
  if ((await builder.bindingOf()).contextHash !== root.contextHash) mismatch("context");
  const ordered = await orderedFrames(source, pins, read);
  const replayDigest = await hashFields([
    "THMR/replay/context/1",
    root.contextHash,
    root.hash,
    root.leafCount,
    pins.catalogDigest,
    policy,
    ordered.archiveDigest,
    ordered.progressDigest,
  ]);
  const binding = { contextHash: root.contextHash, manifestDigest: pins.manifestDigest, catalogDigest: pins.catalogDigest, replayDigest };
  return { root, tree, limits, total, known, binding, ordered };
}

async function replay(
  run: Awaited<ReturnType<typeof open>>,
  read: HistoricalReadOptions,
  control?: GlobalMerkleControl,
  target?: bigint,
  findings?: ReceiptFindings,
) {
  const { root, tree, limits, binding, ordered } = run;
  const saved = control?.resume ? await restoreFrontier(control.resume, binding, limits) : null;
  if (saved && (saved.nextLeafIndex > root.leafCount || saved.snapshot.root.treeId !== root.treeId || (!saved.nextLeafIndex && root.leafCount)))
    stale("Invalid global frontier boundary");
  let builder = createMerkleBuilder(tree, target);
  let head = saved;
  let last: CanonicalRecordId | undefined;
  let lastPosition: bigint | null = null;
  let index = 0n,
    batches = 0,
    records = 0,
    batchBytes = 0;
  const identity = () => (last ? hex(encodeRecordIdentity(last, limits)) : null);
  async function save(snapshot?: MerkleSnapshot) {
    checkRead(read);
    snapshot ??= (await builder.finish()).snapshot;
    const result = await sealFrontier(
      {
        ...binding,
        generation: (head?.generation ?? 0n) + 1n,
        previousDigest: head?.digest ?? null,
        nextLeafIndex: index,
        lastPosition,
        lastIdentity: identity(),
        snapshot,
      },
      limits,
    );
    checkRead(read);
    await control?.onCheckpoint?.(result.checkpoint, result.bytes.slice());
    checkRead(read);
    head = result.checkpoint;
    batches++;
    records = batchBytes = 0;
    return result;
  }

  if (control?.immutableArchive) {
    if (!saved?.lastIdentity || !ordered.archiveDigest || ordered.progressDigest || findings || target !== undefined)
      stale("Expected a pinned immutable archive frontier");
    index = saved.nextLeafIndex;
    last = readKey(saved.lastIdentity, { limits, bytes: 0 });
    lastPosition = saved.lastPosition;
    builder = createMerkleBuilder(tree, undefined, { snapshot: saved.snapshot, last });
  }
  for await (const item of ordered.frames(findings, index)) {
    checkRead(read);
    if (index >= root.leafCount) mismatch("leafCount");
    const prefix = saved && index < saved.nextLeafIndex;
    const size = item.bytes.length;
    assertWithinLimit("maxRecordBytes", size, limits);
    // Only one input frame is resident. Use its actual length to seal the
    // previous batch before appending, without charging a worst-case frame.
    if (control && !prefix && records && size > limits.maxBatchBytes - batchBytes) {
      const published = await save();
      if (batches === control.maxBatches) return { status: "paused" as const, ...published };
    }
    if (prefix && item.digest !== undefined) {
      // P1 already authenticated every committed frame digest and position.
      // Check the original bytes without rebuilding those Merkle subtrees.
      const frame = item.bytes.slice();
      if ((await sha256(frame)) !== item.digest) mismatch("savedFrame");
      last = frameIdentity(frame, limits);
      lastPosition = item.position!;
    } else {
      const leaf = await builder.appendLeaf(item.bytes);
      if (item.digest !== undefined && (leaf.digest !== item.digest || leaf.position !== item.position)) mismatch("partitionFrame");
      last = leaf.identity;
      lastPosition = leaf.position ?? null;
    }
    index++;
    if (prefix && saved) {
      if (index === saved.nextLeafIndex) {
        if (saved.lastIdentity !== identity() || saved.lastPosition !== lastPosition) stale("Global checkpoint boundary changed");
        // Archive-only replay has no authenticated P1 findings to compare.
        if (!ordered.progressDigest && (await builder.finish()).snapshot.root.hash !== saved.snapshot.root.hash) stale("Archive prefix changed");
        builder = createMerkleBuilder(tree, undefined, { snapshot: saved.snapshot, last });
      }
      continue;
    }
    records++;
    batchBytes += size;
    if (control && index < root.leafCount && (records >= limits.maxBatchRecords || batchBytes === limits.maxBatchBytes)) {
      const published = await save();
      if (batches === control.maxBatches) return { status: "paused" as const, ...published };
    }
  }
  if (index !== root.leafCount || builder.accumulator.leafCount !== index) mismatch("leafCount");
  const { snapshot, siblings } = await builder.finish();
  if (snapshot.root.hash !== root.hash) mismatch("globalRoot");
  await ordered.confirm();
  if (!control) return { status: "proof" as const, siblings };
  const published = saved && saved.nextLeafIndex === index ? { checkpoint: saved, bytes: control.resume!.bytes } : await save(snapshot);
  if (control.onCheckpoint) await ordered.confirm();
  return { status: "done" as const, root: snapshot.root, ...published };
}

/** Recompute an observer claim without trusting its counters or checkpoint.
 * This private pass never restores a frontier from the submitted receipt. */
export async function replayReceiptEvidence(source: OrderedSource, pins: Pins, read: HistoricalReadOptions): Promise<ReconstructionSummary> {
  const run = await openPinned(source, pins, read);
  const findings = { ready: 0n, disputed: 0n };
  const result = await replay(run, read, {}, undefined, findings);
  if (result.status !== "done") stale("Incomplete receipt replay");
  return summarizeEvidence(run, findings, result.checkpoint);
}

export function summarizeEvidence(
  run: Awaited<ReturnType<typeof openPinned>>,
  findings: ReceiptFindings,
  checkpoint: GlobalMerkleCheckpoint | null,
): ReconstructionSummary {
  const retrievedRecords = run.root.leafCount;
  const counts = {
    schemaVersion: 1 as const,
    root: run.root,
    checkpoint,
    retrievedRecords,
    readyRecords: findings.ready,
    missingRecords: run.tree.coverage ? run.known - retrievedRecords : 0n,
    disputedRecords: findings.disputed,
  };
  if (run.ordered.progressDigest && run.total === findings.ready)
    return Object.freeze({ ...counts, status: "verified", expectedRecords: run.total, missingRecords: 0n, remainingRecords: 0n, disputedRecords: 0n } as const);
  const bounds =
    run.total === null ? { expectedRecords: null, remainingRecords: null } : { expectedRecords: run.total, remainingRecords: run.total - findings.ready };
  const status = findings.disputed ? "disputed" : run.ordered.progressDigest && findings.ready < retrievedRecords ? "incomplete" : "reconstructed";
  return Object.freeze({ ...counts, ...bounds, status } as const);
}

export async function reconstructGlobalMerkle(
  input: GlobalMerkleSource,
  options: ReconstructionOptions,
  control: GlobalMerkleControl = {},
): Promise<GlobalMerkleResult> {
  const { maxBatches, abortSignal, onCheckpoint, resume } = control;
  if (maxBatches !== undefined && (!Number.isSafeInteger(maxBatches) || maxBatches < 1))
    throw new HistoryError("INVALID_LIMIT", "Invalid global replay batch count");
  const read = Object.freeze(abortSignal ? { abortSignal } : {});
  const settings = {
    ...read,
    ...(maxBatches === undefined ? {} : { maxBatches }),
    ...(onCheckpoint ? { onCheckpoint } : {}),
    immutableArchive: control.immutableArchive === true,
    ...(resume === undefined ? {} : { resume: copyFrontier(resume, resolveVerificationLimits(options.verificationLimits)) }),
  };
  const run = await open(input, options, read);
  const result = await replay(run, read, settings);
  if (result.status === "proof") throw new Error("Missing global reconstruction checkpoint");
  const { checkpoint, bytes } = result;
  const retrievedRecords = checkpoint.nextLeafIndex;
  const readyRecords = run.ordered.progressDigest ? retrievedRecords : 0n;
  const bounds =
    run.total === null ? { expectedRecords: null, remainingRecords: null } : { expectedRecords: run.total, remainingRecords: run.total - readyRecords };
  const counts = {
    schemaVersion: 1 as const,
    checkpoint,
    bytes,
    retrievedRecords,
    readyRecords,
    missingRecords: run.tree.coverage ? run.known - retrievedRecords : 0n,
    disputedRecords: 0n as const,
  };
  if (result.status === "paused") return Object.freeze({ ...counts, ...bounds, status: "paused", root: null } as const);
  const matched = { ...counts, archiveIntegrity: "matched" as const, root: result.root };
  if (run.ordered.progressDigest && run.total === readyRecords)
    return Object.freeze({ ...matched, status: "verified", expectedRecords: run.total, missingRecords: 0n, remainingRecords: 0n } as const);
  return Object.freeze({ ...matched, ...bounds, status: "reconstructed" } as const);
}

/** A proof tracks one path through a fresh ordered pass. Frontier checkpoints
 * don't retain the siblings of every earlier leaf. */
export async function createReconstructionProof(
  input: GlobalMerkleSource,
  options: ReconstructionOptions,
  leafIndex: bigint,
  control: HistoricalReadOptions = {},
): Promise<MerkleProof> {
  const read = Object.freeze(control.abortSignal ? { abortSignal: control.abortSignal } : {});
  const run = await open(input, options, read);
  if (typeof leafIndex !== "bigint" || leafIndex < 0n || leafIndex >= run.root.leafCount)
    throw new HistoryError("INVALID_RECORD", "Invalid reconstruction proof index");
  const result = await replay(run, read, undefined, leafIndex);
  if (result.status !== "proof") throw new Error("Missing global reconstruction proof");
  return Object.freeze({ schemaVersion: 1, leafIndex, leafCount: run.root.leafCount, siblings: result.siblings });
}
