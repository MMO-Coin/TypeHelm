import { computeMerkleRoot, encodeHistoricalRecord, type HistoricalRecord, type VerificationPolicy } from "../src/index.js";
import { CoveragePartitions } from "../src/coverage.js";
import { createMemoryCoverageStore } from "../src/recoveryApi.js";
import { createReconstructionCoordinator, type ReconstructionOptions } from "../src/reconstructionApi.js";
import { accepted, row, scope, countedWindow } from "./coverage-fixture.js";
import { signaturePolicy } from "./cursor-fixture.js";

export const signed = Array.from({ length: 13 }, (_, i) => row(i));
export async function coordinated({
  records = signed,
  ids = records.map((_, i) => i),
  count = 3,
  order = "reverse",
  batchSize = 4,
  policy = signaturePolicy,
}: { records?: HistoricalRecord[]; ids?: number[]; count?: number; order?: string; batchSize?: number; policy?: VerificationPolicy } = {}) {
  const coverage = records.length ? accepted(records) : countedWindow(0n);
  const tree = { treeId: "portable", scope, coverage };
  const partitions = { partitionCount: count, policy, store: createMemoryCoverageStore(), evidenceRef: "merkle:observer", batchSize };
  const c = await createReconstructionCoordinator(coverage, partitions);
  const layout = new CoveragePartitions(coverage, count);
  const frames = records.map((r) => encodeHistoricalRecord(r));
  const groups = new Map<number, number[]>();
  for (const i of ids) {
    const { partitionId: id } = layout.locate({ manifestRef: "fixture", position: BigInt(i) });
    const group = groups.get(id) ?? [];
    group.push(i);
    groups.set(id, group);
  }
  const pending = [...groups];
  if (order === "reverse") pending.reverse();
  if (order === "even") pending.sort(([a], [b]) => (a % 2) - (b % 2));
  for (const [id, indexes] of pending) {
    const work = indexes.slice().reverse();
    while (work.length)
      await c.processPartition(
        id,
        work.splice(0, batchSize).map((i) => frames[i]!),
      );
  }
  const progress = await c.commitReconstructionProgress();
  const reads: [number, bigint][] = [];
  const source = {
    coverage,
    partitions,
    progressDigest: progress.digest,
    readPartitionFrame(id: number, p: bigint) {
      reads.push([id, p]);
      return frames[Number(p)] ?? null;
    },
  };
  const selected = ids.map((i) => records[i]!);
  const pins: ReconstructionOptions = {
    schemaVersion: 1,
    policy,
    expectedRoot: await computeMerkleRoot(selected, tree),
    manifestDigest: progress.manifestDigest,
    catalogDigest: null,
  };
  return { c, source, pins, progress, selected, tree, reads, frames, records };
}
