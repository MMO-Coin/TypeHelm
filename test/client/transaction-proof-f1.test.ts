import {
  AccountRole,
  blockhash,
  compileTransaction,
  generateKeyPairSigner,
  getAddressDecoder,
  getTransactionEncoder,
  signTransaction,
  type Address,
  type Instruction,
  isSignerRole,
} from "@solana/kit";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildIdl } from "../../src/compiler/idl.js";
import { generate } from "../../src/compiler/index.js";
import { writeClient } from "../../src/tools/clientgen.js";
import { buildTransactionMessage, decodeTransaction, estimateTransactionSize, type BuiltTransactionMessage } from "../../src/transactions.js";
import { fixture, parseProof, standard } from "../proof-f1.js";

const root = fileURLToPath(new URL("../../", import.meta.url));
const key = (n: number) => getAddressDecoder().decode(new Uint8Array(32).fill(n));
const programAddress = key(100);
const lifetime = { blockhash: blockhash("11111111111111111111111111111111"), lastValidBlockHeight: 700n };
const limits = { computeUnitLimit: 400000, loadedAccountsDataSizeLimit: 8000000 };
const tag = (name: string) =>
  createHash("sha256")
    .update("F1-test:" + name)
    .digest();
const args = (depth: number, metadataBytes: number) => ({
  network: tag("network"),
  market: tag("market"),
  checkpoint: tag("checkpoint"),
  metadata: "m".repeat(metadataBytes),
  siblings: Array.from({ length: depth }, (_, i) => tag("sibling:" + i)),
});

let out: string;
let claim: (accounts: { authority: Address; record: Address }, input: ReturnType<typeof args>) => Promise<Instruction>;
beforeAll(async () => {
  mkdirSync(path.join(root, "target"), { recursive: true });
  out = mkdtempSync(path.join(root, "target", "proof-f1-"));
  const { model } = generate(path.join(root, "test/fixtures/proof-f1.ts"));
  const idl = buildIdl(model, programAddress);
  const file = writeClient({ ...idl, metadata: { ...idl.metadata, name: "feasibility" } }, path.join(out, "proof.client.ts")).path;
  claim = (await import(pathToFileURL(file).href)).feasibility.claim;
});
afterAll(() => {
  if (out) rmSync(out, { recursive: true, force: true });
});

function layout(data: Uint8Array, accounts = 8, signers = 1): Instruction {
  return {
    programAddress,
    data,
    accounts: Array.from({ length: accounts }, (_, i) => ({
      address: key(i + 1),
      role: i === 0 ? AccountRole.WRITABLE_SIGNER : i === 1 ? AccountRole.WRITABLE : i <= signers ? AccountRole.READONLY_SIGNER : AccountRole.READONLY,
    })),
  };
}
function packet(ix: Instruction, version: 0 | 1) {
  const common = { feePayer: key(1), instructions: [ix] };
  const request = version === 0 ? { ...common, version } : { ...common, version, ...limits };
  // Use Kit directly as an independent oracle, including packets too large for the public builder.
  const base = { instructions: [ix], feePayer: { address: key(1) }, lifetimeConstraint: lifetime };
  const raw: BuiltTransactionMessage = version === 0 ? { ...base, version } : { ...base, version, config: limits };
  const wire = getTransactionEncoder().encode(compileTransaction(raw));
  const report = estimateTransactionSize(request, lifetime);
  expect(report.wireBytes).toBe(wire.length);
  expect(report.remainingBytes).toBe((version === 0 ? 1232 : 4096) - wire.length);
  if (report.fits) expect(getTransactionEncoder().encode(compileTransaction(buildTransactionMessage(request, lifetime)))).toEqual(wire);
  else expect(() => buildTransactionMessage(request, lifetime)).toThrowError(expect.objectContaining({ code: "TRANSACTION_TOO_LARGE" }));
  return report;
}

