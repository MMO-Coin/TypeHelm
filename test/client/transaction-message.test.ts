import {
  AccountRole,
  address,
  blockhash,
  compileTransaction,
  createNoopSigner,
  getAddressDecoder,
  getCompiledTransactionMessageDecoder,
  getSignersFromTransactionMessage,
  getTransactionDecoder,
  getTransactionEncoder,
  getTransactionMessageComputeUnitLimit,
  getTransactionMessageComputeUnitPrice,
  getTransactionMessageHeapSize,
  getTransactionMessageLoadedAccountsDataSizeLimit,
  type Instruction,
} from "@solana/kit";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { buildTransactionMessage, type TransactionMessageRequest } from "../../src/transactions.js";

const fixture = JSON.parse(readFileSync(new URL("../fixtures/transactions/v0.json", import.meta.url), "utf8"));
const owner = address(fixture.owner);
const payer = address(fixture.payer);
const pda = address(fixture.pda);
const programAddress = address(fixture.program);
const extra = { address: address(fixture.extra), role: AccountRole.READONLY };
const lifetime = { blockhash: blockhash(fixture.blockhash), lastValidBlockHeight: 700n };
const budget = { programAddress: address("ComputeBudget111111111111111111111111111111"), data: Uint8Array.of(2, 128, 26, 6, 0) };
// The counter program's initialize and increment(5) inputs, independent of the expected bytes.
const counter = { address: pda, role: AccountRole.WRITABLE };
const init = {
  programAddress,
  accounts: [
    { address: owner, role: AccountRole.WRITABLE_SIGNER },
    counter,
    { address: address("11111111111111111111111111111111"), role: AccountRole.READONLY },
  ],
  data: Uint8Array.of(175, 175, 109, 31, 13, 152, 155, 237),
};
const inc = {
  programAddress,
  accounts: [{ address: owner, role: AccountRole.READONLY_SIGNER }, counter],
  data: Uint8Array.of(11, 18, 104, 9, 104, 174, 59, 33, 5, 0, 0, 0, 0, 0, 0, 0),
};
const extended = { ...inc, accounts: [...inc.accounts, extra] };
const v0 = { feePayer: payer, instructions: [inc] };
const resources = { computeUnitLimit: 400_000, loadedAccountsDataSizeLimit: 80_000 };
const v1 = { ...v0, ...resources, version: 1 } as const;
const table = address("AddressLookupTab1e1111111111111111111111111");
const lookupSnapshot = { slot: 42n, tables: [{ address: table, keys: [owner, payer, pda, extra.address, programAddress] }] };

function wire(request: TransactionMessageRequest) {
  const message = buildTransactionMessage(request, lifetime);
  return Buffer.from(getTransactionEncoder().encode(compileTransaction(message)));
}

function rejects(request: unknown, code: string) {
  expect(() => buildTransactionMessage(request as TransactionMessageRequest, lifetime)).toThrowError(expect.objectContaining({ code }));
}

