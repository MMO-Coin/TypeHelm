import {
  AccountRole,
  address,
  blockhash,
  compileTransaction,
  decompileTransactionMessage,
  getAddressDecoder,
  getCompiledTransactionMessageDecoder,
  getTransactionEncoder,
  type Instruction,
} from "@solana/kit";
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import {
  buildTransactionMessage,
  estimateTransactionSize,
  type BuiltTransactionMessage,
  type ExactTransactionSize,
  type TransactionMessageRequest,
} from "../../src/transactions.js";

const fixture = JSON.parse(readFileSync(new URL("../fixtures/transactions/v0.json", import.meta.url), "utf8"));
const payer = address(fixture.payer);
const programAddress = address(fixture.program);
const lifetime = { blockhash: blockhash(fixture.blockhash), lastValidBlockHeight: 700n };
const resources = { computeUnitLimit: 400_000, loadedAccountsDataSizeLimit: 80_000 };
const v0 = { feePayer: payer, instructions: [{ programAddress }] };
const v1 = { ...v0, version: 1, ...resources } as const;
const key = (n: number) => getAddressDecoder().decode(new Uint8Array(32).fill(n));

function checkWire(report: ExactTransactionSize, message: BuiltTransactionMessage) {
  const tx = compileTransaction(message);
  const size = getTransactionEncoder().encode(tx).byteLength;
  expect(report.wireBytes).toBe(size);
  expect(report.messageBytes).toBe(tx.messageBytes.byteLength);
  expect(report.remainingBytes).toBe(report.maxWireBytes - size);
  expect(report.fits).toBe(size <= report.maxWireBytes);
  expect(report.signatureCount).toBe(Object.keys(tx.signatures).length);
  expect(report.signatureBytes + report.staticAddressBytes + report.instructionBytes + report.lookupBytes + report.configBytes + report.envelopeBytes).toBe(
    size,
  );
}

// Construct Kit inputs independently so even the builder's rejected packets have a wire oracle.
function rawMessage(version: 0 | 1, instructions: readonly Instruction[]): BuiltTransactionMessage {
  const base = { feePayer: { address: payer }, instructions, lifetimeConstraint: lifetime };
  return version === 0 ? { ...base, version } : { ...base, version, config: resources };
}

