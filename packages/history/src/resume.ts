import { canonicalFrame } from "./canonical.js";
import { boundEvidence } from "./coverageBinding.js";
import { decodeVerificationCheckpoint, label, sealCheckpoint, stale, type VerificationCursor } from "./checkpoint.js";
import { hashFields, hashList, manifestDigest, sha256 } from "./digest.js";
import { HistoryError } from "./errors.js";
import { assertTreeScope, checkTreeId, Frontier, treeContext } from "./frontier.js";
import { assertWithinLimit, resolveVerificationLimits } from "./limits.js";
import { validateVerificationPolicy } from "./policy.js";
import { providerContext } from "./providers.js";
import { readerSource } from "./rpc.js";
import { sameBytes } from "./signatures.js";
import type { CheckpointStore } from "./store.js";
import {
  scanHistoricalStream,
  unpack,
  type HistoricalStreamInput,
  type HistoricalStreamOptions,
  type HistoricalStreamSource,
  type VerificationBatch,
} from "./stream.js";
import type { VerificationPolicy } from "./types.js";

export interface CheckpointOptions extends HistoricalStreamOptions {
  readonly store: CheckpointStore;
  readonly partitionId: string;
  /** Stable identifier of the input snapshot, including host filter and trust configuration. */
  readonly sourceRef: string;
  /** Optional independently retained head. Null requires a fresh partition. */
  readonly expectedOperationId?: string | null;
  /** Opt in on a fresh partition to persist a history root and frontier with every batch. */
  readonly merkleTreeId?: string;
}

export interface CommittedVerificationBatch {
  readonly batch: VerificationBatch;
  readonly cursor: VerificationCursor;
}

/** Start at cursor.replayFrom (inclusive) or zero for a new partition. */
export type VerificationSource = (cursor: VerificationCursor | null) => HistoricalStreamSource | Promise<HistoricalStreamSource>;

function* resultFields(batch: VerificationBatch, frames: readonly string[]) {
  yield [batch.batchIndex, batch.startIndex, batch.endIndexExclusive, batch.byteLength];
  for (const [index, row] of batch.results.entries()) {
    const { structure, identity, signature, inclusion, execution, archiveIntegrity, coverage, sourceAgreement, dependency, evidence } = row.result;
    yield [
      frames[index],
      row.position,
      structure,
      identity,
      signature,
      inclusion,
      execution,
      archiveIntegrity,
      coverage,
      sourceAgreement,
      dependency,
      evidence.length,
    ];
    for (const ref of evidence) yield [ref.schemaVersion, ref.sourceId, ref.kind, ref.reference];
    if (row.result.sourceReport) yield ["THCP/sources/1", row.result.sourceReport];
  }
}

/** Resume by replaying exactly the last durable batch. Only newly committed
 * batches are yielded. A yielded notification is never required for durability. */