describe("F1 complete proof feasibility", () => {
  it.each(fixture.vectors)("matches the generated encoding at depth $depth with $metadataBytes metadata bytes", async (vector) => {
    const { depth, metadataBytes } = vector;
    const input = args(depth, metadataBytes);
    const ix = await claim({ authority: key(1), record: key(2) }, input);
    const data = Buffer.from(ix.data!);
    expect([...data.subarray(0, 8)]).toEqual(fixture.discriminator);
    const proof = data.subarray(8);
    expect(proof.length).toBe(104 + metadataBytes + 32 * depth);
    expect(proof.length).toBe(vector.proofBytes);
    expect(createHash("sha256").update(proof).digest("hex")).toBe(vector.sha256);
    expect(parseProof(proof)).toEqual({ ...input, metadata: Buffer.from(input.metadata) });
    if (depth === 23) expect(proof).toEqual(standard);
    const instruction = layout(data);
    for (const version of [0, 1] as const) {
      const report = packet(instruction, version);
      expect(report.wireBytes).toBe(vector.proofBytes + (version === 0 ? 412 : 422));
      expect(report.fits).toBe(report.remainingBytes >= 0);
    }
  });
  it.each(fixture.standardWire)("prices $accounts references and $signers signer slots with a real signed v1 packet", async ({ accounts, signers, v0, v1 }) => {
    const data = Buffer.concat([Buffer.from(fixture.discriminator), standard]);
    const ix = layout(data, accounts, signers);
    expect(packet(ix, 0)).toMatchObject({ wireBytes: v0, fits: false, signatureCount: signers });
    expect(packet(ix, 1)).toMatchObject({ wireBytes: v1, fits: true, signatureCount: signers, staticAccountCount: accounts + 1, configBytes: 12 });
    const keys = await Promise.all(Array.from({ length: signers }, () => generateKeyPairSigner()));
    let signerIndex = 0;
    const signedIx = { ...ix, accounts: ix.accounts!.map((meta) => (isSignerRole(meta.role) ? { ...meta, address: keys[signerIndex++].address } : meta)) };
    const request = { version: 1 as const, ...limits, feePayer: keys[0].address, instructions: [signedIx] };
    const tx = await signTransaction(
      keys.map((k) => k.keyPair),
      compileTransaction(buildTransactionMessage(request, lifetime)),
    );
    const bytes = getTransactionEncoder().encode(tx);
    expect(bytes.length).toBe(v1);
    const decoded = decodeTransaction(bytes);
    expect(decoded.signerAddresses).toHaveLength(signers);
    expect(Buffer.from(decoded.instructions[0].data!)).toEqual(data);
    expect(estimateTransactionSize({ ...request, feePayer: key(90) }).wireBytes).toBe(v1 + 96);
    expect(estimateTransactionSize({ ...request, priorityFeeLamports: 1n, heapBytes: 65536 }).wireBytes).toBe(v1 + 12);
  });
  it.each([
    [0, 21, 44, 1232],
    [1, 23, 2834, 4096],
  ] as const)("checks the exact v%i metadata cutoff", async (version, depth, max, limit) => {
    for (const extra of [0, 1]) {
      const ix = await claim({ authority: key(1), record: key(2) }, args(depth, max + extra));
      expect(packet(layout(Buffer.from(ix.data!)), version)).toMatchObject({ wireBytes: limit + extra, fits: extra === 0 });
    }
  });
  it("rejects out-of-range lengths, missing data and extra bytes before consuming the path", () => {
    const bad = (offset: number, count: number) => {
      const bytes = Buffer.from(standard);
      bytes.writeUInt32LE(count, offset);
      return bytes;
    };
    for (const bytes of [
      standard.subarray(0, 96),
      standard.subarray(0, 130),
      standard.subarray(0, -1),
      bad(96, 31),
      bad(96, 4097),
      bad(96, 0xffffffff),
      bad(132, 0),
      bad(132, 65),
      bad(132, 0xffffffff),
      Buffer.concat([standard, Buffer.of(0)]),
    ])
      expect(() => parseProof(bytes)).toThrow();
  });
});
