import { createSolanaRpcFromTransport, signature, type Base64EncodedWireTransaction, type RpcTransport } from "@solana/kit";
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import {
  assertTransactionCapabilities,
  inspectTransactionCapabilities,
  type CapabilityOptions,
  type CapabilityRpc,
  type RpcCapabilityEvidence,
  type WalletRequirement,
} from "../../src/transactions.js";

const genesis = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";
const v1 = { expectedGenesisHash: genesis, version: 1 } as const;
const historyProbe = { signature: signature("1".repeat(64)), slot: 50n };
const reply = <T>(result: T) => ({ send: async () => result });

function feature(slot = 90n, tag = 1) {
  const data = Buffer.alloc(9);
  data[0] = tag;
  data.writeBigUInt64LE(slot, 1);
  return { owner: "Feature111111111111111111111111111111111111", executable: false, data: [data.toString("base64"), "base64"] };
}

function provider(account: unknown = feature()) {
  const methods = {
    getGenesisHash: vi.fn(() => reply(genesis)),
    getAccountInfo: vi.fn(() => reply({ context: { slot: 90n }, value: account })),
    getTransaction: vi.fn(() => reply({ version: 1, slot: 50n, transaction: { signatures: [historyProbe.signature] } })),
    getSignatureStatuses: vi.fn(() => reply({ context: { slot: 91n }, value: [{ slot: 50n, confirmationStatus: "finalized" }] })),
    simulateTransaction: vi.fn(),
    sendTransaction: vi.fn(),
  };
  const rpc = methods as unknown as CapabilityRpc;
  const rpcEvidence: RpcCapabilityEvidence = { rpc, genesisHash: genesis, version: 1, operations: { read: true, simulate: true, submit: true, confirm: true } };
  return { methods, rpc, rpcEvidence };
}

function wallet(versions?: readonly unknown[], partialSigning?: boolean): WalletRequirement {
  return {
    features: {
      "solana:signTransaction": { supportedTransactionVersions: versions, signTransaction: vi.fn() },
      "solana:signAndSendTransaction": { supportedTransactionVersions: [1], signAndSendTransaction: vi.fn() },
    },
    operation: "signTransaction",
    partialSigning,
  };
}

