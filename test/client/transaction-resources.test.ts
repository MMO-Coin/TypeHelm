import {
  AccountRole,
  address,
  blockhash,
  decompileTransactionMessage,
  getCompiledTransactionMessageDecoder,
  getTransactionDecoder,
  getTransactionMessageComputeUnitLimit,
  getTransactionMessageComputeUnitPrice,
  getTransactionMessageLoadedAccountsDataSizeLimit,
  createSolanaRpcFromTransport,
  type RpcTransport,
} from "@solana/kit";
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { estimateTransactionResources, type ResourceEstimationRpc } from "../../src/transactions.js";

const fixture = JSON.parse(readFileSync(new URL("../fixtures/transactions/v0.json", import.meta.url), "utf8"));
const payer = address(fixture.payer);
const owner = address(fixture.owner);
const ix = { programAddress: address(fixture.program), accounts: [{ address: owner, role: AccountRole.READONLY_SIGNER }], data: Uint8Array.of(3, 4) };
const v0 = { feePayer: payer, instructions: [ix] };
const v1 = { ...v0, version: 1 } as const;
const lifetime = { blockhash: blockhash(fixture.blockhash), lastValidBlockHeight: 700n };
const options = { expectedGenesisHash: "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d" };
const feature = { owner: "Feature111111111111111111111111111111111111", executable: false, data: ["AQAAAAAAAAAA", "base64"] };
const reply = (value: unknown) => ({ send: async () => value });
const response = (value: unknown, slot = 100n) => reply({ context: { slot }, value });
const ok = { err: null, unitsConsumed: 200000n, loadedAccountsDataSize: 123456, fee: 10000n };

function provider(probe: object = {}, final: object = {}) {
  const methods = {
    getGenesisHash: vi.fn(() => reply(options.expectedGenesisHash)),
    getAccountInfo: vi.fn(() => response(feature)),
    simulateTransaction: vi
      .fn()
      .mockReturnValueOnce(response({ ...ok, ...probe }, 101n))
      .mockReturnValueOnce(response({ ...ok, ...final }, 102n)),
    getFeeForMessage: vi.fn(() => response(null, 103n)),
    sendTransaction: vi.fn(),
  };
  function decode(index: number) {
    const bytes = Buffer.from(methods.simulateTransaction.mock.calls[index][0], "base64");
    const transaction = getTransactionDecoder().decode(bytes);
    const compiled = getCompiledTransactionMessageDecoder().decode(transaction.messageBytes);
    return { bytes, transaction, compiled, message: decompileTransactionMessage(compiled) };
  }
  return { methods, rpc: methods as unknown as ResourceEstimationRpc, decode };
}

