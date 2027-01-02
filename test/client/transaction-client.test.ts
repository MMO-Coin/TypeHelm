import {
  address,
  blockhash,
  generateKeyPairSigner,
  getBase58Decoder,
  getSignatureFromTransaction,
  type Rpc,
  type SolanaRpcApi,
  type TransactionSigner,
} from "@solana/kit";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { buildIdl } from "../../src/compiler/idl.js";
import { generate } from "../../src/compiler/index.js";
import { writeClient } from "../../src/tools/clientgen.js";
import { clientTransactionOptions, decodeTransaction, readTransaction, type RpcCapabilityEvidence } from "../../src/transactions.js";

const root = fileURLToPath(new URL("../../", import.meta.url));
const fixture = JSON.parse(readFileSync(path.join(root, "test/fixtures/transactions/v0.json"), "utf8"));
const lifetime = { blockhash: blockhash(fixture.blockhash), lastValidBlockHeight: 700n };
const expectedGenesisHash = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";
const programId = address(fixture.program);
const book = address(fixture.pda);
const feature = { owner: "Feature111111111111111111111111111111111111", executable: false, data: ["AQAAAAAAAAAA", "base64"] };
let counter: typeof import("../golden/counter.client.js").counter;
let ledger: typeof import("../golden/ledgerbook.client.js");
let out: string;
beforeAll(async () => {
  mkdirSync(path.join(root, "target"), { recursive: true });
  out = mkdtempSync(path.join(root, "target", "client-versions-"));
  async function load(name: string) {
    const { model } = generate(path.join(root, "examples", name + ".ts"));
    const file = writeClient(buildIdl(model, programId), path.join(out, name + ".client.ts")).path;
    expect(readFileSync(file, "utf8").match(/from "[^"]+";/g)).toEqual(['from "@solana/kit";']);
    return import(pathToFileURL(file).href);
  }
  counter = (await load("counter")).counter;
  ledger = await load("ledgerbook");
});
afterAll(() => {
  if (out) rmSync(out, { recursive: true, force: true });
});

const reply = (value: unknown) => ({ send: async () => value });
const response = (value: unknown, slot = 101n) => reply({ context: { slot }, value });
function provider(version: 0 | 1 = 1) {
  const value = {
    err: null,
    logs: ["verified"],
    unitsConsumed: 50000n,
    loadedAccountsDataSize: 64000,
    fee: 10000n,
    returnData: { programId, data: [Buffer.of(42, 0, 0, 0, 0, 0, 0, 0).toString("base64"), "base64"] },
  };
  const methods = {
    getGenesisHash: vi.fn(() => reply(expectedGenesisHash)),
    getAccountInfo: vi.fn(() => response(feature)),
    getLatestBlockhash: vi.fn(() => response(lifetime, 99n)),
    getBlockHeight: vi.fn(() => reply(700n)),
    simulateTransaction: vi.fn((_wire: string) => response(value)),
    sendTransaction: vi.fn((wire: string) => reply(getSignatureFromTransaction(decodeTransaction(wire)))),
    getSignatureStatuses: vi.fn(() => response([{ slot: 105n, confirmationStatus: "finalized", err: null }], 110n)),
    getTransaction: vi.fn(),
  };
  const rpc = methods as unknown as Rpc<SolanaRpcApi>;
  const rpcEvidence: RpcCapabilityEvidence = { rpc, version, genesisHash: expectedGenesisHash, operations: { submit: true, confirm: true } };
  const config = { version, expectedGenesisHash, rpcEvidence };
  return { rpc, methods, config, options: clientTransactionOptions(config), value };
}

describe("generated client transaction integration", () => {
  it("preserves the frozen default wire with explicit version zero", async () => {
    const { rpc, methods } = provider(0);
    const ix = await counter.increment({ authority: address(fixture.owner), counter: book }, { by: 5n });
    await counter.simulate(rpc, address(fixture.payer), [ix], { version: 0 });
    const bytes = Buffer.from(methods.simulateTransaction.mock.calls[0][0], "base64");
    expect(bytes).toEqual(Buffer.concat([Buffer.of(2), Buffer.alloc(128), Buffer.from(fixture.sponsored.messageBase64, "base64")]));
    expect(methods.getGenesisHash).not.toHaveBeenCalled();
    expect(methods.simulateTransaction).toHaveBeenCalledTimes(1);
  });
  it.each([0, 1] as const)("sends a sponsored v%i batch once using the final simulated bytes", async (version) => {
    const { rpc, methods, options } = provider(version);
    const payer = await generateKeyPairSigner();
    const owner = await generateKeyPairSigner();
    const ix = await counter.increment({ authority: owner, counter: book }, { by: 5n });
    const instructions = [ix, ix];
    if (version === 1) instructions.push({ programAddress: programId, data: new Uint8Array(1500) });
    const id = await counter.sendInstructions({ rpc }, payer, instructions, options);
    expect(methods.sendTransaction).toHaveBeenCalledTimes(1);
    expect(methods.simulateTransaction).toHaveBeenCalledTimes(2);
    const wire = methods.sendTransaction.mock.calls[0][0];
    const decoded = decodeTransaction(wire);
    expect(decoded.version).toBe(version);
    expect(decoded.signerAddresses).toEqual([payer.address, owner.address]);
    expect(decoded.instructions.slice(0, 2).map((ix) => ix.programAddress)).toEqual([programId, programId]);
    expect(getSignatureFromTransaction(decoded)).toBe(id);
    expect(decoded.messageBytes).toEqual(decodeTransaction(methods.simulateTransaction.mock.calls[1][0]).messageBytes);
    expect(methods.getSignatureStatuses).toHaveBeenCalledWith([id], { searchTransactionHistory: true });
    if (version === 1) {
      expect(decoded.transactionConfig).toMatchObject({ computeUnitLimit: 55000, loadedAccountsDataSizeLimit: 64000 });
      expect(Buffer.from(wire, "base64").length).toBeGreaterThan(1232);
    }
  });
  it("keeps only the generated v0 view last in both unsigned simulations", async () => {
    const { rpc, methods } = provider(0);
    const { ledgerbook, Status } = ledger;
    const options = clientTransactionOptions({ version: 0, expectedGenesisHash, heapBytes: 65536 });
    expect(await ledgerbook.views.total(rpc, book, { book }, { status: Status.Pending }, options)).toBe(42n);
    expect(methods.simulateTransaction).toHaveBeenCalledTimes(2);
    for (const [wire] of methods.simulateTransaction.mock.calls) {
      const { instructions } = decodeTransaction(wire);
      expect(instructions.at(-1)?.programAddress).toBe(programId);
      expect(instructions.slice(0, -1).map((ix) => ix.data?.[0])).toEqual([2, 1]);
    }
    expect(methods.sendTransaction).not.toHaveBeenCalled();
  });
  it("passes v1 priority fees to the final simulation and honors cancellation", async () => {
    const { rpc, methods, value } = provider();
    const ix = await counter.increment({ authority: address(fixture.owner), counter: book }, { by: 1n });
    const options = clientTransactionOptions({ version: 1, expectedGenesisHash, priorityFeeLamports: 7n });
    methods.simulateTransaction.mockReturnValueOnce(response(value)).mockReturnValueOnce(response({ ...value, fee: 10007n }));
    await counter.simulate(rpc, book, [ix], options);
    expect(methods.simulateTransaction.mock.calls.map(([wire]) => decodeTransaction(wire).transactionConfig?.priorityFeeLamports)).toEqual([0n, 7n]);
    await expect(counter.simulate(rpc, book, [ix], { ...options, abortSignal: AbortSignal.abort() })).rejects.toMatchObject({ name: "AbortError" });
    expect(methods.getLatestBlockhash).toHaveBeenCalledTimes(1);
  });
  it("simulates views with the final return data, excluding other programs", async () => {
    const { rpc, methods, options, value } = provider();
    const { ledgerbook, Status } = ledger;
    methods.simulateTransaction.mockReturnValueOnce(response({ ...value, returnData: null }));
    const payer = address(fixture.payer);
    expect(await ledgerbook.views.total(rpc, payer, { book }, { status: Status.Approved }, options)).toBe(42n);
    expect(methods.simulateTransaction).toHaveBeenCalledTimes(2);
    expect(methods.simulateTransaction.mock.calls.map(([wire]) => decodeTransaction(wire).version)).toEqual([1, 1]);
    value.returnData.programId = book;
    const ix = await ledgerbook.total({ book }, { status: Status.Pending });
    expect(await ledgerbook.simulate(rpc, payer, [ix], options)).toEqual({ err: null, logs: value.logs, unitsConsumed: 50000n, returnData: null });
    methods.simulateTransaction.mockReturnValue(response({ ...value, err: "AccountInUse", logs: ["failed call"] }));
    expect(await ledgerbook.simulate(rpc, payer, [ix], options)).toMatchObject({ err: "AccountInUse", logs: ["failed call"] });
    await expect(ledgerbook.views.total(rpc, payer, { book }, { status: Status.Pending }, options)).rejects.toThrow(/failed call/);
    expect(methods.sendTransaction).not.toHaveBeenCalled();
  });
  it("refuses missing, mismatched or unsupported runtimes before RPC", async () => {
    const { rpc, methods, options } = provider();
    for (const bad of [{ version: 1 }, { version: 2 }, { ...options, version: 0 }]) {
      await expect(counter.simulate(rpc, book, [], bad as never)).rejects.toThrow(/clientTransactionOptions/);
    }
    expect(methods.getLatestBlockhash).not.toHaveBeenCalled();
  });
  it("stops before signing on provider, cluster, fee or wallet failures", async () => {
    const { rpc, config, methods, options } = provider();
    const signTransactions = vi.fn();
    const payer = { address: address(fixture.payer), signTransactions } as TransactionSigner;
    const ix = await counter.increment({ authority: payer, counter: book }, { by: 5n });
    const send = (opts: typeof options) => counter.sendInstructions({ rpc }, payer, [ix], opts);
    await expect(send(clientTransactionOptions({ version: 1, expectedGenesisHash }))).rejects.toMatchObject({ code: "RPC_VERSION_UNSUPPORTED" });
    methods.getAccountInfo.mockReturnValueOnce(response(null));
    await expect(send(options)).rejects.toMatchObject({ code: "CLUSTER_VERSION_UNSUPPORTED" });
    await expect(send(clientTransactionOptions({ ...config, maxTransactionFeeLamports: 5n }))).rejects.toMatchObject({ code: "FEE_CAP_EXCEEDED" });
    await expect(send(options)).rejects.toMatchObject({ code: "WALLET_VERSION_UNSUPPORTED" });
    expect(signTransactions).not.toHaveBeenCalled();
    expect(methods.sendTransaction).not.toHaveBeenCalled();
  });
  it("uses signed v1 history for CPI events and never appends loaded keys twice", async () => {
    const { rpc, methods, options } = provider();
    const payer = await generateKeyPairSigner();
    const { ledgerbook, getFiledCodec } = ledger;
    const file = await ledgerbook.file({ who: payer, book }, { amount: 9n, note: "test", memo: null });
    const signature = await ledgerbook.sendInstructions({ rpc }, payer, [file], options);
    const wire = methods.sendTransaction.mock.calls[0][0];
    const { accountKeys } = decodeTransaction(wire);
    const data = { index: 1n, who: payer.address, amount: 9n, memo: null };
    const event = Buffer.concat([Buffer.of(228, 69, 165, 46, 81, 203, 154, 29, 11, 65, 121, 112, 251, 47, 14, 114), Buffer.from(getFiledCodec().encode(data))]);
    const inner = { programIdIndex: accountKeys.indexOf(programId), data: getBase58Decoder().decode(event) };
    const meta = { err: null, logMessages: [], innerInstructions: [{ instructions: [inner] }] };
    methods.getTransaction.mockReturnValue(reply({ version: 1, transaction: [wire, "base64"], slot: 105n, meta }));
    const tx = await readTransaction(rpc, signature, { expectedGenesisHash });
    expect(ledgerbook.eventsOf(tx)).toEqual([{ name: "Filed", data }]);
    expect(ledgerbook.eventsOf({ ...tx!, err: "AccountInUse" })).toEqual([]);
    const raw = { transaction: { message: { accountKeys } }, meta };
    const failed = { ...meta, err: { InstructionError: [1, "InvalidArgument"] } };
    expect(ledgerbook.eventsOf(raw)).toEqual([{ name: "Filed", data }]);
    expect(ledgerbook.eventsOf({ ...raw, meta: failed })).toEqual([]);
    expect(ledgerbook.eventsOf({ ...raw, err: failed.err })).toEqual([]);
    expect(ledgerbook.eventsOf({ ...tx!, err: null, meta: failed })).toEqual([]);
    const notification = { value: { signature, err: null, logs: ["Program " + programId + " invoke [2]"] } };
    const subs = { logsNotifications: () => ({ subscribe: async () => [notification] }) } as unknown as Parameters<typeof ledgerbook.watchEvents>[0];
    const received = [];
    for await (const entry of ledgerbook.watchEvents(subs, { rpc, transactions: options, abortSignal: new AbortController().signal })) received.push(entry);
    expect(received).toEqual([{ signature, event: { name: "Filed", data } }]);
    expect(methods.getTransaction).toHaveBeenLastCalledWith(signature, { encoding: "base64", maxSupportedTransactionVersion: 1, commitment: "confirmed" });
    methods.getTransaction.mockReturnValueOnce(reply({ ...raw, meta: failed }));
    for await (const entry of ledgerbook.watchEvents(subs, { rpc, abortSignal: new AbortController().signal })) received.push(entry);
    expect(received).toHaveLength(1);
    expect(
      ledgerbook.eventsOf({
        accountKeys: [programId],
        err: null,
        meta: { ...meta, loadedAddresses: { writable: [programId], readonly: [] }, innerInstructions: [{ instructions: [{ ...inner, programIdIndex: 1 }] }] },
      }),
    ).toEqual([]);
  });
});
