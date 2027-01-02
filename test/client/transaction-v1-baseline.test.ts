// Fixed Kit 8.5.0 messages, independent of the builder under test. No signing keys or network.
import {
  AccountRole,
  address,
  blockhash,
  compileTransaction,
  getAddressDecoder,
  getCompiledTransactionMessageDecoder,
  getTransactionEncoder,
  type Address,
  type Instruction,
} from "@solana/kit";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildIdl } from "../../src/compiler/idl.js";
import { generate } from "../../src/compiler/index.js";
import { writeClient } from "../../src/tools/clientgen.js";
import { buildTransactionMessage, clientTransactionOptions, decodeTransaction, estimateTransactionSize } from "../../src/transactions.js";
import { fixture as f1, standard } from "../proof-f1.js";

const root = fileURLToPath(new URL("../../", import.meta.url));
const v0 = JSON.parse(readFileSync(new URL("../fixtures/transactions/v0.json", import.meta.url), "utf8"));
const v1 = JSON.parse(readFileSync(new URL("../fixtures/transactions/v1.json", import.meta.url), "utf8"));
const lifetime = { blockhash: blockhash(v0.blockhash), lastValidBlockHeight: 700n };
const limits = { computeUnitLimit: 400_000, loadedAccountsDataSizeLimit: 8_000_000 };
const key = (n: number) => getAddressDecoder().decode(new Uint8Array(32).fill(n));
type Counter = typeof import("../golden/counter.client.js").counter;
let counter: Counter;
let out: string;

beforeAll(async () => {
  mkdirSync(path.join(root, "target"), { recursive: true });
  out = mkdtempSync(path.join(root, "target", "v1-baseline-"));
  const { model } = generate(path.join(root, "examples/counter.ts"));
  const file = writeClient(buildIdl(model, v0.program), path.join(out, "counter.client.ts")).path;
  counter = (await import(pathToFileURL(file).href)).counter;
});
afterAll(() => {
  if (out) rmSync(out, { recursive: true, force: true });
});

type Vector = "ownerPays" | "zeroBid" | "sponsored" | "batch" | "f1" | "f1FiveSigners" | "atLimit";
type Options = { priorityFeeLamports?: bigint; heapBytes?: number };

function check(name: Vector, feePayer: Address, instructions: Instruction[], options: Options = {}) {
  const vector = v1[name];
  const message = Buffer.from(vector.messageBase64, "base64");
  const signatures = vector.header.numSignerAccounts;
  const expected = Buffer.concat([message, Buffer.alloc(64 * signatures)]);
  expect(expected.length).toBe(vector.wireLength);
  expect(expected[0]).toBe(0x81);
  const { heapBytes, ...bid } = options;
  const config = { ...limits, ...bid, ...(heapBytes !== undefined && { heapSize: heapBytes }) };
  const kit = compileTransaction({ version: 1, feePayer: { address: feePayer }, instructions, lifetimeConstraint: lifetime, config });
  expect(Buffer.from(getTransactionEncoder().encode(kit))).toEqual(expected);

  const request = { version: 1 as const, feePayer, instructions, ...limits, ...options };
  const built = compileTransaction(buildTransactionMessage(request, lifetime));
  expect(Buffer.from(getTransactionEncoder().encode(built))).toEqual(expected);
  expect(estimateTransactionSize(request, lifetime)).toMatchObject({
    version: 1,
    wireBytes: expected.length,
    messageBytes: message.length,
    signatureCount: signatures,
    remainingBytes: 4096 - expected.length,
    fits: true,
    lookupBytes: 0,
  });
  const compiled = getCompiledTransactionMessageDecoder().decode(built.messageBytes);
  expect(compiled).toMatchObject({ version: 1, header: vector.header, configMask: vector.configMask, staticAccounts: vector.staticAccounts });
  const decoded = decodeTransaction(expected);
  expect(decoded.transactionConfig).toEqual(config);
  expect(decoded.feePayer).toBe(feePayer);
  expect(decoded.lifetimeToken).toBe(lifetime.blockhash);
  expect(decoded.signerAddresses).toEqual(vector.staticAccounts.slice(0, signatures));
  expect(Object.values(decoded.signatures).every((signature) => signature === null)).toBe(true);
  expect(decoded.instructions.map((ix) => ix.programAddress)).toEqual(vector.instructionOrder);
  return expected;
}

