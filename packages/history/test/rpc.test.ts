import { describe, expect, it } from "vitest";
import {
  createHistoricalRpcReader,
  createRecordIdentity,
  deriveRecordPosition,
  resolveExpectedCoverage,
  validateManifest,
  type HistoricalRpc,
  type HistoricalReadOptions,
  type HistoricalSlot,
} from "../src/index.js";

const hash = (n: number) => "1".repeat(31) + "123456789ABCDEFGHJKLMNPQRSTUVWXYZ"[n]!;
const options = { expectedGenesisHash: hash(1), sourceId: "archive-a" };
const failure = (code: string) => expect.objectContaining({ name: "HistoryError", code });
const config = { commitment: "finalized", encoding: "base64", transactionDetails: "full", rewards: false, maxSupportedTransactionVersion: 1 };
function block(slot: number, parent = slot - 1, transactions: unknown[] = []) {
  return { blockhash: hash(slot), parentSlot: parent, previousBlockhash: hash(parent), transactions };
}

function server(get: (slot: bigint) => unknown = () => null, tip: unknown = 20n, genesis: unknown = options.expectedGenesisHash) {
  const calls: unknown[][] = [];
  const signals: unknown[] = [];
  function request(args: unknown[], result: () => unknown) {
    return {
      send: async (opts?: HistoricalReadOptions) => {
        calls.push(args);
        signals.push(opts?.abortSignal);
        return result();
      },
    };
  }
  const rpc: HistoricalRpc = {
    getGenesisHash: () => request(["getGenesisHash"], () => genesis),
    getSlot: (config) => request(["getSlot", config], () => tip),
    getBlock: (slot, config) => request(["getBlock", slot, config], () => get(slot)),
  };
  return { rpc, calls, signals, reader: createHistoricalRpcReader(rpc, options) };
}
async function collect(source: AsyncIterable<HistoricalSlot>) {
  const rows: HistoricalSlot[] = [];
  for await (const row of source) rows.push(row);
  return rows;
}

// Synthetic envelopes with distinguishable signatures, including two signers for v1.
function transaction(version: "legacy" | 0 | 1, value = 7) {
  const signature = Buffer.alloc(64, value);
  const wire =
    version === 1
      ? Buffer.concat([Buffer.from([0x81, 2]), Buffer.alloc(39), Buffer.from([2]), Buffer.alloc(64), signature, Buffer.alloc(64, 99)])
      : Buffer.concat([
          Buffer.from([1]),
          signature,
          Buffer.from(version === 0 ? [0x80] : []),
          Buffer.from([1, 0, 0, 1]),
          Buffer.alloc(65),
          Buffer.alloc(version === 0 ? 1 : 0),
        ]);
  return { wire, signature, row: { version, transaction: [wire.toString("base64"), "base64"], meta: { err: null } } };
}

