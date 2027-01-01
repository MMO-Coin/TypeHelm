import { generateKeyPairSync, sign } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  createHistoricalRpcReader,
  createRecordIdentity,
  createVerificationPolicy,
  encodeHistoricalRecord,
  resolveExpectedCoverage,
  validateManifest,
  verifyHistoricalRecord,
  verifyHistoricalStream,
  type HistoricalRecord,
  type HistoricalStreamInput,
  type VerificationBatch,
  type VerificationLimits,
} from "../src/index.js";

const hash = (n: number) => "1".repeat(31) + "123456789ABCDEFGHJKLMNPQRSTUVWXYZ"[n]!;
const scope = {
  genesisHash: hash(1),
  programId: hash(2),
  startSlot: 9n,
  endSlotExclusive: 11n,
  filterVersion: 1,
  orderingVersion: 1,
  commitment: "finalized",
} as const;
const strict = createVerificationPolicy(scope);
const local = createVerificationPolicy(scope, { requireIndependentEvidence: false, requireExecutionEvidence: false, requireInclusion: false });
const key = generateKeyPairSync("ed25519");
const pubkey = key.publicKey.export({ type: "spki", format: "der" }).subarray(-32);
const failure = (code: string) => expect.objectContaining({ name: "HistoryError", code });
function record(i: number, metadata?: number): HistoricalRecord {
  const message = Buffer.concat([Buffer.of(1, 0, 1, 2), pubkey, Buffer.alloc(31), Buffer.of(2), Buffer.alloc(32, 6), Buffer.of(1, 1, 0, 1, i)]);
  const signature = sign(null, message, key.privateKey);
  return {
    schemaVersion: 1,
    identity: createRecordIdentity({
      genesisHash: scope.genesisHash,
      programId: scope.programId,
      slot: 10n,
      blockHash: hash(10),
      transactionIndex: i,
      instructionPath: [0],
      transactionId: { transactionVersion: "legacy", scheme: "ed25519", bytes: signature },
    }),
    transactionBytes: Buffer.concat([Buffer.of(1), signature, message]),
    ...(metadata === undefined ? {} : { executionMetadataBytes: new Uint8Array(metadata) }),
  };
}
const rows = Array.from({ length: 7 }, (_, i) => record(i));
const size = encodeHistoricalRecord(rows[0]!).length;
const budgets = (batch: number, inFlight = batch): Partial<VerificationLimits> => ({
  maxIdentifierBytes: 64,
  maxRecordBytes: size,
  maxBatchBytes: batch,
  maxInFlightBytes: inFlight,
  maxCheckpointBytes: inFlight,
});
async function collect(stream: AsyncIterable<VerificationBatch>) {
  const batches: VerificationBatch[] = [];
  for await (const batch of stream) batches.push(batch);
  return batches;
}
function coverage(reserved: bigint) {
  return resolveExpectedCoverage(
    validateManifest({
      schemaVersion: 1,
      manifestRef: "window",
      scope,
      expectedRecords: reserved + BigInt(rows.length),
      ranges: [
        {
          startSlot: 9n,
          endSlotExclusive: 10n,
          status: "missing",
          evidenceRef: "gap",
          blocks: [{ slot: 9n, blockHash: hash(9), parentSlot: 8n, previousBlockhash: hash(8), expectedRecords: reserved }],
        },
        {
          startSlot: 10n,
          endSlotExclusive: 11n,
          status: "available",
          evidenceRef: "index",
          blocks: [
            {
              slot: 10n,
              blockHash: hash(10),
              parentSlot: 9n,
              previousBlockhash: hash(9),
              expectedRecords: BigInt(rows.length),
              identities: rows.map((r) => r.identity),
            },
          ],
        },
      ],
    }),
    () => true,
  );
}

