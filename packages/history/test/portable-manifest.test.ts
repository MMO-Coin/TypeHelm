import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import {
  compareManifests,
  computeMerkleRoot,
  decodeHistoricalRecord,
  deriveRecordPosition,
  resolveExpectedCoverage,
  resolveVerificationLimits,
  validateManifest,
  type CoverageManifest,
} from "../src/index.js";
import { createCoverage } from "../src/coverage.js";
import { createCoverageCursor } from "../src/recoveryApi.js";
import { computeManifestDigest, decodeCoverageManifest, encodeCoverageManifest, verifyManifestPin } from "../src/reconstructionApi.js";
import { error, hash, manifest, range, row, scope } from "./coverage-fixture.js";

function fixture(name: string) {
  return JSON.parse(readFileSync(new URL("fixtures/" + name + "-v1.json", import.meta.url), "utf8"));
}

// The compact file hash and THMR/THCP commitments were recorded before adding the codec.
const golden = fixture("portable-manifest");
const bytes = Buffer.from(golden.utf8);
const fileHash = (data: Uint8Array) => createHash("sha256").update(data).digest("hex");
const decode = (text: string) => decodeCoverageManifest(Buffer.from(text));
const snapshot = () => validateManifest(fixture("manifest"));

it("reproduces the v1 bytes with a previous manifest, sparse counts, skipped and empty slots and a THID", async () => {
  expect(fileHash(bytes)).toBe(golden.manifestSha256);
  expect(Buffer.from(encodeCoverageManifest(snapshot()))).toEqual(bytes);
  const decoded = await verifyManifestPin(bytes, golden.manifestSha256);
  expect(compareManifests(decoded, snapshot())).toBe("identical");
  expect(decoded.scope.startSlot).toBe(72623859790382853n);
  expect(Object.isFrozen(decoded.ranges)).toBe(true);
  expect(resolveExpectedCoverage(decoded)).toMatchObject({ status: "unknown", trusted: false });
});

it("retains the original position, checkpoint digest, context and Merkle root", async () => {
  const decoded = decodeCoverageManifest(bytes);
  const coverage = resolveExpectedCoverage(decoded, () => true);
  const record = decodeHistoricalRecord(Buffer.from(fixture("canonical-record")[0].hex, "hex"));
  expect(deriveRecordPosition(coverage, record.identity)).toEqual({ manifestRef: decoded.manifestRef, position: 3n });
  expect(coverage.missingRecords).toBe(3n);
  const head = await createCoverageCursor(createCoverage(coverage), { partitionId: 0, partitionCount: 1, evidenceRef: "fixture" });
  expect(head.manifestDigest).toBe(golden.manifestDigest);
  expect(await computeManifestDigest(decoded)).toBe(golden.manifestDigest);
  const root = await computeMerkleRoot([record], { scope: decoded.scope, treeId: golden.root.treeId, coverage });
  expect(root).toEqual({ ...golden.root, leafCount: 1n });
});

it.each(golden.grouped as { count: number; digest: string }[])("preserves grouped hashing with $count ranges plus the header", async ({ count, digest }) => {
  const ranges = Array.from({ length: count }, (_, i) => ({ status: "skipped", startSlot: BigInt(i), endSlotExclusive: BigInt(i + 1), evidenceRef: "skip" }));
  const input = validateManifest({
    schemaVersion: 1,
    manifestRef: "groups",
    expectedRecords: 0n,
    scope: { ...snapshot().scope, startSlot: 0n, endSlotExclusive: BigInt(count) },
    ranges,
  });
  expect(await computeManifestDigest(decodeCoverageManifest(encodeCoverageManifest(input)))).toBe(digest);
});

it("normalizes field order, whitespace and escapes without conflating exact and logical pins", async () => {
  const raw = fixture("manifest");
  raw.scope = Object.fromEntries(Object.entries(raw.scope).reverse());
  raw.ranges = raw.ranges.map((r: object) => Object.fromEntries(Object.entries(r).reverse()));
  const pretty = Buffer.from(JSON.stringify(Object.fromEntries(Object.entries(raw).reverse()), null, 2).replace('"scope"', '"sc\\u006fpe"'));
  const decoded = await verifyManifestPin(pretty, fileHash(pretty));
  expect(await computeManifestDigest(decoded)).toBe(golden.manifestDigest);
  expect(Buffer.from(encodeCoverageManifest(decoded))).toEqual(bytes);
  await expect(verifyManifestPin(pretty, golden.manifestSha256)).rejects.toThrowError(error("ARCHIVE_INTEGRITY_MISMATCH"));
  await expect(verifyManifestPin(bytes, golden.manifestDigest)).rejects.toThrowError(error("ARCHIVE_INTEGRITY_MISMATCH"));
});

