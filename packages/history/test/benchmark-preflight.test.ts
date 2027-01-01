import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { assertDiskSpace, estimateStorage } from "../bench/preflight.mjs";
import { startMetrics } from "../bench/metrics.mjs";

const input = { positions: 300_000_000, partitions: 10000, percent: 90, pattern: "mixed" };
const storage = { bytesPerRecord: 1024, fixedBytes: 1000, temporaryBytes: 5000 };

it("charges all retained records, fixed costs, peak temporary disk and reserved space exactly once", () => {
  const estimate = estimateStorage(input, storage, 100n);
  expect(estimate).toEqual({ recordBytes: 307200000000n, peakDiskBytes: 307200006000n, requiredFreeBytes: 307200006100n });
  expect(estimateStorage({ ...input, percent: 0 }, storage, 100)).toEqual(estimate);
  assertDiskSpace(estimate.requiredFreeBytes, 307200006100n);
  expect(() => assertDiskSpace(estimate.requiredFreeBytes, 307200006099n)).toThrowError(
    expect.objectContaining({
      code: "LIMIT_EXCEEDED",
      details: { field: "requiredFreeBytes", actual: 307200006100n, availableBytes: 307200006099n },
    }),
  );
});

it("keeps products beyond the safe integer range exact", () => {
  const large = estimateStorage(input, { ...storage, bytesPerRecord: Number.MAX_SAFE_INTEGER }, 1);
  expect(large.requiredFreeBytes).toEqual(BigInt(Number.MAX_SAFE_INTEGER) * 300000000n + 6001n);
  expect(() => assertDiskSpace(large.requiredFreeBytes, large.requiredFreeBytes - 1n)).toThrow();
});

it.each([-1, -1n, 1.1, NaN, Infinity, 2 ** 53, "1", null, undefined])("rejects invalid byte declarations %s", (value) => {
  expect(() => estimateStorage(input, { ...storage, temporaryBytes: value }, 100)).toThrow();
  expect(() => assertDiskSpace(10n, value)).toThrow();
});

it("rejects incomplete estimates and unknown storage fields", () => {
  for (const item of [{}, { ...storage, bytesPerRecord: 0 }, { ...storage, otherBytes: 10 }]) expect(() => estimateStorage(input, item, 1)).toThrow();
  expect(() => estimateStorage(input, storage, 0)).toThrow();
});

it("enforces process memory separately from buffer budgets", () => {
  expect(() => startMetrics(1)).toThrowError(expect.objectContaining({ code: "LIMIT_EXCEEDED", details: expect.objectContaining({ field: "maxRssBytes" }) }));
  expect(() => startMetrics(NaN)).toThrow();
});

const directory = fileURLToPath(new URL("../bench/", import.meta.url));
function run(...args: string[]) {
  const result = spawnSync(
    process.execPath,
    [
      "preflight.mjs",
      "--directory",
      directory,
      "--profile",
      "512",
      "--positions",
      "1000000",
      "--fixed-bytes",
      "0",
      "--temporary-bytes",
      "20",
      "--reserve-bytes",
      "100",
      ...args,
    ],
    { cwd: directory, encoding: "utf8", timeout: 10000 },
  );
  if (result.error) throw result.error;
  return result;
}

it("emits a versioned read-only preflight with distinct measurements and estimates", () => {
  const before = readdirSync(directory);
  const result = run("--bytes-per-record", "1");
  expect(result.status, result.stderr).toBe(0);
  const report = JSON.parse(result.stdout);
  expect(report).toMatchObject({
    schemaVersion: 1,
    kind: "storage-preflight",
    profile: { profileMiB: 512 },
    workload: { positions: 1000000 },
    environment: { node: process.version, platform: process.platform, arch: process.arch },
    assumptions: { bytesPerRecord: 1, fixedBytes: 0, temporaryBytes: 20 },
    estimated: { recordBytes: "1000000", peakDiskBytes: "1000020", requiredFreeBytes: "1000120" },
  });
  expect(BigInt(report.measured.availableBytes)).toBeGreaterThanOrEqual(1000120n);
  expect(report.measured.peakRssBytes).toBeGreaterThan(0);
  expect(report.measured.elapsedMs).toBeGreaterThanOrEqual(0);
  expect(report.measured.cpuMs).toBeGreaterThanOrEqual(0);
  expect(report.measured).not.toHaveProperty("recordBytes");
  expect(readdirSync(directory)).toEqual(before);
});

it("fails closed before dataset creation on insufficient disk or invalid arguments", () => {
  const before = readdirSync(directory);
  const failed = run("--bytes-per-record", String(Number.MAX_SAFE_INTEGER));
  expect(failed.status).toBe(1);
  expect(failed.stdout).toBe("");
  expect(JSON.parse(failed.stderr)).toMatchObject({ code: "LIMIT_EXCEEDED", details: { field: "requiredFreeBytes" } });
  for (const args of [[], ["--bytes-per-record", "1e5"], ["--bytes-per-record", "1", "--unknown"]]) {
    const invalid = run(...args);
    expect(invalid.status).toBe(1);
    expect(invalid.stdout).toBe("");
  }
  expect(readdirSync(directory)).toEqual(before);
});
