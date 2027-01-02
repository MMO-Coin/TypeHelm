// Exercise the generated client and Kit's real signing and confirmation paths without a validator.
import {
  AccountRole,
  SOLANA_ERROR__BLOCK_HEIGHT_EXCEEDED,
  SOLANA_ERROR__INSTRUCTION_ERROR__CUSTOM,
  SOLANA_ERROR__TRANSACTION__SIGNATURES_MISSING,
  address,
  blockhash,
  createNoopSigner,
  generateKeyPairSigner,
  getAddressEncoder,
  getBase58Decoder,
  getCompiledTransactionMessageDecoder,
  getTransactionDecoder,
  verifySignature,
  type Instruction,
} from "@solana/kit";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { buildIdl } from "../../src/compiler/idl.js";
import { generate } from "../../src/compiler/index.js";
import { optimizeTransaction } from "../../src/compute.js";
import { writeClient } from "../../src/tools/clientgen.js";

const root = fileURLToPath(new URL("../../", import.meta.url));
const fixture = JSON.parse(readFileSync(path.join(root, "test/fixtures/transactions/v0.json"), "utf8"));
const lifetime = { blockhash: blockhash(fixture.blockhash), lastValidBlockHeight: 700n };
type Counter = typeof import("../golden/counter.client.js").counter;
let counter: Counter;
let out: string;

beforeAll(async () => {
  mkdirSync(path.join(root, "target"), { recursive: true });
  out = mkdtempSync(path.join(root, "target", "v0-regression-"));
  const { model } = generate(path.join(root, "examples/counter.ts"));
  const file = writeClient(buildIdl(model, fixture.program), path.join(out, "counter.client.ts")).path;
  counter = (await import(pathToFileURL(file).href)).counter;
});
afterAll(() => {
  if (out) rmSync(out, { recursive: true, force: true });
});

const reply = <T>(value: T) => ({ send: async () => value });

// Keep subscriptions open while the status lookup or the block height decides the outcome.
const pending = () => ({
  subscribe: async ({ abortSignal }: { abortSignal: AbortSignal }) =>
    (async function* () {
      if (!abortSignal.aborted) await new Promise<void>((resolve) => abortSignal.addEventListener("abort", () => resolve(), { once: true }));
    })(),
});

function transport(outcome: "success" | "expired" | "failed" = "success") {
  const getLatestBlockhash = vi.fn(() => reply({ value: lifetime }));
  const sendTransaction = vi.fn((wire: string, _options: unknown) => reply(getBase58Decoder().decode(Buffer.from(wire, "base64").subarray(1, 65))));
  const err = outcome === "failed" ? { InstructionError: [0, { Custom: 6000 }] } : null;
  const getSignatureStatuses = vi.fn(() => reply({ value: [outcome === "expired" ? null : { err, confirmationStatus: "finalized" }] }));
  const signatureNotifications = vi.fn(pending);
  const rpc = {
    getLatestBlockhash,
    sendTransaction,
    getSignatureStatuses,
    getEpochInfo: () => reply({ absoluteSlot: 800n, blockHeight: outcome === "expired" ? 701n : 700n }),
  };
  const rpcSubscriptions = { signatureNotifications, slotNotifications: pending };
  const connection = { rpc, rpcSubscriptions } as unknown as Parameters<Counter["sendInstructions"]>[0];
  return { connection, getLatestBlockhash, sendTransaction, getSignatureStatuses, signatureNotifications };
}

