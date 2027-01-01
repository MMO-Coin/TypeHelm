import { beforeAll, expect, it } from "vitest";
import { decodeArchiveCatalog } from "../src/reconstructionApi.js";
import { error, hash } from "./coverage-fixture.js";
import { bundle } from "./bundle-fixture.js";
import { encode, parse, pin } from "./page-fixture.js";

let built: Awaited<ReturnType<typeof bundle>>["built"];
beforeAll(async () => {
  built = (await bundle()).built;
});
function decode(raw: unknown) {
  const bytes = encode(raw);
  return decodeArchiveCatalog(bytes, pin(bytes));
}
it("authenticates compact catalog bytes and freezes the normalized metadata", async () => {
  const { bytes, catalog, catalogDigest } = built;
  expect(pin(bytes)).toBe(catalogDigest);
  const result = await decodeArchiveCatalog(bytes, catalogDigest);
  expect(result).toEqual(catalog);
  expect(Object.isFrozen(result.parts[0])).toBe(true);
  expect(Object.isFrozen(result.scope)).toBe(true);
  expect(Object.isFrozen(result.expectedRoot)).toBe(true);
  expect(result.parts[1]).toMatchObject({
    firstOrdinal: 2n,
    endOrdinalExclusive: 4n,
    recordCount: 2n,
    firstPosition: 2n,
    endPositionExclusive: 4n,
    compression: "prefix-rle",
  });
  const copy = Buffer.from(bytes);
  const pending = decodeArchiveCatalog(copy, catalogDigest);
  copy.fill(0);
  expect(await pending).toEqual(catalog);
});
it("requires an independent exact file pin", async () => {
  await expect(decodeArchiveCatalog(built.bytes, "")).rejects.toThrowError(error("MISSING_EVIDENCE"));
  await expect(decodeArchiveCatalog(built.bytes, built.catalog.manifestDigest)).rejects.toThrowError(error("ARCHIVE_INTEGRITY_MISMATCH"));
});
it("applies count and byte limits before opening files", async () => {
  for (const limits of [{ maxArchiveParts: 1 }, { maxCatalogBytes: built.bytes.length - 1 }])
    await expect(decodeArchiveCatalog(built.bytes, built.catalogDigest, { limits })).rejects.toThrowError(error("LIMIT_EXCEEDED"));
});
it("rejects duplicate keys even with an updated pin", async () => {
  const bytes = Buffer.from('{"schemaVersion":1,' + Buffer.from(built.bytes).toString().slice(1));
  await expect(decodeArchiveCatalog(bytes, pin(bytes))).rejects.toThrow();
});
it.each([
  "../part.thar",
  "archives/../part.thar",
  "/archives/part-000001.thar",
  "archives\\part-000001.thar",
  "C:/tmp/a.thar",
  "https://example.org/part",
  "file:///part",
  "archives/part-000002.thar",
  "archives/part-000001.thar:stream",
  "archives/%2e%2e/a.thar",
])("rejects unexpected part path %s", async (path) => {
  const raw = parse(built.bytes);
  raw.parts[0].path = path;
  await expect(decode(raw)).rejects.toThrowError(error("INVALID_RECONSTRUCTION"));
});
it.each([
  ["schemaVersion", 2],
  ["manifestDigest", null],
  ["parts", []],
  ["unexpected", 1],
  ["manifest.path", "../manifest.json"],
  ["manifest.kind", "external"],
  ["manifest.sha256", "bad"],
  ["scope.genesisHash", hash(8)],
  ["expectedRoot.treeId", "other"],
  ["expectedRoot.leafCount", "3"],
  ["expectedRoot.algorithm", "other"],
  ["parts.1.recordCount", "0"],
  ["parts.0.recordCount", 2],
  ["parts.0.recordCount", "02"],
  ["parts.1.firstOrdinal", "1"],
  ["parts.1.endOrdinalExclusive", "5"],
  ["parts.1.firstPosition", "1"],
  ["parts.0.endPositionExclusive", "1"],
  ["parts.1.firstPosition", null],
  ["parts.0.compression", "gzip"],
  ["parts.0.byteLength", "0"],
  ["parts.0.decodedByteLength", "18446744073709551616"],
  ["parts.1.decodedByteLength", "5"],
  ["parts.0.digest", "F".repeat(64)],
  ["parts.1.url", "other"],
] as const)("rejects invalid %s (%#)", async (key, value) => {
  const raw = parse(built.bytes);
  const names = key.split(".");
  const field = names.pop()!;
  const parent = names.reduce((obj, name) => obj[name], raw);
  parent[field] = value;
  await expect(decode(raw)).rejects.toMatchObject({ name: "HistoryError" });
});
it.each(["duplicate", "reversed", "digest", "missing"])("rejects %s part declarations", async (kind) => {
  const raw = parse(built.bytes);
  if (kind === "duplicate") raw.parts.push(raw.parts[1]);
  if (kind === "reversed") raw.parts.reverse();
  if (kind === "digest") raw.parts[1].digest = raw.parts[0].digest;
  if (kind === "missing") raw.parts.pop();
  await expect(decode(raw)).rejects.toThrow();
});
it("keeps sparse positions above Number.MAX_SAFE_INTEGER exact", async () => {
  const raw = parse(built.bytes);
  raw.parts[1].firstPosition = "18446744073709551613";
  raw.parts[1].endPositionExclusive = "18446744073709551615";
  expect((await decode(raw)).parts[1]!.firstPosition).toBe((1n << 64n) - 3n);
});