describe("transaction capability inspection", () => {
  it("keeps the v0 default and inspects only the selected wallet method", async () => {
    const { rpc, methods } = provider();
    const signer = wallet(["legacy", 0]);
    const report = await inspectTransactionCapabilities(rpc, { expectedGenesisHash: genesis, wallets: [signer] });
    expect(report).toMatchObject({ version: 0, cluster: "supported", sdk: "supported", limits: { maxWireBytes: 1232 }, wallets: ["supported"] });
    expect(methods.getAccountInfo).not.toHaveBeenCalled();
    const other = await inspectTransactionCapabilities(rpc, { ...v1, wallets: [signer] });
    expect(other.wallets).toEqual(["unsupported"]);
    const direct = await inspectTransactionCapabilities(rpc, { ...v1, wallets: [{ ...signer, operation: "signAndSendTransaction" }] });
    expect(direct.wallets).toEqual(["supported"]);
    for (const method of Object.values(signer.features)) {
      for (const value of Object.values(method as object)) if (typeof value === "function") expect(value).not.toHaveBeenCalled();
    }
  });

  it("checks activation at the finalized bank and does not infer RPC support from the SDK", async () => {
    const { rpc, methods } = provider();
    const report = await inspectTransactionCapabilities(rpc, v1);
    expect(methods.getAccountInfo).toHaveBeenCalledWith("txv1aq4pp281K9um3tnPgkfX8UqtFT6wcVW3hNezGLL", { commitment: "finalized", encoding: "base64" });
    expect(report).toMatchObject({ cluster: "supported", sdk: "supported", limits: { maxWireBytes: 4096 } });
    expect(report.rpc).toEqual({ read: "unknown", simulate: "unknown", submit: "unknown", confirm: "unknown" });
    expect(() => assertTransactionCapabilities(report, "sign")).toThrowError(expect.objectContaining({ code: "MISSING_REQUIRED_SIGNER" }));
    expect(() => assertTransactionCapabilities(report, "simulate")).toThrowError(expect.objectContaining({ code: "RPC_VERSION_UNSUPPORTED" }));
    expect(methods.sendTransaction).not.toHaveBeenCalled();
    expect(methods.simulateTransaction).not.toHaveBeenCalled();
  });

  it.each([
    [null, "unsupported"],
    [feature(91n), "unsupported"],
    [feature(0n, 0), "unsupported"],
    [feature(0n, 2), "unknown"],
    [{ ...feature(), owner: genesis }, "unknown"],
    [{ ...feature(), executable: true }, "unknown"],
    [{ ...feature(), data: ["AQ==", "base64"] }, "unknown"],
  ] as const)("fails closed on absent, pending or malformed feature evidence (%#)", async (account, expected) => {
    const { rpc, rpcEvidence } = provider(account);
    const report = await inspectTransactionCapabilities(rpc, { ...v1, rpcEvidence });
    expect(report.cluster).toBe(expected);
    expect(() => assertTransactionCapabilities(report, "simulate")).toThrowError(expect.objectContaining({ code: "CLUSTER_VERSION_UNSUPPORTED" }));
  });

  it("rejects a wrong genesis before checking features or history", async () => {
    const { rpc, methods } = provider();
    await expect(inspectTransactionCapabilities(rpc, { ...v1, expectedGenesisHash: "1".repeat(32), historyProbe })).rejects.toMatchObject({
      code: "CLUSTER_MISMATCH",
    });
    expect(methods.getAccountInfo).not.toHaveBeenCalled();
    expect(methods.getTransaction).not.toHaveBeenCalled();
  });

  it("rejects future formats, increased wire ceilings and cancellation before RPC", async () => {
    const { rpc, methods } = provider();
    await expect(inspectTransactionCapabilities(rpc, { ...v1, version: 2 } as unknown as CapabilityOptions)).rejects.toMatchObject({
      code: "UNSUPPORTED_TRANSACTION_VERSION",
    });
    await expect(inspectTransactionCapabilities(rpc, { ...v1, maxWireBytes: 8192 })).rejects.toMatchObject({ code: "INVALID_TRANSACTION_LIMIT" });
    await expect(inspectTransactionCapabilities(rpc, { ...v1, abortSignal: AbortSignal.abort() })).rejects.toMatchObject({ name: "AbortError" });
    expect(methods.getGenesisHash).not.toHaveBeenCalled();
  });

  it("requires independently verified partial signing from both owner and sponsor", async () => {
    const { rpc, rpcEvidence } = provider();
    const owner = wallet([0, 1], true);
    for (const sponsor of [wallet([0], true), wallet([1]), wallet([1], false), wallet(undefined, true), wallet(["1"], true)]) {
      const report = await inspectTransactionCapabilities(rpc, { ...v1, wallets: [owner, sponsor], rpcEvidence });
      expect(() => assertTransactionCapabilities(report, "execute")).toThrowError(
        expect.objectContaining({
          code: "WALLET_VERSION_UNSUPPORTED",
          details: expect.objectContaining({ walletIndex: 1 }),
        }),
      );
    }
    const ok = await inspectTransactionCapabilities(rpc, { ...v1, wallets: [owner, wallet([1], true)], rpcEvidence });
    assertTransactionCapabilities(ok, "execute");
  });

  it("intersects network, provider, caller and wallet ceilings without mutating defaults", async () => {
    const { rpc, rpcEvidence } = provider();
    const inspect = (walletCap: number, providerCap: number, maxWireBytes?: number) =>
      inspectTransactionCapabilities(rpc, {
        ...v1,
        maxWireBytes,
        wallets: [{ ...wallet([1]), maxWireBytes: walletCap }],
        rpcEvidence: { ...rpcEvidence, maxWireBytes: providerCap },
      });
    expect((await inspect(8192, 8192)).limits.maxWireBytes).toBe(4096);
    expect((await inspect(2000, 3000)).limits.maxWireBytes).toBe(2000);
    expect((await inspect(2000, 1600)).limits.maxWireBytes).toBe(1600);
    expect((await inspect(2000, 1600, 1500)).limits.maxWireBytes).toBe(1500);
    await expect(inspect(0, 8192)).rejects.toMatchObject({ code: "INVALID_TRANSACTION_LIMIT" });
  });

  it("keeps read, simulation, submission and confirmation evidence separate and endpoint-specific", async () => {
    const { rpc, rpcEvidence } = provider();
    for (const other of [{ rpc: provider().rpc }, { genesisHash: "1".repeat(32) }, { version: 0 as const }]) {
      expect((await inspectTransactionCapabilities(rpc, { ...v1, rpcEvidence: { ...rpcEvidence, ...other } })).rpc.submit).toBe("unknown");
    }
    const report = await inspectTransactionCapabilities(rpc, {
      ...v1,
      wallets: [wallet([1])],
      rpcEvidence: { ...rpcEvidence, operations: { read: true, simulate: false } },
    });
    assertTransactionCapabilities(report, "read");
    expect(report.rpc).toEqual({ read: "supported", simulate: "unsupported", submit: "unknown", confirm: "unknown" });
    expect(() => assertTransactionCapabilities(report, "execute")).toThrowError(expect.objectContaining({ code: "RPC_VERSION_UNSUPPORTED" }));
  });

  it("checks a known transaction and its finalized status without broadcasting", async () => {
    const { rpc, methods } = provider();
    const report = await inspectTransactionCapabilities(rpc, { ...v1, historyProbe });
    expect(methods.getTransaction).toHaveBeenCalledWith(historyProbe.signature, {
      maxSupportedTransactionVersion: 1,
      commitment: "finalized",
      encoding: "json",
    });
    expect(methods.getSignatureStatuses).toHaveBeenCalledWith([historyProbe.signature], { searchTransactionHistory: true });
    expect(report.rpc).toEqual({ read: "supported", confirm: "supported", simulate: "unknown", submit: "unknown" });
    expect(methods.sendTransaction).not.toHaveBeenCalled();
    methods.getTransaction.mockReturnValueOnce(reply({ version: 0, slot: 50n, transaction: { signatures: [historyProbe.signature] } }));
    const mismatch = await inspectTransactionCapabilities(rpc, { ...v1, historyProbe });
    expect(mismatch.rpc.read).toBe("unsupported");
    expect(methods.getSignatureStatuses).toHaveBeenCalledTimes(1);
  });

  it("distinguishes pruned history from an explicit unsupported-version response through Kit", async () => {
    let pruned = true;
    const transport = async ({ payload }: Parameters<RpcTransport>[0]) => {
      const { id, method } = payload as { id: string; method: string };
      const base = { id, jsonrpc: "2.0" };
      if (method === "getGenesisHash") return { ...base, result: genesis };
      if (method === "getAccountInfo") return { ...base, result: { context: { slot: 90 }, value: feature() } };
      if (method === "getTransaction")
        return pruned ? { ...base, result: null } : { ...base, error: { code: -32015, message: "Unsupported transaction version" } };
      throw new Error("Unexpected RPC call " + method);
    };
    const rpc = createSolanaRpcFromTransport(transport as RpcTransport);
    const first = await inspectTransactionCapabilities(rpc, { ...v1, historyProbe });
    expect(first.cluster).toBe("supported");
    expect(first.rpc.read).toBe("unknown");
    pruned = false;
    expect((await inspectTransactionCapabilities(rpc, { ...v1, historyProbe })).rpc.read).toBe("unsupported");
  });

  it("only probes simulation with unsigned bytes of the requested version", async () => {
    const { rpc, methods } = provider();
    const fixture = JSON.parse(readFileSync(new URL("../fixtures/transactions/v0.json", import.meta.url), "utf8"));
    const bytes = Buffer.concat([Buffer.of(1), Buffer.alloc(64), Buffer.from(fixture.ownerPays.messageBase64, "base64")]);
    const wire = () => bytes.toString("base64") as Base64EncodedWireTransaction;
    const probe = { expectedGenesisHash: genesis, simulationProbe: wire() };
    methods.simulateTransaction.mockReturnValue(reply({ value: { err: null, unitsConsumed: 100n } }));
    expect((await inspectTransactionCapabilities(rpc, probe)).rpc.simulate).toBe("supported");
    expect(methods.simulateTransaction).toHaveBeenCalledWith(wire(), { encoding: "base64", sigVerify: false, replaceRecentBlockhash: true });
    expect((await inspectTransactionCapabilities(rpc, { ...probe, version: 1 })).rpc.simulate).toBe("unknown");
    bytes[1] = 1;
    expect((await inspectTransactionCapabilities(rpc, { ...probe, simulationProbe: wire() })).rpc.simulate).toBe("unknown");
    expect(methods.simulateTransaction).toHaveBeenCalledTimes(1);
    expect(methods.sendTransaction).not.toHaveBeenCalled();
  });

  it("does not let evidence invent missing methods or an absent wallet feature", async () => {
    const { rpc, rpcEvidence } = provider();
    const limited = { getGenesisHash: rpc.getGenesisHash, getAccountInfo: rpc.getAccountInfo };
    const report = await inspectTransactionCapabilities(limited, {
      ...v1,
      rpcEvidence: { ...rpcEvidence, rpc: limited },
      wallets: [{ features: {}, operation: "signTransaction" }],
    });
    expect(report.rpc).toEqual({ read: "unsupported", simulate: "unsupported", submit: "unsupported", confirm: "unsupported" });
    expect(report.wallets).toEqual(["unsupported"]);
  });
});
