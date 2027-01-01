import { byteView, decodeRecordIdentity, recordHeader } from "./canonical.js";
import { HistoryError } from "./errors.js";
import { checkObservationLimit } from "./evidence.js";
import { assertWithinLimit, defaultVerificationLimits, resolveVerificationLimits, type VerificationLimits } from "./limits.js";
import { issuerOf, type HistoricalSlot } from "./rpc.js";
import { blockWireSize } from "./rpcBlock.js";
import { scanHistoricalStream, type HistoricalStreamOptions, type VerificationBatch } from "./stream.js";
import type { HistoricalRecord, VerificationPolicy } from "./types.js";

const MiB = 1024 * 1024;
function profile(maxBatchRecords: number, bufferMiB: number) {
  return resolveVerificationLimits({ maxBatchRecords, maxBatchBytes: (bufferMiB * MiB) / 2, maxInFlightBytes: bufferMiB * MiB });
}

/** Suggested host settings by RAM in MiB. These are byte budgets, not RSS measurements. */
export const streamingProfiles = Object.freeze({
  128: profile(100, 8),
  256: profile(250, 16),
  512: profile(500, 32),
  1024: profile(1000, 64),
  2048: profile(2000, 128),
});

export type HistoricalChunks = Iterable<Uint8Array> | AsyncIterable<Uint8Array>;
export interface ChunkReadOptions {
  readonly limits?: Partial<VerificationLimits>;
  readonly maxChunkBytes?: number;
  readonly abortSignal?: {
    readonly aborted: boolean;
    addEventListener?(type: "abort", listener: () => void): void;
    removeEventListener?(type: "abort", listener: () => void): void;
  };
}
export interface ChunkVerificationOptions extends ChunkReadOptions, Omit<HistoricalStreamOptions, "limits" | "abortSignal"> {
  /** One host-supplied evidence snapshot for this scan. Preserve provider-set provenance. */
  readonly observations?: readonly HistoricalSlot[];
}

function budget(options: ChunkReadOptions, verifying: boolean, evidenceBytes = 0) {
  const limits = resolveVerificationLimits(options.limits);
  // At handoff a decoded record and the verifier's private copy coexist.
  const records = limits.maxRecordBytes * (verifying ? 2 : 1);
  const room = limits.maxInFlightBytes - records - evidenceBytes;
  if (room < 1)
    throw new HistoryError("LIMIT_EXCEEDED", "No room for a chunk and record buffers", {
      field: "maxInFlightBytes",
      actual: records + evidenceBytes + 1,
      allowed: limits.maxInFlightBytes,
    });
  const { maxChunkBytes = Math.min(MiB, room) } = options;
  if (!Number.isSafeInteger(maxChunkBytes) || maxChunkBytes < 1 || maxChunkBytes > room)
    throw new HistoryError("INVALID_LIMIT", "Invalid chunk reservation", { field: "maxChunkBytes", allowed: room });
  return { limits, maxChunkBytes, abortSignal: options.abortSignal };
}

function cancelled() {
  return new HistoryError("ABORTED", "Historical read cancelled");
}

