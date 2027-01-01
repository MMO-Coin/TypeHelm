import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHistoricalProviderSet, createVerificationPolicy, encodeHistoricalRecord } from "@typehelm/history";
import { createMemoryCoverageStore } from "@typehelm/history/recovery";
import {
  compareReconstructionReceipts,
  createReconstructionCoordinator,
  encodeReconstructionReceipt,
  exportReconstructionReceipt,
  listReconstructionDifferences,
  verifyReconstructionReceipt,
} from "@typehelm/history/reconstruction";
import { buildExample, fixtureReader } from "./archive.ts";

const dir = mkdtempSync(join(tmpdir(), "typehelm-compare-"));
try {
  const { root, records, coverage } = await buildExample(dir);
  const policy = createVerificationPolicy(coverage.scope);
  // The readers simulate independent sources using one local test block.
  async function observe(observerRef: string, disagree = false) {
    const providerSet = createHistoricalProviderSet(
      new Map([
        [fixtureReader("a"), "one"],
        [fixtureReader("b", disagree), "two"],
      ]),
    );
    const partitions = { partitionCount: 1, policy, providerSet, store: createMemoryCoverageStore(), evidenceRef: observerRef };
    const coordinator = await createReconstructionCoordinator(coverage, partitions);
    try {
      const observations = await providerSet.readSlot(coverage.scope.startSlot);
      await coordinator.processPartition(
        0,
        records.map((record) => ({ record, observations })),
      );
      const progress = await coordinator.commitReconstructionProgress();
      const source = {
        coverage,
        partitions,
        progressDigest: progress.digest,
        readPartitionFrame: (_: number, p: bigint) => encodeHistoricalRecord(records[Number(p)]!),
      };
      const pins = { schemaVersion: 1 as const, policy, expectedRoot: root, manifestDigest: progress.manifestDigest, catalogDigest: null };
      const receipt = await encodeReconstructionReceipt(await exportReconstructionReceipt(source, pins, { observerRef, evidenceRef: observerRef }));
      return { pins, source, receipt };
    } finally {
      coordinator.close();
    }
  }
  const east = await observe("east");
  const west = await observe("west");
  const other = await observe("third", true);
  const agreement = await compareReconstructionReceipts(east.receipt, west.receipt);
  assert.equal(agreement.status, "matched");
  const replay = await verifyReconstructionReceipt(east.receipt, west.pins, west.source);
  assert.equal(replay.localSummary.status, "verified");
  const conflict = await compareReconstructionReceipts(east.receipt, other.receipt);
  assert.equal(conflict.status, "evidence-conflict");
  // Locating the difference requires the underlying frames and checkpoints.
  const detail = await listReconstructionDifferences(east, other, { maxDifferences: 1 });
  assert.equal(detail.totalDifferences, 1n);
  const difference = detail.differences[0]!;
  assert.equal(difference.position, 1n);
  console.log(
    JSON.stringify({
      agreement: agreement.status,
      localReplay: replay.localSummary.status,
      conflict: conflict.status,
      rootsMatch: conflict.rootsMatch,
      position: String(difference.position),
      reasons: difference.reasons,
    }),
  );
} finally {
  rmSync(dir, { recursive: true, force: true });
}