describe("exact transaction size", () => {
  it.each([
    ["ownerPays", 221, 64, 96, 21],
    ["sponsored", 317, 128, 128, 21],
    ["batch", 436, 128, 224, 44],
  ] as const)("accounts for every frozen %s byte", (name, wireBytes, signatureBytes, staticAddressBytes, instructionBytes) => {
    const vector = fixture[name];
    const bytes = Buffer.from(vector.messageBase64, "base64");
    const compiled = getCompiledTransactionMessageDecoder().decode(bytes);
    if (compiled.version !== 0) throw new Error("Expected v0 fixture");
    const { instructions, feePayer } = decompileTransactionMessage(compiled);
    const request = { instructions, feePayer: feePayer.address };
    const message = buildTransactionMessage(request, lifetime);
    expect(Buffer.from(compileTransaction(message).messageBytes)).toEqual(bytes);
    const report = estimateTransactionSize(request);
    expect(report).toEqual(estimateTransactionSize(message));
    expect(report).toEqual(estimateTransactionSize({ ...request, version: 0 }, lifetime));
    expect(report).toMatchObject({
      version: 0,
      wireBytes,
      signatureBytes,
      staticAddressBytes,
      instructionBytes,
      configBytes: 0,
      lookupBytes: 0,
      lookupAccountCount: 0,
      envelopeBytes: 40,
      accountCount: vector.staticAccounts.length,
      instructionCount: vector.instructionOrder.length,
      messageBytes: bytes.length,
      maxWireBytes: 1232,
    });
    expect(report.wireBytes).toBe(vector.wireLength);
    checkWire(report, message);
  });

  it("charges table descriptors and both index lists once, keeping signers and programs static", () => {
    const accounts = [1, 2, 3, 4].map((n) => ({ address: key(n), role: n % 2 ? AccountRole.READONLY : AccountRole.WRITABLE }));
    const request = { feePayer: payer, instructions: [{ programAddress, accounts: [...accounts, accounts[0]] }] };
    const tables = [10, 11].map((n, i) => ({ address: key(n), keys: [payer, programAddress, key(1 + 2 * i), key(2 + 2 * i)] }));
    const compressed = { ...request, lookupTables: tables.map((t) => t.address), lookupSnapshot: { slot: 42n, tables } };
    const report = estimateTransactionSize(compressed);
    expect(report).toMatchObject({
      lookupBytes: 72,
      staticAddressBytes: 64,
      accountCount: 6,
      staticAccountCount: 2,
      lookupAccountCount: 4,
      instructionBytes: 8,
    });
    expect(estimateTransactionSize(request).wireBytes - report.wireBytes).toBe(56);
    const message = buildTransactionMessage(compressed, lifetime);
    expect(estimateTransactionSize(message)).toEqual(report);
    checkWire(report, message);
  });

  it("counts v0 budget instructions and the shared program address", () => {
    const request = { ...v0, ...resources, heapBytes: 65536, microLamportsPerCU: 0n };
    const report = estimateTransactionSize(request);
    expect(report).toMatchObject({ configBytes: 0, instructionCount: 5, instructionBytes: 3 + 8 + 12 + 8 + 8, staticAccountCount: 3 });
    checkWire(report, buildTransactionMessage(request, lifetime));
  });

  it("counts the v1 mask, explicit zero fee, optional heap and trailing signatures", () => {
    const report = estimateTransactionSize(v1);
    expect(report).toMatchObject({
      wireBytes: 182,
      messageBytes: 118,
      configBytes: 12,
      envelopeBytes: 38,
      signatureBytes: 64,
      instructionBytes: 4,
      lookupBytes: 0,
    });
    const request = { ...v1, priorityFeeLamports: 0n, heapBytes: 32768 };
    const full = estimateTransactionSize(request);
    expect(full).toMatchObject({ configBytes: 24, wireBytes: 194, instructionCount: 1 });
    expect(estimateTransactionSize({ ...request, priorityFeeLamports: (1n << 64n) - 1n })).toEqual(full);
    checkWire(full, buildTransactionMessage(request, lifetime));
  });

  it.each([0, 1] as const)("matches v%i payload and account index length boundaries", (version) => {
    const base = version === 0 ? v0 : v1;
    for (const length of [0, 1, 127, 128, 255, 16383, 16384]) {
      const count = Math.min(length, 255);
      const accounts = Array(count).fill({ address: key(1), role: AccountRole.READONLY });
      const instructions = [{ programAddress, accounts, data: new Uint8Array(length) }];
      const report = estimateTransactionSize({ ...base, instructions });
      const headers = version === 1 ? 4 : 3 + Number(count >= 128) + Number(length >= 128) + Number(length >= 16384);
      expect(report.instructionBytes).toBe(headers + count + length);
      expect(report.accountCount).toBe(count ? 3 : 2);
      checkWire(report, rawMessage(version, instructions));
    }
  });

  it.each([0, 1] as const)("reports signed headroom at v%i limits without weakening the builder", (version) => {
    const base = version === 0 ? v0 : v1;
    const limit = version === 0 ? 1232 : 4096;
    const overhead = version === 0 ? 172 : 182;
    for (const delta of [-1, 0, 1]) {
      const instructions = [{ programAddress, data: new Uint8Array(limit - overhead + delta) }];
      const request = { ...base, instructions };
      const report = estimateTransactionSize(request);
      expect(report).toMatchObject({ version, maxWireBytes: limit, wireBytes: limit + delta, remainingBytes: -delta || 0, fits: delta <= 0 });
      checkWire(report, rawMessage(version, instructions));
      if (delta > 0) expect(() => buildTransactionMessage(request, lifetime)).toThrowError(expect.objectContaining({ code: "TRANSACTION_TOO_LARGE" }));
      else expect(estimateTransactionSize(buildTransactionMessage(request, lifetime))).toEqual(report);
    }
    const capped = estimateTransactionSize({ ...base, maxWireBytes: 100 });
    expect(capped).toEqual(estimateTransactionSize(buildTransactionMessage(base, lifetime), 100));
    expect(capped.fits).toBe(false);
    expect(capped.maxWireBytes).toBe(100);
  });

  it.each([0, 1] as const)("matches Kit across v%i proof, metadata, account and signer sizes", (version) => {
    const base = version === 0 ? v0 : v1;
    for (let siblings = 1; siblings <= 64; siblings++) {
      const count = 1 + ((siblings - 1) % 16);
      const signers = 1 + ((siblings - 1) % 5);
      const accounts = Array.from({ length: count }, (_, i) => ({ address: key(i + 1), role: AccountRole.WRITABLE }));
      const authorities = Array.from({ length: signers - 1 }, (_, i) => ({ address: key(40 + i), role: AccountRole.READONLY_SIGNER }));
      const metadata = 32 << ((siblings - 1) % 8);
      const instructions = [
        { programAddress, accounts, data: new Uint8Array(8 + 32 * siblings + metadata) },
        { programAddress: key(30), accounts: [...authorities, accounts[0]], data: new Uint8Array(8) },
      ];
      const report = estimateTransactionSize({ ...base, instructions });
      expect(report.signatureCount).toBe(signers);
      expect(report.accountCount).toBe(count + signers + 2);
      checkWire(report, rawMessage(version, instructions));
    }
  });

  it("does not sign, freeze a wallet, mutate input or retain a stale report", () => {
    const feePayer = { address: payer, signTransactions: vi.fn() };
    const instructions = [{ programAddress, data: new Uint8Array(4) }];
    const request = { feePayer, instructions };
    const before = estimateTransactionSize(request);
    expect(Object.isFrozen(before)).toBe(true);
    expect(Object.isFrozen(feePayer)).toBe(false);
    instructions[0].data = new Uint8Array(6);
    expect(estimateTransactionSize(request).wireBytes).toBe(before.wireBytes + 2);
    expect(feePayer.signTransactions).not.toHaveBeenCalled();
  });

  it("still rejects unsupported combinations, structural overflows and unsafe overrides", () => {
    const rejects = (request: unknown, code: string) =>
      expect(() => estimateTransactionSize(request as TransactionMessageRequest)).toThrowError(expect.objectContaining({ code }));
    rejects({ ...v0, version: 2 }, "UNSUPPORTED_TRANSACTION_VERSION");
    rejects({ ...v1, maxWireBytes: 8192 }, "INVALID_TRANSACTION_LIMIT");
    rejects({ ...v1, lookupTables: [key(1)] }, "INVALID_LOOKUP_TABLE");
    rejects({ ...v1, computeUnitLimit: 0 }, "INVALID_RESOURCE_CONFIG");
    rejects({ ...v0, instructions: Array(65).fill({ programAddress }) }, "INSTRUCTION_LIMIT_EXCEEDED");
    rejects({ ...v1, instructions: [{ programAddress, data: new Uint8Array(65536) }] }, "TRANSACTION_TOO_LARGE");
  });
});
