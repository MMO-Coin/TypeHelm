import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  compareManifests,
  createRecordIdentity,
  deriveRecordPosition,
  encodeRecordIdentity,
  HistoryError,
  resolveExpectedCoverage,
  resolveVerificationLimits,
  validateManifest,
  validateRecordPosition,
  type CanonicalRecordId,
  type CoverageManifest,
} from "../src/index.js";

const hash = (value: number) => "1".repeat(31) + "123456789ABCDEFGHJKLMNPQRSTUVWXYZ"[value]!;
const scope = {
  genesisHash: hash(0),
  programId: hash(1),
  commitment: "finalized",
  startSlot: 10n,
  endSlotExclusive: 11n,
  orderingVersion: 1,
  filterVersion: 1,
};
function id(slot = 10, transactionIndex = 7, eventOrdinal = 0): CanonicalRecordId {
  return createRecordIdentity({
    genesisHash: scope.genesisHash,
    programId: scope.programId,
    slot: BigInt(slot),
    blockHash: hash(slot),
    transactionIndex,
    instructionPath: [3, 0],
    eventOrdinal,
    transactionId: { transactionVersion: 1, scheme: "fixture", bytes: Uint8Array.of(transactionIndex) },
  });
}
function block(slot = 10, expectedRecords = 1n) {
  return { slot: BigInt(slot), blockHash: hash(slot), parentSlot: BigInt(slot - 1), previousBlockhash: hash(slot - 1), expectedRecords };
}
function range(status = "available", start = 10, end = start + 1) {
  return { status, startSlot: BigInt(start), endSlotExclusive: BigInt(end) };
}
function produced(status = "available", row = block()) {
  return { ...range(status, Number(row.slot)), evidenceRef: "archive:1", blocks: [row] };
}
const available = produced();
const indexed = { ...available, blocks: [{ ...block(), identities: [id()] }] };
const base = { schemaVersion: 1, manifestRef: "window:A", scope, expectedRecords: 1n, ranges: [indexed] };
const trusted = (input: unknown) => resolveExpectedCoverage(validateManifest(input), () => true);
const failure = (code = "INVALID_MANIFEST") => expect.objectContaining({ name: "HistoryError", code });

