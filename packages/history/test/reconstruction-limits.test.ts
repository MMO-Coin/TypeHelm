import { expect, it } from "vitest";
import { defaultVerificationLimits, resolveVerificationLimits } from "../src/index.js";
import { streamingProfiles } from "../src/recoveryApi.js";
import {
  assertReconstructionBudget,
  assertReconstructionLimit,
  defaultReconstructionLimits,
  resolveReconstructionLimits,
  type ReconstructionBuffers,
  type ReconstructionLimit,
  type ReconstructionLimits,
} from "../src/reconstructionApi.js";

const MiB = 1024 * 1024;
const invalid = expect.objectContaining({ code: "INVALID_LIMIT" });
const malformed = expect.objectContaining({ code: "INVALID_RECORD" });
const exceeded = (field: string) => expect.objectContaining({ code: "LIMIT_EXCEEDED", details: expect.objectContaining({ field }) });

it("freezes the eight independent reconstruction caps without extending verification settings", () => {
  const overrides = { maxPendingBatches: 1 };
  const limits = resolveReconstructionLimits(overrides);
  overrides.maxPendingBatches++;
  expect(limits.maxPendingBatches).toBe(1);
  expect(defaultReconstructionLimits).toEqual({
    maxCatalogBytes: MiB,
    maxManifestPageBytes: MiB,
    maxActiveManifestPages: 2,
    maxArchiveParts: 10_000,
    maxActiveImports: 1,
    maxPendingBatches: 2,
    maxReceiptBytes: MiB / 4,
    maxUnresolvedRanges: 65_536,
  });
  expect(Object.isFrozen(defaultReconstructionLimits)).toBe(true);
  expect(Object.isFrozen(limits)).toBe(true);
  expect(defaultVerificationLimits).not.toHaveProperty("maxPendingBatches");
  for (const profile of Object.values(streamingProfiles)) expect(resolveReconstructionLimits({}, profile)).toEqual(defaultReconstructionLimits);
});

it.each(Object.keys(defaultReconstructionLimits) as ReconstructionLimit[])("enforces the inclusive %s budget before allocation", (field) => {
  const cap = defaultReconstructionLimits[field];
  assertReconstructionLimit(field, 0);
  assertReconstructionLimit(field, cap);
  assertReconstructionLimit(field, BigInt(cap));
  expect(() => assertReconstructionLimit(field, cap + 1)).toThrowError(exceeded(field));
  expect(() => resolveReconstructionLimits({ [field]: 0 })).toThrowError(invalid);
});

it("preserves full precision for declared u64 sizes", () => {
  const actual = (1n << 64n) - 1n;
  expect(() => assertReconstructionLimit("maxCatalogBytes", actual)).toThrowError(
    expect.objectContaining({ code: "LIMIT_EXCEEDED", details: { field: "maxCatalogBytes", actual, allowed: MiB } }),
  );
});

it.each([-1, 0.5, NaN, Infinity, 2 ** 53, -1n, "1", null, undefined])("rejects malformed sizes and caps (%s)", (value) => {
  expect(() => resolveReconstructionLimits({ maxReceiptBytes: value as number })).toThrowError(invalid);
  expect(() => assertReconstructionLimit("maxReceiptBytes", value as number)).toThrowError(malformed);
});

it("rejects inherited, accessor and unexpected configuration without invoking getters", () => {
  const accessor = Object.defineProperty({}, "maxCatalogBytes", {
    get: () => {
      throw new Error("unexpected getter");
    },
  });
  for (const options of [null, [], { maxIntervals: 4 }, { [Symbol()]: 1 }, JSON.parse('{"__proto__":1}'), Object.create({ maxArchiveParts: 2 }), accessor])
    expect(() => resolveReconstructionLimits(options as ReconstructionLimits)).toThrowError(invalid);
  expect(() => assertReconstructionLimit("constructor" as ReconstructionLimit, 1)).toThrowError(invalid);
  expect(() => assertReconstructionLimit("maxCatalogBytes", 1, accessor as ReconstructionLimits)).toThrowError(invalid);
});

it("checks simultaneous metadata and import reservations using exact products", () => {
  const budget = 4 * MiB + MiB / 4;
  resolveReconstructionLimits({}, { maxInFlightBytes: budget });
  expect(() => resolveReconstructionLimits({}, { maxInFlightBytes: budget - 1 })).toThrowError(invalid);
  expect(() => resolveReconstructionLimits({ maxActiveManifestPages: Number.MAX_SAFE_INTEGER })).toThrowError(invalid);
  expect(() => resolveReconstructionLimits({ maxActiveImports: 2, maxArchiveParts: 1 })).toThrowError(invalid);
  expect(() => resolveReconstructionLimits({}, { maxBatchBytes: 1 })).toThrowError(invalid);
});

const full: ReconstructionBuffers = {
  catalogBytes: MiB,
  manifestPageBytes: [MiB, MiB],
  importBytes: [MiB],
  pendingBatchBytes: [2 * MiB, BigInt(MiB)],
  receiptBytes: MiB / 4,
  otherBytes: (3 * MiB) / 4,
};

it("charges queued batches and other live buffers against one shared ceiling", () => {
  assertReconstructionBudget(full);
  const extra = { ...full, otherBytes: BigInt(full.otherBytes) + 1n };
  expect(() => assertReconstructionBudget(extra)).toThrowError(exceeded("maxInFlightBytes"));
  assertReconstructionBudget(extra, defaultReconstructionLimits, resolveVerificationLimits({ maxInFlightBytes: 8 * MiB + 1 }));
});

it.each([
  [{ manifestPageBytes: [0, 0, 0] }, "maxActiveManifestPages"],
  [{ manifestPageBytes: [MiB + 1] }, "maxManifestPageBytes"],
  [{ importBytes: [1, 1] }, "maxActiveImports"],
  [{ pendingBatchBytes: [1, 1, 1] }, "maxPendingBatches"],
  [{ pendingBatchBytes: [4 * MiB + 1] }, "maxBatchBytes"],
  [{ catalogBytes: MiB + 1 }, "maxCatalogBytes"],
  [{ receiptBytes: MiB / 4 + 1 }, "maxReceiptBytes"],
] as const)("limits each buffer and queue independently %#", (change, field) => {
  expect(() => assertReconstructionBudget({ ...full, ...change })).toThrowError(exceeded(field));
});

it("rejects sparse, negative or missing buffer declarations", () => {
  expect(() => assertReconstructionBudget({ ...full, pendingBatchBytes: Array(2) })).toThrowError(malformed);
  expect(() => assertReconstructionBudget({ ...full, otherBytes: -1n })).toThrowError(malformed);
  expect(() => assertReconstructionBudget({ ...full, importBytes: null } as unknown as ReconstructionBuffers)).toThrowError(malformed);
});

it("rejects unknown buffer categories and accessors without reading them", () => {
  const bad = expect.objectContaining({ code: "INVALID_RECONSTRUCTION" });
  const hostile = Object.defineProperty({ ...full }, "otherBytes", {
    get: () => {
      throw new Error("unexpected accessor");
    },
  });
  expect(() => assertReconstructionBudget(hostile)).toThrowError(bad);
  expect(() => assertReconstructionBudget({ ...full, extraBytes: MiB } as ReconstructionBuffers)).toThrowError(bad);
});
