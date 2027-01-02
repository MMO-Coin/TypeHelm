import {
  AccountRole,
  appendTransactionMessageInstructions,
  blockhash,
  compileTransaction,
  createSolanaRpcFromTransport,
  createTransactionMessage,
  generateKeyPairSigner,
  getAddressDecoder,
  getSignatureFromTransaction,
  getTransactionEncoder,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
  signTransaction,
  signature,
  type RpcTransport,
  type Signature,
} from "@solana/kit";
import { describe, expect, it, vi } from "vitest";
import { buildTransactionMessage, readTransaction, type ReadableTransactionVersion, type TransactionReadOptions } from "../../src/transactions.js";

const options = { expectedGenesisHash: "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d" };
const lifetime = { blockhash: blockhash("11111111111111111111111111111111"), lastValidBlockHeight: 10n };
const key = (n: number) => getAddressDecoder().decode(new Uint8Array(32).fill(n));
const programAddress = key(10);
const other = signature("1".repeat(64));
const loadedAddresses = { writable: [key(3), key(4)], readonly: [key(5), key(6)] };
const inputs = [
  { address: key(6), role: AccountRole.READONLY },
  { address: key(3), role: AccountRole.WRITABLE },
  { address: key(5), role: AccountRole.READONLY },
  { address: key(4), role: AccountRole.WRITABLE },
];

async function signed(version: ReadableTransactionVersion) {
  const payer = await generateKeyPairSigner();
  const owner = await generateKeyPairSigner();
  const feePayer = payer.address;
  const instructions = [
    {
      programAddress,
      accounts: [{ address: owner.address, role: AccountRole.READONLY_SIGNER }, ...inputs],
      data: new Uint8Array(version === 1 ? 1500 : 8).fill(42),
    },
  ];
  const tables = [
    { address: key(1), keys: [key(5), key(3)] },
    { address: key(2), keys: [key(4), key(6)] },
  ];
  const message =
    version === "legacy"
      ? setTransactionMessageLifetimeUsingBlockhash(
          lifetime,
          setTransactionMessageFeePayer(feePayer, appendTransactionMessageInstructions(instructions, createTransactionMessage({ version }))),
        )
      : version === 0
        ? buildTransactionMessage(
            { version, feePayer, instructions, lookupTables: tables.map((t) => t.address), lookupSnapshot: { slot: 2n, tables } },
            lifetime,
          )
        : buildTransactionMessage(
            { version, feePayer, instructions, computeUnitLimit: 100_000, loadedAccountsDataSizeLimit: 99000, priorityFeeLamports: 98n },
            lifetime,
          );
  const tx = await signTransaction([payer.keyPair, owner.keyPair], compileTransaction(message));
  const wire = Buffer.from(getTransactionEncoder().encode(tx));
  const meta = { err: null, loadedAddresses: version === 0 ? loadedAddresses : { writable: [], readonly: [] } };
  return {
    wire,
    tx,
    id: getSignatureFromTransaction(tx),
    payer: feePayer,
    owner: owner.address,
    response: { version, slot: 88, transaction: [wire.toString("base64"), "base64"], meta },
  };
}

function server(result: unknown, error?: unknown) {
  const calls = vi.fn();
  const transport = async ({ payload }: Parameters<RpcTransport>[0]) => {
    const { id, method, params } = payload as { id: string; method: string; params: unknown[] };
    calls(method, params);
    const base = { id, jsonrpc: "2.0" };
    if (method === "getGenesisHash") return { ...base, result: options.expectedGenesisHash };
    if (method !== "getTransaction") throw new Error("Unexpected method " + method);
    return error ? { ...base, error } : { ...base, result };
  };
  return { rpc: createSolanaRpcFromTransport(transport as RpcTransport), calls };
}