describe("expected coverage", () => {
  it("reads the portable JSON fixture, including a count-only reservation, a skip and a verified empty block", () => {
    const json = JSON.parse(readFileSync(new URL("fixtures/manifest-v1.json", import.meta.url), "utf8"));
    const manifest = validateManifest(json);
    const whole = createRecordIdentity({
      genesisHash: scope.genesisHash,
      programId: scope.programId,
      slot: 72623859790382856n,
      blockHash: hash(2),
      transactionIndex: 0x11223344,
      transactionId: { transactionVersion: "legacy", scheme: "test", bytes: Uint8Array.of(0, 255) },
      instructionPath: [],
    });
    const result = resolveExpectedCoverage(manifest, (value) => compareManifests(value, validateManifest(json)) === "identical");
    expect(result).toMatchObject({ status: "known", expectedRecords: 4n, missingRecords: 3n });
    expect(result.positions.map((p) => [p.startPosition, p.endPositionExclusive])).toEqual([
      [0n, 3n],
      [3n, 4n],
    ]);
    expect(deriveRecordPosition(result, whole)).toEqual({ manifestRef: "example:window-B", position: 3n });
  });

  it("defaults to unknown, even for a self-consistent claim of zero records", () => {
    const manifest = validateManifest({ ...base, expectedRecords: 0n, ranges: [produced("verified-empty", block(10, 0n))] });
    for (const result of [resolveExpectedCoverage(manifest), resolveExpectedCoverage(manifest, () => false)]) {
      expect(result).toMatchObject({ status: "unknown", trusted: false, missingRecords: null, positions: [] });
      expect(Object.hasOwn(result, "expectedRecords")).toBe(false);
      expect(() => deriveRecordPosition(result, id())).toThrowError(failure("MISSING_EVIDENCE"));
    }
    expect(resolveExpectedCoverage(manifest, () => true)).toMatchObject({
      status: "known",
      trusted: true,
      expectedRecords: 0n,
      missingRecords: 0n,
      positions: [],
    });
  });

  it.each(["unknown", "unavailable"])("preserves an unresolved %s range and never shifts later records left", (status) => {
    const result = trusted({
      ...base,
      scope: { ...scope, endSlotExclusive: 14n },
      expectedRecords: null,
      ranges: [indexed, range(status, 11, 13), { ...produced("missing", block(13)), blocks: [{ ...block(13), identities: [id(13)] }] }],
    });
    expect(result).toMatchObject({ status: "unknown", trusted: true, missingRecords: 1n });
    expect(result.positions).toHaveLength(1);
    expect(deriveRecordPosition(result, id()).position).toBe(0n);
    expect(Object.hasOwn(result, "expectedRecords")).toBe(false);
    for (const slot of [11, 12, 13]) expect(() => deriveRecordPosition(result, id(slot))).toThrowError(failure("MISSING_EVIDENCE"));
    expect(() => deriveRecordPosition(result, { ...id(13), blockHash: hash(3) })).toThrowError(failure("CONFLICTING_EVIDENCE"));
    for (const expectedRecords of [0n, 1n]) expect(() => validateManifest({ ...base, expectedRecords, ranges: [range(status)] })).toThrowError(failure());
  });

  it.each(["skipped", "verified-empty"])("never allocates a position for a %s slot", (status) => {
    const empty = status === "skipped" ? { ...range(status), evidenceRef: "skip:proof" } : produced(status, block(10, 0n));
    const result = trusted({ ...base, expectedRecords: 0n, ranges: [empty] });
    expect(result.positions).toEqual([]);
    expect(() => deriveRecordPosition(result, id())).toThrowError(failure("CONFLICTING_EVIDENCE"));
  });

  it("tracks missing records independently of the full known count", () => {
    const result = trusted({
      ...base,
      expectedRecords: 3n,
      scope: { ...scope, endSlotExclusive: 12n },
      ranges: [{ ...range("missing", 10, 12), evidenceRef: "proof", blocks: [block(10, 2n), { ...block(11), identities: [id(11)] }] }],
    });
    expect(result).toMatchObject({ status: "known", expectedRecords: 3n, missingRecords: 3n });
    expect(deriveRecordPosition(result, id(11)).position).toBe(2n);
    expect(() => deriveRecordPosition(result, id())).toThrowError(failure("MISSING_EVIDENCE"));
  });

  it.each([300_000_000n, 2n ** 53n + 1n])("reserves %s records without allocating a list or losing precision", (count) => {
    const result = trusted({
      ...base,
      scope: { ...scope, endSlotExclusive: 12n },
      expectedRecords: count + 1n,
      ranges: [produced("missing", block(10, count)), { ...produced("available", block(11)), blocks: [{ ...block(11), identities: [id(11)] }] }],
    });
    expect(result.positions).toHaveLength(2);
    expect(deriveRecordPosition(result, id(11)).position).toBe(count);
    expect(result.missingRecords).toBe(count);
  });

  it("represents the final u64 slot and genesis without coercion", () => {
    const last = 2n ** 64n - 1n;
    expect(
      trusted({
        ...base,
        scope: { ...scope, startSlot: last, endSlotExclusive: last + 1n },
        expectedRecords: null,
        ranges: [{ status: "unknown", startSlot: last, endSlotExclusive: last + 1n }],
      }).status,
    ).toBe("unknown");
    expect(
      trusted({
        ...base,
        scope: { ...scope, startSlot: 0n, endSlotExclusive: 1n },
        ranges: [{ ...range("available", 0), evidenceRef: "genesis", blocks: [{ ...block(), slot: 0n, parentSlot: null, previousBlockhash: null }] }],
      }).status,
    ).toBe("known");
  });
});