it("hashes and decodes the same owned subview even if the caller immediately changes a Buffer", async () => {
  const input = Buffer.concat([Buffer.of(0), bytes, Buffer.of(0)]).subarray(1, bytes.length + 1);
  const pending = verifyManifestPin(input, golden.manifestSha256);
  input.fill(0);
  const verified = await pending;
  encodeCoverageManifest(verified).fill(0);
  expect(Buffer.from(encodeCoverageManifest(verified))).toEqual(bytes);
});

it.each(["unknown", "unavailable"])("keeps %s cardinality null and does not invent offsets beyond the gap", (status) => {
  const r = row(0);
  const input = validateManifest({
    schemaVersion: 1,
    manifestRef: "partial",
    scope: { ...scope, startSlot: 9n },
    expectedRecords: null,
    ranges: [{ startSlot: 9n, endSlotExclusive: 10n, status }, range(10, "available", 1n, [r])],
  });
  const decoded = decodeCoverageManifest(encodeCoverageManifest(input));
  expect(decoded.expectedRecords).toBeNull();
  expect(compareManifests(input, decoded)).toBe("identical");
  const coverage = resolveExpectedCoverage(decoded, () => true);
  expect(coverage.positions).toEqual([]);
  expect(() => deriveRecordPosition(coverage, r.identity)).toThrowError(error("MISSING_EVIDENCE"));
});

it("round-trips a genesis block with null parent fields, zero records and escaped printable references", () => {
  const input = validateManifest({
    schemaVersion: 1,
    manifestRef: 'a"\\},[b',
    scope: { ...scope, startSlot: 0n, endSlotExclusive: 1n },
    expectedRecords: 0n,
    ranges: [
      {
        ...range(0, "verified-empty", 0n),
        evidenceRef: 'a\\":{}[]',
        blocks: [{ slot: 0n, blockHash: hash(0), parentSlot: null, previousBlockhash: null, expectedRecords: 0n }],
      },
    ],
  });
  const decoded = decodeCoverageManifest(encodeCoverageManifest(input));
  expect(compareManifests(input, decoded)).toBe("identical");
  expect(decoded.expectedRecords).toBe(0n);
});

it("preserves the exclusive upper slot limit and the maximum u64 count", () => {
  const end = 1n << 64n;
  const input = validateManifest({
    schemaVersion: 1,
    manifestRef: "max",
    scope: { ...scope, startSlot: end - 1n, endSlotExclusive: end },
    expectedRecords: end - 1n,
    ranges: [
      {
        startSlot: end - 1n,
        endSlotExclusive: end,
        status: "missing",
        evidenceRef: "source",
        blocks: [{ slot: end - 1n, parentSlot: end - 2n, blockHash: hash(3), previousBlockhash: hash(2), expectedRecords: end - 1n }],
      },
    ],
  });
  expect(compareManifests(input, decodeCoverageManifest(encodeCoverageManifest(input)))).toBe("identical");
});

it("round-trips multiple ordered signed identities across chunk boundaries", () => {
  const input = manifest(Array.from({ length: 20 }, (_, index) => row(index)));
  const out = encodeCoverageManifest(input);
  expect(out.length).toBeGreaterThan(4096);
  expect(compareManifests(input, decodeCoverageManifest(out))).toBe("identical");
});

it.each(["manifestRef", "previousManifestRef", "evidenceRef"])("binds a changed %s into the fingerprint", async (field) => {
  const raw = fixture("manifest");
  (field === "evidenceRef" ? raw.ranges[0] : raw)[field] = "new";
  expect(await computeManifestDigest(decode(JSON.stringify(raw)))).not.toBe(golden.manifestDigest);
});

it.each([
  ['"manifestRef":', '"manifestRef":"ignored","manifestRef":'],
  ['"manifestRef":', '"manifest\\u0052ef":"ignored","manifestRef":'],
  ['"programId":', '"programId":null,"programId":'],
  ['"status":', '"status":"unknown","status":'],
  ['"blockHash":', '"blockHash":null,"block\\u0048ash" :'],
  ['"identities":', '"identities":[],"identities":'],
])("refuses duplicate keys at any level %#", (from, to) => {
  expect(() => decode(golden.utf8.replace(from, to))).toThrowError(error("INVALID_MANIFEST"));
});

it.each([
  ['"schemaVersion":1', '"schemaVersion":1.00000000000000001'],
  ['"orderingVersion":1', '"orderingVersion":1e0'],
  ['"filterVersion":1', '"filterVersion":4294967296'],
  ['"expectedRecords":"4"', '"expectedRecords":"04"'],
  ['"expectedRecords":"4"', '"expectedRecords":4'],
  ['"expectedRecords":"4"', '"expectedRecords":null'],
  ['"expectedRecords":"4"', '"expectedRecords":"18446744073709551616"'],
  ['"previousBlockhash":', '"extra":1,"previousBlockhash":'],
  ['"schemaVersion":', '"__proto__":{},"schemaVersion":'],
  ['"manifestRef":', '"extra":1,"manifestRef":'],
  ['"parentSlot":"72623859790382855"', '"parentSlot":"72623859790382854"'],
  ['"status":"verified-empty"', '"status":"available"'],
  ["5448494401", "54484944AB"],
])("rejects malformed fields and inconsistent history %#", (from, to) => {
  expect(() => decode(golden.utf8.replace(from, to))).toThrowError(error("INVALID_MANIFEST"));
});

