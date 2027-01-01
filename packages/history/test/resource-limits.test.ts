import { expect, it, vi } from "vitest";
import { encodeHistoricalRecord, resolveExpectedCoverage, resolveVerificationLimits, validateManifest, type VerificationBatch } from "../src/index.js";
import { CoveragePartitions, createCoverage, MissingIntervals } from "../src/coverage.js";
import { CoveragePersistence, createMemoryCoverageStore, readHistoricalRecords, streamingProfiles, verifyHistoricalChunks } from "../src/recoveryApi.js";
import { countedWindow, error, manifest, reader, row } from "./coverage-fixture.js";
import { cursorOptions, signaturePolicy } from "./cursor-fixture.js";

const records = Array.from({ length: 4 }, (_, i) => row(i));
const frames = records.map((r) => encodeHistoricalRecord(r));
const frame = frames[0]!;
const size = frame.length;
const limits = { maxIdentifierBytes: 64, maxRecordBytes: size, maxBatchBytes: 2 * size, maxCheckpointBytes: size, maxInFlightBytes: 3 * size };

it.each([
  [128, 100, 8],
  [256, 250, 16],
  [512, 500, 32],
  [1024, 1000, 64],
  [2048, 2000, 128],
] as const)("runs the %i MiB host profile with a bounded input buffer", async (ram, count, mib) => {
  const profile = streamingProfiles[ram];
  expect(Object.isFrozen(profile)).toBe(true);
  expect(profile).toEqual(resolveVerificationLimits(profile));
  expect(profile.maxInFlightBytes).toBe(mib * 1024 * 1024);
  expect(profile.maxBatchRecords).toBe(count);
  function* source() {
    for (let i = 0; i <= count; i++)
      yield encodeHistoricalRecord({ ...records[0]!, identity: { ...records[0]!.identity, transactionIndex: i }, transactionBytes: Uint8Array.of(0) });
  }
  const sizes = [];
  for await (const batch of verifyHistoricalChunks(source(), signaturePolicy, { limits: profile })) sizes.push(batch.results.length);
  expect(sizes).toEqual([count, 1]);
});

it.each(["identity", "transaction", "metadata"])("rejects a huge declared %s before pulling its body", async (field) => {
  const data = Buffer.from(encodeHistoricalRecord({ ...records[0]!, executionMetadataBytes: new Uint8Array() }));
  const offset = field === "identity" ? 5 : field === "transaction" ? 9 + data.readUInt32LE(5) : size;
  data.writeUInt32LE(0xffffffff, offset);
  let closed = false;
  function* source() {
    try {
      yield data.subarray(0, offset + 4);
      throw new Error("unexpected body pull");
    } finally {
      closed = true;
    }
  }
  await expect(readHistoricalRecords(source()).next()).rejects.toMatchObject({ code: "LIMIT_EXCEEDED", details: { field: "maxRecordBytes" } });
  expect(closed).toBe(true);
});

it("rejects a chunk before copying, even if it contains complete valid frames", async () => {
  const input = Buffer.concat(frames);
  await expect(readHistoricalRecords([input], { maxChunkBytes: size }).next()).rejects.toMatchObject({
    code: "LIMIT_EXCEEDED",
    details: { field: "maxChunkBytes", actual: input.length, allowed: size },
  });
});

it("reserves the reader, handoff buffer and worker before opening a source", () => {
  const open = vi.fn(function* () {
    yield frame;
  });
  const source = { [Symbol.iterator]: open };
  for (const maxChunkBytes of [0, -1, NaN, 1.5, size + 1])
    expect(() => verifyHistoricalChunks(source, signaturePolicy, { limits, maxChunkBytes })).toThrowError(error("INVALID_LIMIT"));
  expect(() => verifyHistoricalChunks(source, signaturePolicy, { limits: { ...limits, maxInFlightBytes: 2 * size } })).toThrowError(error("LIMIT_EXCEEDED"));
  expect(() => readHistoricalRecords(source, { limits: { ...limits, maxBatchBytes: size, maxInFlightBytes: size } })).toThrowError(error("LIMIT_EXCEEDED"));
  expect(open.mock.calls.length).toBe(0);
});

