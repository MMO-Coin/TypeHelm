import { readFileSync } from "node:fs";
import { expect, it, vi } from "vitest";
import { createRecordIdentity, decodeHistoricalRecord, computeMerkleRoot, resolveVerificationLimits, validateManifest } from "../src/index.js";
import { openPagedManifest, writePagedManifest, computeManifestDigest, resolveRecordPosition, resolveRecordIdentity } from "../src/reconstructionApi.js";
import { at, error, manifest, range, row, scope } from "./coverage-fixture.js";
import { fixture, encode, parse, pin } from "./page-fixture.js";

const records = Array.from({ length: 66 }, (_, i) => row(i));

it("reads each directory object once on open and each page once in an ordered scan", async () => {
  const { packed, objects, read } = await fixture(manifest(records), { pageSize: 2 });
  let total = 0,
    pages = 0;
  const { coverage } = await openPagedManifest(
    packed.index,
    packed.indexSha256,
    (digest) => {
      const bytes = read(digest)!;
      total++;
      if (bytes[0] === 123) pages++;
      return bytes;
    },
    { limits: { maxActiveManifestPages: 1 } },
  );
  expect(total).toBe(objects.size);
  expect(pages).toBe(packed.pageCount);
  for (const [i, record] of records.entries()) expect(await resolveRecordPosition(coverage, record.identity)).toEqual(at(BigInt(i)));
  expect(pages).toBe(2 * packed.pageCount);
});
const counted = (count: number, maxIntervals = 8) =>
  validateManifest(
    { schemaVersion: 1, scope, manifestRef: "fixture", expectedRecords: BigInt(count), ranges: [range(10, "available", BigInt(count))] },
    resolveVerificationLimits({ maxIntervals }),
  );