describe("deterministic streaming verification", () => {
  it("matches single verification for object and THRC input, including invalid and unsupported transactions", async () => {
    const records = [rows[0]!, { ...rows[1]!, transactionBytes: Uint8Array.of(0) }, { ...rows[2]!, transactionBytes: Uint8Array.of(130) }];
    const batches = await collect(verifyHistoricalStream(records, local, { limits: { maxBatchRecords: 2 } }));
    const frames = records.map((row) => encodeHistoricalRecord(row));
    async function* source() {
      for (const frame of frames) yield frame;
    }
    expect(await collect(verifyHistoricalStream(source(), local, { limits: { maxBatchRecords: 2, maxConcurrency: 1 } }))).toEqual(batches);
    expect(batches.flatMap((b) => b.results.map((r) => r.result))).toEqual(await Promise.all(records.map((r) => verifyHistoricalRecord(r, local))));
    expect(batches[0]!.results[0]!.result.dependency).toBe("ready");
    expect(batches[0]!.results[1]!.result.structure).toBe("invalid");
    expect(batches[1]!.results[0]!.result.structure).toBe("unsupported");
    expect(Object.isFrozen(batches[0])).toBe(true);
    expect(Object.isFrozen(batches[0]!.results)).toBe(true);
    expect(Object.isFrozen(batches[0]!.results[0])).toBe(true);
    expect(Object.hasOwn(batches[0]!.results[0]!, "position")).toBe(false);
    expect(Object.hasOwn(batches[0]!.results[0]!, "transactionBytes")).toBe(false);
  });
  it("cuts on record count and emits only a nonempty final batch", async () => {
    expect(await collect(verifyHistoricalStream([], strict))).toEqual([]);
    const batches = await collect(verifyHistoricalStream(rows, strict, { limits: { maxBatchRecords: 3 } }));
    expect(batches.map((b) => [b.batchIndex, b.startIndex, b.endIndexExclusive, b.byteLength])).toEqual([
      [0n, 0n, 3n, 3 * size],
      [1n, 3n, 6n, 3 * size],
      [2n, 6n, 7n, size],
    ]);
    expect(batches.flatMap((b) => b.results.map((r) => r.identity.transactionIndex))).toEqual([0, 1, 2, 3, 4, 5, 6]);
    expect(batches.every((b) => b.results.every((r) => r.result.dependency === "blocked"))).toBe(true);
  });
  it("greedily counts canonical metadata, empty metadata and frame headers at exact byte boundaries", async () => {
    const input = [rows[0]!, record(1, 0), record(2, 1), rows[3]!, rows[4]!];
    const cap = 2 * size + 4;
    const limits = { ...budgets(cap), maxRecordBytes: size + 5 };
    const batches = await collect(verifyHistoricalStream(input, local, { limits }));
    expect(batches.map((b) => b.byteLength)).toEqual([cap, size + 5, 2 * size]);
    expect(batches.map((b) => b.results.length)).toEqual([2, 1, 2]);
    expect(
      await collect(
        verifyHistoricalStream(
          input.map((r) => encodeHistoricalRecord(r)),
          local,
          { limits: { ...limits, maxConcurrency: 9, maxInFlightBytes: cap * 5 } },
        ),
      ),
    ).toEqual(batches);
  });
  it("handles infinite input with backpressure, consumes no next batch and closes the source on break", async () => {
    let pulls = 0,
      closed = false;
    async function* source() {
      try {
        while (true) {
          const index = pulls++;
          yield { ...rows[0]!, identity: { ...rows[0]!.identity, transactionIndex: index } };
        }
      } finally {
        closed = true;
      }
    }
    const limits = { maxBatchRecords: 3 };
    const stream = verifyHistoricalStream(source(), local, { limits });
    limits.maxBatchRecords = 9;
    expect(pulls).toBe(0);
    for await (const batch of stream) {
      expect(pulls).toBe(3);
      expect(batch.results.length).toBe(3);
      break;
    }
    expect(closed).toBe(true);
    expect(pulls).toBe(3);
  });
  it("buffers only one boundary record and snapshots a reused producer buffer", async () => {
    const frames = rows.map((r) => encodeHistoricalRecord(r));
    const buf = Buffer.alloc(size + 9).subarray(9);
    let pulls = 0;
    function* source() {
      for (const frame of frames) {
        pulls++;
        buf.set(frame);
        yield buf;
      }
    }
    const stream = verifyHistoricalStream(source(), local, { limits: budgets(2 * size + 1) });
    const first = await stream.next();
    expect(pulls).toBe(3);
    buf.fill(0);
    const batches = [first.value as VerificationBatch, ...(await collect(stream))];
    expect(batches.flatMap((b) => b.results.map((r) => r.result.signature))).toEqual(Array(7).fill("valid"));
  });

  it("enforces active byte reservations and worker limits while keeping completion order invisible", async () => {
    const real = globalThis.crypto.subtle;
    let active = 0,
      peak = 0;
    const completed: number[] = [];
    let releaseFirst!: () => void;
    let releaseSecond!: () => void;
    const firstEntered = new Promise<void>((resolve) => {
      releaseSecond = resolve;
    });
    const secondFinished = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    vi.stubGlobal("crypto", {
      subtle: {
        importKey: real.importKey.bind(real),
        verify: async (_: unknown, key: CryptoKey, signature: Uint8Array<ArrayBuffer>, message: Uint8Array<ArrayBuffer>) => {
          active++;
          peak = Math.max(peak, active);
          const id = message[message.length - 1]!;
          if (id === 0) {
            releaseSecond();
            await secondFinished;
          }
          if (id === 1) await firstEntered;
          const valid = await real.verify("Ed25519", key, signature, message);
          completed.push(id);
          if (id === 1) releaseFirst();
          active--;
          return valid;
        },
      },
    });
    try {
      const a = await collect(verifyHistoricalStream(rows, local, { limits: { ...budgets(size * 4), maxConcurrency: 2 } }));
      expect(peak).toBe(2);
      expect(completed[0]).toBe(1);
      peak = 0;
      const b = await collect(verifyHistoricalStream(rows, local, { limits: { ...budgets(size * 4), maxConcurrency: 20, maxRecordBytes: 4 * size } }));
      expect(peak).toBe(1);
      expect(b).toEqual(a);
      expect(a.flatMap((b) => b.results.map((r) => r.identity.transactionIndex))).toEqual([0, 1, 2, 3, 4, 5, 6]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("preserves evidence from pinned readers and snapshots trust before execution", async () => {
    const readers = ["a", "b"].map((sourceId) =>
      createHistoricalRpcReader(
        {
          getGenesisHash: () => ({ send: async () => scope.genesisHash }),
          getSlot: () => ({ send: async () => 11n }),
          getBlock: () => ({
            send: async () => ({
              blockhash: hash(10),
              parentSlot: 9n,
              previousBlockhash: hash(9),
              transactions: rows.map((row, i) => ({
                transaction: [Buffer.from(row.transactionBytes).toString("base64"), "base64"],
                version: "legacy",
                meta: { err: i === 1 ? "failed" : null },
              })),
            }),
          }),
        },
        { sourceId, expectedGenesisHash: scope.genesisHash },
      ),
    );
    const trustedReaders = new Map(readers.map((r, i) => [r, String(i)]));
    const observations = await Promise.all(readers.map((r) => r.readSlot(10n)));
    const stream = verifyHistoricalStream(
      rows.slice(0, 3).map((record) => ({ record, observations })),
      strict,
      { trustedReaders, limits: { maxBatchRecords: 1 } },
    );
    trustedReaders.clear();
    const results = (await collect(stream)).flatMap((b) => b.results.map((r) => r.result));
    expect(results.map((r) => r.dependency)).toEqual(["ready", "blocked", "ready"]);
    expect(results.map((r) => r.execution)).toEqual(["successful", "failed", "successful"]);
    expect(results.every((r) => r.sourceAgreement === "agreed")).toBe(true);
    await expect(verifyHistoricalStream([{ record: rows[0]!, observations }], strict, { maxObservationsPerRecord: 1 }).next()).rejects.toThrowError(
      expect.objectContaining({ code: "LIMIT_EXCEEDED", details: { field: "maxObservationsPerRecord", allowed: 1, actual: 2 } }),
    );
    expect(() => verifyHistoricalStream([], strict, { maxObservationsPerRecord: 0 })).toThrowError(failure("INVALID_LIMIT"));
  });
});

describe("manifest positions and stream limits", () => {
  it.each([65_535n, 299_999_993n, 2n ** 53n + 1n])("preserves sparse positions after %s missing entries across batches", async (start) => {
    const batches = await collect(verifyHistoricalStream([rows[0]!, rows[1]!, rows[6]!], local, { coverage: coverage(start), limits: { maxBatchRecords: 2 } }));
    expect(batches.flatMap((b) => b.results.map((r) => r.position?.position))).toEqual([start, start + 1n, start + 6n]);
    expect(batches[1]!.startIndex).toBe(2n);
    expect(batches[1]!.results[0]!.result.coverage).toBe("unknown");
  });
  it("refuses wrong or unbound claims and mixed scopes", async () => {
    const item = { record: rows[0]!, position: { manifestRef: "window", position: 0n } };
    await expect(collect(verifyHistoricalStream([item], local))).rejects.toThrowError(failure("MISSING_EVIDENCE"));
    await expect(collect(verifyHistoricalStream([item], local, { coverage: coverage(1n) }))).rejects.toThrowError(failure("CONFLICTING_EVIDENCE"));
    expect(() => verifyHistoricalStream([], { ...local, scope: { ...scope, filterVersion: 2 } }, { coverage: coverage(1n) })).toThrowError(
      failure("CONFLICTING_EVIDENCE"),
    );
  });
  it.each([
    [0, 0],
    [3, 2],
  ])("rejects duplicate or descending input %i, %i even across batch boundaries", async (a, b) => {
    const stream = verifyHistoricalStream([rows[a]!, rows[b]!], local, { limits: { maxBatchRecords: 1 } });
    await stream.next();
    await expect(stream.next()).rejects.toThrowError(failure("CONFLICTING_EVIDENCE"));
  });
  it("rejects fork and transaction conflicts even in sorted order", async () => {
    const a = rows[0]!,
      b = rows[1]!;
    for (const identity of [
      { ...b.identity, blockHash: hash(11) },
      { ...b.identity, transactionIndex: 0 },
    ]) {
      await expect(collect(verifyHistoricalStream([a, { ...b, identity }], local))).rejects.toThrowError(failure("CONFLICTING_EVIDENCE"));
    }
  });
  it("rejects a large frame, identifier or metadata before emitting the current batch", async () => {
    for (const item of [record(1, 1), encodeHistoricalRecord(record(1, 1))]) {
      await expect(verifyHistoricalStream([rows[0]!, item], local, { limits: budgets(size * 2) }).next()).rejects.toThrowError(failure("LIMIT_EXCEEDED"));
    }
    await expect(collect(verifyHistoricalStream(rows, strict, { limits: { maxIdentifierBytes: 63 } }))).rejects.toThrowError(failure("LIMIT_EXCEEDED"));
    expect(() => verifyHistoricalStream(rows, strict, { limits: { maxConcurrency: 0 } })).toThrowError(failure("INVALID_LIMIT"));
    await expect(collect(verifyHistoricalStream([new Uint8Array(10)], strict))).rejects.toThrowError(failure("INVALID_RECORD"));
  });
  it("rejects input accessors and sparse evidence without evaluating producer code", async () => {
    const getter = vi.fn(() => rows[0]!);
    const bad = Object.defineProperty({ record: rows[0]! }, "record", { get: getter });
    for (const item of [bad, { record: rows[0]!, observations: Array(2) }])
      await expect(verifyHistoricalStream([item], local).next()).rejects.toThrowError(failure("INVALID_RECORD"));
    expect(getter.mock.calls.length).toBe(0);
  });
  it("discards the entire active group when cancellation arrives during a signature check", async () => {
    const controller = new AbortController();
    const real = globalThis.crypto.subtle;
    let verified = 0;
    vi.stubGlobal("crypto", {
      subtle: {
        importKey: real.importKey.bind(real),
        verify: async () => {
          verified++;
          controller.abort();
          return true;
        },
      },
    });
    try {
      await expect(
        verifyHistoricalStream(rows, local, { abortSignal: controller.signal, limits: { maxBatchRecords: 2, maxConcurrency: 2 } }).next(),
      ).rejects.toThrowError(failure("ABORTED"));
      expect(verified).toBe(2);
    } finally {
      vi.unstubAllGlobals();
    }
  });
  it("stops before pulling after cancellation and runs producer cleanup", async () => {
    const controller = new AbortController();
    let closed = false,
      pulls = 0;
    function* source() {
      try {
        for (const row of rows) {
          pulls++;
          yield row;
        }
      } finally {
        closed = true;
      }
    }
    const input = { abortSignal: controller.signal, limits: { maxBatchRecords: 2 } };
    const stream = verifyHistoricalStream(source(), local, input);
    await stream.next();
    controller.abort();
    await expect(stream.next()).rejects.toThrowError(failure("ABORTED"));
    await expect(verifyHistoricalStream(source(), local, input).next()).rejects.toThrowError(failure("ABORTED"));
    expect(pulls).toBe(2);
    expect(closed).toBe(true);
  });
  it("discards an unfinished batch on source errors or cancellation during a read", async () => {
    const error = new Error("source disconnected");
    async function* broken(): AsyncGenerator<HistoricalStreamInput> {
      yield rows[0]!;
      throw error;
    }
    await expect(verifyHistoricalStream(broken(), local).next()).rejects.toBe(error);
    const controller = new AbortController();
    async function* aborting() {
      yield rows[0]!;
      controller.abort();
      yield rows[1]!;
    }
    await expect(verifyHistoricalStream(aborting(), local, { abortSignal: controller.signal }).next()).rejects.toThrowError(failure("ABORTED"));
  });
});