it("charges a pinned observation once, snapshots its array and refuses oversized evidence", async () => {
  const origin = reader("reader", records);
  const observations = [await origin.readSlot(10n)];
  const options = { observations, trustedReaders: new Map([[origin, "group"]]), limits, maxChunkBytes: size };
  expect(() => verifyHistoricalChunks(frames, signaturePolicy, options)).toThrowError(error("LIMIT_EXCEEDED"));
  expect(() =>
    verifyHistoricalChunks(frames, signaturePolicy, { ...options, observations: [...observations, ...observations], maxObservationsPerRecord: 1 }),
  ).toThrowError(error("LIMIT_EXCEEDED"));
  const scan = verifyHistoricalChunks(frames, signaturePolicy, {
    ...options,
    limits: { ...limits, maxInFlightBytes: 3 * size + 4 * records[0]!.transactionBytes.length },
  });
  observations.length = 0;
  for await (const batch of scan) for (const item of batch.results) expect(item.result.inclusion).toBe("verified");
});

it("reduces worker concurrency without changing byte or record boundaries", async () => {
  let peak = 0,
    running = 0;
  const real = globalThis.crypto.subtle;
  vi.stubGlobal("crypto", {
    subtle: {
      importKey: real.importKey.bind(real),
      verify: async (_: unknown, key: CryptoKey, signature: Uint8Array<ArrayBuffer>, message: Uint8Array<ArrayBuffer>) => {
        peak = Math.max(peak, ++running);
        try {
          await new Promise((resolve) => setImmediate(resolve));
          return await real.verify("Ed25519", key, signature, message);
        } finally {
          running--;
        }
      },
    },
  });
  try {
    async function scan(maxInFlightBytes: number, maxConcurrency: number) {
      peak = 0;
      const result: VerificationBatch[] = [];
      for await (const batch of verifyHistoricalChunks(frames, signaturePolicy, {
        maxChunkBytes: size,
        limits: { ...limits, maxInFlightBytes, maxConcurrency },
      }))
        result.push(batch);
      return result;
    }
    const single = await scan(3 * size, 4);
    expect(peak).toBe(1);
    expect(await scan(4 * size, 4)).toEqual(single);
    expect(peak).toBe(2);
    expect(await scan(4 * size, 1)).toEqual(single);
    expect(peak).toBe(1);
  } finally {
    vi.unstubAllGlobals();
  }
});

it("uses one host limit set for verification, pinned segments, fragmentation and checkpoint writes", async () => {
  const shared = resolveVerificationLimits({
    ...streamingProfiles[128],
    maxActivePartitions: 1,
    maxActiveSegments: 1,
    maxIntervals: 1,
    maxCheckpointBytes: 128,
  });
  const cache = new CoveragePartitions(countedWindow(300000n), 2, { limits: shared });
  cache.repack(await cache.read(0, 0n), "bitmap");
  await expect(cache.read(0, 1n)).rejects.toMatchObject({ details: { field: "maxActiveSegments" } });
  await expect(cache.read(1, 0n)).rejects.toMatchObject({ details: { field: "maxActivePartitions" } });
  const gaps = new MissingIntervals(shared);
  gaps.addRange(0n, 4n);
  expect(() => gaps.removeRange(1n, 2n)).toThrowError(error("LIMIT_EXCEEDED"));
  expect(gaps.count()).toBe(4n);
  const expected = resolveExpectedCoverage(validateManifest(manifest([records[0]!]), shared), () => true);
  const tracker = createCoverage(expected, { policy: signaturePolicy });
  const scan = verifyHistoricalChunks([frame], tracker.policy, { limits: shared, coverage: tracker.expected });
  expect((await scan.next()).value.results.length).toBe(1);
  expect((await scan.next()).done).toBe(true);
  const db = new CoveragePersistence(tracker, cursorOptions, createMemoryCoverageStore());
  await expect(db.begin(null)).rejects.toThrowError(error("LIMIT_EXCEEDED"));
  expect(await db.load()).toBeNull();
});