it.each(["schemaVersion", "orderingVersion"])("rejects unsupported %s", (key) => {
  expect(() => decode(golden.utf8.replace('"' + key + '":1', '"' + key + '":2'))).toThrowError(error("UNSUPPORTED_SCHEMA"));
});

it("rejects duplicate identities even when the declared counts agree", () => {
  const raw = fixture("manifest");
  const block = raw.ranges[3].blocks[0];
  block.identities.push(block.identities[0]);
  block.expectedRecords = "2";
  raw.expectedRecords = "5";
  expect(() => decode(JSON.stringify(raw))).toThrowError(error("INVALID_MANIFEST"));
});

it.each(["", "null", "[[[[[[[]]]]]]]", '{"x":"', '{"x":1,}', golden.utf8 + "{}", "\ufeff" + golden.utf8, golden.utf8.slice(0, -1)])(
  "rejects invalid JSON, excessive nesting, BOMs and trailing input %#",
  (input) => expect(() => decode(input)).toThrowError(error("INVALID_MANIFEST")),
);

it("rejects malformed UTF-8 even if the supplied SHA-256 matches", async () => {
  const bad = Buffer.from(bytes);
  bad[bad.indexOf("example")] = 0xff;
  await expect(verifyManifestPin(bad, fileHash(bad))).rejects.toThrowError(error("INVALID_MANIFEST"));
});

it.each(["", "0".repeat(63), "A".repeat(64), "x".repeat(64)])("requires an exact lowercase file pin %#", async (pin) => {
  await expect(verifyManifestPin(bytes, pin)).rejects.toThrowError(error("INVALID_MANIFEST"));
});

it("refuses unvalidated lookalikes instead of hashing or encoding mutable inputs", async () => {
  const raw = fixture("manifest") as CoverageManifest;
  expect(() => encodeCoverageManifest(raw)).toThrowError(error("INVALID_MANIFEST"));
  await expect(computeManifestDigest(raw)).rejects.toThrowError(error("INVALID_MANIFEST"));
});

it("checks input and output bytes at the inclusive host limit", async () => {
  const cap = (n: number) =>
    resolveVerificationLimits({
      maxInFlightBytes: n,
      maxBatchBytes: n,
      maxCheckpointBytes: n,
      maxRecordBytes: n,
      maxIdentifierBytes: n,
    });
  const exact = cap(bytes.length);
  const small = cap(bytes.length - 1);
  expect(encodeCoverageManifest(decodeCoverageManifest(bytes, exact)).length).toBe(bytes.length);
  expect(() => decodeCoverageManifest(bytes, small)).toThrowError(error("LIMIT_EXCEEDED"));
  await expect(verifyManifestPin(bytes, "0".repeat(64), small)).rejects.toThrowError(error("LIMIT_EXCEEDED"));
  expect(() => encodeCoverageManifest(validateManifest(fixture("manifest"), small))).toThrowError(error("LIMIT_EXCEEDED"));
});

it("rejects interval and identifier overruns and invalid host settings", () => {
  expect(() => decodeCoverageManifest(bytes, { maxIntervals: 3 })).toThrowError(error("LIMIT_EXCEEDED"));
  expect(() => decodeCoverageManifest(bytes, { maxIdentifierBytes: 1 })).toThrowError(error("LIMIT_EXCEEDED"));
  expect(() => decodeCoverageManifest(bytes, { maxIntervals: 0 })).toThrowError(error("INVALID_LIMIT"));
});

it("charges the combined block count before decoding individual blocks", () => {
  const input = Buffer.from('{"ranges":[{"blocks":[{},{}]},{"blocks":[{}]}]}');
  expect(() => decodeCoverageManifest(input, { maxIntervals: 2 })).toThrowError(
    expect.objectContaining({ code: "LIMIT_EXCEEDED", details: { field: "maxIntervals", allowed: 2, actual: 3 } }),
  );
});

it("rechecks stricter identifier limits after a portable digest has been cached", async () => {
  const decoded = decodeCoverageManifest(bytes);
  await computeManifestDigest(decoded);
  const coverage = resolveExpectedCoverage(decoded, () => true);
  await expect(computeMerkleRoot([], { treeId: "portable-v1", scope: decoded.scope, coverage, limits: { maxIdentifierBytes: 1 } })).rejects.toThrowError(
    error("LIMIT_EXCEEDED"),
  );
});
