import { expect, it, vi } from "vitest";
import { encodeHistoricalRecord } from "../src/index.js";
import { readHistoricalRecords, verifyHistoricalChunks } from "../src/recoveryApi.js";
import { error, row } from "./coverage-fixture.js";
import { signaturePolicy } from "./cursor-fixture.js";

const frame = encodeHistoricalRecord(row(0));
it("does not open a source after cancellation", async () => {
  const signal = AbortSignal.abort();
  const open = vi.fn(function* () {
    yield frame;
  });
  const source = { [Symbol.iterator]: open };
  await expect(readHistoricalRecords(source, { abortSignal: signal }).next()).rejects.toThrowError(error("ABORTED"));
  await expect(verifyHistoricalChunks(source, signaturePolicy, { abortSignal: signal }).next()).rejects.toThrowError(error("ABORTED"));
  expect(open.mock.calls.length).toBe(0);
});

it("interrupts a stalled read even if the transport cannot close until next settles", async () => {
  const controller = new AbortController();
  const signal = controller.signal;
  const listen = vi.spyOn(signal, "addEventListener"),
    remove = vi.spyOn(signal, "removeEventListener");
  let started!: () => void;
  const waiting = new Promise<void>((resolve) => {
    started = resolve;
  });
  let reject!: (reason: Error) => void;
  const pending = new Promise<IteratorResult<Uint8Array>>((_, fail) => {
    reject = fail;
  });
  const close = vi.fn(() => pending);
  const source = {
    [Symbol.asyncIterator]() {
      return {
        next() {
          started();
          return pending;
        },
        return: close,
      };
    },
  };
  const reading = verifyHistoricalChunks(source, signaturePolicy, { abortSignal: signal }).next();
  await waiting;
  controller.abort();
  await expect(reading).rejects.toThrowError(error("ABORTED"));
  expect(close).toHaveBeenCalledTimes(1);
  expect(remove.mock.calls).toEqual(listen.mock.calls);
  reject(new Error("late failure"));
});

it("discards a partial frame with a polling signal and closes the source", async () => {
  const signal = { aborted: false };
  let closed = false;
  async function* chunks() {
    try {
      yield frame.subarray(0, 10);
      signal.aborted = true;
      yield frame.subarray(10);
    } finally {
      closed = true;
    }
  }
  await expect(readHistoricalRecords(chunks(), { abortSignal: signal }).next()).rejects.toThrowError(error("ABORTED"));
  expect(closed).toBe(true);
});

it("never emits buffered records after cancellation between pulls", async () => {
  const controller = new AbortController();
  const scan = verifyHistoricalChunks([Buffer.concat([frame, encodeHistoricalRecord(row(1))])], signaturePolicy, {
    abortSignal: controller.signal,
    limits: { maxBatchRecords: 1 },
  });
  expect((await scan.next()).done).toBe(false);
  controller.abort();
  await expect(scan.next()).rejects.toThrowError(error("ABORTED"));
  expect((await scan.next()).done).toBe(true);
});

it("removes every listener on normal completion and on malformed data", async () => {
  const signal = new AbortController().signal;
  const listen = vi.spyOn(signal, "addEventListener"),
    remove = vi.spyOn(signal, "removeEventListener");
  const chunks = Array.from(frame, (b) => Uint8Array.of(b));
  const read = readHistoricalRecords(chunks, { abortSignal: signal });
  await read.next();
  await read.next();
  await expect(readHistoricalRecords([Uint8Array.of(0)], { abortSignal: signal }).next()).rejects.toThrowError(error("INVALID_RECORD"));
  expect(remove.mock.calls).toEqual(listen.mock.calls);
});
