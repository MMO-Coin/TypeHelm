import { expect, it } from "vitest";
import { encodeHistoricalRecord, type VerificationBatch } from "../src/index.js";
import { readHistoricalRecords, verifyHistoricalChunks } from "../src/recoveryApi.js";
import { row } from "./coverage-fixture.js";
import { signaturePolicy } from "./cursor-fixture.js";

const frames = Array.from({ length: 5 }, (_, i) => encodeHistoricalRecord(row(i)));
const size = frames[0]!.length;

it("pulls nothing before demand, pauses on a full batch and closes an infinite source on break", async () => {
  let pulls = 0,
    closed = 0;
  async function* source() {
    try {
      while (true) yield frames[pulls++ % frames.length]!;
    } finally {
      closed++;
    }
  }
  const limits = { maxBatchRecords: 2 };
  const scan = verifyHistoricalChunks(source(), signaturePolicy, { limits });
  limits.maxBatchRecords = 4;
  expect(pulls).toBe(0);
  for await (const batch of scan) {
    expect(batch.results.length).toBe(2);
    await new Promise((resolve) => setImmediate(resolve));
    expect(pulls).toBe(2);
    break;
  }
  expect([closed, pulls]).toEqual([1, 2]);
});

it.each([
  [0, 2],
  [1, 3],
])("only reads a boundary record if the remaining byte budget is nonzero (%i)", async (extra, count) => {
  let pulls = 0;
  function* source() {
    for (const frame of frames) {
      pulls++;
      yield frame;
    }
  }
  const limits = { maxIdentifierBytes: 64, maxRecordBytes: size, maxBatchBytes: size * 2 + extra };
  const scan = verifyHistoricalChunks(source(), signaturePolicy, { limits });
  expect((await scan.next()).value.results.length).toBe(2);
  expect(pulls).toBe(count);
  await scan.return!();
  expect(pulls).toBe(count);
});

it("owns an unread tail and supports a producer reusing a single nonzero-offset view", async () => {
  const buffer = Buffer.alloc(size * 2 + 8).subarray(8);
  const decoded = readHistoricalRecords([buffer]);
  buffer.set(frames[0]!);
  buffer.set(frames[1]!, size);
  const first = (await decoded.next()).value;
  buffer.fill(0);
  expect(encodeHistoricalRecord(first)).toEqual(frames[0]);
  expect(encodeHistoricalRecord((await decoded.next()).value)).toEqual(frames[1]);
  expect((await decoded.next()).done).toBe(true);
  async function* reuse() {
    for (const frame of frames) {
      for (let i = 0; i < size; i += 11) {
        const part = frame.subarray(i, i + 11);
        buffer.set(part);
        yield buffer.subarray(0, part.length);
      }
    }
  }
  const batch: VerificationBatch = (await verifyHistoricalChunks(reuse(), signaturePolicy).next()).value;
  expect(batch.results.map((item) => item.result.signature)).toEqual(Array(5).fill("valid"));
});

it("propagates a transport failure without publishing partial results or retrying", async () => {
  const fault = new Error("source disconnected");
  let calls = 0,
    closed = 0;
  const source = {
    [Symbol.asyncIterator]() {
      return {
        async next() {
          if (calls++) throw fault;
          return { done: false as const, value: frames[0]! };
        },
        async return() {
          closed++;
          return { done: true as const, value: undefined };
        },
      };
    },
  };
  await expect(verifyHistoricalChunks(source, signaturePolicy).next()).rejects.toBe(fault);
  expect([calls, closed]).toEqual([2, 1]);
});