describe("transaction resource estimation", () => {
  it("keeps v0 default, prices the final limit and does not require v1 telemetry", async () => {
    const { rpc, methods, decode } = provider({ loadedAccountsDataSize: undefined }, { loadedAccountsDataSize: undefined, fee: 10221n });
    const result = await estimateTransactionResources(rpc, { ...v0, microLamportsPerCU: 1001n, maxTransactionFeeLamports: 10221n }, lifetime, options);
    expect(result.resources).toEqual({ version: 0, computeUnitLimit: 220000, microLamportsPerCU: 1001n, priorityFeeLamports: 221n });
    expect(result.fees).toEqual({ version: 0, baseFeeLamports: 10000n, transactionFeeLamports: 10221n, priorityFeeLamports: 221n });
    expect(result.loadedAccountsDataSize).toBeNull();
    expect(methods.getAccountInfo).not.toHaveBeenCalled();
    const probe = decode(0),
      final = decode(1);
    if (probe.message.version !== 0 || final.message.version !== 0) throw new Error("Expected v0");
    expect(getTransactionMessageComputeUnitLimit(probe.message)).toBe(1400000);
    expect(getTransactionMessageComputeUnitPrice(probe.message)).toBe(0n);
    expect(getTransactionMessageComputeUnitPrice(final.message)).toBe(1001n);
    expect(getTransactionMessageComputeUnitLimit(final.message)).toBe(220000);
    expect(getTransactionMessageLoadedAccountsDataSizeLimit(final.message)).toBeUndefined();
    expect(result.size.wireBytes).toBe(final.bytes.length);
    expect(final.bytes.length).toBe(probe.bytes.length);
    expect(methods.getFeeForMessage).not.toHaveBeenCalled();
  });

  it("verifies v1 loaded data and total bid on the original unsigned, sponsored blockhash", async () => {
    const { rpc, methods, decode } = provider({}, { fee: 10123n });
    const signTransactions = vi.fn();
    const request = { ...v1, feePayer: { address: payer, signTransactions }, priorityFeeLamports: 123n, heapBytes: 65536, commitment: "finalized" } as const;
    const result = await estimateTransactionResources(rpc, request, lifetime, { ...options, maxUnits: 210000, minContextSlot: 99n });
    expect(result).toMatchObject({
      unitsConsumed: 200000,
      loadedAccountsDataSize: 123456,
      marginClamped: true,
      verificationSlot: 102n,
      resources: { version: 1, computeUnitLimit: 210000, priorityFeeLamports: 123n, loadedAccountsDataSizeLimit: 123456, heapBytes: 65536 },
      fees: { priorityFeeLamports: 123n, transactionFeeLamports: 10123n },
      size: { version: 1, signatureCount: 2, instructionCount: 1, configBytes: 24 },
    });
    expect(methods.simulateTransaction).toHaveBeenCalledTimes(2);
    for (const i of [0, 1]) {
      const { bytes, transaction, compiled } = decode(i);
      expect(methods.simulateTransaction.mock.calls[i][1]).toEqual({
        encoding: "base64",
        sigVerify: false,
        commitment: "finalized",
        minContextSlot: i ? 101n : 99n,
      });
      expect(compiled.lifetimeToken).toBe(lifetime.blockhash);
      expect(Object.keys(transaction.signatures)).toEqual([payer, owner]);
      expect(Object.values(transaction.signatures)).toEqual([null, null]);
      if (compiled.version !== 1) throw new Error("Expected v1");
      expect(compiled.configValues.map((x) => x.value)).toEqual([i ? 123n : 0n, 210000, i ? 123456 : 67108864, 65536]);
      expect(result.size.wireBytes).toBe(bytes.length);
    }
    expect(signTransactions).not.toHaveBeenCalled();
    expect(methods.sendTransaction).not.toHaveBeenCalled();
  });

  it("retains the frozen v0 batch layout and existing limit when the budget is clamped", async () => {
    const compiled = getCompiledTransactionMessageDecoder().decode(Buffer.from(fixture.batch.messageBase64, "base64"));
    const { instructions } = decompileTransactionMessage(compiled);
    const { rpc, decode } = provider({ unitsConsumed: 395000n }, { unitsConsumed: 395000n });
    const result = await estimateTransactionResources(rpc, { feePayer: payer, instructions }, lifetime, options);
    expect(result.resources.computeUnitLimit).toBe(400000);
    for (const i of [0, 1]) expect(Buffer.from(decode(i).transaction.messageBytes).toString("base64")).toBe(fixture.batch.messageBase64);
  });

  it("keeps the v0 lookup snapshot and uses its slot as a lower bound", async () => {
    const { rpc, methods } = provider();
    const table = address(fixture.blockhash),
      a = address(fixture.pda),
      b = address(fixture.extra);
    const instructions = [{ ...ix, accounts: [...ix.accounts, { address: a, role: AccountRole.WRITABLE }, { address: b, role: AccountRole.READONLY }] }];
    const request = { ...v0, instructions, lookupTables: [table], lookupSnapshot: { slot: 100n, tables: [{ address: table, keys: [a, b] }] } };
    const result = await estimateTransactionResources(rpc, request, lifetime, options);
    expect(result.size.lookupAccountCount).toBe(2);
    expect(methods.simulateTransaction.mock.calls[0][1].minContextSlot).toBe(100n);
  });

  it("quotes only the final message bytes when simulation omits the fee", async () => {
    const { rpc, methods, decode } = provider({ fee: null }, { fee: null });
    methods.getFeeForMessage.mockReturnValue(response(10500n, 103n));
    const result = await estimateTransactionResources(rpc, { ...v1, priorityFeeLamports: 500n, maxTransactionFeeLamports: 10500n }, lifetime, options);
    expect(methods.getFeeForMessage).toHaveBeenCalledWith(Buffer.from(decode(1).transaction.messageBytes).toString("base64"), {
      commitment: "confirmed",
      minContextSlot: 102n,
    });
    expect(result.fees).toMatchObject({ baseFeeLamports: 10000n, transactionFeeLamports: 10500n });
  });

  it("never treats a missing quote as zero or as proof of compliance with a cap", async () => {
    const unknown = await estimateTransactionResources(provider({}, { fee: null }).rpc, v0, lifetime, options);
    expect(unknown.fees.transactionFeeLamports).toBeNull();
    await expect(
      estimateTransactionResources(provider({}, { fee: null }).rpc, { ...v0, maxTransactionFeeLamports: 11000n }, lifetime, options),
    ).rejects.toMatchObject({ code: "FEE_UNAVAILABLE" });
  });

  it("rejects over-cap bids before final simulation and checks final quotes independently", async () => {
    for (const policy of [{ maxPriorityFeeLamports: 1n }, { maxTransactionFeeLamports: 10001n }]) {
      const { rpc, methods } = provider();
      await expect(estimateTransactionResources(rpc, { ...v1, priorityFeeLamports: 2n, ...policy }, lifetime, { ...options, ...policy })).rejects.toMatchObject(
        { code: "FEE_CAP_EXCEEDED" },
      );
      expect(methods.simulateTransaction).toHaveBeenCalledTimes(1);
    }
    await expect(
      estimateTransactionResources(provider({ fee: null }).rpc, { ...v0, maxTransactionFeeLamports: 9999n }, lifetime, options),
    ).rejects.toMatchObject({ code: "FEE_CAP_EXCEEDED" });
    await expect(estimateTransactionResources(provider({}, { fee: 10001n }).rpc, v0, lifetime, options)).rejects.toMatchObject({ code: "INVALID_FEE_QUOTE" });
  });

  it.each([undefined, 0, -1, 1.5, 67108865, 123n])("rejects unusable v1 data measurements (%#)", async (loadedAccountsDataSize) => {
    const { rpc, methods } = provider({ loadedAccountsDataSize });
    await expect(estimateTransactionResources(rpc, v1, lifetime, options)).rejects.toMatchObject({
      code: "INVALID_SIMULATION_RESULT",
      details: { field: "loadedAccountsDataSize" },
    });
    expect(methods.simulateTransaction).toHaveBeenCalledTimes(1);
  });

  it.each([{ unitsConsumed: 0n }, { unitsConsumed: 200001n }, { unitsConsumed: 1 }, { loadedAccountsDataSize: undefined }, { loadedAccountsDataSize: 123457 }])(
    "rejects invalid or increased final resource use (%#)",
    async (final) => {
      await expect(estimateTransactionResources(provider({}, final).rpc, v1, lifetime, options)).rejects.toMatchObject({ code: "INVALID_SIMULATION_RESULT" });
    },
  );

  it("fails closed on inactive clusters, wrong genesis, stale nodes, and failed simulations", async () => {
    const { rpc, methods } = provider();
    methods.getAccountInfo.mockReturnValue(response(null));
    await expect(estimateTransactionResources(rpc, v1, lifetime, options)).rejects.toMatchObject({ code: "CLUSTER_VERSION_UNSUPPORTED" });
    await expect(estimateTransactionResources(rpc, v0, lifetime, { expectedGenesisHash: fixture.blockhash })).rejects.toMatchObject({
      code: "CLUSTER_MISMATCH",
    });
    expect(methods.simulateTransaction).not.toHaveBeenCalled();
    await expect(estimateTransactionResources(rpc, v0, lifetime, { ...options, minContextSlot: 102n })).rejects.toMatchObject({
      code: "INVALID_SIMULATION_RESULT",
    });
    await expect(estimateTransactionResources(provider({ err: "BlockhashNotFound" }).rpc, v0, lifetime, options)).rejects.toMatchObject({
      code: "SIMULATION_FAILED",
    });
    await expect(estimateTransactionResources(provider({}, { err: "InstructionError" }).rpc, v1, lifetime, options)).rejects.toMatchObject({
      code: "SIMULATION_FAILED",
    });
  });

  it("rejects a priority bid above the total cap even without a probe fee", async () => {
    const { rpc, methods } = provider({ fee: null });
    await expect(estimateTransactionResources(rpc, { ...v0, microLamportsPerCU: 1n, maxTransactionFeeLamports: 0n }, lifetime, options)).rejects.toMatchObject({
      code: "FEE_CAP_EXCEEDED",
      details: { actual: 1n, allowed: 0n },
    });
    expect(methods.simulateTransaction).toHaveBeenCalledTimes(1);
  });

  it("rejects stale fee quotes and provider wire caps", async () => {
    const { rpc, methods } = provider({}, { fee: null });
    methods.getFeeForMessage.mockReturnValue(response(10000n, 101n));
    await expect(estimateTransactionResources(rpc, v1, lifetime, options)).rejects.toMatchObject({ code: "INVALID_SIMULATION_RESULT" });
    const limited = provider();
    const rpcEvidence = { rpc: limited.rpc, genesisHash: options.expectedGenesisHash, version: 1, operations: {}, maxWireBytes: 100 } as const;
    await expect(estimateTransactionResources(limited.rpc, v1, lifetime, { ...options, rpcEvidence })).rejects.toMatchObject({ code: "TRANSACTION_TOO_LARGE" });
    expect(limited.methods.simulateTransaction).not.toHaveBeenCalled();
  });

  it("checks limits and cancellation before contacting the provider", async () => {
    const { rpc, methods } = provider();
    for (const invalid of [{ marginBps: 10001 }, { maxUnits: 0 }, { maxLoadedAccountsDataBytes: 67108865 }])
      await expect(estimateTransactionResources(rpc, v1, lifetime, { ...options, ...invalid })).rejects.toMatchObject({ code: "INVALID_RESOURCE_CONFIG" });
    await expect(estimateTransactionResources(rpc, { ...v1, maxWireBytes: 100 }, lifetime, options)).rejects.toMatchObject({ code: "TRANSACTION_TOO_LARGE" });
    const controller = new AbortController();
    controller.abort(new Error("Cancelled"));
    await expect(estimateTransactionResources(rpc, v0, lifetime, { ...options, abortSignal: controller.signal })).rejects.toThrow("Cancelled");
    expect(methods.getGenesisHash).not.toHaveBeenCalled();
  });

  it("isolates mutable caller data across RPC calls", async () => {
    const { rpc, decode } = provider();
    const data = ix.data.slice();
    const request = { ...v1, instructions: [{ ...ix, data }], maxTransactionFeeLamports: 10000n };
    const pending = estimateTransactionResources(rpc, request, lifetime, options);
    data.fill(0);
    request.maxTransactionFeeLamports = 0n;
    await pending;
    for (const i of [0, 1]) expect(Array.from(decode(i).message.instructions[0].data!)).toEqual([3, 4]);
  });

  it("works with Kit RPC transport conversion for v1 numbers", async () => {
    const transport = vi.fn(async ({ payload }: { payload: { method: string; id: number } }) => {
      const result =
        payload.method === "getGenesisHash"
          ? options.expectedGenesisHash
          : {
              context: { slot: 101 },
              value: payload.method === "getAccountInfo" ? feature : { err: null, unitsConsumed: 4000, fee: 10000, loadedAccountsDataSize: 9000 },
            };
      return { jsonrpc: "2.0", id: payload.id, result };
    });
    const rpc = createSolanaRpcFromTransport(transport as RpcTransport);
    const estimate = await estimateTransactionResources(rpc, v1, lifetime, options);
    expect(estimate.resources).toMatchObject({ version: 1, computeUnitLimit: 4400, loadedAccountsDataSizeLimit: 9000 });
    expect(estimate.fees.transactionFeeLamports).toBe(10000n);
  });
});