describe("generated v0 sends", () => {
  it.each(["ownerPays", "sponsored", "batch"] as const)("signs the frozen %s layout and confirms the payer signature", async (name) => {
    const owner = await generateKeyPairSigner();
    const payer = name === "ownerPays" ? owner : await generateKeyPairSigner();
    const [pda] = await counter.pdas.counter({ authority: owner });
    const instructions: Instruction[] = [];
    if (name === "batch") {
      instructions.push(
        { programAddress: address("ComputeBudget111111111111111111111111111111"), data: Uint8Array.of(2, 128, 26, 6, 0) },
        await counter.initialize({ authority: owner }),
      );
    }
    const extra = name === "batch" ? [{ address: address(fixture.extra), role: AccountRole.READONLY }] : [];
    instructions.push(await counter.increment({ authority: owner, counter: pda }, { by: 5n }, extra));
    const t = transport();
    const options = name === "batch" ? { commitment: "finalized" as const } : undefined;
    const id = await counter.sendInstructions(t.connection, payer, instructions, options);
    expect(t.sendTransaction).toHaveBeenCalledTimes(1);
    const [wire, config] = t.sendTransaction.mock.calls[0]!;
    expect(config).toMatchObject({ encoding: "base64" });
    const bytes = Buffer.from(wire, "base64");
    const signers = payer === owner ? [owner] : [payer, owner];
    expect(bytes.length).toBe(fixture[name].wireLength);
    expect(bytes[0]).toBe(signers.length);

    // Replace only the public keys that depend on the ephemeral signers. All three vectors
    // have a one-byte static key count after the version byte and three-byte header.
    const expected = Buffer.from(fixture[name].messageBase64, "base64");
    const keys = [...signers.map((s) => s.address), pda];
    keys.forEach((key, i) => expected.set(getAddressEncoder().encode(key), 5 + i * 32));
    const tx = getTransactionDecoder().decode(bytes);
    expect(Buffer.from(tx.messageBytes)).toEqual(expected);
    expect(Object.keys(tx.signatures)).toEqual(signers.map((s) => s.address));
    for (const signer of signers) {
      expect(await verifySignature(signer.keyPair.publicKey, tx.signatures[signer.address]!, tx.messageBytes)).toBe(true);
    }
    expect(id).toBe(getBase58Decoder().decode(tx.signatures[payer.address]!));
    expect(t.signatureNotifications).toHaveBeenCalledWith(id, { commitment: options?.commitment ?? "confirmed" });
    expect(t.getSignatureStatuses).toHaveBeenCalledWith([id]);
  });

  it.each(["payer", "authority"])("refuses a missing %s signature before submission", async (missing) => {
    const t = transport();
    const payer = missing === "payer" ? createNoopSigner(address(fixture.payer)) : await generateKeyPairSigner();
    const authority = missing === "authority" ? address(fixture.owner) : await generateKeyPairSigner();
    const ix = await counter.increment({ authority, counter: address(fixture.pda) }, { by: 1n });
    await expect(counter.sendInstructions(t.connection, payer, [ix])).rejects.toMatchObject({
      context: { __code: SOLANA_ERROR__TRANSACTION__SIGNATURES_MISSING },
    });
    expect(t.sendTransaction).not.toHaveBeenCalled();
    expect(t.signatureNotifications).not.toHaveBeenCalled();
  });

  it("reports a program error found at confirmation even when submission succeeded", async () => {
    const t = transport("failed");
    const authority = await generateKeyPairSigner();
    const ix = await counter.increment({ authority, counter: address(fixture.pda) }, { by: 5n });
    await expect(counter.sendInstructions(t.connection, authority, [ix])).rejects.toMatchObject({
      context: { __code: SOLANA_ERROR__INSTRUCTION_ERROR__CUSTOM, code: 6000, index: 0 },
    });
    expect(t.sendTransaction).toHaveBeenCalledTimes(1);
  });

  it("surfaces blockhash expiry during confirmation without refreshing and resending", async () => {
    const t = transport("expired");
    const authority = await generateKeyPairSigner();
    const init = await counter.initialize({ authority });
    await expect(counter.sendInstructions(t.connection, authority, [init])).rejects.toMatchObject({
      context: { __code: SOLANA_ERROR__BLOCK_HEIGHT_EXCEEDED, currentBlockHeight: 701n, lastValidBlockHeight: 700n },
    });
    expect(t.getLatestBlockhash).toHaveBeenCalledTimes(1);
    expect(t.sendTransaction).toHaveBeenCalledTimes(1);
  });
});

