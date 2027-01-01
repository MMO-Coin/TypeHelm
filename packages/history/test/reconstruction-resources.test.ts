import { expect, it } from "vitest";
import { encodeHistoricalRecord } from "../src/index.js";
import { streamingProfiles, createMemoryCoverageStore } from "../src/recoveryApi.js";
import {
  assertReconstructionBudget,
  createReconstructionCoordinator,
  importArchiveBundle,
  resolveRecordIdentity,
  defaultReconstructionLimits,
} from "../src/reconstructionApi.js";
import { bundle, records } from "./bundle-fixture.js";
import { error, manifest } from "./coverage-fixture.js";
import { signaturePolicy } from "./cursor-fixture.js";
import { memory } from "./import-fixture.js";
import { fixture as pages } from "./page-fixture.js";

const profiles = [
  [128, 100, 8],
  [256, 250, 16],
  [512, 500, 32],
  [1024, 1000, 64],
  [2048, 2000, 128],
] as const;
const limit = error("LIMIT_EXCEEDED");
it.each(profiles)("charges the full %i MiB profile and rejects one extra byte", (ram, batch, mib) => {
  const profile = streamingProfiles[ram];
  expect(profile).toMatchObject({ maxBatchRecords: batch, maxInFlightBytes: mib * 1024 * 1024 });
  const unit = profile.maxInFlightBytes / 8;
  const buffers = {
    catalogBytes: 4096,
    manifestPageBytes: [8192, 8192],
    receiptBytes: 4096,
    importBytes: [unit],
    pendingBatchBytes: [4 * unit, 2 * unit],
    otherBytes: unit - 24576,
  };
  assertReconstructionBudget(buffers, defaultReconstructionLimits, profile);
  expect(() => assertReconstructionBudget({ ...buffers, otherBytes: buffers.otherBytes + 1 }, defaultReconstructionLimits, profile)).toThrowError(limit);
});

it.each(profiles)("bounds live page and worker reservations for %i MiB", async (ram) => {
  const verificationLimits = { ...streamingProfiles[ram], maxActivePartitions: 1 };
  const f = await pages(manifest(records));
  const paged = await f.open({ verificationLimits, limits: { maxActiveManifestPages: 1 } });
  for (const i of [0, 7, 1, 6, 2, 5, 3, 4]) {
    expect(await resolveRecordIdentity(paged.coverage, { manifestRef: "fixture", position: BigInt(i) })).toEqual(records[i]!.identity);
    expect(paged.stats()).toEqual({ activePages: 1, loadingPages: 0 });
  }
  const c = await createReconstructionCoordinator(paged.coverage, {
    policy: signaturePolicy,
    partitionCount: 2,
    evidenceRef: "resources",
    store: createMemoryCoverageStore(),
  });
  try {
    const frame = encodeHistoricalRecord(records[4]!);
    const first = c.processPartition(0, [encodeHistoricalRecord(records[0]!)]);
    expect(c.getGlobalCoverage().activePartitions).toBe(1);
    await expect(c.processPartition(1, [frame])).rejects.toMatchObject({ code: "LIMIT_EXCEEDED", details: { field: "maxActivePartitions" } });
    await first;
    await c.processPartition(1, [frame]);
    expect(c.getGlobalCoverage()).toMatchObject({ activePartitions: 0, readyRecords: 2n });
  } finally {
    c.close();
  }
});

it.each(["maxArchiveBytes", "maxDecodedArchiveBytes", "maxArchiveRecords"] as const)("checks cumulative %s across parts and resumes", async (field) => {
  const f = await bundle(["prefix-rle", "none"], true);
  const parts = f.built.catalog.parts;
  const exact = {
    maxArchiveBytes: parts.reduce((n, p) => n + p.byteLength, 0n),
    maxDecodedArchiveBytes: parts.reduce((n, p) => n + p.decodedByteLength, 0n),
    maxArchiveRecords: 4n,
  };
  const state = memory();
  const { checkpoint } = await importArchiveBundle(f.source, f.options, state.store, { ...exact, maxBatches: 1 });
  f.opened.length = 0;
  await expect(importArchiveBundle(f.source, f.options, state.store, { ...exact, [field]: exact[field] - 1n })).rejects.toMatchObject({
    code: "LIMIT_EXCEEDED",
    details: { field },
  });
  expect(f.opened).toEqual([]);
  expect(state.visible()).toEqual([]);
  expect(await importArchiveBundle(f.source, f.options, state.store, { ...exact, expectedDigest: checkpoint.digest })).toMatchObject({ status: "published" });
});

it.each(["maxCatalogBytes", "maxManifestPageBytes", "maxArchiveParts", "maxCheckpointBytes", "maxExpansionRatio"] as const)(
  "fails closed at a restrictive %s",
  async (field) => {
    const f = await bundle(["prefix-rle", "none"], true);
    const state = memory();
    const pins = {
      ...f.options,
      ...(field === "maxCheckpointBytes" ? { verificationLimits: { maxCheckpointBytes: 1 } } : field === "maxExpansionRatio" ? {} : { limits: { [field]: 1 } }),
    };
    await expect(importArchiveBundle(f.source, pins, state.store, field === "maxExpansionRatio" ? { maxExpansionRatio: 1 } : {})).rejects.toThrowError(limit);
    expect(state.batches).toHaveLength(0);
    expect(state.visible()).toEqual([]);
  },
);