describe("canonical position mapping", () => {
  const keys = [id(10, 2, 1), id(10, 2, 10), id(10, 17, 0)];
  const input = { ...base, expectedRecords: 3n, ranges: [{ ...indexed, blocks: [{ ...block(10, 3n), identities: keys }] }] };
  it("uses the sealed canonical order rather than the arrival order or transaction index", () => {
    const result = trusted(input);
    for (const i of [2, 0, 1, 0]) {
      const key = structuredClone(keys[i]!);
      const claim = deriveRecordPosition(result, key);
      expect(claim).toEqual({ manifestRef: "window:A", position: BigInt(i) });
      validateRecordPosition(result, key, claim);
    }
  });
  it("binds positions to the manifest, scope, fork and exact event", () => {
    const result = trusted(input);
    const key = keys[0]!;
    for (const claim of [
      { manifestRef: "window:B", position: 0n },
      { manifestRef: "window:A", position: -1n },
      { manifestRef: "window:A", position: 3n },
      { manifestRef: "window:A", position: 1n },
    ])
      expect(() => validateRecordPosition(result, key, claim)).toThrowError(failure("CONFLICTING_EVIDENCE"));
    for (const change of [{ programId: hash(12) }, { blockHash: hash(12) }, { slot: 11n }, { eventOrdinal: 3 }, { instructionPath: [1] }]) {
      expect(() => deriveRecordPosition(result, { ...key, ...change })).toThrowError(failure("CONFLICTING_EVIDENCE"));
    }
    expect(() => deriveRecordPosition(result, { ...key, genesisHash: hash(12) })).toThrowError(failure("NETWORK_MISMATCH"));
  });
  it("retains only validated frozen snapshots and rejects fabricated trust", () => {
    const raw = structuredClone(base);
    const snapshot = validateManifest(raw);
    raw.ranges[0]!.blocks[0]!.identities[0]!.transactionId.bytes.fill(0);
    raw.scope.filterVersion++;
    const result = resolveExpectedCoverage(snapshot, () => true);
    expect(deriveRecordPosition(result, id()).position).toBe(0n);
    expect(Object.isFrozen(snapshot.ranges[0])).toBe(true);
    expect(Object.isFrozen(result.positions[0])).toBe(true);
    expect(() => deriveRecordPosition({ ...result }, id())).toThrowError(failure("MISSING_EVIDENCE"));
    expect(() => resolveExpectedCoverage({ ...snapshot }, () => true)).toThrowError(failure());
    expect(() => validateManifest({ ...base, trusted: true })).toThrowError(failure());
  });
  it("compares normalized manifests, including changes under a reused reference", () => {
    const snapshot = validateManifest(base);
    const hex = Buffer.from(encodeRecordIdentity(id())).toString("hex");
    const portable = { ...base, expectedRecords: "1", ranges: [{ ...indexed, blocks: [{ ...block(), identities: [hex] }] }] };
    expect(compareManifests(snapshot, validateManifest(portable))).toBe("identical");
    expect(compareManifests(snapshot, validateManifest({ ...base, manifestRef: "window:B" }))).toBe("different");
    for (const change of [
      { previousManifestRef: "window:0" },
      { scope: { ...scope, filterVersion: 2 } },
      { ranges: [available] },
      { ranges: [{ ...indexed, status: "missing" }] },
      { ranges: [{ ...indexed, evidenceRef: "other" }] },
      { ranges: [{ ...indexed, blocks: [{ ...block(), identities: [id(10, 9)] }] }] },
    ]) {
      const changed = validateManifest({ ...base, ...change });
      expect(compareManifests(snapshot, changed)).toBe("conflict");
      expect(resolveExpectedCoverage(changed, (candidate) => compareManifests(candidate, snapshot) === "identical")).toMatchObject({
        trusted: false,
        status: "unknown",
        positions: [],
      });
    }
  });
});

