import { pageContext, type PagedStorage } from "./checkpointDirectory.js";
import { pageHeads, type PagedCheckpoint } from "./pageCommit.js";
import type { Coverage } from "./coverage.js";
import type { CoverageCheckpoint } from "./coverageCheckpoint.js";
import { hashList } from "./digest.js";
import { HistoryError } from "./errors.js";
import { CoveragePersistence } from "./persistence.js";
import type { RecoveryOptions } from "./recoverySession.js";
import type { HistoricalReadOptions } from "./rpc.js";

export interface PartitionHead {
  readonly partitionId: number;
  readonly generation: bigint;
  readonly digest: string;
}

/** A compact commitment to the ordered set of durable P1 heads.
 * The empty cursor operation binds the layout, manifest, trust and policy
 * even before the first partition has been written. */
export interface PartitionSnapshot {
  readonly schemaVersion: 1;
  readonly contextHash: string;
  readonly manifestDigest: string;
  readonly heads: readonly PartitionHead[];
  readonly digest: string;
}

export function checkRead({ abortSignal }: HistoricalReadOptions) {
  if (abortSignal?.aborted) throw new HistoryError("ABORTED", "Partition reconstruction cancelled");
}

type Head = CoverageCheckpoint | PagedCheckpoint;
export function reference(head: Head): PartitionHead {
  if (head.schemaVersion === 2) return Object.freeze({ partitionId: head.partitionId, generation: head.generation, digest: head.digest });
  return Object.freeze({ partitionId: head.cursor.partitionId, generation: head.generation, digest: head.digest });
}

export function matches(head: Head | null, ref: PartitionHead | undefined) {
  return head === null
    ? ref === undefined
    : reference(head).partitionId === ref?.partitionId && head.generation === ref.generation && head.digest === ref.digest;
}

export type CoordinatorOptions = Omit<RecoveryOptions, "partitionId">;

export type PagedCoordinatorOptions = CoordinatorOptions & { readonly paged: PagedStorage };
export type PartitionOptions = CoordinatorOptions & { readonly paged?: PagedStorage };
export async function readHead(tracker: Coverage, options: PartitionOptions, partitionId: number) {
  if (options.paged) return (await pageHeads(await pageContext(tracker, { ...options, paged: options.paged, partitionId }))).head;
  return new CoveragePersistence(tracker, { ...options, partitionId }, options.store).load();
}

// Read one pair of bounded checkpoint slots at a time. Omitted IDs are
// explicitly unwritten. A changed or missing head invalidates the snapshot.
export async function collectHeads(
  nonempty: number,
  context: { operationId: string; manifestDigest: string },
  read: HistoricalReadOptions,
  load: (id: number) => Promise<Head | null>,
): Promise<PartitionSnapshot> {
  const heads: PartitionHead[] = [];
  for (let id = 0; id < nonempty; id++) {
    checkRead(read);
    const current = await load(id);
    if (current) heads.push(reference(current));
  }
  function* fields() {
    yield context.operationId;
    for (const head of heads) yield [head.partitionId, head.generation, head.digest];
  }
  const digest = await hashList("THCV/partitions/1", fields(), () => checkRead(read));
  checkRead(read);
  return Object.freeze({ schemaVersion: 1, contextHash: context.operationId, manifestDigest: context.manifestDigest, heads: Object.freeze(heads), digest });
}