it("matches the previous golden digest and Merkle root above the safe integer slot range", async () => {
  const golden = (name: string) => parse(readFileSync(new URL("fixtures/" + name + "-v1.json", import.meta.url)));
  const source = validateManifest(golden("manifest"));
  const { root, manifestDigest } = golden("portable-manifest");
  const record = decodeHistoricalRecord(Buffer.from(golden("canonical-record")[0].hex, "hex"));
  const file = await fixture(source);
  const opened = await file.open();
  expect(opened.manifestDigest).toBe(manifestDigest);
  expect(await resolveRecordPosition(opened.coverage, record.identity)).toEqual({ manifestRef: source.manifestRef, position: 3n });
  expect(await computeMerkleRoot([record], { coverage: opened.coverage, scope: source.scope, treeId: root.treeId })).toEqual({ ...root, leafCount: 1n });
});
it.each([1, 2, 7, 8, 9, 61, 64, 65, 66])("preserves the logical fingerprint for %i pages including short directory branches", async (count) => {
  const source = manifest(records.slice(0, count));
  const file = await fixture(source);
  const opened = await file.open({ limits: { maxActiveManifestPages: 1 } });
  expect(opened.pageCount).toBe(count);
  expect(opened.manifestDigest).toBe(await computeManifestDigest(source));
  expect(opened.stats()).toEqual({ activePages: 1, loadingPages: 0 });
  for (const i of [0, Math.floor(count / 2), count - 1]) expect(await resolveRecordIdentity(opened.coverage, at(BigInt(i)))).toEqual(records[i]!.identity);
});
it("streams a block larger than maxIntervals with deterministic output and no inline identity list", async () => {
  const input = manifest(records);
  const streamed = await fixture(counted(66), {
    pageSize: 4,
    identities: async function* () {
      for (const r of records) yield r.identity;
    },
  });
  const direct = await fixture(input, { pageSize: 4 });
  expect(streamed.packed).toEqual(direct.packed);
  expect(streamed.objects).toEqual(direct.objects);
  expect(streamed.index.manifest.ranges[0].blocks[0].identities).toBeUndefined();
  const opened = await streamed.open({ verificationLimits: { maxIntervals: 4 } });
  expect(opened.pageCount).toBe(17);
  expect(opened.manifestDigest).toBe(await computeManifestDigest(input));
  expect(await resolveRecordPosition(opened.coverage, records[65]!.identity)).toEqual(at(65n));
  expect((await fixture(input, { pageSize: 7 })).packed.indexSha256).not.toBe(streamed.packed.indexSha256);
});
it("keeps count-only reservations without manufacturing pages or positions", async () => {
  const file = await fixture(counted(5));
  expect(file.index).toMatchObject({ directoryRoot: null, indexedSlots: [], pageCount: 0 });
  const opened = await file.open();
  expect(opened.stats().activePages).toBe(0);
  expect(opened.manifestDigest).toBe(await computeManifestDigest(counted(5)));
  await expect(resolveRecordIdentity(opened.coverage, at(1n))).rejects.toThrowError(error("MISSING_EVIDENCE"));
  await expect(resolveRecordPosition(opened.coverage, records[0]!.identity)).rejects.toThrowError(error("MISSING_EVIDENCE"));
});
it.each([[0], [0, 1, 2], [0, 0], [1, 0]])("rejects incomplete or unordered streams %#", async (...ids: number[]) => {
  await expect(fixture(counted(2), { pageSize: 1, identities: () => ids.map((i) => records[i]!.identity) })).rejects.toThrowError(error("INVALID_MANIFEST"));
});
it("checks transaction ID consistency across page boundaries", async () => {
  const base = records[0]!.identity;
  const ids = [1, 2].map((i) => createRecordIdentity({ ...base, instructionPath: [i], transactionId: { ...base.transactionId, bytes: Buffer.alloc(64, i) } }));
  await expect(fixture(counted(2), { pageSize: 1, identities: () => ids })).rejects.toMatchObject({
    code: "INVALID_MANIFEST",
    details: { field: "transactionId" },
  });
});
it("requires a separately supplied pin before reading any objects and snapshots the input view", async () => {
  const { packed, read } = await fixture(manifest(records.slice(0, 2)));
  const reader = vi.fn(read);
  await expect(openPagedManifest(packed.index, packed.manifestDigest, reader)).rejects.toThrowError(error("ARCHIVE_INTEGRITY_MISMATCH"));
  expect(reader).not.toHaveBeenCalled();
  const bytes = Buffer.concat([Buffer.of(1), packed.index, Buffer.of(2)]);
  const pending = openPagedManifest(bytes.subarray(1, -1), packed.indexSha256, reader);
  bytes.fill(0);
  expect((await pending).manifestDigest).toBe(packed.manifestDigest);
});
it.each(["directory", "page"])("fails closed on missing or corrupt %s bytes", async (kind) => {
  const { index, objects, open } = await fixture(manifest(records.slice(0, 3)));
  const digest = kind === "directory" ? index.directoryRoot : parse(objects.get(index.directoryRoot)!)[1];
  objects.delete(digest);
  await expect(open()).rejects.toThrowError(error("MISSING_EVIDENCE"));
  objects.set(digest, encode({}));
  await expect(open()).rejects.toThrowError(error("ARCHIVE_INTEGRITY_MISMATCH"));
});
it.each(["duplicate", "reverse", "short", "extra", "order", "identity", "overlap", "offset", "scope", "slot", "block", "count", "reference", "ordinal"])(
  "rejects %s even if a producer repins the changed objects",
  async (kind) => {
    const { index, objects, put, repin } = await fixture(manifest(records.slice(0, 3)));
    const digests: string[] = parse(objects.get(index.directoryRoot)!);
    const page = parse(objects.get(digests[1]!)!);
    if (kind === "duplicate") digests[1] = digests[0]!;
    else if (kind === "reverse") digests.reverse();
    else if (kind === "short") digests.pop();
    else if (kind === "extra") digests.push(digests[0]!);
    else {
      if (kind === "order") page.identities = parse(objects.get(digests[2]!)!).identities;
      if (kind === "identity") page.identities = parse(objects.get(digests[0]!)!).identities;
      if (kind === "overlap") page.firstPosition = "0";
      if (kind === "offset") page.blockOffset = "2";
      if (kind === "scope") page.scopeHash = "f".repeat(64);
      if (kind === "slot") page.slot = "11";
      if (kind === "block") page.blockHash = scope.genesisHash;
      if (kind === "count") page.count = 2;
      if (kind === "reference") page.manifestRef = "other";
      if (kind === "ordinal") page.ordinal = 0;
      digests[1] = put(page);
    }
    index.directoryRoot = put(digests);
    await expect(repin()).rejects.toThrowError(error("INVALID_MANIFEST"));
  },
);
it("recomputes the complete logical digest and validates the index version and layout", async () => {
  const { index, repin } = await fixture(manifest(records.slice(0, 2)));
  index.manifestDigest = "0".repeat(64);
  await expect(repin()).rejects.toThrowError(error("ARCHIVE_INTEGRITY_MISMATCH"));
  index.pageCount++;
  await expect(repin()).rejects.toThrowError(error("INVALID_MANIFEST"));
  index.pageCount--;
  index.indexedSlots.push("10");
  await expect(repin()).rejects.toThrowError(error("INVALID_MANIFEST"));
  index.schemaVersion = 2;
  await expect(repin()).rejects.toThrowError(error("UNSUPPORTED_SCHEMA"));
});
it("rejects duplicate JSON keys before resolving the directory", async () => {
  const { packed, read } = await fixture(manifest(records.slice(0, 1)));
  const bytes = Buffer.from('{"schemaVersion":1,' + Buffer.from(packed.index).toString().slice(1));
  await expect(openPagedManifest(bytes, pin(bytes), read)).rejects.toThrowError(error("INVALID_MANIFEST"));
});
it("enforces page, index, identifier and host collection caps", async () => {
  const source = manifest(records.slice(0, 2));
  const { packed, open, read } = await fixture(source, { pageSize: 2 });
  const write = vi.fn();
  await expect(writePagedManifest(source, write, { limits: { maxCatalogBytes: 64 } })).rejects.toThrowError(error("LIMIT_EXCEEDED"));
  expect(write).not.toHaveBeenCalled();
  await expect(writePagedManifest(source, write, { limits: { maxManifestPageBytes: 64 } })).rejects.toThrowError(error("LIMIT_EXCEEDED"));
  expect(write).not.toHaveBeenCalled();
  await expect(open({ limits: { maxCatalogBytes: packed.index.length - 1 } })).rejects.toThrowError(error("LIMIT_EXCEEDED"));
  await expect(open({ limits: { maxManifestPageBytes: 64 } })).rejects.toThrowError(error("LIMIT_EXCEEDED"));
  await expect(open({ verificationLimits: { maxIntervals: 1 } })).rejects.toThrowError(error("LIMIT_EXCEEDED"));
  await expect(open({ verificationLimits: { maxIdentifierBytes: 63 } })).rejects.toThrowError(error("LIMIT_EXCEEDED"));
  const reader = vi.fn((digest: string, cap: number) => {
    expect(cap).toBe(4096);
    return read(digest);
  });
  const { coverage } = await openPagedManifest(packed.index, packed.indexSha256, reader, { limits: { maxManifestPageBytes: 4096 } });
  expect(reader).toHaveBeenCalledOnce();
  await expect(computeMerkleRoot([], { scope, coverage, treeId: "strict", limits: { maxIdentifierBytes: 63 } })).rejects.toThrowError(error("LIMIT_EXCEEDED"));
});
it.each([0, -1, 1.2, Infinity])("rejects invalid page size %s", async (pageSize) => {
  await expect(fixture(counted(1), { pageSize })).rejects.toThrowError(error("INVALID_LIMIT"));
});
it("stops a cancelled writer and reader and closes the identity stream", async () => {
  const abortSignal = { aborted: false };
  let closed = false;
  function* ids() {
    try {
      yield records[0]!.identity;
      yield records[1]!.identity;
    } finally {
      closed = true;
    }
  }
  await expect(
    writePagedManifest(
      counted(2),
      () => {
        abortSignal.aborted = true;
      },
      { abortSignal, pageSize: 1, identities: ids },
    ),
  ).rejects.toThrowError(error("ABORTED"));
  expect(closed).toBe(true);
  const { packed, read } = await fixture(manifest(records.slice(0, 2)));
  abortSignal.aborted = false;
  await expect(
    openPagedManifest(
      packed.index,
      packed.indexSha256,
      (digest) => {
        abortSignal.aborted = true;
        return read(digest);
      },
      { abortSignal },
    ),
  ).rejects.toThrowError(error("ABORTED"));
});