export function verifyCheckpointedStream(
  open: VerificationSource,
  requirements: VerificationPolicy,
  options: CheckpointOptions,
): AsyncIterableIterator<CommittedVerificationBatch> {
  const policy = validateVerificationPolicy(requirements);
  const limits = resolveVerificationLimits(options.limits);
  const partitionId = label(options.partitionId),
    sourceRef = label(options.sourceRef);
  const { store, expectedOperationId, abortSignal, coverage, merkleTreeId } = options;
  if (merkleTreeId !== undefined) checkTreeId(merkleTreeId);
  const trust = boundEvidence(coverage, policy, options);
  const trustedReaders = new Map(trust.trustedReaders);
  const readers = trust.providerSet
    ? providerContext(trust.providerSet)
    : Array.from(trustedReaders, ([reader, group]) => JSON.stringify([label(readerSource(reader)), label(group)])).sort();
  const settings = { ...options, limits, trustedReaders, ...(trust.providerSet ? { providerSet: trust.providerSet } : {}) };
  function check() {
    if (abortSignal?.aborted) throw new HistoryError("ABORTED", "Checkpointed verification cancelled");
  }

  async function* run(): AsyncGenerator<CommittedVerificationBatch> {
    check();
    const loaded = await store.load(partitionId, limits.maxCheckpointBytes);
    check();
    let expected: Uint8Array | null = null;
    if (loaded !== null) {
      if (!ArrayBuffer.isView(loaded) || !(loaded instanceof Uint8Array)) stale("Invalid stored checkpoint");
      assertWithinLimit("maxCheckpointBytes", Reflect.get(Uint8Array.prototype, "byteLength", loaded), limits);
      expected = new Uint8Array(loaded);
    }
    const head = expected === null ? null : await decodeVerificationCheckpoint(expected, limits);
    if (expectedOperationId !== undefined && expectedOperationId !== (head?.operationId ?? null)) stale("Unexpected stored checkpoint head");
    const manifest = await manifestDigest(coverage, limits, check);
    const contextHash = await hashFields(["THCP/context/1", partitionId, sourceRef, policy, manifest, readers, limits.maxBatchRecords, limits.maxBatchBytes]);
    if (head && (head.partitionId !== partitionId || head.sourceRef !== sourceRef || head.contextHash !== contextHash)) stale("Checkpoint context changed");
    const binding = merkleTreeId === undefined ? undefined : await treeContext(merkleTreeId, policy.scope, manifest);
    if (head && (head.merkle?.root.contextHash !== binding?.contextHash || head.merkle?.root.treeId !== merkleTreeId)) stale("Checkpoint tree changed");
    const tree = binding ? new Frontier(head?.merkle) : undefined;
    check();
    const start = head?.replayFrom ?? 0n;
    const base = head?.batchIndex ?? 0n;
    let previous = head?.previousOperationId ?? null;
    let replaying = head !== null;

    // At most one digest per batch record plus H0.8's single lookahead.
    const frames: string[] = [];
    async function* source(): AsyncGenerator<HistoricalStreamInput> {
      const rows = await open(head);
      check();
      for await (const item of rows) {
        check();
        const entry = unpack(item);
        const frame = canonicalFrame(entry.record, limits);
        frames.push(await sha256(frame));
        check();
        yield {
          record: frame,
          ...(entry.position === undefined ? {} : { position: entry.position }),
          ...(entry.observations === undefined ? {} : { observations: entry.observations }),
        };
      }
    }

    for await (const local of scanHistoricalStream(source(), policy, settings, head ? { replayBoundary: head.nextIndex - start } : {})) {
      check();
      const batch = Object.freeze({
        ...local,
        batchIndex: base + local.batchIndex,
        startIndex: start + local.startIndex,
        endIndexExclusive: start + local.endIndexExclusive,
      });
      if (batch.endIndexExclusive > 1n << 64n) stale("Checkpoint record counter overflow");
      const last = batch.results[batch.results.length - 1]!;
      const batchDigest = await hashList("THCP/batch/1", resultFields(batch, frames), check);
      // The durable frontier already includes the replay batch. Re-seal it
      // unchanged so that the existing byte comparison still checks replay.
      let merkle = head?.merkle;
      if (tree && binding && !replaying) {
        if (tree.leafCount !== batch.startIndex) stale("Checkpoint tree offset changed");
        for (const [i, row] of batch.results.entries()) {
          check();
          assertTreeScope(row.identity, policy.scope);
          await tree.append(frames[i]!, row.position?.position);
        }
        merkle = (await tree.finish(binding)).snapshot;
      }
      frames.splice(0, batch.results.length);
      const { cursor, bytes } = await sealCheckpoint(
        {
          schemaVersion: 1,
          partitionId,
          sourceRef,
          contextHash,
          batchIndex: batch.batchIndex,
          replayFrom: batch.startIndex,
          nextIndex: batch.endIndexExclusive,
          lastIdentity: last.identity,
          ...(last.position ? { lastPosition: last.position } : {}),
          previousOperationId: previous,
          batchDigest,
          ...(merkle ? { merkle } : {}),
        },
        limits,
      );
      check();
      previous = cursor.operationId;
      if (replaying) {
        if (!expected || !sameBytes(expected, bytes)) stale("Replay differs from the durable batch");
        replaying = false;
        continue;
      }
      const outcome = await store.commit({ expected, checkpoint: bytes.slice(), cursor, batch });
      if (outcome !== "committed" && outcome !== "duplicate") stale("Checkpoint was advanced by another writer");
      expected = bytes;
      check();
      if (outcome === "committed") yield Object.freeze({ batch, cursor });
      check();
    }
    if (replaying) stale("Missing committed replay batch");
  }

  return run();
}
