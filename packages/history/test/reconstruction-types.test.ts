import { expect, expectTypeOf, it } from "vitest";
import { computeMerkleRoot, createVerificationPolicy, resolveExpectedCoverage, validateManifest, type VerificationResult } from "../src/index.js";
import { createCoverage, applyVerificationResult } from "../src/coverage.js";
import { createCoverageCursor } from "../src/recoveryApi.js";
import {
  validateReconstructionOptions,
  type ReconstructionCheckpoint,
  type ReconstructionOptions,
  type ReconstructionReceipt,
  type ReconstructionSource,
  type ReconstructionStatus,
  type ReconstructionSummary,
} from "../src/reconstructionApi.js";
import { error, range, scope } from "./coverage-fixture.js";

const policy = createVerificationPolicy(scope);
const root = computeMerkleRoot([], { treeId: "standalone", scope });

async function options(): Promise<ReconstructionOptions> {
  return { schemaVersion: 1, policy, expectedRoot: await root, manifestDigest: null, catalogDigest: null };
}

it("distinguishes reconstructed bytes from verified coverage", () => {
  expectTypeOf<ReconstructionStatus>().toEqualTypeOf<
    "created" | "importing" | "verifying" | "paused" | "incomplete" | "disputed" | "reconstructed" | "verified" | "failed"
  >();
  type Verified = Extract<ReconstructionSummary, { status: "verified" }>;
  expectTypeOf<Verified["remainingRecords"]>().toEqualTypeOf<0n>();
  expectTypeOf<Verified["missingRecords"]>().toEqualTypeOf<0n>();
  expectTypeOf<Verified["disputedRecords"]>().toEqualTypeOf<0n>();
  expectTypeOf<Verified["expectedRecords"]>().toEqualTypeOf<bigint>();
  expectTypeOf<Extract<ReconstructionSummary, { status: "reconstructed" }>["expectedRecords"]>().toEqualTypeOf<bigint | null>();
  expectTypeOf<Extract<ReconstructionSummary, { expectedRecords: null }>["remainingRecords"]>().toEqualTypeOf<null>();
});

it("keeps a portable claim separate from live verification evidence", () => {
  expectTypeOf<ReconstructionReceipt>().not.toExtend<VerificationResult>();
  expectTypeOf<ReconstructionReceipt>().not.toExtend<Parameters<typeof applyVerificationResult>[2]>();
  expectTypeOf<ReconstructionReceipt>().not.toHaveProperty("authorized");
  expectTypeOf<ReconstructionCheckpoint["generation"]>().toEqualTypeOf<bigint>();
  expectTypeOf<ReconstructionCheckpoint["previousDigest"]>().toEqualTypeOf<string | null>();
});

it("allows absolute bigint offsets only on seekable sources", () => {
  type Seekable = Extract<ReconstructionSource, { seekable: true }>;
  type Sequential = Extract<ReconstructionSource, { seekable: false }>;
  expectTypeOf<Parameters<Seekable["openPart"]>[1]>().toEqualTypeOf<bigint>();
  expectTypeOf<bigint>().not.toExtend<Parameters<Sequential["openPart"]>[1]>();
});

it("snapshots the host's root, policy and budgets before awaiting the context hash", async () => {
  const input = structuredClone({ ...(await options()), limits: { maxActiveImports: 2 }, verificationLimits: { maxBatchRecords: 25 } });
  const pending = validateReconstructionOptions(input);
  Object.assign(input.expectedRoot, { hash: "0".repeat(64) });
  Object.assign(input.policy.scope, { startSlot: 11n });
  input.limits.maxActiveImports = 3;
  input.verificationLimits.maxBatchRecords = 99;
  const saved = await pending;
  expect(saved).toMatchObject({ ...(await options()), limits: { maxActiveImports: 2 }, verificationLimits: { maxBatchRecords: 25 } });
  for (const object of [saved, saved.expectedRoot, saved.policy, saved.policy.scope, saved.limits, saved.verificationLimits])
    expect(Object.isFrozen(object)).toBe(true);
});

it("accepts a manifest-bound THMR root with its original P1 cursor digest", async () => {
  const manifest = validateManifest({ schemaVersion: 1, manifestRef: "empty", scope, expectedRecords: 0n, ranges: [range(10, "verified-empty", 0n)] });
  const coverage = resolveExpectedCoverage(manifest, () => true);
  const { manifestDigest } = await createCoverageCursor(createCoverage(coverage), { partitionCount: 1, partitionId: 0, evidenceRef: "test" });
  const expectedRoot = await computeMerkleRoot([], { treeId: "indexed", scope, coverage });
  const input = { ...(await options()), expectedRoot, manifestDigest, catalogDigest: "b".repeat(64) };
  expect((await validateReconstructionOptions(input)).expectedRoot).toEqual(expectedRoot);
  await expect(validateReconstructionOptions({ ...input, manifestDigest: null })).rejects.toThrowError(error("ARCHIVE_INTEGRITY_MISMATCH"));
});

it.each([0, -1, "1", null, undefined, 1.5])("rejects malformed schema version %s", async (schemaVersion) => {
  await expect(validateReconstructionOptions({ ...(await options()), schemaVersion })).rejects.toThrowError(error("INVALID_RECONSTRUCTION"));
});

it("rejects a future schema before accessing source or policy", async () => {
  await expect(validateReconstructionOptions({ schemaVersion: 2 })).rejects.toMatchObject({ code: "UNSUPPORTED_SCHEMA", details: { version: 2 } });
});

it.each([{ catalogDigest: "" }, { manifestDigest: "A".repeat(64) }, { catalogDigest: undefined }, { manifestDigest: 0 }, { trusted: true }])(
  "rejects missing or malformed pins and unexpected fields %#",
  async (change) => {
    await expect(validateReconstructionOptions({ ...(await options()), ...change })).rejects.toThrowError(error("INVALID_RECONSTRUCTION"));
  },
);

it("rejects a substituted scope even if the tree ID and leaf count match", async () => {
  const changed = createVerificationPolicy({ ...scope, endSlotExclusive: 12n });
  await expect(validateReconstructionOptions({ ...(await options()), policy: changed })).rejects.toThrowError(error("ARCHIVE_INTEGRITY_MISMATCH"));
});

it("never invokes an accessor while reading pins", async () => {
  const expectedRoot = Object.defineProperty({ ...(await root) }, "hash", {
    get: () => {
      throw new Error("unexpected accessor");
    },
  });
  await expect(validateReconstructionOptions({ ...(await options()), expectedRoot })).rejects.toThrowError(error("INVALID_RECONSTRUCTION"));
});

it.each([{ algorithm: "unknown" }, { leafCount: 1n << 64n }, { leafCount: -1n }, { leafCount: 1 }, { hash: "invalid" }])(
  "rejects an incompatible root %#",
  async (change) => {
    await expect(validateReconstructionOptions({ ...(await options()), expectedRoot: { ...(await root), ...change } })).rejects.toThrowError(
      error("ARCHIVE_INTEGRITY_MISMATCH"),
    );
  },
);