// Match the synthetic account roles in the existing F1 feasibility vectors.
function claim(accounts: number, signers: number, metadataBytes = 32): Instruction {
  const length = Buffer.alloc(4);
  length.writeUInt32LE(metadataBytes);
  const proof = metadataBytes === 32 ? standard : Buffer.concat([standard.subarray(0, 96), length, Buffer.alloc(metadataBytes, 0x6d), standard.subarray(132)]);
  return {
    programAddress: key(100),
    data: Buffer.concat([Buffer.from(f1.discriminator), proof]),
    accounts: Array.from({ length: accounts }, (_, i) => ({
      address: key(i + 1),
      role: i === 0 ? AccountRole.WRITABLE_SIGNER : i === 1 ? AccountRole.WRITABLE : i <= signers ? AccountRole.READONLY_SIGNER : AccountRole.READONLY,
    })),
  };
}

describe("frozen v1 unsigned wire", () => {
  it("pins the reference inputs to the v0 blockhash and the F1 resource limits", () => {
    expect(v1).toMatchObject({ version: 1, kit: "8.5.0", blockhash: v0.blockhash, ...limits });
  });

  it.each(["ownerPays", "zeroBid", "sponsored", "batch"] as const)("matches the generated client's final %s simulation", async (name) => {
    const authority = address(v0.owner);
    const feePayer = name === "batch" || name === "sponsored" ? address(v0.payer) : authority;
    const extra = name === "batch" ? [{ address: address(v0.extra), role: AccountRole.READONLY }] : [];
    const increment = await counter.increment({ authority, counter: address(v0.pda) }, { by: 5n }, extra);
    const instructions = name === "batch" ? [await counter.initialize({ authority }), increment] : [increment];
    const options: Options = name === "batch" ? { priorityFeeLamports: 500n, heapBytes: 65536 } : name === "zeroBid" ? { priorityFeeLamports: 0n } : {};
    const expected = check(name, feePayer, instructions, options);

    const wires: string[] = [];
    const response = (value: unknown) => ({ send: async () => ({ context: { slot: 101n }, value }) });
    const rpc = {
      getGenesisHash: () => ({ send: async () => v0.blockhash }),
      getAccountInfo: () => response({ owner: "Feature111111111111111111111111111111111111", executable: false, data: ["AQAAAAAAAAAA", "base64"] }),
      simulateTransaction: (wire: string) => {
        wires.push(wire);
        return response({ err: null, logs: [], unitsConsumed: 400_000n, loadedAccountsDataSize: 8_000_000 });
      },
    };
    const runtime = clientTransactionOptions({ version: 1, expectedGenesisHash: v0.blockhash, lifetime, marginBps: 0, ...options });
    const result = await counter.simulate(rpc as unknown as Parameters<Counter["simulate"]>[0], feePayer, instructions, runtime);
    expect(result.err).toBeNull();
    expect(wires).toHaveLength(2);
    expect(Buffer.from(wires[1], "base64")).toEqual(expected);
  });

  it.each(f1.standardWire)("keeps the standard F1 claim with $signers signer slots", ({ accounts, signers, v1: bytes }) => {
    const name = signers === 1 ? "f1" : "f1FiveSigners";
    expect(check(name, key(1), [claim(accounts, signers)])).toHaveLength(bytes);
  });

  it("fits exactly 4096 bytes and rejects one more byte before signing", () => {
    expect(check("atLimit", key(1), [claim(8, 1, 2834)])).toHaveLength(4096);
    const request = { version: 1 as const, feePayer: key(1), instructions: [claim(8, 1, 2835)], ...limits };
    expect(estimateTransactionSize(request, lifetime)).toMatchObject({ wireBytes: 4097, remainingBytes: -1, fits: false });
    expect(() => buildTransactionMessage(request, lifetime)).toThrowError(expect.objectContaining({ code: "TRANSACTION_TOO_LARGE" }));
  });
});