/** A pending iterator read may never settle. Only listen while it is outstanding. */
export async function abortableRead<T>(read: () => T | Promise<T>, signal: ChunkReadOptions["abortSignal"]) {
  if (signal?.aborted) throw cancelled();
  if (!signal?.addEventListener || !signal.removeEventListener) return read();
  let abort!: () => void;
  const interrupted = new Promise<never>((_, reject) => {
    abort = () => reject(cancelled());
  });
  signal.addEventListener("abort", abort);
  try {
    // Convert a synchronous throw into a rejection as well. A reader may
    // signal cancellation and then throw before it returns a promise.
    return await Promise.race([interrupted, (async () => read())()]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

async function* records(source: HistoricalChunks, { limits, maxChunkBytes, abortSignal }: ReturnType<typeof budget>): AsyncGenerator<HistoricalRecord> {
  function check() {
    if (abortSignal?.aborted) throw cancelled();
  }
  check();
  const input = Symbol.asyncIterator in source ? source[Symbol.asyncIterator]() : source[Symbol.iterator]();
  const empty = new Uint8Array();
  let chunk: Uint8Array = empty;
  let offset = 0;
  let done = false;

  async function available() {
    check();
    while (offset === chunk.length) {
      chunk = empty;
      offset = 0;
      const part = await abortableRead(() => input.next(), abortSignal);
      check();
      if (part.done) {
        done = true;
        return false;
      }
      const bytes = byteView(part.value, "chunk");
      if (bytes.length > maxChunkBytes)
        throw new HistoryError("LIMIT_EXCEEDED", "Chunk exceeds reservation", { field: "maxChunkBytes", actual: bytes.length, allowed: maxChunkBytes });
      chunk = bytes.slice();
    }
    return true;
  }

  async function read(size: number) {
    check();
    const bytes = new Uint8Array(size);
    let written = 0;
    while (written < size) {
      if (offset === chunk.length && !(await available())) throw new HistoryError("INVALID_RECORD", "Truncated historical record");
      const count = Math.min(size - written, chunk.length - offset);
      bytes.set(chunk.subarray(offset, offset + count), written);
      written += count;
      offset += count;
    }
    return bytes;
  }

  async function length() {
    const field = await read(4);
    return new DataView(field.buffer).getUint32(0, true);
  }
  function checkSize(size: number) {
    assertWithinLimit("maxRecordBytes", size, limits);
    if (size > 0xffff_ffff) throw new HistoryError("INVALID_RECORD", "Invalid record length");
  }

  try {
    while (await available()) {
      // THRC v1 has no outer length. Charge all mandatory framing and at
      // least one transaction byte before allocating the identity.
      checkSize(15);
      const { identityLength } = recordHeader(await read(9));
      checkSize(15 + identityLength);
      const identity = decodeRecordIdentity(await read(identityLength), limits);
      const txLength = await length();
      if (!txLength) throw new HistoryError("INVALID_RECORD", "Empty transaction");
      const size = 14 + identityLength + txLength;
      checkSize(size);
      const transactionBytes = await read(txLength);
      const tag = (await read(1))[0];
      if (tag !== 0 && tag !== 1) throw new HistoryError("INVALID_RECORD", "Invalid metadata flag");
      let executionMetadataBytes: Uint8Array | undefined;
      if (tag) {
        checkSize(size + 4);
        const metadataLength = await length();
        checkSize(size + 4 + metadataLength);
        executionMetadataBytes = await read(metadataLength);
      }
      check();
      yield Object.freeze({ schemaVersion: 1, identity, transactionBytes, ...(executionMetadataBytes ? { executionMetadataBytes } : {}) });
    }
  } catch (error) {
    check();
    throw error;
  } finally {
    if (!done && input.return) {
      // Async generators queue return() behind next(). Cancellation must
      // still finish if the transport ignores the signal.
      if (abortSignal?.aborted)
        void Promise.resolve()
          .then(() => input.return!())
          .catch(() => {});
      else await input.return();
    }
  }
}

/** Decode consecutive THRC frames from arbitrary byte boundaries. No verification or trust decisions. */
export function readHistoricalRecords(source: HistoricalChunks, options: ChunkReadOptions = {}): AsyncIterableIterator<HistoricalRecord> {
  return records(source, budget(options, false));
}

function snapshotEvidence(input: readonly HistoricalSlot[], cap: number) {
  checkObservationLimit(cap);
  if (!Array.isArray(input)) throw new HistoryError("INVALID_RECORD", "Expected observations");
  if (input.length > cap)
    throw new HistoryError("LIMIT_EXCEEDED", "Too many observations", { field: "maxObservationsPerRecord", actual: input.length, allowed: cap });
  let bytes = 0;
  const copy: HistoricalSlot[] = [];
  for (let i = 0; i < input.length; i++) {
    const entry = Object.getOwnPropertyDescriptor(input, i);
    if (!entry || !("value" in entry) || !issuerOf(entry.value)) throw new HistoryError("INVALID_RECORD", "Expected reader observations");
    const slot: HistoricalSlot = entry.value;
    if (slot.status === "available") bytes += blockWireSize(slot.block);
    copy.push(slot);
  }
  return { bytes, observations: Object.isFrozen(input) ? input : copy };
}

/** Verify with the same ordering, trust, coverage receipts and batch boundaries as the record verifier. */
export function verifyHistoricalChunks(
  source: HistoricalChunks,
  policy: VerificationPolicy,
  options: ChunkVerificationOptions = {},
): AsyncIterableIterator<VerificationBatch> {
  const { observations: supplied = [], maxObservationsPerRecord = defaultVerificationLimits.maxBatchRecords, ...scan } = options;
  const { bytes, observations } = snapshotEvidence(supplied, maxObservationsPerRecord);
  const settings = budget(scan, true, bytes);
  async function* entries() {
    for await (const record of records(source, settings)) yield { record, observations };
  }
  const reserved = settings.maxChunkBytes + settings.limits.maxRecordBytes + bytes;
  return scanHistoricalStream(entries(), policy, { ...scan, maxObservationsPerRecord, limits: settings.limits }, { reservedBytes: reserved });
}
