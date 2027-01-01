import { expect, it, vi } from "vitest";
import { createVerificationPolicy, encodeHistoricalRecord } from "../src/index.js";
import { reconstructGlobalMerkle as rebuild, type SavedGlobalFrontier } from "../src/reconstructionApi.js";
import { coordinated, signed } from "./global-merkle-fixture.js";
import { error, scope } from "./coverage-fixture.js";
import { fixture } from "./import-fixture.js";
import { tree, records } from "./bundle-fixture.js";
import { signaturePolicy } from "./cursor-fixture.js";

it.each(["metadata", "removed", "swapped", "duplicate", "wrong partition", "oversized"])("rejects a %s frame even at partition boundaries", async (kind) => {
  const f = await coordinated({ count: 3 });
  const source = {
    ...f.source,
    readPartitionFrame(id: number, p: bigint) {
      if (p !== 5n) return f.frames[Number(p)]!;
      expect(id).toBe(1);
      if (kind === "removed") return null;
      if (kind === "oversized") return new Uint8Array((1 << 20) + 1);
      if (kind === "metadata") return encodeHistoricalRecord({ ...signed[5]!, executionMetadataBytes: Uint8Array.of(2) });
      return f.frames[kind === "duplicate" ? 4 : kind === "swapped" ? 6 : 11]!;
    },
  };
  await expect(rebuild(source, f.pins)).rejects.toThrowError(
    error(
      kind === "removed"
        ? "MISSING_EVIDENCE"
        : kind === "oversized"
          ? "LIMIT_EXCEEDED"
          : kind === "duplicate"
            ? "CONFLICTING_EVIDENCE"
            : "ARCHIVE_INTEGRITY_MISMATCH",
    ),
  );
});
it.each(["root", "count", "scope", "manifest", "tree", "policy", "snapshot", "catalog"])("refuses an unrelated %s pin", async (field) => {
  const f = await coordinated();
  const bad = "7".repeat(64);
  const root = { ...f.pins.expectedRoot };
  if (field === "count") root.leafCount--;
  if (field === "root") root.hash = bad;
  if (field === "tree") root.treeId = "changed";
  const pins = {
    ...f.pins,
    expectedRoot: root,
    ...(field === "scope"
      ? { policy: createVerificationPolicy({ ...scope, endSlotExclusive: 14n }) }
      : field === "manifest"
        ? { manifestDigest: bad }
        : field === "policy"
          ? { policy: createVerificationPolicy(scope) }
          : field === "catalog"
            ? { catalogDigest: bad }
            : {}),
  };
  await expect(rebuild(field === "snapshot" ? { ...f.source, progressDigest: bad } : f.source, pins)).rejects.toThrowError(
    expect.objectContaining({ name: "HistoryError" }),
  );
  if (field !== "root" && field !== "count") expect(f.reads).toEqual([]);
});
it("requires ready records even when archived bytes match the trusted tree", async () => {
  const f = await coordinated({ policy: createVerificationPolicy(scope) });
  await expect(rebuild(f.source, f.pins)).rejects.toThrowError(error("MISSING_EVIDENCE"));
  expect(f.reads).toEqual([]);
});
it("rejects disputed partition evidence and refuses a stale pre-dispute snapshot", async () => {
  const f = await coordinated();
  await f.c.processPartition(0, [{ ...signed[0]!, executionMetadataBytes: Uint8Array.of(1) }]);
  await expect(rebuild(f.source, f.pins)).rejects.toThrowError(error("STALE_CHECKPOINT"));
  const after = await f.c.commitReconstructionProgress();
  await expect(rebuild({ ...f.source, progressDigest: after.digest }, f.pins)).rejects.toThrowError(error("CONFLICTING_EVIDENCE"));
});
it("detects a changed generation in an earlier partition before reporting success", async () => {
  const f = await coordinated();
  const source = {
    ...f.source,
    async readPartitionFrame(id: number, p: bigint) {
      if (p === 12n) await f.c.processPartition(0, [{ ...signed[0]!, executionMetadataBytes: Uint8Array.of(2) }]);
      return f.source.readPartitionFrame(id, p);
    },
  };
  await expect(rebuild(source, f.pins)).rejects.toThrowError(error("STALE_CHECKPOINT"));
});
it.each(["damaged", "wrong digest", "truncated", "changed prefix", "new layout", "new policy"])("rejects %s on frontier recovery", async (kind) => {
  const f = await coordinated();
  const pins = { ...f.pins, verificationLimits: { maxBatchRecords: 3 } };
  const paused = await rebuild(f.source, pins, { maxBatches: 1 });
  const bytes = paused.bytes.slice();
  if (kind === "damaged") bytes[8] = 0;
  if (kind === "changed prefix") f.frames[0]!.fill(0);
  const resume = { bytes: kind === "truncated" ? bytes.slice(0, -1) : bytes, digest: kind === "wrong digest" ? "0".repeat(64) : paused.checkpoint.digest };
  const changed = kind === "new layout" ? await coordinated({ count: 10 }) : f;
  await expect(rebuild(changed.source, kind === "new policy" ? { ...pins, policy: createVerificationPolicy(scope) } : pins, { resume })).rejects.toThrowError(
    expect.objectContaining({ name: "HistoryError" }),
  );
});
it("continues from independently retained bytes after checkpoint acknowledgement loss", async () => {
  const f = await coordinated();
  const pins = { ...f.pins, verificationLimits: { maxBatchRecords: 2 } };
  let saved: SavedGlobalFrontier | undefined;
  await expect(
    rebuild(f.source, pins, {
      onCheckpoint(cp, bytes) {
        if (cp.generation === 2n) {
          saved = { bytes, digest: cp.digest };
          throw Error("lost ack");
        }
      },
    }),
  ).rejects.toThrow("lost ack");
  expect(saved).toBeDefined();
  const writes: bigint[] = [];
  const result = await rebuild(f.source, pins, {
    resume: saved!,
    onCheckpoint(cp, bytes) {
      writes.push(cp.generation);
      bytes.fill(0);
    },
  });
  expect(writes).toEqual([3n, 4n, 5n, 6n, 7n]);
  expect(result).toEqual(await rebuild(f.source, pins));
});
it.each(["abort", "checkpoint cap", "invalid batch"])("stops on %s before final publication", async (kind) => {
  const f = await coordinated();
  const onCheckpoint = vi.fn();
  const control = new AbortController();
  const source = {
    ...f.source,
    readPartitionFrame(id: number, p: bigint) {
      if (kind === "abort") control.abort();
      return f.source.readPartitionFrame(id, p);
    },
  };
  await expect(
    rebuild(
      source,
      { ...f.pins, verificationLimits: kind === "checkpoint cap" ? { maxCheckpointBytes: 50 } : {} },
      { abortSignal: control.signal, onCheckpoint, maxBatches: kind === "invalid batch" ? 0 : 1 },
    ),
  ).rejects.toThrowError(error(kind === "abort" ? "ABORTED" : kind === "checkpoint cap" ? "LIMIT_EXCEEDED" : "INVALID_LIMIT"));
  expect(onCheckpoint).not.toHaveBeenCalled();
});
it.each(["unpublished", "changed prefix", "extra frame", "missing frame", "reordered"])("rejects an archive with %s", async (kind) => {
  const f = await fixture();
  const imported = await f.run(kind === "unpublished" ? { maxBatches: 1 } : {});
  const source = { archive: f.store, coverage: tree.coverage };
  const pins = {
    schemaVersion: 1 as const,
    policy: signaturePolicy,
    expectedRoot: f.root,
    catalogDigest: null,
    manifestDigest: imported.checkpoint.manifestDigest,
    verificationLimits: { maxBatchRecords: 2 },
  };
  if (kind === "changed prefix") {
    const paused = await rebuild(source, pins, { maxBatches: 1 });
    f.frames[0] = encodeHistoricalRecord({ ...records[0]!, executionMetadataBytes: Uint8Array.of(1) });
    await expect(rebuild(source, pins, { resume: { bytes: paused.bytes, digest: paused.checkpoint.digest } })).rejects.toThrowError(error("STALE_CHECKPOINT"));
    return;
  }
  if (kind === "extra frame") f.frames.push(f.frames[0]!);
  if (kind === "missing frame") f.frames.pop();
  if (kind === "reordered") f.frames.reverse();
  await expect(rebuild(source, pins)).rejects.toThrowError(
    error(kind === "reordered" ? "CONFLICTING_EVIDENCE" : kind === "extra frame" ? "ARCHIVE_INTEGRITY_MISMATCH" : "MISSING_EVIDENCE"),
  );
});
