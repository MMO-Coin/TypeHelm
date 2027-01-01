import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { expect, it, vi } from "vitest";
import {
  computeMerkleRoot,
  createMerkleAccumulator,
  createMerkleProof,
  createRecordIdentity,
  encodeHistoricalRecord,
  verifyMerkleProof,
  type HistoricalRecord,
} from "../src/index.js";

const hash = (n: number) => "1".repeat(31) + "123456789"[n]!;
const scope = {
  genesisHash: hash(0),
  programId: hash(1),
  commitment: "finalized",
  startSlot: 0n,
  endSlotExclusive: 1n << 64n,
  filterVersion: 1,
  orderingVersion: 1,
} as const;
const options = { treeId: "golden", scope };
function record(i: number): HistoricalRecord {
  return {
    schemaVersion: 1,
    identity: createRecordIdentity({
      ...scope,
      blockHash: hash(2),
      slot: 10n,
      transactionIndex: i,
      transactionId: { transactionVersion: 2, scheme: "future", bytes: Uint8Array.of(i, 255) },
      instructionPath: [1],
    }),
    transactionBytes: Uint8Array.of(130, i),
    executionMetadataBytes: Uint8Array.of(7),
  };
}
const rows = Array.from({ length: 33 }, (_, i) => record(i));
const digest = (b: string | Uint8Array) => createHash("sha256").update(b).digest("hex");
const h = (...fields: unknown[]) => digest(JSON.stringify(fields));
const contextHash = "fec93fe3b4cdd17f31cc4e2ac4219573738e5e9f5ef39cb7ca973b8252df0bb8";
const failure = (code: string) => expect.objectContaining({ name: "HistoryError", code });

// Independent full-level implementation for small trees only.
function reference(input: HistoricalRecord[], index = 0) {
  let layer = input.map((row, i) => h("THMR/1/leaf", String(i), null, digest(encodeHistoricalRecord(row))));
  const siblings: string[] = [];
  while (layer.length > 1) {
    const sibling = layer[index ^ 1];
    if (sibling) siblings.push(sibling);
    const next: string[] = [];
    for (let i = 0; i < layer.length; i += 2) next.push(layer[i + 1] ? h("THMR/1/node", layer[i], layer[i + 1]) : layer[i]!);
    layer = next;
    index = Math.floor(index / 2);
  }
  return { hash: h("THMR/1/root", contextHash, String(input.length), layer[0] ?? null), siblings };
}

it("pins the empty root and the first THRC golden frame", async () => {
  const frame = Buffer.from(JSON.parse(readFileSync(new URL("./fixtures/canonical-record-v1.json", import.meta.url), "utf8"))[0].hex, "hex");
  const tree = createMerkleAccumulator(options);
  expect(await tree.root()).toEqual({
    schemaVersion: 1,
    algorithm: "sha256",
    treeId: "golden",
    contextHash,
    leafCount: 0n,
    hash: "9e7bf748e2e99a71de1025753c85a5fa5c70e7117c0c1759d281761c313616bf",
  });
  await tree.append(frame);
  expect((await tree.root()).hash).toBe("56ec8d1ac7c906c91997f8fb2b35c9fb1c892ba66dfe309489e500234e2cd2ef");
  await expect(createMerkleProof([], 0n, options)).rejects.toThrowError(failure("MISSING_EVIDENCE"));
});

it("preserves every prefix across carries, mixed inputs and repeated root reads", async () => {
  const tree = createMerkleAccumulator(options);
  for (const [i, row] of rows.entries()) {
    await tree.append(i % 2 === 0 ? row : encodeHistoricalRecord(row));
    const root = await tree.root();
    expect(tree.leafCount).toBe(BigInt(i + 1));
    expect(root.hash).toBe(reference(rows.slice(0, i + 1)).hash);
    expect(await tree.root()).toEqual(root);
    expect(Object.isFrozen(root)).toBe(true);
  }
  async function* source() {
    for (const row of rows) yield encodeHistoricalRecord(row);
  }
  expect(await computeMerkleRoot(source(), options)).toEqual(await tree.root());
});

it.each([1, 2, 3, 5, 8, 13, 17])("matches every reference path for %i leaves", async (n) => {
  const input = rows.slice(0, n);
  const root = await computeMerkleRoot(input, options);
  for (const [i, row] of input.entries()) {
    const proof = await createMerkleProof(input, BigInt(i), options);
    expect(proof).toEqual({ schemaVersion: 1, leafIndex: BigInt(i), leafCount: BigInt(n), siblings: reference(input, i).siblings });
    expect(Object.isFrozen(proof.siblings)).toBe(true);
    expect(await verifyMerkleProof(encodeHistoricalRecord(row), proof, root, options)).toBe(true);
  }
});

