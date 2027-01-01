import { expect, it } from "vitest";
import {
  createCatalogDirectory,
  openCatalogDirectory,
  verifyDirectoryBundle,
  importArchiveBundle,
  writeManifestDirectory,
  createArchiveCatalog,
} from "../src/reconstructionApi.js";
import { bundle, records } from "./bundle-fixture.js";
import { memory } from "./import-fixture.js";
import { encode, parse, pin } from "./page-fixture.js";
import { manifest, error } from "./coverage-fixture.js";
import { catalogWriter } from "../src/catalogDirectory.js";
import { partPath } from "../src/archiveCatalog.js";

it("seeks across 10,003 synthetic part descriptors under a 1,200-byte catalog cap", async () => {
  const { built, write, read } = await fixture();
  const { scope, manifest, manifestDigest, expectedRoot, parts } = built.catalog;
  const partCount = 10_003;
  const options = { limits: { maxCatalogBytes: 1200, maxArchiveParts: partCount, maxActiveManifestPages: 1 }, pageSize: 50, fanout: 3 };
  const writer = catalogWriter(write, options);
  for (let i = 0; i < partCount; i++) {
    await writer.append({
      ...parts[0]!,
      path: partPath(i),
      firstOrdinal: BigInt(i),
      endOrdinalExclusive: BigInt(i + 1),
      firstPosition: BigInt(i),
      endPositionExclusive: BigInt(i + 1),
      digest: i.toString(16).padStart(64, "0"),
    });
  }
  const result = await writer.finish({ scope, manifest, manifestDigest, expectedRoot: { ...expectedRoot, leafCount: BigInt(partCount) } });
  expect(result.bytes.length).toBeLessThan(1200);
  let reads = 0;
  const directory = await openCatalogDirectory(
    result.bytes,
    result.catalogDigest,
    (pin) => {
      reads++;
      return read(pin);
    },
    options,
  );
  expect(directory.partCount).toBe(partCount);
  reads = 0;
  expect((await directory.part(5999)).firstOrdinal).toBe(5999n);
  expect(reads).toBeLessThanOrEqual(6);
});

async function fixture(pageSize = 2, fanout = 2) {
  const f = await bundle(["none", "prefix-rle", "none", "prefix-rle", "none"], false, [[0], [1], [3], [5], [6, 7]]);
  const write = (k: string, b: Uint8Array) => {
    f.files.set("indexes/" + k + ".json", b);
  };
  const read = (k: string) => f.files.get("indexes/" + k + ".json") ?? null;
  const packed = await writeManifestDirectory(manifest(records), write, { pageSize, fanout });
  f.files.set("indexes/index.json", packed.index);
  const settings = { ...f.settings, manifestKind: "paged" as const, pageSize, fanout, limits: { maxCatalogBytes: 1200, maxActiveManifestPages: 1 } };
  const output = await createCatalogDirectory(f.source, settings, write);
  f.files.set("catalog.json", output.bytes);
  f.opened.length = 0;
  return { ...f, settings, read, write, output, options: { ...f.options, catalogDigest: output.catalogDigest, limits: settings.limits } };
}
it.each([
  [1, 2],
  [2, 3],
  [4, 8],
])("checks mixed codecs with %i parts per page and fan-out %i", async (pageSize, fanout) => {
  const { output, options, source, read, built, settings } = await fixture(pageSize, fanout);
  expect(output.bytes.length).toBeLessThan(1200);
  expect(built.bytes.length).toBeGreaterThan(1200);
  await expect(createArchiveCatalog(source, settings)).rejects.toThrowError(error("LIMIT_EXCEEDED"));
  const directory = await openCatalogDirectory(output.bytes, output.catalogDigest, read, options);
  expect(directory.expectedRoot).toEqual(built.catalog.expectedRoot);
  for (const i of [4, 0, 3, 1, 2]) expect(await directory.part(i)).toEqual(built.catalog.parts[i]);
  expect(directory.stats().activePages).toBe(1);
  expect((await verifyDirectoryBundle(source, options)).root).toEqual(options.expectedRoot);
  const state = memory();
  const paused = await importArchiveBundle(source, options, state.store, { catalogDirectory: true, maxBatches: 2 });
  expect(paused.status).toBe("paused");
  expect(state.visible()).toHaveLength(0);
  const complete = await importArchiveBundle(source, options, state.store, { catalogDirectory: true, expectedDigest: paused.checkpoint.digest });
  expect(complete.status).toBe("published");
  expect(state.visible()).toHaveLength(6);
});

it.each(["offset", "overlap", "ordinal", "digest", "truncate", "missing", "count", "version"])("rejects catalog %s before opening any part", async (mode) => {
  const { source, options, output, opened, read, write, files } = await fixture(2, 8);
  const catalog = parse(output.bytes),
    branch = parse(read(catalog.root)!);
  const a = parse(read(branch[0])!),
    b = parse(read(branch[1])!);
  if (mode === "offset") b.offset = 1;
  if (mode === "overlap") b.parts[0].firstPosition = "0";
  if (mode === "ordinal") b.parts[0].firstOrdinal = "0";
  if (mode === "digest") b.parts[0].digest = a.parts[0].digest;
  if (mode === "count") catalog.partCount = 6;
  if (mode === "version") catalog.schemaVersion = 3;
  const bytes = encode(b);
  branch[1] = pin(bytes);
  write(branch[1], mode === "truncate" ? bytes.slice(0, 32) : bytes);
  if (mode === "missing") files.delete("indexes/" + branch[1] + ".json");
  catalog.root = pin(encode(branch));
  write(catalog.root, encode(branch));
  files.set("catalog.json", encode(catalog));
  await expect(verifyDirectoryBundle(source, { ...options, catalogDigest: pin(encode(catalog)) })).rejects.toThrow();
  expect(opened).toEqual([]);
});
it("enforces limits across shards and authenticates evicted part pages again", async () => {
  const { read, opened, options, files, output, source } = await fixture(1, 8);
  await expect(verifyDirectoryBundle(source, { ...options, limits: { maxArchiveParts: 4 } })).rejects.toThrowError(error("LIMIT_EXCEEDED"));
  await expect(verifyDirectoryBundle(source, options, { maxArchiveRecords: 5n })).rejects.toThrowError(error("LIMIT_EXCEEDED"));
  expect(opened).toEqual([]);
  const directory = await openCatalogDirectory(output.bytes, output.catalogDigest, read, options);
  const first = parse(read(output.catalog.root)!)[0];
  files.set("indexes/" + first + ".json", new Uint8Array(5));
  await expect(directory.part(0)).rejects.toThrowError(error("ARCHIVE_INTEGRITY_MISMATCH"));
});
