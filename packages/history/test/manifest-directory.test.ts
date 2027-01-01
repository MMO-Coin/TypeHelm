import { expect, it } from "vitest";
import { createRecordIdentity, validateManifest } from "../src/index.js";
import {
  computeManifestDigest,
  openManifestDirectory,
  resolveRecordIdentity,
  resolveRecordPosition,
  writeManifestDirectory,
} from "../src/reconstructionApi.js";
import { at, error, hash, manifest, range, row, scope } from "./coverage-fixture.js";
import { encode, parse, pin } from "./page-fixture.js";

function objects() {
  const map = new Map<string, Uint8Array>();
  const put = (key: string, bytes: Uint8Array) => {
    map.set(key, bytes);
  };
  const save = (data: unknown) => {
    const bytes = encode(data),
      key = pin(bytes);
    put(key, bytes);
    return key;
  };
  const read = (key: string) => map.get(key) ?? null;
  return { map, put, save, read };
}
function record(slot: number, index: number) {
  const r = row(index);
  return { ...r, identity: createRecordIdentity({ ...r.identity, slot: BigInt(slot), blockHash: hash(slot) }) };
}
it("handles one transaction spanning identity pages and rejects forged transaction anchors", async () => {
  const r = row(2);
  const entries = Array.from({ length: 7 }, (_, i) => ({ ...r, identity: createRecordIdentity({ ...r.identity, eventOrdinal: i }) }));
  const { put, read, save } = objects();
  const packed = await writeManifestDirectory(manifest(entries), put, { pageSize: 1, fanout: 8 });
  const { coverage } = await openManifestDirectory(packed.index, packed.indexSha256, read);
  for (let i = 0; i < 7; i++) expect(await resolveRecordPosition(coverage, entries[i]!.identity)).toEqual(at(BigInt(i)));
  await expect(resolveRecordPosition(coverage, row(3).identity)).rejects.toThrowError(error("CONFLICTING_EVIDENCE"));
  const index = parse(packed.index),
    page = parse(read(index.root)!);
  const links = parse(read(page.rows[0].identityRoot)!);
  links[0][2] = "1";
  page.rows[0].identityRoot = save(links);
  index.root = save(page);
  const bytes = encode(index);
  await expect(openManifestDirectory(bytes, pin(bytes), read)).rejects.toThrowError(error("INVALID_MANIFEST"));
});

