import { expect, it, vi } from "vitest";
import { computeMerkleRoot, createVerificationPolicy, verifyHistoricalArchive, type ArchiveCompression } from "../src/index.js";
import { createArchiveCatalog, verifyArchiveBundle, reconstructArchiveBundle, type ArchiveBundleSource } from "../src/reconstructionApi.js";
import { archive, bundle, path, records, tree } from "./bundle-fixture.js";
import { encode, parse, pin } from "./page-fixture.js";
import { error, hash, scope } from "./coverage-fixture.js";

const fixtureSink = () => ({ stage: vi.fn(), commit: vi.fn(), rollback: vi.fn() });
const kinds: ArchiveCompression[][] = [["none"], ["prefix-rle"], ["none", "none"], ["prefix-rle", "prefix-rle"], ["none", "prefix-rle", "none"]];

it.each(kinds.map((codecs) => ({ codecs })))(
  "rebuilds the single global tree for $codecs and preserves standalone archive verification",
  async ({ codecs }) => {
    const { source, settings, built, options, files } = await bundle(codecs);
    const sink = fixtureSink();
    const result = await reconstructArchiveBundle(source, options, sink);
    expect(result.root).toEqual(options.expectedRoot);
    expect(result.catalog).toEqual(built.catalog);
    expect(result.byteLength).toBe(built.catalog.parts.reduce((n, p) => n + p.byteLength, 0n));
    expect(result.decodedByteLength).toBe(built.catalog.parts.reduce((n, p) => n + p.decodedByteLength, 0n));
    expect(sink.commit).toHaveBeenCalledExactlyOnceWith(result);
    expect(sink.rollback).not.toHaveBeenCalled();
    expect(sink.stage.mock.calls.map(([, n]) => n)).toEqual(records.slice(0, codecs.length * 2).map((_, i) => BigInt(i)));
    for (const [i, part] of result.catalog.parts.entries()) {
      const root = await computeMerkleRoot(records.slice(i * 2, i * 2 + 2), tree);
      expect(part.digest).toBe(root.hash);
      expect((await verifyHistoricalArchive(files.get(path(i))!, root, tree)).root).toEqual(root);
    }
    expect(await createArchiveCatalog(source, settings)).toEqual(built);
  },
);
it("preserves sparse positions and the same global root across splits, codecs and manifest layouts", async () => {
  const a = await bundle(["none"], false, [[0, 2, 3, 6, 7]]);
  const b = await bundle(["prefix-rle", "none", "prefix-rle"], true, [[0], [2, 3, 6], [7]]);
  const first = await verifyArchiveBundle(a.source, a.options);
  const second = await verifyArchiveBundle(b.source, { ...b.options, limits: { maxActiveManifestPages: 1 } });
  expect(first.root).toEqual(second.root);
  expect(first.catalogDigest).not.toBe(second.catalogDigest);
  expect(second.catalog.parts[1]).toMatchObject({ firstOrdinal: 1n, endOrdinalExclusive: 4n, firstPosition: 2n, endPositionExclusive: 7n });
  expect(second).not.toHaveProperty("coverage");
});
it("permits a single zero-leaf archive with no claimed historical positions", async () => {
  const { source, options } = await bundle(["none"], false, [[]]);
  const result = await verifyArchiveBundle(source, options);
  expect(result.catalog.parts[0]).toMatchObject({ recordCount: 0n, firstPosition: null, endPositionExclusive: null });
  expect(result.root.leafCount).toBe(0n);
});
it("rejects empty filler archives", async () => {
  await expect(bundle(["none", "none"], false, [[], [0]])).rejects.toThrowError(error("INVALID_RECONSTRUCTION"));
});
it("supports seekable hosts, starting every part at byte zero", async () => {
  const { source, files, options } = await bundle();
  const offsets: bigint[] = [];
  const seekable: ArchiveBundleSource = {
    seekable: true,
    readFile: source.readFile,
    openPart(n, offset) {
      offsets.push(offset);
      return files.get(path(n))!;
    },
  };
  expect((await verifyArchiveBundle(seekable, options)).root).toEqual(options.expectedRoot);
  expect(offsets).toEqual([0n, 0n]);
});
it("never opens a part on missing pins or a cross-network substitution", async () => {
  const { source, options, opened } = await bundle();
  for (const change of [
    { catalogDigest: null },
    { catalogDigest: "0".repeat(64) },
    { manifestDigest: null },
    { policy: createVerificationPolicy({ ...scope, genesisHash: hash(6) }) },
    { expectedRoot: { ...options.expectedRoot, hash: "a".repeat(64) } },
  ]) {
    await expect(verifyArchiveBundle(source, { ...options, ...change })).rejects.toThrow();
  }
  expect(opened).toEqual([]);
});
it.each(["catalog.json", "manifest.json", "indexes/index.json", "page"])("fails closed before reading archives when %s is unavailable", async (name) => {
  const { source, files, options, opened } = await bundle(["none"], name === "page" || name.startsWith("indexes"));
  files.delete(name === "page" ? [...files.keys()].find((f) => f.startsWith("indexes/") && f !== "indexes/index.json")! : name);
  await expect(verifyArchiveBundle(source, options)).rejects.toThrowError(error("MISSING_EVIDENCE"));
  expect(opened).toEqual([]);
});
it("authenticates the exact manifest file even if normalized content is identical", async () => {
  const { source, files, options, opened } = await bundle();
  files.set("manifest.json", Buffer.concat([files.get("manifest.json")!, Buffer.of(32)]));
  await expect(verifyArchiveBundle(source, options)).rejects.toThrowError(error("ARCHIVE_INTEGRITY_MISMATCH"));
  expect(opened).toEqual([]);
});
it.each(["missing", "truncated", "trailing", "replaced", "corrupt", "reversed"])("rejects %s archives without publishing provisional records", async (kind) => {
  const { files, source, options } = await bundle(["none", "none"]);
  const first = files.get(path(0))!,
    last = files.get(path(1))!;
  if (kind === "missing") files.delete(path(1));
  if (kind === "truncated") files.set(path(1), last.slice(0, -1));
  if (kind === "trailing") files.set(path(1), Buffer.concat([last, Buffer.of(0)]));
  if (kind === "replaced") files.set(path(1), first);
  if (kind === "corrupt") last[last.length - 1] = last[last.length - 1]! ^ 1;
  if (kind === "reversed") {
    files.set(path(0), last);
    files.set(path(1), first);
  }
  const sink = fixtureSink();
  await expect(reconstructArchiveBundle(source, options, sink)).rejects.toThrow();
  expect(sink.commit).not.toHaveBeenCalled();
  expect(sink.rollback).toHaveBeenCalledOnce();
  if (kind === "corrupt") expect(sink.stage).toHaveBeenCalledTimes(4);
});
it.each(["duplicate", "out of order"])("detects %s identities across valid individual parts", async (kind) => {
  const { files, source, settings } = await bundle(["none", "none"], false, [
    [1, 2],
    [4, 5],
  ]);
  files.set(path(1), await archive(kind === "duplicate" ? [2, 3] : [0, 3]));
  await expect(createArchiveCatalog(source, settings)).rejects.toThrowError(error("CONFLICTING_EVIDENCE"));
});
it.each(["codec", "bytes", "decoded", "first", "end", "digest", "global"])("rechecks actual %s against a repinned catalog", async (kind) => {
  const { files, source, options, built } = await bundle(["none", "prefix-rle"], false, [
    [0, 1],
    [4, 6],
  ]);
  const raw = parse(built.bytes),
    part = raw.parts[1];
  if (kind === "codec") {
    part.compression = "none";
    part.decodedByteLength = part.byteLength;
  }
  if (kind === "bytes") part.byteLength = String(Number(part.byteLength) + 1);
  if (kind === "decoded") part.decodedByteLength = String(Number(part.decodedByteLength) + 1);
  if (kind === "first") part.firstPosition = "3";
  if (kind === "end") part.endPositionExclusive = "8";
  if (kind === "digest") part.digest = "1".repeat(64);
  if (kind === "global") raw.expectedRoot.hash = "a".repeat(64);
  const bytes = encode(raw);
  files.set("catalog.json", bytes);
  const sink = fixtureSink();
  await expect(
    reconstructArchiveBundle(source, { ...options, catalogDigest: pin(bytes), expectedRoot: { ...options.expectedRoot, hash: raw.expectedRoot.hash } }, sink),
  ).rejects.toThrowError(error("ARCHIVE_INTEGRITY_MISMATCH"));
  expect(sink.commit).not.toHaveBeenCalled();
  expect(sink.rollback).toHaveBeenCalledOnce();
});
it("enforces cumulative archive budgets before opening a part and while producing the catalog", async () => {
  const { built, source, settings, options, opened } = await bundle();
  const part = built.catalog.parts[0]!;
  for (const cap of [{ maxArchiveBytes: part.byteLength }, { maxDecodedArchiveBytes: part.decodedByteLength }, { maxArchiveRecords: 2n }]) {
    opened.length = 0;
    await expect(verifyArchiveBundle(source, options, cap)).rejects.toThrowError(error("LIMIT_EXCEEDED"));
    expect(opened).toEqual([]);
    await expect(createArchiveCatalog(source, { ...settings, ...cap })).rejects.toThrowError(error("LIMIT_EXCEEDED"));
  }
});
it("checks the part count before the producer reads inputs", async () => {
  const { source, settings, opened } = await bundle();
  await expect(createArchiveCatalog(source, { ...settings, limits: { maxArchiveParts: 1 } })).rejects.toThrowError(error("LIMIT_EXCEEDED"));
  expect(opened).toEqual([]);
});
it("shares the in-flight budget between the catalog, index, cached pages, frame buffers and current input chunk", async () => {
  const { files, options, source } = await bundle(["none"], true);
  const cap = 8192;
  const limits = { maxCatalogBytes: cap, maxManifestPageBytes: cap, maxActiveManifestPages: 1, maxReceiptBytes: 128 };
  const reserved = files.get("catalog.json")!.length + files.get("indexes/index.json")!.length + 3 * cap;
  const settings = (chunk: number) => ({
    ...options,
    limits,
    verificationLimits: { maxRecordBytes: cap, maxBatchBytes: cap, maxCheckpointBytes: cap, maxInFlightBytes: reserved + chunk },
  });
  expect((await verifyArchiveBundle(source, settings(17))).root).toEqual(options.expectedRoot);
  await expect(verifyArchiveBundle(source, settings(16))).rejects.toMatchObject({ code: "LIMIT_EXCEEDED", details: { field: "maxInFlightBytes" } });
  await expect(reconstructArchiveBundle(source, settings(17), fixtureSink())).rejects.toThrowError(error("LIMIT_EXCEEDED"));
  expect((await reconstructArchiveBundle(source, settings(17 + cap), fixtureSink())).root).toEqual(options.expectedRoot);
});
it("keeps caller-owned pins fixed while a part is in flight", async () => {
  const { source, options } = await bundle();
  const expectedRoot = { ...options.expectedRoot };
  const result = verifyArchiveBundle(source, { ...options, expectedRoot });
  expectedRoot.hash = "0".repeat(64);
  expect((await result).root).toEqual(options.expectedRoot);
});
it("rolls back cancellation between parts without opening the next file", async () => {
  const { source, options, opened } = await bundle();
  const sink = fixtureSink(),
    abortSignal = { aborted: false };
  sink.stage.mockImplementation((_, i) => {
    if (i === 1n) abortSignal.aborted = true;
  });
  await expect(reconstructArchiveBundle(source, options, sink, { abortSignal })).rejects.toThrowError(error("ABORTED"));
  expect(opened).toEqual([0]);
  expect(sink.rollback).toHaveBeenCalledOnce();
  expect(sink.commit).not.toHaveBeenCalled();
});
it("preserves both publication and rollback errors", async () => {
  const { source, options } = await bundle();
  const sink = fixtureSink();
  sink.commit.mockRejectedValue(new Error("commit"));
  sink.rollback.mockRejectedValue(new Error("rollback"));
  await expect(reconstructArchiveBundle(source, options, sink)).rejects.toMatchObject({ errors: [{ message: "commit" }, { message: "rollback" }] });
});
