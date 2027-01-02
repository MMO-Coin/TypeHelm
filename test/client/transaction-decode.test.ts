import { AccountRole, address, blockhash, compileTransaction, getTransactionEncoder } from "@solana/kit";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { buildTransactionMessage, decodeTransaction } from "../../src/transactions.js";

const fixture = JSON.parse(readFileSync(new URL("../fixtures/transactions/v0.json", import.meta.url), "utf8"));
const lifetime = { blockhash: blockhash(fixture.blockhash), lastValidBlockHeight: 2n };
const feePayer = address(fixture.payer);
const programAddress = address(fixture.program);
const counter = { address: address(fixture.pda), role: AccountRole.WRITABLE };
const v1 = {
  version: 1,
  feePayer,
  computeUnitLimit: 200_000,
  loadedAccountsDataSizeLimit: 64_000,
  heapBytes: 65536,
  priorityFeeLamports: (1n << 54n) + 1n,
} as const;
function large(dataBytes: number) {
  const instructions = [{ programAddress, accounts: [counter, counter], data: new Uint8Array(dataBytes).fill(5) }];
  return Buffer.from(getTransactionEncoder().encode(compileTransaction(buildTransactionMessage({ ...v1, instructions }, lifetime))));
}
function frozen(name: string) {
  const vector = fixture[name];
  const count = vector.header.numSignerAccounts;
  return Buffer.concat([Buffer.of(count), Buffer.alloc(64 * count), Buffer.from(vector.messageBase64, "base64")]);
}

describe("wire transaction decoder", () => {
  it.each(["ownerPays", "sponsored", "batch"])("round trips frozen v0 %s without signatures", (name) => {
    const bytes = frozen(name);
    const vector = fixture[name];
    const tx = decodeTransaction(bytes);
    expect(tx.version).toBe(0);
    expect(tx.transactionConfig).toBeUndefined();
    expect(tx.accountKeys).toEqual(vector.staticAccounts);
    expect(tx.signerAddresses).toEqual(vector.staticAccounts.slice(0, vector.header.numSignerAccounts));
    expect(Object.values(tx.signatures)).toEqual(new Array(vector.header.numSignerAccounts).fill(null));
    expect(tx.instructions.map((ix) => ix.programAddress)).toEqual(vector.instructionOrder);
    expect(Buffer.from(getTransactionEncoder().encode(tx))).toEqual(bytes);
    bytes.fill(0);
    expect(Buffer.from(tx.messageBytes).toString("base64")).toBe(vector.messageBase64);
  });

  it("reads a full 4096-byte v1 message with repeated account references and exact config", () => {
    const wire = large(4096 - large(0).length);
    expect(wire.length).toBe(4096);
    const tx = decodeTransaction(wire.toString("base64"));
    expect(tx).toMatchObject({
      version: 1,
      feePayer,
      lifetimeToken: lifetime.blockhash,
      signerAddresses: [feePayer],
      transactionConfig: {
        computeUnitLimit: v1.computeUnitLimit,
        loadedAccountsDataSizeLimit: v1.loadedAccountsDataSizeLimit,
        heapSize: 65536,
        priorityFeeLamports: v1.priorityFeeLamports,
      },
    });
    expect(tx.instructions[0].accounts).toEqual([counter, counter]);
    expect(tx.instructions[0].data?.length).toBe(4096 - large(0).length);
    expect(Buffer.from(getTransactionEncoder().encode(tx))).toEqual(wire);
    expect(() => decodeTransaction(Buffer.concat([wire, Buffer.of(0)]))).toThrowError(expect.objectContaining({ code: "TRANSACTION_TOO_LARGE" }));
  });

  it("rejects unknown versions in either envelope", () => {
    const future = frozen("ownerPays");
    future[65] = 0x82;
    for (const bytes of [Buffer.of(0x82), future])
      expect(() => decodeTransaction(bytes)).toThrowError(expect.objectContaining({ code: "UNSUPPORTED_TRANSACTION_VERSION", details: { version: 2 } }));
  });

  it("rejects malformed messages, noncanonical base64 and bad indices", () => {
    const valid = frozen("ownerPays");
    const readonlyPayer = Buffer.from(valid);
    readonlyPayer[67] = 1;
    const badAccount = Buffer.from(valid);
    badAccount[valid.length - 19] = 255;
    const reserved = large(1);
    reserved[4] |= 32;
    const badV1 = large(1);
    badV1[badV1.length - 66] = 255;
    for (const wire of [
      readonlyPayer,
      badAccount,
      badV1,
      reserved,
      valid.subarray(0, -1),
      Buffer.concat([valid, Buffer.of(0)]),
      valid.toString("base64") + "!",
      "",
      Buffer.of(0x80),
      Buffer.alloc(1),
    ])
      expect(() => decodeTransaction(wire)).toThrowError(expect.objectContaining({ code: "INVALID_TRANSACTION_WIRE" }));
  });

  it("rejects injected loaded addresses on static messages", () => {
    for (const bytes of [frozen("ownerPays"), large(1)])
      expect(() => decodeTransaction(bytes, { writable: [address(fixture.owner)], readonly: [] })).toThrowError(
        expect.objectContaining({ code: "INVALID_LOOKUP_TABLE" }),
      );
  });
});
