import { expect, it } from "vitest";
import { defaultVerificationLimits } from "../src/limits.js";
import { defaultReconstructionLimits } from "../src/reconstructionLimits.js";
import { streamingProfiles } from "../src/recoveryApi.js";
import { assertScaleBudget, resolveScaleLimits, type ScaleLimits } from "../src/scaleLimits.js";

const MiB = 1024 * 1024;
const invalid = expect.objectContaining({ code: "INVALID_LIMIT" });
const exceeded = (field: string) => expect.objectContaining({ code: "LIMIT_EXCEEDED", details: expect.objectContaining({ field }) });

it.each([128, 256, 512, 1024, 2048] as const)("reuses the %i MiB stream profile and leaves P0-P2 limits unchanged", (ram) => {
  const profile = resolveScaleLimits(ram);
  expect(profile.verification).toBe(streamingProfiles[ram]);
  expect(profile.reconstruction).toEqual(defaultReconstructionLimits);
  expect(profile.maxRssBytes).toBe(ram * MiB);
  expect(profile.limits).toEqual({ maxPhysicalPageBytes: 65536, maxTemporaryBytes: (ram * MiB) / 64, diskReserveBytes: 1024 * MiB });
  expect(Object.isFrozen(profile) && Object.isFrozen(profile.limits)).toBe(true);
  expect(defaultVerificationLimits.maxInFlightBytes).toBe(8 * MiB);
  expect(defaultVerificationLimits.maxBatchRecords).toBe(100);
  expect(defaultReconstructionLimits.maxManifestPageBytes).toBe(MiB);
});

it.each([0, 129, 128.1, 4096, NaN, Infinity, "128", null, {}, Symbol("ram")])("rejects unsupported profile %s", (value) => {
  expect(() => resolveScaleLimits(value as number)).toThrowError(invalid);
});

it("snapshots host overrides and rejects unsafe values, impossible reservations and unknown keys", () => {
  const overrides = { maxPhysicalPageBytes: 4096, maxTemporaryBytes: MiB, diskReserveBytes: 512 };
  const profile = resolveScaleLimits(128, overrides);
  overrides.diskReserveBytes++;
  expect(profile.limits.diskReserveBytes).toBe(512);
  const accessor = Object.defineProperty({}, "diskReserveBytes", {
    get() {
      throw new Error("unexpected getter");
    },
  });
  for (const item of [
    null,
    [],
    accessor,
    Object.create(overrides),
    { maxInFlightBytes: 1 },
    { maxPhysicalPageBytes: MiB + 1 },
    { maxTemporaryBytes: 4 * MiB },
    { diskReserveBytes: 0 },
    { diskReserveBytes: 2 ** 53 },
  ])
    expect(() => resolveScaleLimits(128, item as ScaleLimits)).toThrowError(invalid);
});

it("bounds page and scratch together with all resident buffers at the exact inclusive cap", () => {
  const buffers = { pageBytes: 65536n, temporaryBytes: 2 * MiB, residentBytes: 6 * MiB - 65536 };
  assertScaleBudget(buffers, 128);
  expect(() => assertScaleBudget({ ...buffers, residentBytes: buffers.residentBytes + 1 }, 128)).toThrowError(exceeded("maxInFlightBytes"));
  expect(() => assertScaleBudget({ ...buffers, pageBytes: 65537 }, 128)).toThrowError(exceeded("maxPhysicalPageBytes"));
  expect(() => assertScaleBudget({ ...buffers, temporaryBytes: 2 * MiB + 1 }, 128)).toThrowError(exceeded("maxTemporaryBytes"));
  expect(() => assertScaleBudget(buffers, 128, { maxPhysicalPageBytes: 4096 })).toThrowError(exceeded("maxPhysicalPageBytes"));
  expect(() => assertScaleBudget({ ...buffers, residentBytes: 1n << 64n }, 128)).toThrowError(
    expect.objectContaining({
      details: { field: "maxInFlightBytes", actual: (1n << 64n) + 65536n + BigInt(2 * MiB), allowed: 8 * MiB },
    }),
  );
});

it.each([NaN, Infinity, 2 ** 53, -1n, 0.5, null, "1"])("rejects invalid allocation %s before accounting", (value) => {
  expect(() => assertScaleBudget({ pageBytes: value as number, residentBytes: 0, temporaryBytes: 0 }, 128)).toThrowError(
    expect.objectContaining({ code: "INVALID_RECORD" }),
  );
});
