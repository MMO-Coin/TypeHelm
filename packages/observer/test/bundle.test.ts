import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createVerificationPolicy, decodeHistoricalRecord, encodeHistoricalArchive, resolveExpectedCoverage, validateManifest } from "@typehelm/history";
import { createArchiveCatalog, encodeCoverageManifest, verifyArchiveBundle, writePagedManifest } from "@typehelm/history/reconstruction";
import { localBundleSource } from "../src/bundle.js";

let work: string, dir: string;
beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), "typehelm-bundle-"));
  dir = join(work, "history bundle");
  mkdirSync(dir);
});
afterEach(() => rmSync(work, { recursive: true, force: true }));
const fixture = (name: string) => JSON.parse(readFileSync(new URL("../../history/test/fixtures/" + name + "-v1.json", import.meta.url), "utf8"));
const snapshot = validateManifest(fixture("manifest"));
const golden = fixture("portable-manifest");
const record = decodeHistoricalRecord(Buffer.from(fixture("canonical-record")[0].hex, "hex"));

it.each(["inline", "paged"] as const)("opens a real %s directory and reads the original THAR bytes with a seven byte buffer", async (manifestKind) => {
  mkdirSync(join(dir, "archives"));
  if (manifestKind === "inline") writeFileSync(join(dir, "manifest.json"), encodeCoverageManifest(snapshot));
  else {
    const indexes = join(dir, "indexes");
    mkdirSync(indexes);
    const paged = await writePagedManifest(snapshot, (key, bytes) => writeFileSync(join(indexes, key + ".json"), bytes));
    writeFileSync(join(indexes, "index.json"), paged.index);
  }
  const coverage = resolveExpectedCoverage(snapshot, () => true);
  const treeId = golden.root.treeId;
  const chunks: Uint8Array[] = [];
  for await (const chunk of encodeHistoricalArchive([record], { treeId, scope: snapshot.scope, coverage, compression: "prefix-rle" })) chunks.push(chunk);
  const data = Buffer.concat(chunks);
  writeFileSync(join(dir, "archives", "part-000001.thar"), data);
  const source = await localBundleSource(dir, 7);
  const { bytes, catalogDigest } = await createArchiveCatalog(source, { treeId, manifestKind, partCount: 1 });
  writeFileSync(join(dir, "catalog.json"), bytes);
  const expectedRoot = { ...golden.root, leafCount: 1n };
  const result = await verifyArchiveBundle(source, {
    schemaVersion: 1,
    catalogDigest,
    expectedRoot,
    manifestDigest: golden.manifestDigest,
    policy: createVerificationPolicy(snapshot.scope),
  });
  expect(result.root).toEqual(expectedRoot);
  expect(result.catalog.parts[0]?.firstPosition).toBe(3n);
  if (!source.seekable) throw new Error("Expected a seekable source");
  const tail = await source.openPart(0, BigInt(data.length - 4));
  const read: Uint8Array[] = [];
  for await (const piece of tail as AsyncIterable<Uint8Array>) read.push(piece);
  expect(read).toEqual([data.subarray(-4)]);
});
it("refuses parent traversal, external names and unexpected files", async () => {
  const source = await localBundleSource(dir);
  for (const path of [
    "../catalog.json",
    "./catalog.json",
    "C:\\catalog.json",
    "https://example.org/manifest.json",
    "indexes/../manifest.json",
    "archives/part-000001.thar",
    "catalog.json:other",
    "indexes/index.json\n",
  ])
    await expect(source.readFile(path, 100)).rejects.toMatchObject({ code: "INVALID_RECONSTRUCTION" });
});
it("rejects missing or oversized files and non-regular metadata", async () => {
  const source = await localBundleSource(dir);
  expect(await source.readFile("catalog.json", 8)).toBeNull();
  writeFileSync(join(dir, "catalog.json"), "oversized");
  await expect(source.readFile("catalog.json", 8)).rejects.toMatchObject({ code: "LIMIT_EXCEEDED" });
  mkdirSync(join(dir, "manifest.json"));
  await expect(source.readFile("manifest.json", 8)).rejects.toMatchObject({ code: "INVALID_RECONSTRUCTION" });
});
it("reports missing archive parts", async () => {
  writeFileSync(join(dir, "manifest.json"), encodeCoverageManifest(snapshot));
  const source = await localBundleSource(dir);
  await expect(createArchiveCatalog(source, { manifestKind: "inline", treeId: "fixture", partCount: 1 })).rejects.toMatchObject({ code: "MISSING_EVIDENCE" });
});
it.each(["root", "archives", "indexes"])("rejects a symlink or junction at %s", async (kind) => {
  const outside = join(work, "outside");
  mkdirSync(outside);
  writeFileSync(join(outside, "index.json"), "{}");
  writeFileSync(join(outside, "part-000001.thar"), "outside");
  const link = kind === "root" ? join(work, "redirect") : join(dir, kind);
  symlinkSync(outside, link, process.platform === "win32" ? "junction" : "dir");
  if (kind === "root") {
    await expect(localBundleSource(link)).rejects.toMatchObject({ code: "INVALID_RECONSTRUCTION" });
    return;
  }
  const source = await localBundleSource(dir);
  if (kind === "indexes") await expect(source.readFile("indexes/index.json", 100)).rejects.toMatchObject({ code: "INVALID_RECONSTRUCTION" });
  else {
    writeFileSync(join(dir, "manifest.json"), encodeCoverageManifest(snapshot));
    await expect(createArchiveCatalog(source, { manifestKind: "inline", treeId: "fixture", partCount: 1 })).rejects.toMatchObject({
      code: "INVALID_RECONSTRUCTION",
    });
  }
});
