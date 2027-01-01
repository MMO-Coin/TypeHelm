import { openCoverageEnvelope, sealCoverageEnvelope, stale } from "./checkpoint.js";
import { checkChanges, type PageContext } from "./checkpointDirectory.js";
import { HistoryError } from "./errors.js";
import { isDigest } from "./frontier.js";
import { copySlots, publishSlot } from "./persistence.js";
import type { HistoricalReadOptions } from "./rpc.js";

export interface PageProgress {
  readonly root: string | null;
  readonly nextPosition: bigint;
  readonly retrievedRecords: bigint;
  readonly verifiedRecords: bigint;
  readonly readyRecords: bigint;
  readonly disputedRecords: bigint;
}

export interface PagedCheckpoint extends PageProgress {
  readonly schemaVersion: 2;
  readonly partitionId: number;
  readonly generation: bigint;
  readonly previousDigest: string | null;
  readonly contextHash: string;
  readonly digest: string;
}

export type PagedApproval = string | ((head: PagedCheckpoint) => boolean);

export function authenticate(head: PagedCheckpoint, approval: PagedApproval) {
  if (typeof approval === "string") {
    if (approval !== head.digest) stale("Paged checkpoint differs from the trusted digest");
  } else if (typeof approval !== "function" || approval(head) !== true)
    throw new HistoryError("MISSING_EVIDENCE", "Paged checkpoint requires independent authentication");
}

function decimal(value: unknown) {
  if (typeof value !== "string" || !/^(0|[1-9][0-9]{0,19})$/.test(value) || BigInt(value) >= 1n << 64n) stale("Invalid paged checkpoint integer");
  return BigInt(value);
}

function payload(context: PageContext, generation: bigint, previousDigest: string | null, progress: PageProgress) {
  const { root, nextPosition, retrievedRecords, verifiedRecords, readyRecords, disputedRecords } = progress;
  return JSON.stringify([
    "THPC/2",
    context.contextHash,
    String(generation),
    previousDigest,
    root,
    String(nextPosition),
    String(retrievedRecords),
    String(verifiedRecords),
    String(readyRecords),
    String(disputedRecords),
  ]);
}

function decode(context: PageContext, text: string, digest: string): PagedCheckpoint {
  let row;
  try {
    row = JSON.parse(text);
  } catch {
    stale("Malformed paged checkpoint");
  }
  if (!Array.isArray(row) || row[0] !== "THPC/2") throw new HistoryError("UNSUPPORTED_SCHEMA", "Expected a v2 paged checkpoint");
  const generation = decimal(row[2]),
    previousDigest = row[3],
    root = row[4];
  if (!generation || (generation === 1n ? previousDigest !== null : !isDigest(previousDigest)) || (root !== null && !isDigest(root)))
    stale("Invalid paged checkpoint lineage");
  const { partitionStart, partitionEndExclusive, partitionId } = context.layout;
  const nextPosition = decimal(row[5]),
    retrievedRecords = decimal(row[6]),
    verifiedRecords = decimal(row[7]),
    readyRecords = decimal(row[8]),
    disputedRecords = decimal(row[9]);
  const total = partitionEndExclusive - partitionStart;
  if (
    (root === null) !== (retrievedRecords === 0n) ||
    retrievedRecords > total ||
    verifiedRecords + disputedRecords > retrievedRecords ||
    readyRecords > verifiedRecords ||
    nextPosition < partitionStart ||
    nextPosition > partitionStart + readyRecords ||
    (readyRecords === total) !== (nextPosition === partitionEndExclusive)
  )
    stale("Invalid paged recovery counts");
  const head = Object.freeze({
    schemaVersion: 2 as const,
    partitionId,
    contextHash: context.contextHash,
    generation,
    previousDigest,
    digest,
    root,
    nextPosition,
    retrievedRecords,
    verifiedRecords,
    readyRecords,
    disputedRecords,
  });
  if (payload(context, generation, previousDigest, head) !== text) stale("Changed context or noncanonical paged checkpoint");
  return head;
}

export async function pageHeads(context: PageContext) {
  const { store, layout, limits } = context;
  const slots = copySlots(await store.load(layout.partitionId, limits.maxCheckpointBytes), limits.maxCheckpointBytes);
  const valid: PagedCheckpoint[] = [];
  let damaged = false;
  for (const slot of [0, 1] as const) {
    const bytes = slots[slot];
    if (bytes === null) continue;
    const envelope = await openCoverageEnvelope(bytes, limits);
    if (!envelope) {
      damaged = true;
      continue;
    }
    const head = decode(context, envelope.payload, envelope.digest);
    if (Number((head.generation - 1n) % 2n) !== slot) stale("Paged checkpoint in wrong slot");
    valid.push(head);
  }
  if (!valid.length && damaged) stale("No valid paged checkpoint");
  valid.sort((a, b) => (a.generation < b.generation ? -1 : 1));
  if (valid.length === 2) {
    const [before, after] = valid as [PagedCheckpoint, PagedCheckpoint];
    if (
      after.previousDigest !== before.digest ||
      after.generation !== before.generation + 1n ||
      after.retrievedRecords < before.retrievedRecords ||
      after.disputedRecords < before.disputedRecords
    )
      stale("Broken paged checkpoint lineage");
  }
  return { slots, valid, damaged, head: valid.at(-1) ?? null };
}

export async function commitPages(context: PageContext, prior: PagedCheckpoint | null, progress: PageProgress, read: HistoricalReadOptions) {
  const { slots, head } = await pageHeads(context);
  if (read.abortSignal?.aborted) throw new HistoryError("ABORTED", "Paged publication cancelled");
  if (prior && prior.root === progress.root) {
    if (head?.digest !== prior.digest) stale("Stale paged replay");
    return prior;
  }
  const generation = (prior?.generation ?? 0n) + 1n;
  const text = payload(context, generation, prior?.digest ?? null, progress);
  const { digest, bytes } = await sealCoverageEnvelope(text, context.limits);
  const next = decode(context, text, digest);
  // A lost acknowledgement may leave the exact candidate already published.
  if (head?.digest !== digest && head?.digest !== prior?.digest) stale("Stale paged writer");
  if (context.pages.maintenanceEpoch?.() !== context.epoch) stale("Reopen paged session after reclamation");
  await checkChanges(context, prior?.root ?? null, progress.root, read);
  if (head?.digest === digest) {
    if ((await pageHeads(context)).head?.digest !== digest) stale("Checkpoint advanced while confirming publication");
    return head;
  }
  if (read.abortSignal?.aborted) throw new HistoryError("ABORTED", "Paged publication cancelled");
  if (context.pages.maintenanceEpoch?.() !== context.epoch) stale("Reopen paged session after reclamation");
  await publishSlot(context.store, {
    partitionId: next.partitionId,
    maxBytes: context.limits.maxCheckpointBytes,
    expected: slots,
    slot: Number((generation - 1n) % 2n) as 0 | 1,
    bytes,
  });
  return next;
}