describe("v0 simulation and planning", () => {
  const payer = address(fixture.payer);
  const authority = address(fixture.owner);
  const pda = address(fixture.pda);
  const getLatestBlockhash = () => reply({ value: lifetime });

  async function simulate(ix: Instruction) {
    const simulateTransaction = vi.fn((_wire: string) => reply({ value: { err: null } }));
    await counter.simulate({ getLatestBlockhash, simulateTransaction } as unknown as Parameters<Counter["simulate"]>[0], payer, [ix]);
    const bytes = Buffer.from(simulateTransaction.mock.calls[0]![0], "base64");
    const tx = getTransactionDecoder().decode(bytes);
    const message = getCompiledTransactionMessageDecoder().decode(tx.messageBytes);
    if (message.version !== 0) throw new Error("Expected v0");
    return message;
  }

  it("preserves both absent optional account positions as readonly program references", async () => {
    const { model } = generate(path.join(root, "test/fixtures/optional.ts"));
    const file = writeClient(buildIdl(model, fixture.program), path.join(out, "optional.client.ts")).path;
    const { optional } = await import(pathToFileURL(file).href);
    const ix = await optional.maybeAdd({ owner: authority, bank: null, referrer: null }, { amount: 5n });
    const message = await simulate(ix);
    expect(message.staticAccounts).toEqual([payer, authority, fixture.program]);
    expect(message.header).toEqual({ numSignerAccounts: 2, numReadonlySignerAccounts: 1, numReadonlyNonSignerAccounts: 1 });
    expect(message.instructions[0]).toMatchObject({ programAddressIndex: 2, accountIndices: [1, 2, 2] });
  });

  it("keeps repeated references in order while merging privileges and preserving lookup indices", async () => {
    const lookupTableAddress = address(fixture.extra);
    const extra = [
      { address: authority, role: AccountRole.WRITABLE },
      { address: pda, role: AccountRole.READONLY },
      { address: address("11111111111111111111111111111112"), role: AccountRole.READONLY, lookupTableAddress, addressIndex: 7 },
      { address: address("11111111111111111111111111111113"), role: AccountRole.WRITABLE, lookupTableAddress, addressIndex: 3 },
    ];
    const ix = await counter.increment({ authority, counter: pda }, { by: 5n }, extra);
    const message = await simulate(ix);
    expect(message.header).toEqual({ numSignerAccounts: 2, numReadonlySignerAccounts: 0, numReadonlyNonSignerAccounts: 1 });
    expect(message.staticAccounts).toEqual([payer, authority, pda, fixture.program]);
    expect(message.addressTableLookups).toEqual([{ lookupTableAddress, writableIndexes: [3], readonlyIndexes: [7] }]);
    expect(message.instructions[0]!.accountIndices).toEqual([1, 2, 1, 2, 5, 4]);
    expect(ix.accounts![0]!.role).toBe(AccountRole.READONLY_SIGNER);
  });

  it("stops after an aborted compute probe even if the RPC returns a successful simulation", async () => {
    const controller = new AbortController();
    const ix = await counter.increment({ authority, counter: pda }, { by: 5n });
    const send = vi.fn(async () => {
      controller.abort();
      return { value: { err: null, unitsConsumed: 100n } };
    });
    const simulateTransaction = vi.fn(() => ({ send }));
    const rpc = { getLatestBlockhash, simulateTransaction } as unknown as Parameters<typeof optimizeTransaction>[0];
    await expect(optimizeTransaction(rpc, payer, [ix], { abortSignal: controller.signal })).rejects.toMatchObject({ name: "AbortError" });
    expect(send).toHaveBeenCalledWith({ abortSignal: controller.signal });
    expect(simulateTransaction).toHaveBeenCalledTimes(1);
  });
});