describe("finalized historical RPC reader", () => {
  it("pins the cluster and tip once, reads lazily, stops on return and never reads above finality", async () => {
    const { reader, calls } = server((slot) => block(Number(slot)), 11);
    const scan = reader.readRange(10n, 15n);
    expect(calls).toEqual([]);
    expect((await scan.next()).value).toMatchObject({ status: "available", sourceId: "archive-a", slot: 10n, genesisHash: hash(1), finalizedSlot: 11n });
    expect(calls).toEqual([["getGenesisHash"], ["getSlot", { commitment: "finalized" }], ["getBlock", 10n, config]]);
    await scan.return!();
    expect(calls).toHaveLength(3);
    const rows = await collect(reader.readRange(11n, 14n));
    expect(rows.map((r) => r.status)).toEqual(["available", "unknown", "unknown"]);
    expect(rows[1]).toMatchObject({ slot: 12n, reason: "not-finalized" });
    expect(calls.slice(3)).toEqual([["getGenesisHash"], ["getSlot", { commitment: "finalized" }], ["getBlock", 11n, config]]);
  });

  it("keeps original transaction order, bytes, execution failures and unavailable metadata", async () => {
    const rows = [transaction("legacy", 3), transaction(0, 4), transaction(1, 5)];
    const failed = { err: { InstructionError: [0, "Custom"] } };
    const data = block(10, 9, [rows[0]!.row, { ...rows[1]!.row, meta: failed }, { ...rows[2]!.row, meta: null }]);
    const result = await server(() => data).reader.readSlot(10n);
    if (result.status !== "available") throw new Error("Expected block");
    expect(result.block).toMatchObject({ slot: 10n, blockHash: hash(10), parentSlot: 9n, previousBlockhash: hash(9) });
    expect(result.block.transactions.map((t) => t.meta)).toEqual([{ err: null }, failed, null]);
    for (const [i, tx] of result.block.transactions.entries()) {
      expect(tx.transactionIndex).toBe(i);
      expect(tx.transactionBytes).toEqual(Uint8Array.from(rows[i]!.wire));
      expect(tx.transactionId.transactionVersion).toBe(rows[i]!.row.version);
      expect(tx.transactionId.bytes).toEqual(Uint8Array.from(rows[i]!.signature));
    }
    const tx = result.block.transactions[2]!;
    const identity = createRecordIdentity({
      ...tx,
      genesisHash: result.genesisHash,
      programId: hash(6),
      slot: result.slot,
      blockHash: result.block.blockHash,
      instructionPath: [],
    });
    const scope = {
      genesisHash: result.genesisHash,
      programId: hash(6),
      startSlot: 10n,
      endSlotExclusive: 11n,
      commitment: "finalized",
      orderingVersion: 1,
      filterVersion: 1,
    };
    const manifest = validateManifest({
      schemaVersion: 1,
      scope,
      manifestRef: "previously-pinned",
      expectedRecords: 1n,
      ranges: [
        {
          status: "available",
          startSlot: 10n,
          endSlotExclusive: 11n,
          evidenceRef: "fixture",
          blocks: [{ slot: 10n, blockHash: hash(10), parentSlot: 9n, previousBlockhash: hash(9), expectedRecords: 1n, identities: [identity] }],
        },
      ],
    });
    expect(
      deriveRecordPosition(
        resolveExpectedCoverage(manifest, () => true),
        identity,
      ).position,
    ).toBe(0n);
    expect(identity.transactionIndex).toBe(2);
  });

  it("distinguishes a produced block with no transactions from verified empty coverage", async () => {
    const row = await server(() => ({ ...block(0, 0), blockhash: hash(1) })).reader.readSlot(0n);
    expect(row).toMatchObject({ status: "available", block: { transactions: [], parentSlot: null, previousBlockhash: null } });
    expect(Object.hasOwn(row, "expectedRecords")).toBe(false);
  });

  it("keeps exact slot numbers through the final u64 value", async () => {
    const last = (1n << 64n) - 1n;
    const { reader, calls } = server(() => ({ ...block(9), parentSlot: last - 1n }), last);
    expect(await reader.readSlot(last)).toMatchObject({ slot: last, block: { parentSlot: last - 1n } });
    expect(calls[2]).toEqual(["getBlock", last, config]);
  });

  it("rejects wrong networks before fetching the tip or blocks", async () => {
    const { reader, calls } = server(undefined, 10, hash(7));
    await expect(reader.readSlot(1n)).rejects.toThrowError(failure("NETWORK_MISMATCH"));
    expect(calls).toEqual([["getGenesisHash"]]);
  });

  it.each([
    [-1n, 10n],
    [2n, 2n],
    [3n, 2n],
    [0n, (1n << 64n) + 1n],
  ])("rejects an invalid range beginning at %s", async (start, end) => {
    const { reader, calls } = server();
    await expect(collect(reader.readRange(start, end))).rejects.toThrowError(failure("INVALID_RECORD"));
    expect(calls).toEqual([]);
  });

  it("checks configuration before calling the provider", () => {
    const { rpc, calls } = server();
    for (const change of [{ sourceId: "" }, { expectedGenesisHash: "network" }, { maxSupportedTransactionVersion: 2 as 1 }, { limits: { maxIntervals: 0 } }])
      expect(() => createHistoricalRpcReader(rpc, { ...options, ...change })).toThrow();
    expect(calls).toEqual([]);
  });

  it("honors the version ceiling without retrying or dropping transactions", async () => {
    const { rpc, calls } = server(() => block(10, 9, [transaction(1).row]));
    await expect(createHistoricalRpcReader(rpc, { ...options, maxSupportedTransactionVersion: 0 }).readSlot(10n)).rejects.toThrowError(
      failure("UNSUPPORTED_TRANSACTION_VERSION"),
    );
    expect(calls.slice(2)).toEqual([["getBlock", 10n, { ...config, maxSupportedTransactionVersion: 0 }]]);
    await expect(
      server(() => {
        throw { context: { __code: -32015 } };
      }).reader.readSlot(10n),
    ).rejects.toThrowError(failure("UNSUPPORTED_TRANSACTION_VERSION"));
  });
});

