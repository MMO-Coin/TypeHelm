/** Offline packet qualification. No RPC, keys or signing. Build dist first. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import {
  AccountRole,
  blockhash,
  compileTransaction,
  getAddressDecoder,
  getAddressEncoder,
  getTransactionEncoder,
  isWritableRole,
  type Address,
  type Instruction,
} from "@solana/kit";
import { activeLookupKeys, HEADER_BYTES } from "../dist/lookup-tables.js";
import { proofInstruction } from "../dist/proofs/claims.js";
import { decodeCompactProof, decodeCompleteProof, encodeCompleteProof, encodeCompactProof } from "../dist/proofs/encoding.js";
import { assembleTransactionMessage } from "../dist/transactions/message.js";
import { buildTransactionMessage, estimateTransactionSize, getTransactionLimits, type TransactionMessageRequest } from "../dist/transactions.js";
import { standard } from "../test/proof-f1.ts";

const header = decodeCompleteProof(standard);
const compactFixture = JSON.parse(readFileSync(new URL("../test/fixtures/transactions/proof-f2.json", import.meta.url), "utf8"));
const compactBytes = Buffer.from(
  compactFixture.vectors.find((v: { depth: number; metadataBytes: number }) => v.depth === 23 && v.metadataBytes === 32).proofBase64,
  "base64",
);
const selectors = decodeCompactProof(compactBytes);
const key = (n: number) => getAddressDecoder().decode(new Uint8Array(32).fill(n));
const lifetime = { blockhash: blockhash(key(99)), lastValidBlockHeight: 1n };
const metadataSizes = [32, 127, 128, 255, 256, 511, 512, 1023, 1024, 2048, 4095, 4096];
const versions = [0, 1] as const;
const formats = ["F1", "F2", "checkpoint"] as const;

export interface PacketCase {
  version: 0 | 1;
  format: (typeof formats)[number];
  depth: number;
  metadataBytes: number;
  accounts: number;
  signers: number;
  sponsored: boolean;
  batch?: "setup" | "settlement" | "checks";
  lookup?: "active" | "overlap" | "expired";
}

function table(keys: Address[], expired: boolean) {
  const data = Buffer.alloc(HEADER_BYTES + keys.length * 32);
  data.writeUInt32LE(1);
  data.writeBigUInt64LE(expired ? 1n : (1n << 64n) - 1n, 4);
  keys.forEach((k, i) => data.set(getAddressEncoder().encode(k), HEADER_BYTES + 32 * i));
  return activeLookupKeys(data, 1000n);
}

function requestFor(c: PacketCase): TransactionMessageRequest {
  const { version, format, depth, metadataBytes, accounts, signers, sponsored, lookup, batch } = c;
  const ixSigners = signers - Number(sponsored);
  assert(ixSigners > 0 && ixSigners <= accounts);
  if (format === "checkpoint") assert.equal(depth, 23);
  const path = {
    metadata: metadataBytes === 32 ? header.metadata : new Uint8Array(metadataBytes).fill(109),
    siblings: Array.from({ length: format === "checkpoint" ? 9 : depth }, (_, i) => header.siblings[i % header.siblings.length]),
  };
  const data =
    format === "F2" ? encodeCompactProof({ ...selectors, ...path }) : encodeCompleteProof({ ...header, ...path }).subarray(format === "checkpoint" ? 96 : 0);
  const metas = Array.from({ length: accounts }, (_, i) => ({
    address: key(i + 1),
    role: i === 0 || i > accounts - ixSigners ? AccountRole.READONLY_SIGNER : i === 1 ? AccountRole.WRITABLE : AccountRole.READONLY,
  }));
  const claim = proofInstruction(key(100), metas, format === "F1" ? "claim" : format === "F2" ? "claim_compact" : "claim_with_checkpoint", data);
  const extra = (id: number, bytes: number): Instruction => ({
    programAddress: key(id),
    accounts: [{ address: key(90), role: AccountRole.WRITABLE }],
    data: new Uint8Array(bytes),
  });
  const instructions = [claim];
  if (batch === "setup") instructions.unshift(extra(101, 16));
  if (batch === "settlement") instructions.push(extra(102, 24));
  if (batch === "checks") instructions.unshift(extra(103, 8), extra(104, 8));
  const feePayer = key(sponsored ? 80 : 1);
  const base = { feePayer, instructions };
  if (!lookup) return version === 0 ? { ...base, version } : { ...base, version, computeUnitLimit: 400000, loadedAccountsDataSizeLimit: 8000000 };
  const keys = metas.map((a) => a.address);
  const groups = lookup === "overlap" ? [keys.slice(0, 6), keys.slice(4)] : [keys];
  const tables = groups.map((g, i) => ({ address: key(110 + i), keys: table(g, lookup === "expired") }));
  return { ...base, version, lookupTables: tables.map((t) => t.address), lookupSnapshot: { slot: 1000n, tables } } as TransactionMessageRequest;
}

export function measurePacket(c: PacketCase) {
  const request = requestFor(c);
  const size = estimateTransactionSize(request);
  assert.equal(size.signatureCount, c.signers);
  // Oversized envelopes are encoded only for comparison. The public builder must refuse them.
  if (!size.fits) assert.throws(() => buildTransactionMessage(request, lifetime), { code: "TRANSACTION_TOO_LARGE" });
  const message = size.fits
    ? buildTransactionMessage(request, lifetime)
    : assembleTransactionMessage(request, lifetime, getTransactionLimits(c.version), 0xffff);
  const bytes = getTransactionEncoder().encode(compileTransaction(message)).length;
  assert.equal(bytes, size.wireBytes);
  assert.equal(size.remainingBytes, size.maxWireBytes - bytes);
  const minimum = (c.format === "checkpoint" ? 4 : 3) + c.signers - 1 - Number(c.sponsored);
  const writable = new Set([message.feePayer.address]);
  for (const ix of message.instructions) for (const m of ix.accounts ?? []) if (isWritableRole(m.role)) writable.add(m.address);
  return {
    ...c,
    shapeOnly: c.accounts < minimum,
    wireBytes: bytes,
    remainingBytes: size.remainingBytes,
    fits: size.fits,
    instructionCount: size.instructionCount,
    lookups: size.lookupAccountCount,
    writableAccounts: writable.size,
  };
}

export function benchmarkPackets(includeRows = false) {
  assert.deepEqual(Buffer.from(encodeCompleteProof(header)), standard);
  assert.deepEqual(Buffer.from(encodeCompactProof({ ...selectors, metadata: header.metadata, siblings: header.siblings })), compactBytes);
  const rows: ReturnType<typeof measurePacket>[] = [];
  const summary: Record<string, { cases: number; fits: number; min: number; max: number }> = {};
  const samples: typeof rows = [];
  function check(group: string, c: PacketCase, sample = false) {
    const row = measurePacket(c);
    if (includeRows) rows.push(row);
    if (sample) samples.push(row);
    const id = group + "/v" + c.version + "/" + c.format;
    const s = (summary[id] ??= { cases: 0, fits: 0, min: Infinity, max: 0 });
    s.cases++;
    s.fits += Number(row.fits);
    s.min = Math.min(s.min, row.wireBytes);
    s.max = Math.max(s.max, row.wireBytes);
    return row;
  }
  for (const version of versions)
    for (const format of formats) {
      const base = { version, format, depth: 23, metadataBytes: 32, accounts: format === "checkpoint" ? 9 : 8, signers: 1, sponsored: false };
      for (const metadataBytes of metadataSizes)
        for (let depth = 1; depth <= 64; depth++) {
          if (format === "checkpoint" && depth !== 23) continue;
          for (const sponsored of [false, true]) {
            const row = check("paths", { ...base, metadataBytes, depth, sponsored, signers: sponsored ? 2 : 1 }, depth === 23 && metadataBytes === 32);
            if (depth === 23 && metadataBytes === 32) {
              const expected = { F1: 1284, F2: 1208, checkpoint: 773 }[format] + 10 * version + 96 * Number(sponsored);
              assert.equal(row.wireBytes, expected);
            }
          }
        }
      for (let accounts = 1; accounts <= 16; accounts++)
        for (let signers = 1; signers <= 5; signers++)
          for (const sponsored of [false, true]) {
            if (signers <= Number(sponsored) || signers - Number(sponsored) > accounts) continue;
            check("roles", { ...base, accounts, signers, sponsored });
          }
      for (const batch of ["setup", "settlement", "checks"] as const) check("batches", { ...base, batch }, true);
      for (const lookup of ["active", "overlap"] as const) {
        if (version === 0) assert(check("tables", { ...base, lookup }, true).lookups > 0);
        else assert.throws(() => measurePacket({ ...base, lookup }), { code: "INVALID_LOOKUP_TABLE" });
      }
      assert.throws(() => measurePacket({ ...base, lookup: "expired" }), /deactivat/);
      const limit = getTransactionLimits(version).maxWireBytes;
      // v0 F1 with eight accounts is already 52 bytes over at minimum metadata.
      const boundary = version === 0 && format === "F1" ? { ...base, accounts: 6 } : base;
      const metadataBytes = 32 + limit - measurePacket(boundary).wireBytes;
      assert(metadataBytes >= 32 && metadataBytes < 4096);
      for (const delta of [0, 1]) {
        const row = check("boundary", { ...boundary, metadataBytes: metadataBytes + delta }, true);
        assert.equal(row.remainingBytes, 0 - delta);
        assert.equal(row.fits, delta === 0);
      }
    }
  const totals = Object.values(summary).reduce((acc, s) => ({ cases: acc.cases + s.cases, fits: acc.fits + s.fits }), { cases: 0, fits: 0 });
  return { totals, summary, samples, ...(includeRows ? { rows } : {}) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  assert(
    process.argv.slice(2).every((x) => x === "--rows"),
    "Usage: node scripts/bench-proofs.ts [--rows]",
  );
  console.log(JSON.stringify(benchmarkPackets(process.argv.includes("--rows"))));
}