describe("invalid manifests", () => {
  it.each([
    null,
    {},
    { ...base, manifestRef: "" },
    { ...base, previousManifestRef: base.manifestRef },
    { ...base, scope: { ...scope, commitment: "confirmed" } },
    { ...base, scope: { ...scope, filterVersion: 0 } },
    { ...base, scope: { ...scope, genesisHash: "network" } },
    { ...base, scope: { ...scope, programId: "program" } },
    { ...base, scope: { ...scope, startSlot: -1n } },
    { ...base, scope: { ...scope, endSlotExclusive: 10n } },
    { ...base, scope: { ...scope, endSlotExclusive: 2n ** 64n + 1n } },
    ...[1, "01", "1e0", "+1", " 1", -1n, 2n ** 64n, 2n, null].map((expectedRecords) => ({ ...base, expectedRecords })),
  ])("rejects malformed or inconsistent header %#", (input) => {
    expect(() => validateManifest(input)).toThrowError(failure());
  });

  it.each([{ schemaVersion: 2 }, { scope: { ...scope, orderingVersion: 2 } }])("rejects unsupported versions %#", (change) => {
    expect(() => validateManifest({ ...base, ...change })).toThrowError(failure("UNSUPPORTED_SCHEMA"));
  });

  it.each(
    [
      [],
      [range("unknown", 11)],
      [range("unknown", 10, 10)],
      [range("unknown", 10, 12)],
      [range("unknown"), range("unknown")],
      [{ ...range("unknown"), expectedRecords: 0n }],
      [{ ...range("unavailable"), blocks: [] }],
      [range("skipped")],
      [{ ...available, status: "skipped" }],
      [{ ...available, status: "verified-empty" }],
      [{ ...available, status: "invented" }],
      [{ ...available, evidenceRef: "" }],
      [{ ...available, blocks: [] }],
      [{ ...available, blocks: [block(), block()] }],
      [produced("missing", block(10, 0n))],
      [produced("available", block(10, 0n))],
      [{ ...available, blocks: [{ ...block(), parentSlot: 10n }] }],
      [{ ...available, blocks: [{ ...block(), slot: 11n }] }],
      [{ ...available, blocks: [{ ...block(), parentSlot: null }] }],
      [{ ...available, blocks: [{ ...block(), previousBlockhash: null }] }],
    ].map((ranges) => ({ ranges })),
  )("rejects invalid range or block %#", ({ ranges }) => {
    expect(() => validateManifest({ ...base, ranges })).toThrowError(failure());
  });

  it("requires positive evidence for every verified-empty block", () => {
    const empty = produced("verified-empty", block(10, 0n));
    for (const change of [{ evidenceRef: undefined }, { blocks: [] }, { blocks: [block()] }, { blocks: [{ ...block(10, 0n), identities: [id()] }] }]) {
      expect(() => validateManifest({ ...base, expectedRecords: 0n, ranges: [{ ...empty, ...change }] })).toThrowError(failure());
    }
    expect(
      trusted({
        ...base,
        expectedRecords: 0n,
        scope: { ...scope, endSlotExclusive: 12n },
        ranges: [{ ...empty, endSlotExclusive: 12n, blocks: [block(10, 0n), block(11, 0n)] }],
      }),
    ).toMatchObject({ expectedRecords: 0n, positions: [] });
  });

  it("rejects gaps, overlaps, duplicate hashes and mismatched parents even across skipped ranges", () => {
    const two = { ...base, scope: { ...scope, endSlotExclusive: 13n }, expectedRecords: 2n };
    const last = { ...produced("available", block(12)), blocks: [{ ...block(12), parentSlot: 10n, previousBlockhash: hash(10) }] };
    const skip = { ...range("skipped", 11, 12), evidenceRef: "link" };
    for (const ranges of [
      [available, last],
      [last, skip, available],
      [available, skip, produced("available", block(12))],
      [available, skip, { ...last, blocks: [{ ...last.blocks[0], blockHash: hash(10) }] }],
      [available, skip, { ...last, blocks: [{ ...last.blocks[0], previousBlockhash: hash(3) }] }],
      [available, { ...skip, startSlot: 10n }, last],
    ])
      expect(() => validateManifest({ ...two, ranges })).toThrowError(failure());
    expect(() =>
      validateManifest({
        ...two,
        expectedRecords: null,
        ranges: [available, range("unknown", 11), { ...last, blocks: [{ ...last.blocks[0], parentSlot: 8n }] }],
      }),
    ).toThrowError(failure());
    expect(() => validateManifest({ ...two, expectedRecords: 0n, ranges: [produced("missing", block(10, 2n ** 64n - 1n)), skip, last] })).toThrowError(
      failure(),
    );
  });

  it.each(
    [
      [id(), id()],
      [id(10, 9), id(10, 2)],
      [id(), { ...id(), eventOrdinal: 1, transactionId: id(10, 9).transactionId }],
      [id(), id(11)],
      [id(), { ...id(10, 9), genesisHash: hash(5) }],
      [id(), { ...id(10, 9), blockHash: hash(5) }],
      [id(), { ...id(10, 9), programId: hash(3) }],
      [id()],
      ["ff", "0"],
      ["AA", "BB"],
    ].map((identities) => ({ identities })),
  )("rejects incomplete, conflicting or noncanonical identity lists %#", ({ identities }) => {
    expect(() => validateManifest({ ...base, expectedRecords: 2n, ranges: [{ ...available, blocks: [{ ...block(10, 2n), identities }] }] })).toThrow(
      HistoryError,
    );
  });

  it("caps block and identity totals across ranges even when each list fits", () => {
    const cap = resolveVerificationLimits({ maxIntervals: 2 });
    const twoBlocks = { ...range("available", 11, 13), evidenceRef: "proof", blocks: [block(11), block(12)] };
    const twoKeys = { ...produced("available", block(11, 2n)), blocks: [{ ...block(11, 2n), identities: [id(11), id(11, 8)] }] };
    for (const second of [twoBlocks, twoKeys]) {
      const input = { ...base, expectedRecords: 3n, scope: { ...scope, endSlotExclusive: second.endSlotExclusive }, ranges: [indexed, second] };
      expect(validateManifest(input).expectedRecords).toBe(3n);
      expect(() => validateManifest(input, cap)).toThrowError(failure("LIMIT_EXCEEDED"));
    }
  });

  it("enforces input limits, dense arrays and data properties", () => {
    const cap = resolveVerificationLimits({ maxIntervals: 1 });
    expect(() => validateManifest({ ...base, ranges: [available, available] }, cap)).toThrowError(failure("LIMIT_EXCEEDED"));
    const tiny = resolveVerificationLimits({ maxIdentifierBytes: 1, maxRecordBytes: 160, maxBatchBytes: 160, maxInFlightBytes: 160, maxCheckpointBytes: 160 });
    expect(() =>
      validateManifest({ ...base, expectedRecords: 2n, ranges: [{ ...available, blocks: [{ ...block(10, 2n), identities: [id(), id(10, 8)] }] }] }, tiny),
    ).toThrowError(failure("LIMIT_EXCEEDED"));
    expect(() => validateManifest({ ...base, ranges: Array(1) })).toThrowError(failure());
    const fake = Object.defineProperty({ ...base }, "expectedRecords", {
      get() {
        throw new Error("getter ran");
      },
    });
    expect(() => validateManifest(fake)).toThrowError(failure());
    expect(() => compareManifests(base as CoverageManifest, validateManifest(base))).toThrowError(failure());
  });
});