describe("gaps and conflicting block evidence", () => {
  it.each([
    [-32001, "pruned"],
    [-32004, "history-unavailable"],
    [-32007, "ambiguous"],
    [-32009, "ambiguous"],
    [-32011, "history-unavailable"],
    [-32014, "not-ready"],
    [-32019, "history-unavailable"],
  ] as const)("keeps RPC %i unavailable without supporting evidence", async (code, reason) => {
    const { reader } = server(() => {
      throw { code };
    });
    expect(await reader.readSlot(10n)).toMatchObject({ status: "unavailable", reason });
  });

  it("marks only slots strictly between a child and its parent as skipped", async () => {
    const { reader } = server((slot) => {
      if (slot === 10n) return block(10);
      if (slot === 11n) return null;
      if (slot === 14n) return block(14, 11);
      throw { context: { __code: -32007 } };
    });
    const result = await collect(reader.readRange(10n, 16n));
    expect(result.map((r) => r.status)).toEqual(["available", "unavailable", "skipped", "skipped", "available", "unavailable"]);
    expect(result[1]).toMatchObject({ slot: 11n, reason: "null" });
    expect(result[2]).toMatchObject({ slot: 12n, parentSlot: 11n, previousBlockhash: hash(11), childSlot: 14n, childBlockHash: hash(14) });
    expect(result[5]).toMatchObject({ slot: 15n, reason: "ambiguous" });
  });

  it("accepts a linked gap but never treats a cleaned-up parent hash as evidence of a skip", async () => {
    for (const previousBlockhash of [hash(10), hash(0)]) {
      const { reader } = server((slot) => (slot === 10n ? block(10) : slot === 11n ? null : { ...block(12, 10), previousBlockhash }));
      const rows = await collect(reader.readRange(10n, 13n));
      expect(rows[1]!.status).toBe(previousBlockhash === hash(10) ? "skipped" : "unavailable");
      expect(rows[2]).toMatchObject({ block: { previousBlockhash: previousBlockhash === hash(10) ? hash(10) : null } });
    }
  });

  it.each([
    block(12, 9),
    { ...block(12, 10), previousBlockhash: hash(8) },
    { ...block(12, 11), blockhash: hash(10) },
    { ...block(12, 11), previousBlockhash: hash(10) },
  ])("rejects conflicting parent evidence %# before emitting the gap", async (child) => {
    const scan = server((slot) => (slot === 10n ? block(10) : slot === 11n ? null : child)).reader.readRange(10n, 13n);
    await scan.next();
    await expect(scan.next()).rejects.toThrowError(failure("CONFLICTING_EVIDENCE"));
  });

  it("bounds lookahead when the provider has a long outage", async () => {
    const { rpc, calls } = server();
    const scan = createHistoricalRpcReader(rpc, { ...options, limits: { maxBatchRecords: 2 } }).readRange(0n, 20n);
    expect((await scan.next()).value).toMatchObject({ slot: 0n, status: "unavailable" });
    expect(calls).toHaveLength(4);
    await scan.return!();
  });

  it("propagates transport failures without guessing a slot state", async () => {
    const error = new Error("timeout");
    await expect(
      server(() => {
        throw error;
      }).reader.readSlot(10n),
    ).rejects.toBe(error);
  });
});