it("uses bigint directions at all 64 levels", async () => {
  const leafCount = 1n << 64n,
    leafIndex = leafCount - 2n;
  const frame = encodeHistoricalRecord(record(1));
  const siblings = Array.from({ length: 64 }, (_, i) => digest("sibling" + i));
  let top = h("THMR/1/leaf", String(leafIndex), null, digest(frame));
  for (const [i, sibling] of siblings.entries()) top = i === 0 ? h("THMR/1/node", top, sibling) : h("THMR/1/node", sibling, top);
  const root = { ...(await computeMerkleRoot([], options)), leafCount, hash: h("THMR/1/root", contextHash, String(leafCount), top) };
  const proof = { schemaVersion: 1, leafCount, leafIndex, siblings };
  expect(await verifyMerkleProof(frame, proof, root, options)).toBe(true);
  expect(await verifyMerkleProof(frame, { ...proof, leafIndex: leafIndex - 1n }, root, options)).toBe(false);
});

it("rejects substituted data, context, root, malformed proofs and noncanonical paths", async () => {
  const input = rows.slice(0, 5),
    row = input[2]!;
  const root = await computeMerkleRoot(input, options);
  const proof = await createMerkleProof(input, 2n, options);
  const path = proof.siblings;
  const getter = vi.fn(() => 2n);
  for (const bad of [
    null,
    {},
    Object.defineProperty({ ...proof }, "leafIndex", { get: getter }),
    { ...proof, schemaVersion: 2 },
    ...[-1n, 0n, 5n, 2, "2"].map((leafIndex) => ({ ...proof, leafIndex })),
    ...[0n, 4n, 6n, (1n << 64n) + 1n].map((leafCount) => ({ ...proof, leafCount })),
    ...[
      null,
      [],
      path.slice(1),
      [...path, path[0]],
      [...path].reverse(),
      Array(65),
      Array(3),
      ["0".repeat(64), ...path.slice(1)],
      [path[0]!.toUpperCase(), ...path.slice(1)],
    ].map((siblings) => ({ ...proof, siblings })),
  ]) {
    expect(await verifyMerkleProof(row, bad, root, options)).toBe(false);
  }
  expect(getter.mock.calls).toHaveLength(0);
  for (const other of [input[1]!, { ...row, executionMetadataBytes: new Uint8Array() }, { ...row, transactionBytes: Uint8Array.of(5) }])
    expect(await verifyMerkleProof(other, proof, root, options)).toBe(false);
  for (const other of [
    { ...root, hash: digest("wrong") },
    { ...root, contextHash: digest("wrong") },
    { ...root, leafCount: 6n },
  ])
    expect(await verifyMerkleProof(row, proof, other, options)).toBe(false);
  for (const other of [
    { ...options, treeId: "other" },
    { ...options, scope: { ...scope, filterVersion: 2 } },
    { ...options, scope: { ...scope, genesisHash: hash(3) } },
  ])
    expect(await verifyMerkleProof(row, proof, root, other)).toBe(false);
});

it("captures bytes before await, refuses concurrent writes and leaves the prior root intact on error", async () => {
  const tree = createMerkleAccumulator(options);
  const frame = Buffer.from(encodeHistoricalRecord(record(2)));
  const first = tree.append(frame);
  frame.fill(0);
  await expect(tree.append(record(3))).rejects.toThrowError(failure("INVALID_RECORD"));
  await first;
  const original = await computeMerkleRoot([record(2)], options);
  const row = record(3);
  for (const bad of [
    record(2),
    record(1),
    { ...row, identity: { ...row.identity, blockHash: hash(4) } },
    { ...row, identity: { ...row.identity, programId: hash(4) } },
  ])
    await expect(tree.append(bad)).rejects.toThrowError(failure("CONFLICTING_EVIDENCE"));
  await expect(tree.append(frame)).rejects.toThrowError(failure("INVALID_RECORD"));
  expect(await tree.root()).toEqual(original);
  await tree.append(row);
  expect(await tree.root()).toEqual(await computeMerkleRoot([record(2), row], options));
});

it("enforces scope, limits, index bounds, cancellation and iterator cleanup", async () => {
  expect(() => createMerkleAccumulator({ ...options, treeId: "" })).toThrowError(failure("INVALID_RECORD"));
  await expect(computeMerkleRoot(rows, { ...options, scope: { ...scope, endSlotExclusive: 10n } })).rejects.toThrowError(failure("CONFLICTING_EVIDENCE"));
  await expect(computeMerkleRoot(rows, { ...options, limits: { maxRecordBytes: 100, maxIdentifierBytes: 2 } })).rejects.toThrowError(failure("LIMIT_EXCEEDED"));
  await expect(createMerkleProof(rows, 1n << 64n, options)).rejects.toThrowError(failure("INVALID_RECORD"));
  await expect(createMerkleProof(rows, 33n, options)).rejects.toThrowError(failure("MISSING_EVIDENCE"));
  const abortSignal = { aborted: false },
    closed = vi.fn();
  async function* source() {
    try {
      yield record(1);
      abortSignal.aborted = true;
      yield record(2);
    } finally {
      closed();
    }
  }
  await expect(createMerkleProof(source(), 0n, { ...options, abortSignal })).rejects.toThrowError(failure("ABORTED"));
  expect(closed).toHaveBeenCalledOnce();
});