describe("readTransaction with Kit RPC transport", () => {
  it.each(["legacy", 0, 1] as const)("reads signed %s and requests the numeric cap once", async (version) => {
    const { tx, id, response, payer, owner, wire } = await signed(version);
    const { rpc, calls } = server(response);
    const actual = await readTransaction(rpc, id, options);
    expect(calls).toHaveBeenCalledTimes(2);
    expect(calls).toHaveBeenLastCalledWith("getTransaction", [id, { encoding: "base64", commitment: "confirmed", maxSupportedTransactionVersion: 1 }]);
    expect(actual).toMatchObject({ signature: id, version, feePayer: payer, signerAddresses: [payer, owner], slot: 88n, err: null });
    expect(actual?.messageBytes).toEqual(tx.messageBytes);
    expect(actual?.instructions[0].accounts?.slice(1).map(({ address, role }) => ({ address, role }))).toEqual(inputs);
    if (version === 0) {
      expect(await readTransaction(rpc, id, { ...options, maxSupportedTransactionVersion: 0 })).toEqual(actual);
      expect(actual?.accountKeys).toEqual([payer, owner, programAddress, ...loadedAddresses.writable, ...loadedAddresses.readonly]);
      expect(actual?.instructions[0].accounts?.[1]).toMatchObject({ lookupTableAddress: key(2), addressIndex: 1 });
    }
    if (version === 1) {
      expect(wire.length).toBeGreaterThan(1232);
      expect(actual?.transactionConfig).toEqual({ computeUnitLimit: 100_000, loadedAccountsDataSizeLimit: 99000, priorityFeeLamports: 98n });
    }
  });

  it("keeps failure, missing metadata and pruned history distinct", async () => {
    const { id, response } = await signed("legacy");
    const failed = { ...response, meta: { err: "AccountInUse" }, version: undefined };
    const { rpc, calls } = server(failed);
    expect(await readTransaction(rpc, id, { ...options, maxSupportedTransactionVersion: 0, commitment: "finalized" })).toMatchObject({
      version: "legacy",
      err: "AccountInUse",
    });
    // Kit omits the server default (finalized) from the JSON-RPC payload.
    expect(calls).toHaveBeenLastCalledWith("getTransaction", [id, { maxSupportedTransactionVersion: 0, encoding: "base64" }]);
    expect(await readTransaction(server({ ...response, meta: null }).rpc, id, options)).toMatchObject({ meta: null, err: undefined });
    expect(await readTransaction(server(null).rpc, id, options)).toBeNull();
  });

  it("does not substitute missing or mismatched historical lookups", async () => {
    const { id, response } = await signed(0);
    for (const loaded of [undefined, { ...loadedAddresses, writable: [key(3)] }, { ...loadedAddresses, readonly: ["bad", key(6)] }])
      await expect(readTransaction(server({ ...response, meta: { err: null, loadedAddresses: loaded } }).rpc, id, options)).rejects.toMatchObject({
        code: "INVALID_LOOKUP_TABLE",
      });
  });

  it("checks the requested id, message and every signature", async () => {
    const { id, response, wire } = await signed(1);
    await expect(readTransaction(server(response).rpc, other, options)).rejects.toMatchObject({ code: "INVALID_SIGNATURE" });
    for (const offset of [-1, -129, -128, -64]) {
      const changed = Buffer.from(wire);
      if (offset === -1) changed.subarray(-64).fill(0);
      else changed[changed.length + offset] ^= 1;
      const transaction = [changed.toString("base64"), "base64"];
      await expect(readTransaction(server({ ...response, transaction }).rpc, id, options)).rejects.toMatchObject({ code: "INVALID_SIGNATURE" });
    }
  });

  it("rejects inconsistent envelopes and over-cap replies", async () => {
    const { id, response } = await signed(1);
    for (const patch of [
      { version: 0 },
      { version: undefined },
      { version: "1" },
      { slot: -1 },
      { meta: {} },
      { transaction: [response.transaction[0], "json"] },
    ])
      await expect(readTransaction(server({ ...response, ...patch }).rpc, id, options)).rejects.toMatchObject({ code: "INVALID_TRANSACTION_RESPONSE" });
    await expect(readTransaction(server(response).rpc, id, { ...options, maxSupportedTransactionVersion: 0 })).rejects.toMatchObject({
      code: "UNSUPPORTED_TRANSACTION_VERSION",
    });
  });

  it("maps unsupported RPC versions without retrying or downgrading", async () => {
    const { rpc, calls } = server(null, { code: -32015, message: "Unsupported transaction version" });
    await expect(readTransaction(rpc, other, options)).rejects.toMatchObject({ code: "RPC_VERSION_UNSUPPORTED" });
    expect(calls).toHaveBeenCalledTimes(2);
  });

  it("stops before disclosing a signature to the wrong cluster", async () => {
    const { rpc, calls } = server(null);
    await expect(readTransaction(rpc, "bad" as Signature, options)).rejects.toMatchObject({ code: "INVALID_SIGNATURE" });
    await expect(readTransaction(rpc, other, { ...options, commitment: "processed" } as unknown as TransactionReadOptions)).rejects.toMatchObject({
      details: { field: "commitment" },
    });
    await expect(readTransaction(rpc, other, { ...options, abortSignal: AbortSignal.abort() })).rejects.toMatchObject({ name: "AbortError" });
    expect(calls).not.toHaveBeenCalled();
    await expect(readTransaction(rpc, other, { expectedGenesisHash: lifetime.blockhash })).rejects.toMatchObject({ code: "CLUSTER_MISMATCH" });
    expect(calls).toHaveBeenCalledTimes(1);
  });
});
