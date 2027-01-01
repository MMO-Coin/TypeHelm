import type { PagedRecoverySummary } from "./pagedCheckpoint.js";
import { MissingIntervals } from "./intervals.js";
import { reference, type PartitionHead } from "./partitionHeads.js";
import type { RecoverySummary } from "./recoverySession.js";

export interface GlobalCoverage {
  readonly manifestRef: string;
  readonly partitionCount: number;
  readonly activePartitions: number;
  readonly completedPartitions: number;
  readonly checkpointedPartitions: number;
  readonly expectedRecords: bigint;
  readonly retrievedRecords: bigint;
  readonly readyRecords: bigint;
  readonly missingRecords: bigint;
  readonly disputedRecords: bigint;
  readonly remainingRecords: bigint;
  readonly complete: boolean;
}

type Counts = Pick<RecoverySummary, "retrievedRecords" | "readyRecords" | "disputedRecords">;

// Never retain a partition's findings or pending cursor batch in the global
// index. Only acknowledged heads contribute, and each ID contributes once.
export class PartitionProgress {
  readonly #rows = new Map<number, PartitionHead & Counts>();
  readonly #pending = new MissingIntervals();
  #retrieved = 0n;
  #ready = 0n;
  #disputed = 0n;
  readonly nonempty: number;

  constructor(
    private readonly manifestRef: string,
    private readonly expectedRecords: bigint,
    private readonly partitionCount: number,
  ) {
    this.nonempty = Number(expectedRecords < BigInt(partitionCount) ? expectedRecords : BigInt(partitionCount));
    // CoveragePartitions assigns any empty partitions to the tail.
    this.#pending.addRange(0n, BigInt(this.nonempty));
  }

  head(id: number) {
    return this.#rows.get(id);
  }

  forget(id: number) {
    const before = this.#rows.get(id);
    if (!before) return;
    this.#retrieved -= before.retrievedRecords;
    this.#ready -= before.readyRecords;
    this.#disputed -= before.disputedRecords;
    this.#rows.delete(id);
    this.#pending.addRange(BigInt(id), BigInt(id) + 1n);
  }

  replace(summary: RecoverySummary | PagedRecoverySummary) {
    const { partitionId: id, checkpoint, retrievedRecords, readyRecords, disputedRecords } = summary;
    if (!checkpoint || this.head(id)?.digest === checkpoint.digest) return;
    this.forget(id);
    this.#rows.set(id, { ...reference(checkpoint), retrievedRecords, readyRecords, disputedRecords });
    this.#retrieved += retrievedRecords;
    this.#ready += readyRecords;
    this.#disputed += disputedRecords;
    if (summary.complete) this.#pending.removeRange(BigInt(id), BigInt(id) + 1n);
  }

  incomplete(): readonly number[] {
    const ids: number[] = [];
    for (const ranges of this.#pending.iterate())
      for (const { start, endExclusive } of ranges) for (let i = Number(start); i < Number(endExclusive); i++) ids.push(i);
    return Object.freeze(ids);
  }

  summary(activePartitions: number): GlobalCoverage {
    return Object.freeze({
      manifestRef: this.manifestRef,
      partitionCount: this.partitionCount,
      activePartitions,
      completedPartitions: this.partitionCount - Number(this.#pending.count()),
      checkpointedPartitions: this.#rows.size,
      expectedRecords: this.expectedRecords,
      retrievedRecords: this.#retrieved,
      readyRecords: this.#ready,
      missingRecords: this.expectedRecords - this.#retrieved,
      disputedRecords: this.#disputed,
      remainingRecords: this.expectedRecords - this.#ready,
      complete: !activePartitions && this.#pending.size === 0 && this.#ready === this.expectedRecords && this.#disputed === 0n,
    });
  }
}
