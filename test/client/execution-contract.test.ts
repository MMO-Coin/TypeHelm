import { blockhash, compileTransaction, getTransactionEncoder } from "@solana/kit";
import { readFileSync } from "node:fs";
import { describe, expect, expectTypeOf, it } from "vitest";
import {
  buildTransactionMessage,
  clientTransactionOptions,
  decodeTransaction,
  estimateTransactionSize,
  getTransactionLimits,
  type TransactionVersion,
  type ReadableTransactionVersion,
  type TransactionMessageRequest,
} from "@typehelm/cli/transactions";
import { baseline, checkExecutionBaseline, checkFrozenFiles, checkEntrypoints } from "../../scripts/check-execution-baseline.ts";
import { key } from "../proof-f2.js";
import { genesis } from "../proof-planning.js";

describe("P1 execution compatibility", () => {
  it("checks the frozen files, package exports and declaration inventory", () => {
    checkExecutionBaseline();
    expectTypeOf<TransactionVersion>().toEqualTypeOf<0 | 1>();
    expectTypeOf<ReadableTransactionVersion>().toEqualTypeOf<"legacy" | 0 | 1>();
  });

  it.each(Object.keys(baseline.sha256))("detects a byte change in %s without rewriting it", (path) => {
    expect(() =>
      checkFrozenFiles((name) => {
        const bytes = readFileSync(new URL("../../" + name, import.meta.url));
        if (name === path) bytes[0] ^= 1;
        return bytes;
      }),
    ).toThrow(path);
  });

  it.each(["./transactions", "./proofs"])("rejects a missing or redirected %s subpath", (name) => {
    const entries = { ...baseline.entrypoints };
    delete entries[name];
    expect(() => checkEntrypoints(entries)).toThrow(name);
    expect(() => checkEntrypoints({ ...entries, [name]: entries["./client"] })).toThrow(name);
  });

  for (const version of [0, 1] as const) {
    const file = version === 0 ? "v0" : "v1";
    const vectors = JSON.parse(readFileSync(new URL("../fixtures/transactions/" + file + ".json", import.meta.url), "utf8"));
    it.each(Object.entries(baseline.wire[file]))("reads the frozen " + file + " %s envelope with %i bytes", (name, length) => {
      const vector = vectors[name];
      const message = Buffer.from(vector.messageBase64, "base64");
      const signers = vector.header.numSignerAccounts;
      // All frozen v0 counts fit in one shortvec byte. v1 puts the message first.
      const slots = Buffer.alloc(64 * signers);
      const packet = Buffer.concat(version === 0 ? [Buffer.of(signers), slots, message] : [message, slots]);
      expect(packet.length).toBe(length);
      const tx = decodeTransaction(packet);
      expect(tx.version).toBe(version);
      expect(tx.accountKeys).toEqual(vector.staticAccounts);
      expect(tx.feePayer).toBe(vector.staticAccounts[0]);
      expect(tx.signerAddresses).toEqual(vector.staticAccounts.slice(0, signers));
      expect(Buffer.from(getTransactionEncoder().encode(tx))).toEqual(packet);
    });
  }

  it.each([
    [0, 1232, 172],
    [1, 4096, 182],
  ] as const)("keeps the inclusive v%i wire ceiling and lookup policy", (version, limit, overhead) => {
    const lifetime = { blockhash: blockhash(genesis), lastValidBlockHeight: 700n };
    const request = (extra: number): TransactionMessageRequest => {
      const base = { feePayer: key(1), instructions: [{ programAddress: key(100), data: new Uint8Array(limit - overhead + extra) }] };
      // Deliberately omit version in the default case.
      return version === 0 ? base : { ...base, version, computeUnitLimit: 400000, loadedAccountsDataSizeLimit: 80000 };
    };
    const message = buildTransactionMessage(request(0), lifetime);
    expect(message.version).toBe(version);
    expect(getTransactionEncoder().encode(compileTransaction(message))).toHaveLength(limit);
    expect(estimateTransactionSize(request(0))).toMatchObject({ version, wireBytes: limit, remainingBytes: 0, fits: true });
    expect(estimateTransactionSize(request(1))).toMatchObject({ version, wireBytes: limit + 1, remainingBytes: -1, fits: false });
    expect(() => buildTransactionMessage(request(1), lifetime)).toThrowError(expect.objectContaining({ code: "TRANSACTION_TOO_LARGE" }));
    expect(getTransactionLimits(version).addressLookupTables).toBe(version === 0);
    expect(() => getTransactionLimits(version, limit + 1)).toThrowError(expect.objectContaining({ code: "INVALID_TRANSACTION_LIMIT" }));
  });

  it("retains the v0 default and rejects experimental versions before preparation", () => {
    expect(getTransactionLimits().version).toBe(0);
    const version = 2 as TransactionVersion;
    const unsupported = expect.objectContaining({ code: "UNSUPPORTED_TRANSACTION_VERSION" });
    expect(() => getTransactionLimits(version)).toThrowError(unsupported);
    expect(() => clientTransactionOptions({ version, expectedGenesisHash: genesis })).toThrowError(unsupported);
  });
});
