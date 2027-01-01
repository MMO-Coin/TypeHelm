import { expect, it } from "vitest";
import { createHistoricalProviderSet, decodeHistoricalRecord, encodeHistoricalRecord, verifyHistoricalStream } from "../src/index.js";
import { applyVerificationResult, createCoverage, isCoverageComplete, markRetrieved } from "../src/coverage.js";
import { readHistoricalRecords, verifyHistoricalChunks } from "../src/recoveryApi.js";
import { accepted, error, reader, row } from "./coverage-fixture.js";
import { signaturePolicy } from "./cursor-fixture.js";

async function collect<T>(source: AsyncIterable<T>) {
  const out: T[] = [];
  for await (const item of source) out.push(item);
  return out;
}
const rows = [row(0), { ...row(1), executionMetadataBytes: new Uint8Array() }, { ...row(2), executionMetadataBytes: Uint8Array.of(3, 4, 5) }, row(3)];
const frames = rows.map((r) => encodeHistoricalRecord(r));
const data = Buffer.concat(frames);
const frame = frames[2]!;

it("decodes empty input and skips empty chunks between fields", async () => {
  expect(await collect(readHistoricalRecords([]))).toEqual([]);
  expect(await collect(verifyHistoricalChunks([new Uint8Array()], signaturePolicy))).toEqual([]);
  expect(await collect(readHistoricalRecords([frame.subarray(0, 3), new Uint8Array(), frame.subarray(3)]))).toEqual([decodeHistoricalRecord(frame)]);
});

it("preserves canonical bytes across every two-part split and distinguishes empty metadata from absent metadata", async () => {
  for (let cut = 0; cut <= frame.length; cut++) {
    const decoded = await collect(readHistoricalRecords([frame.subarray(0, cut), frame.subarray(cut)]));
    expect(decoded.length).toBe(1);
    expect(encodeHistoricalRecord(decoded[0]!)).toEqual(frame);
  }
  expect(await collect(readHistoricalRecords([data]))).toEqual(frames.map((f) => decodeHistoricalRecord(f)));
});

it("rejects a zero-length transaction before consuming the flag or payload", async () => {
  const input = Buffer.from(frame);
  const offset = 9 + input.readUInt32LE(5);
  input.writeUInt32LE(0, offset);
  function* chunks() {
    yield input.subarray(0, offset + 4);
    throw new Error("unexpected body pull");
  }
  await expect(readHistoricalRecords(chunks()).next()).rejects.toThrowError(error("INVALID_RECORD"));
});

it("preserves delivered batches when a later record is truncated", async () => {
  const scan = verifyHistoricalChunks([frames[0]!, frame.subarray(0, -1)], signaturePolicy, { limits: { maxBatchRecords: 1 } });
  const first = await scan.next();
  await expect(scan.next()).rejects.toThrowError(error("INVALID_RECORD"));
  expect(first.value.results[0].result.signature).toBe("valid");
  expect((await scan.next()).done).toBe(true);
});

it.each([1, 29, data.length])("matches complete-frame verification with %i-byte asynchronous chunks", async (stride) => {
  async function* source() {
    for (let offset = 0; offset < data.length; offset += stride) yield data.subarray(offset, offset + stride);
  }
  const maxBatchBytes = frames[0]!.length + frames[1]!.length;
  const limits = { maxIdentifierBytes: 64, maxRecordBytes: frame.length, maxBatchBytes, maxConcurrency: 1 };
  const expected = await collect(verifyHistoricalStream(frames, signaturePolicy, { limits }));
  const batches = await collect(verifyHistoricalChunks(source(), signaturePolicy, { limits: { ...limits, maxConcurrency: 4 } }));
  expect(batches).toEqual(expected);
  expect(batches.map((b) => b.results.length)).toEqual([2, 1, 1]);
  expect(batches.flatMap((b) => b.results.map((r) => r.result.signature))).toEqual(Array(4).fill("valid"));
});

it("preserves provider provenance and binds original verification receipts to retrieved frames", async () => {
  const providers = createHistoricalProviderSet(new Map(["a", "b"].map((id) => [reader(id, rows), id])));
  const tracker = createCoverage(accepted(rows), { providerSet: providers });
  for (const f of frames) await markRetrieved(tracker, f);
  const observations = await providers.readSlot(10n);
  const options = { coverage: tracker.expected, observations, limits: { maxBatchRecords: 2 } };
  await expect(verifyHistoricalChunks([data], tracker.policy, { ...options, observations: [...observations] }).next()).rejects.toThrowError(
    error("MISSING_EVIDENCE"),
  );
  for await (const batch of verifyHistoricalChunks([data], tracker.policy, options)) {
    for (const item of batch.results) applyVerificationResult(tracker, item.position!, item.result);
  }
  expect(isCoverageComplete(tracker)).toBe(true);
});

it("keeps duplicate and descending records invalid across chunk and batch boundaries", async () => {
  for (const next of [frame, frames[0]!]) {
    const scan = verifyHistoricalChunks([frame, next], signaturePolicy, { limits: { maxBatchRecords: 1 } });
    expect((await scan.next()).done).toBe(false);
    await expect(scan.next()).rejects.toThrowError(error("CONFLICTING_EVIDENCE"));
  }
});

it("rejects every truncated prefix and discards an unfinished verification batch", async () => {
  for (let end = 1; end < frame.length; end++) {
    await expect(readHistoricalRecords([frame.subarray(0, end)]).next()).rejects.toThrowError(error("INVALID_RECORD"));
  }
  await expect(verifyHistoricalChunks([frames[0]!, frame.subarray(0, -1)], signaturePolicy).next()).rejects.toThrowError(error("INVALID_RECORD"));
});

it.each([
  [0, 0, "INVALID_RECORD"],
  [4, 2, "UNSUPPORTED_SCHEMA"],
  [9, 0, "INVALID_IDENTITY"],
  [frame.length - 8, 2, "INVALID_RECORD"],
] as const)("rejects malformed fields at byte %i", async (offset, value, code) => {
  const changed = frame.slice();
  changed[offset] = value;
  await expect(readHistoricalRecords([changed]).next()).rejects.toThrowError(error(code));
});