describe("transaction message builder", () => {
  it.each(["ownerPays", "sponsored", "batch"] as const)("matches the full frozen %s wire with default and explicit v0", (name) => {
    const vector = fixture[name];
    const request = { feePayer: name === "ownerPays" ? owner : payer, instructions: name === "batch" ? [budget, init, extended] : [inc] };
    const count = vector.header.numSignerAccounts;
    const expected = Buffer.concat([Buffer.of(count), Buffer.alloc(count * 64), Buffer.from(vector.messageBase64, "base64")]);
    expect(expected.length).toBe(vector.wireLength);
    expect(wire(request)).toEqual(expected);
    expect(wire({ ...request, version: 0 })).toEqual(expected);
  });

  it("appends explicit v0 budgets without shifting the caller's instruction indices", () => {
    const message = buildTransactionMessage({ ...v0, ...resources, heapBytes: 65536, microLamportsPerCU: 123n }, lifetime);
    expect(message.instructions[0]).toEqual(inc);
    expect(message.instructions.slice(1).map((ix) => ix.data?.[0])).toEqual([2, 3, 4, 1]);
    expect(getTransactionMessageComputeUnitLimit(message)).toBe(400_000);
    expect(getTransactionMessageComputeUnitPrice(message)).toBe(123n);
    expect(getTransactionMessageLoadedAccountsDataSizeLimit(message)).toBe(80_000);
    expect(getTransactionMessageHeapSize(message)).toBe(65536);
    rejects({ ...v0, instructions: [budget, inc], computeUnitLimit: 3 }, "INVALID_RESOURCE_CONFIG");
    rejects({ ...v0, instructions: [budget, budget, inc] }, "INVALID_RESOURCE_CONFIG");
  });

  it("uses only active v0 lookup keys and keeps payer, signers and programs static", () => {
    const request = { ...v0, instructions: [extended], lookupTables: [table], lookupSnapshot };
    const tx = getTransactionDecoder().decode(wire(request));
    const m = getCompiledTransactionMessageDecoder().decode(tx.messageBytes);
    expect(m).toMatchObject({
      version: 0,
      staticAccounts: [payer, owner, programAddress],
      addressTableLookups: [{ lookupTableAddress: table, writableIndexes: [2], readonlyIndexes: [3] }],
    });
    rejects({ ...request, lookupTables: [owner] }, "INVALID_LOOKUP_TABLE");
    rejects({ ...request, lookupSnapshot: undefined }, "INVALID_LOOKUP_TABLE");
  });

  it("encodes v1 resources in the header, preserves ordered payloads and reserves trailing signatures", () => {
    const fee = (1n << 53n) + 7n;
    const request = { ...v1, instructions: [init, extended], priorityFeeLamports: fee, heapBytes: 65536 };
    const message = buildTransactionMessage(request, lifetime);
    expect(message.config).toEqual({ ...resources, priorityFeeLamports: fee, heapSize: 65536 });
    expect(message.instructions).toEqual([init, extended]);
    const bytes = wire(request);
    expect(bytes[0]).toBe(0x81);
    expect(bytes.subarray(-128)).toEqual(Buffer.alloc(128));
    const tx = getTransactionDecoder().decode(bytes);
    expect(Object.keys(tx.signatures)).toEqual([payer, owner]);
    const decoded = getCompiledTransactionMessageDecoder().decode(tx.messageBytes);
    if (decoded.version !== 1) throw new Error("Expected v1");
    expect(decoded.lifetimeToken).toBe(lifetime.blockhash);
    expect(decoded.configMask).toBe(31);
    expect(decoded.configValues.map((entry) => entry.value)).toEqual([fee, 400_000, 80_000, 65536]);
    expect(decoded.header.numReadonlySignerAccounts).toBe(0);
    expect(decoded.instructionPayloads.map((payload) => payload.instructionAccountIndices.map((i) => decoded.staticAccounts[i]))).toEqual(
      [init, extended].map((ix) => ix.accounts.map((a) => a.address)),
    );
    expect(decoded.instructionPayloads.map((p) => Array.from(p.instructionData))).toEqual([Array.from(init.data), Array.from(inc.data)]);
    expect(decoded.staticAccounts).not.toContain(budget.programAddress);
    expect(wire(request)).toEqual(bytes);
  });

  it("keeps signer references and isolates instruction and lifetime inputs", () => {
    const feePayer = createNoopSigner(payer);
    const authority = createNoopSigner(owner);
    const ix = { ...inc, accounts: [{ ...inc.accounts[0], signer: authority }, { ...counter }], data: inc.data.slice() };
    const recent = { ...lifetime };
    const message = buildTransactionMessage({ ...v1, feePayer, instructions: [ix] }, recent);
    expect(message.feePayer).toBe(feePayer);
    expect(getSignersFromTransactionMessage(message)).toEqual([feePayer, authority]);
    ix.data.fill(0);
    ix.accounts[1].address = owner;
    recent.lastValidBlockHeight = 1n;
    expect(message.lifetimeConstraint).toEqual(lifetime);
    expect(compileTransaction(message)).toEqual(compileTransaction(buildTransactionMessage(v1, lifetime)));
  });

  it("refuses v1 lookups, precompressed accounts and budget instructions", () => {
    rejects({ ...v1, lookupTables: [] }, "INVALID_LOOKUP_TABLE");
    rejects({ ...v1, lookupSnapshot }, "INVALID_LOOKUP_TABLE");
    const compressed = buildTransactionMessage({ ...v0, instructions: [extended], lookupTables: [table], lookupSnapshot }, lifetime);
    rejects({ ...v1, instructions: compressed.instructions }, "INVALID_LOOKUP_TABLE");
    rejects({ ...v1, instructions: [inc, budget] }, "INVALID_RESOURCE_CONFIG");
  });

  it.each([
    { computeUnitLimit: undefined },
    { computeUnitLimit: 0 },
    { computeUnitLimit: 1_400_001 },
    { computeUnitLimit: 1.5 },
    { loadedAccountsDataSizeLimit: undefined },
    { loadedAccountsDataSizeLimit: 0 },
    { loadedAccountsDataSizeLimit: 67_108_865 },
    { heapBytes: 32769 },
    { heapBytes: 1024 },
    { heapBytes: 263168 },
    { priorityFeeLamports: -1n },
    { priorityFeeLamports: 1n << 64n },
    { priorityFeeLamports: 1 },
    { microLamportsPerCU: 0n },
  ])("refuses invalid v1 resource fields %o", (fields) => {
    rejects({ ...v1, ...fields }, "INVALID_RESOURCE_CONFIG");
  });

  it("rejects wrong fee units, invalid lifetimes and unsupported versions without fallback", () => {
    rejects({ ...v0, priorityFeeLamports: 1n }, "INVALID_RESOURCE_CONFIG");
    rejects({ ...v0, microLamportsPerCU: -1n }, "INVALID_RESOURCE_CONFIG");
    for (const version of [2, "legacy", null, "1"]) rejects({ ...v0, version }, "UNSUPPORTED_TRANSACTION_VERSION");
    expect(() => buildTransactionMessage(v0, { ...lifetime, lastValidBlockHeight: -1n })).toThrowError(
      expect.objectContaining({ code: "INVALID_TRANSACTION_LIFETIME" }),
    );
  });

  it.each([0, 1] as const)("enforces v%i wire limits including signature slots and tighter caller caps", (version) => {
    const base = version === 1 ? v1 : v0;
    const limit = version === 1 ? 4096 : 1232;
    const padded = (n: number) => ({ ...base, instructions: [{ ...inc, data: new Uint8Array(n) }] });
    const dataBytes = limit - wire(padded(256)).length + 256;
    expect(wire(padded(dataBytes))).toHaveLength(limit);
    rejects(padded(dataBytes + 1), "TRANSACTION_TOO_LARGE");
    rejects({ ...padded(dataBytes), maxWireBytes: limit - 1 }, "TRANSACTION_TOO_LARGE");
  });

  it("checks distinct accounts, signature slots, per-instruction references and added budget instructions", () => {
    const accounts = Array.from({ length: 63 }, (_, i) => ({
      address: getAddressDecoder().decode(new Uint8Array(32).fill(i + 1)),
      role: AccountRole.READONLY,
    }));
    const withAccounts = (accounts: Instruction["accounts"]) => ({ ...v1, instructions: [{ programAddress, accounts }] });
    rejects(withAccounts(accounts), "ACCOUNT_LIMIT_EXCEEDED");
    rejects(withAccounts(Array(256).fill(counter)), "ACCOUNT_LIMIT_EXCEEDED");
    rejects(withAccounts(accounts.slice(0, 12).map((a) => ({ ...a, role: AccountRole.READONLY_SIGNER }))), "SIGNATURE_LIMIT_EXCEEDED");
    rejects({ ...v0, instructions: Array(64).fill({ programAddress }), computeUnitLimit: 1 }, "INSTRUCTION_LIMIT_EXCEEDED");
  });
});