it("reads one identity leaf per distinct transaction and bounds concurrent path reads", async () => {
  const entries = Array.from({ length: 32 }, (_, i) => row(i));
  const { put, read } = objects();
  const packed = await writeManifestDirectory(manifest(entries), put, { pageSize: 1, fanout: 2 });
  let leaves = 0,
    active = 0,
    peak = 0;
  const { coverage } = await openManifestDirectory(
    packed.index,
    packed.indexSha256,
    async (key) => {
      peak = Math.max(peak, ++active);
      await Promise.resolve();
      const bytes = read(key)!;
      if (Array.isArray(parse(bytes).keys)) leaves++;
      active--;
      return bytes;
    },
    { limits: { maxActiveManifestPages: 1 } },
  );
  leaves = 0;
  await Promise.all([2, 13, 26, 8].map(async (i) => expect(await resolveRecordPosition(coverage, entries[i]!.identity)).toEqual(at(BigInt(i)))));
  expect(peak).toBe(1);
  expect(leaves).toBe(4);
});
it.each(["unknown", "unavailable"] as const)("ends absolute offsets at %s while checking later identities", async (status) => {
  const keys = [record(10, 0), record(12, 1)];
  const snapshot = validateManifest({
    schemaVersion: 1,
    manifestRef: "fixture",
    scope: { ...scope, endSlotExclusive: 14n },
    expectedRecords: null,
    ranges: [
      range(10, "available", 1n, [keys[0]!]),
      { status, startSlot: 11n, endSlotExclusive: 12n },
      range(12, "available", 1n, [keys[1]!]),
      range(13, "verified-empty", 0n),
    ],
  });
  const { read, put } = objects();
  const packed = await writeManifestDirectory(snapshot, put, { blockPageSize: 1, fanout: 2 });
  const d = await openManifestDirectory(packed.index, packed.indexSha256, read);
  expect(d.resolvedPrefix).toBe(1n);
  expect(d.coverage.status).toBe("unknown");
  expect(d.manifestDigest).toBe(await computeManifestDigest(snapshot));
  expect((await d.blockAt(11n)).range.status).toBe(status);
  expect(await resolveRecordIdentity(d.coverage, at(0n))).toEqual(keys[0]!.identity);
  await expect(resolveRecordIdentity(d.coverage, at(1n))).rejects.toThrowError(error("MISSING_EVIDENCE"));
  await expect(resolveRecordPosition(d.coverage, keys[1]!.identity)).rejects.toThrowError(error("MISSING_EVIDENCE"));
  await expect(resolveRecordPosition(d.coverage, record(13, 0).identity)).rejects.toThrowError(error("CONFLICTING_EVIDENCE"));
});
it.each([299999998n, (1n << 60n) + 17n])("seeks past %s count-only reservations without losing bigint precision", async (reserved) => {
  const keys = [record(12, 1), record(12, 2)];
  const snapshot = validateManifest({
    schemaVersion: 1,
    manifestRef: "fixture",
    scope: { ...scope, endSlotExclusive: 13n },
    expectedRecords: reserved + 2n,
    ranges: [range(10, "missing", reserved), range(11, "verified-empty", 0n), range(12, "available", 2n, keys)],
  });
  const { read, put } = objects();
  const packed = await writeManifestDirectory(snapshot, put, { blockPageSize: 1, pageSize: 1, fanout: 2 });
  const d = await openManifestDirectory(packed.index, packed.indexSha256, read);
  expect(await resolveRecordIdentity(d.coverage, at(reserved))).toEqual(keys[0]!.identity);
  expect(await resolveRecordPosition(d.coverage, keys[1]!.identity)).toEqual(at(reserved + 1n));
  await expect(resolveRecordIdentity(d.coverage, at(reserved - 1n))).rejects.toThrowError(error("MISSING_EVIDENCE"));
});
it.each(["offset", "start", "blockOffset", "firstPosition", "slot", "missing", "truncated", "version", "digest"])(
  "rejects %s even after repinning metadata",
  async (mode) => {
    const { read, put, save, map } = objects();
    const packed = await writeManifestDirectory(manifest([row(0)]), put);
    const root = parse(packed.index);
    const page = parse(read(root.root)!);
    const block = page.rows[0];
    const keys = parse(read(block.identityRoot)!);
    if (mode === "offset") page.offset = "1";
    if (mode === "start") block.start = "1";
    if (mode === "slot") block.block.slot = "11";
    if (mode === "version") root.schemaVersion = 3;
    if (mode === "digest") root.manifestDigest = "0".repeat(64);
    if (mode === "blockOffset" || mode === "firstPosition") {
      keys[mode] = "1";
      block.identityRoot = save(keys);
    }
    if (mode === "missing") map.delete(block.identityRoot);
    if (mode === "truncated") map.set(block.identityRoot, read(block.identityRoot)!.slice(0, 12));
    root.root = save(page);
    const input = encode(root);
    await expect(openManifestDirectory(input, pin(input), read)).rejects.toThrowError(
      error(
        mode === "version"
          ? "UNSUPPORTED_SCHEMA"
          : mode === "missing"
            ? "MISSING_EVIDENCE"
            : mode === "truncated" || mode === "digest"
              ? "ARCHIVE_INTEGRITY_MISMATCH"
              : "INVALID_MANIFEST",
      ),
    );
  },
);
it("rejects forged search anchors, oversized pages and interrupted reads", async () => {
  const { put, save, read } = objects();
  const snapshot = validateManifest({
    schemaVersion: 1,
    manifestRef: "fixture",
    scope: { ...scope, endSlotExclusive: 12n },
    expectedRecords: 2n,
    ranges: [range(10, "missing", 1n), range(11, "missing", 1n)],
  });
  const packed = await writeManifestDirectory(snapshot, put, { blockPageSize: 1 });
  const index = parse(packed.index),
    links = parse(read(index.root)!);
  links[0][2] = "0";
  index.root = save(links);
  const bytes = encode(index);
  await expect(openManifestDirectory(bytes, pin(bytes), read)).rejects.toThrowError(error("INVALID_MANIFEST"));
  await expect(openManifestDirectory(packed.index, packed.indexSha256, read, { limits: { maxManifestPageBytes: 100 } })).rejects.toThrowError(
    error("LIMIT_EXCEEDED"),
  );
  const abortSignal = { aborted: false };
  await expect(
    openManifestDirectory(
      packed.index,
      packed.indexSha256,
      (k) => {
        abortSignal.aborted = true;
        return read(k);
      },
      { abortSignal },
    ),
  ).rejects.toThrowError(error("ABORTED"));
});