describe("untrusted RPC responses and resource limits", () => {
  const tx = transaction(0).row;
  it.each([
    undefined,
    false,
    {},
    { ...block(10), blockhash: "bad" },
    { ...block(10), previousBlockhash: "bad" },
    { ...block(10), previousBlockhash: hash(10) },
    { ...block(10), parentSlot: 10 },
    { ...block(10), parentSlot: -1 },
    { ...block(10), parentSlot: 1.2 },
    { ...block(10), parentSlot: Number.MAX_SAFE_INTEGER + 1 },
    { ...block(10), transactions: null },
    block(10, 9, Array(1)),
    ...[
      null,
      {},
      { ...tx, meta: {} },
      { ...tx, version: "0" },
      { ...tx, version: "legacy" },
      { ...tx, version: 1 },
      { ...tx, transaction: ["AA==", "base64"] },
      { ...tx, transaction: ["!///", "base64"] },
      { ...tx, transaction: ["AB==", "base64"] },
      { ...tx, transaction: [tx.transaction[0], "base58"] },
      { ...tx, transaction: tx.transaction[0] },
      { ...tx, transaction: ["", "base64"] },
    ].map((value) => block(10, 9, [tx, value])),
  ])("rejects a malformed block atomically %#", async (value) => {
    await expect(server(() => value).reader.readSlot(10n)).rejects.toThrowError(failure("INVALID_RECORD"));
  });
  it("rejects unsafe tips and accessor properties", async () => {
    await expect(server(undefined, Number.MAX_SAFE_INTEGER + 1).reader.readSlot(10n)).rejects.toThrowError(failure("INVALID_RECORD"));
    const input = Object.defineProperty(block(10), "transactions", {
      get() {
        throw new Error("getter invoked");
      },
    });
    await expect(server(() => input).reader.readSlot(10n)).rejects.toThrowError(failure("INVALID_RECORD"));
  });

  it.each(["legacy", 0, 1] as const)("checks signer and static account bounds for %s", async (version) => {
    const { wire, row } = transaction(version);
    const offset = version === 1 ? 41 : version === 0 ? 69 : 68;
    for (const count of [0, 3, 255]) {
      wire[offset] = count;
      const input = block(10, 9, [{ ...row, transaction: [wire.toString("base64"), "base64"] }]);
      await expect(server(() => input).reader.readSlot(10n)).rejects.toThrowError(failure("INVALID_RECORD"));
    }
  });

  it("checks per-transaction, identifier, count and aggregate decoded byte budgets", async () => {
    const { rpc } = server(() => block(10, 9, [tx, tx]));
    for (const limits of [
      { maxIntervals: 1 },
      { maxIdentifierBytes: 63 },
      { maxIdentifierBytes: 64, maxRecordBytes: 100 },
      { maxIdentifierBytes: 64, maxRecordBytes: 180, maxBatchBytes: 200, maxInFlightBytes: 200, maxCheckpointBytes: 100 },
    ])
      await expect(createHistoricalRpcReader(rpc, { ...options, limits }).readSlot(10n)).rejects.toThrowError(failure("LIMIT_EXCEEDED"));
  });

  it("forwards cancellation and checks before, during and between requests", async () => {
    const controller = new AbortController();
    const opts = { abortSignal: controller.signal };
    const { reader, calls, signals } = server(() => {
      controller.abort();
      return block(10);
    });
    await expect(reader.readSlot(10n, opts)).rejects.toThrowError(failure("ABORTED"));
    expect(signals).toEqual([controller.signal, controller.signal, controller.signal]);
    await expect(reader.readSlot(11n, opts)).rejects.toThrowError(failure("ABORTED"));
    expect(calls).toHaveLength(3);
    const second = new AbortController();
    const scan = server((slot) => (slot === 12n ? block(12, 9) : null)).reader.readRange(10n, 13n, { abortSignal: second.signal });
    await scan.next();
    second.abort();
    await expect(scan.next()).rejects.toThrowError(failure("ABORTED"));
  });
});
