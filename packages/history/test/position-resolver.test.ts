import { expect, it } from "vitest";
import {
  computeMerkleRoot,
  createHistoricalProviderSet,
  decodeVerificationCheckpoint,
  verifyCheckpointedStream,
  type CheckpointStore,
  type VerificationCursor,
  createMerkleProof,
  createRecordIdentity,
  deriveRecordPosition,
  encodeHistoricalArchive,
  resolveExpectedCoverage,
  validateManifest,
  verifyHistoricalArchive,
  verifyHistoricalRecord,
  verifyHistoricalStream,
  verifyMerkleProof,
} from "../src/index.js";
import { applyVerificationResult, createCoverage, isCoverageComplete } from "../src/coverage.js";
import { createMemoryCoverageStore, createRecoverySession, resumeRecovery } from "../src/recoveryApi.js";
import { computeManifestDigest, openPagedManifest, resolveRecordIdentity, resolveRecordPosition } from "../src/reconstructionApi.js";
import { accepted, at, error, hash, manifest, range, reader, row, scope } from "./coverage-fixture.js";
import { cursorOptions, signaturePolicy, verify } from "./cursor-fixture.js";
import { fixture, parse } from "./page-fixture.js";

const records = Array.from({ length: 7 }, (_, i) => row(i));
const source = manifest(records);
const inline = accepted(records);

it("keeps a P0 checkpoint and Merkle frontier byte-identical across pagination changes", async () => {
  const { coverage } = await (await fixture(source, { pageSize: 2 })).open();
  const open = (head: VerificationCursor | null) => records.slice(Number(head?.replayFrom ?? 0n));
  async function run(layouts: (typeof inline)[]) {
    let head: Uint8Array | null = null;
    const store: CheckpointStore = {
      load: () => head,
      commit(change) {
        head = change.checkpoint;
        return "committed";
      },
    };
    const snapshots: Uint8Array[] = [];
    for (const layout of layouts) {
      const scan = verifyCheckpointedStream(open, signaturePolicy, {
        coverage: layout,
        store,
        partitionId: "partition",
        sourceRef: "fixture",
        merkleTreeId: "pages",
        limits: { maxBatchRecords: 3 },
      });
      const next = await scan.next();
      expect(next.done).toBe(false);
      await scan.return!();
      snapshots.push(head!);
    }
    return snapshots;
  }
  const mixed = await run([inline, coverage, inline]);
  expect(mixed).toEqual(await run([inline, inline, inline]));
  const final = await decodeVerificationCheckpoint(mixed[2]!);
  expect(final.merkle?.root).toEqual(await computeMerkleRoot(records, { treeId: "pages", scope, coverage: inline }));
});

it("preserves independent provider agreement and execution disputes with paged recovery", async () => {
  const { coverage } = await (await fixture(source, { pageSize: 2 })).open();
  for (const disputed of [false, true]) {
    const providers = createHistoricalProviderSet(
      new Map([
        [reader("a", records), "one"],
        [reader("b", records, () => ({ err: disputed ? "failed" : null })), "two"],
      ]),
    );
    const session = await createRecoverySession(coverage, { ...cursorOptions, store: createMemoryCoverageStore(), providerSet: providers });
    const observations = await providers.readSlot(10n);
    const batch = await session.processBatch([{ record: records[3]!, observations }]);
    expect(batch.results[0]).toMatchObject({
      position: at(3n),
      result: { sourceAgreement: disputed ? "disputed" : "agreed" },
      status: { dependency: disputed ? "blocked" : "ready" },
    });
  }
});

it.each([1, 2, 4, 7, 8])("maps every position in both directions at page size %i", async (pageSize) => {
  const file = await fixture(source, { pageSize });
  const paged = await file.open({ limits: { maxActiveManifestPages: 1 } });
  for (const coverage of [inline, paged.coverage]) {
    for (const [i, r] of records.entries()) {
      const expected = deriveRecordPosition(inline, r.identity);
      expect(expected).toEqual(at(BigInt(i)));
      expect(await resolveRecordPosition(coverage, r.identity)).toEqual(expected);
      expect(await resolveRecordIdentity(coverage, expected)).toEqual(r.identity);
    }
  }
  expect(() => deriveRecordPosition(paged.coverage, records[0]!.identity)).toThrowError(error("MISSING_EVIDENCE"));
  expect(paged.stats().activePages).toBe(1);
});
it("retains block boundaries, empty slots and large count-only gaps", async () => {
  const count = 1n << 54n;
  const last = { ...row(0), identity: createRecordIdentity({ ...row(0).identity, slot: 13n, blockHash: hash(13) }) };
  const snapshot = validateManifest({
    ...source,
    scope: { ...scope, endSlotExclusive: 14n },
    expectedRecords: count + 8n,
    ranges: [range(10, "available", 7n, records), range(11, "missing", count), range(12, "verified-empty", 0n), range(13, "missing", 1n, [last])],
  });
  const file = await fixture(snapshot, { pageSize: 3 });
  const { coverage, pageCount } = await file.open();
  expect(pageCount).toBe(4);
  expect(coverage).toEqual(resolveExpectedCoverage(snapshot, () => true));
  expect(await resolveRecordPosition(coverage, last.identity)).toEqual(at(count + 7n));
  expect(await resolveRecordIdentity(coverage, at(count + 7n))).toEqual(last.identity);
  await expect(resolveRecordIdentity(coverage, at(count))).rejects.toThrowError(error("MISSING_EVIDENCE"));
  await expect(resolveRecordPosition(coverage, createRecordIdentity({ ...last.identity, slot: 12n, blockHash: hash(12) }))).rejects.toThrowError(
    error("CONFLICTING_EVIDENCE"),
  );
});
it.each(["unknown", "unavailable"])("authenticates identities after an %s range without assigning them absolute positions", async (status) => {
  const last = { ...row(0), identity: createRecordIdentity({ ...row(0).identity, slot: 12n, blockHash: hash(12) }) };
  const snapshot = validateManifest({
    ...source,
    scope: { ...scope, endSlotExclusive: 13n },
    expectedRecords: null,
    ranges: [range(10, "available", 1n, [records[0]!]), { status, startSlot: 11n, endSlotExclusive: 12n }, range(12, "available", 1n, [last])],
  });
  const file = await fixture(snapshot);
  const { coverage, manifestDigest } = await file.open();
  expect(manifestDigest).toBe(await computeManifestDigest(snapshot));
  expect(coverage.status).toBe("unknown");
  expect(await resolveRecordIdentity(coverage, at(0n))).toEqual(records[0]!.identity);
  const digests = parse(file.objects.get(file.index.directoryRoot)!);
  expect(parse(file.objects.get(digests[1])!).firstPosition).toBeNull();
  await expect(resolveRecordIdentity(coverage, at(1n))).rejects.toThrowError(error("MISSING_EVIDENCE"));
  await expect(resolveRecordPosition(coverage, last.identity)).rejects.toThrowError(error("MISSING_EVIDENCE"));
});
it("rejects untrusted coverage, stale references, out-of-range positions and absent identities", async () => {
  const { coverage } = await (await fixture(source)).open();
  await expect(resolveRecordIdentity(resolveExpectedCoverage(source), at(0n))).rejects.toThrowError(error("MISSING_EVIDENCE"));
  await expect(resolveRecordIdentity({ ...coverage }, at(0n))).rejects.toThrowError(error("MISSING_EVIDENCE"));
  await expect(resolveRecordIdentity(coverage, { ...at(0n), manifestRef: "old" })).rejects.toThrowError(error("CONFLICTING_EVIDENCE"));
  for (const n of [-1n, 7n, 1n << 64n]) await expect(resolveRecordIdentity(coverage, at(n))).rejects.toThrowError(error("INVALID_RECORD"));
  await expect(resolveRecordPosition(coverage, row(8).identity)).rejects.toThrowError(error("CONFLICTING_EVIDENCE"));
  const changed = createRecordIdentity({ ...records[2]!.identity, blockHash: hash(4) });
  await expect(resolveRecordPosition(coverage, changed)).rejects.toThrowError(error("CONFLICTING_EVIDENCE"));
});
it("coalesces lookups and reauthenticates an evicted page before reuse", async () => {
  const { packed, read, index, objects } = await fixture(source);
  const first = parse(objects.get(index.directoryRoot)!)[0];
  let reads = 0;
  const { coverage, stats } = await openPagedManifest(
    packed.index,
    packed.indexSha256,
    (key) => {
      if (key === first) reads++;
      return read(key);
    },
    { limits: { maxActiveManifestPages: 1 } },
  );
  expect(reads).toBe(1);
  const ids = await Promise.all(Array.from({ length: 10 }, () => resolveRecordIdentity(coverage, at(0n))));
  expect(reads).toBe(2);
  ids[0]!.transactionId.bytes.fill(0);
  expect(await resolveRecordIdentity(coverage, at(0n))).toEqual(records[0]!.identity);
  await resolveRecordIdentity(coverage, at(6n));
  const original = objects.get(first)!;
  objects.set(first, objects.get(index.directoryRoot)!);
  await expect(resolveRecordIdentity(coverage, at(0n))).rejects.toThrowError(error("ARCHIVE_INTEGRITY_MISMATCH"));
  expect(stats()).toEqual({ activePages: 0, loadingPages: 0 });
  objects.set(first, original);
  expect(await resolveRecordIdentity(coverage, at(0n))).toEqual(records[0]!.identity);
});
it("snapshots the requested identity and claim before asynchronous reads", async () => {
  const { coverage } = await (await fixture(source)).open();
  const key = structuredClone(records[0]!.identity);
  const pending = resolveRecordPosition(coverage, key);
  key.transactionId.bytes.fill(0);
  expect(await pending).toEqual(at(0n));
  const claim = at(1n);
  const wrong = verifyHistoricalRecord(records[0]!, signaturePolicy, { position: { coverage, claim } });
  claim.position = 0n;
  await expect(wrong).rejects.toThrowError(error("CONFLICTING_EVIDENCE"));
});
it("produces identical roots and proofs and verifies both archive encodings", async () => {
  const tree = { scope, coverage: inline, treeId: "test" };
  const root = await computeMerkleRoot(records, tree);
  const proof = await createMerkleProof(records, 5n, tree);
  for (const pageSize of [1, 3, 9]) {
    const { coverage } = await (await fixture(source, { pageSize })).open();
    const options = { ...tree, coverage };
    expect(await computeMerkleRoot(records, options)).toEqual(root);
    expect(await createMerkleProof(records, 5n, options)).toEqual(proof);
    expect(await verifyMerkleProof(records[5]!, proof, root, options)).toBe(true);
    expect(await verifyMerkleProof(records[4]!, proof, root, options)).toBe(false);
    for (const compression of ["none", "prefix-rle"] as const) {
      const archive = encodeHistoricalArchive(records, { ...tree, compression });
      expect((await verifyHistoricalArchive(archive, root, options)).root).toEqual(root);
    }
  }
});
it("keeps private receipts tracker-bound and streaming batch positions stable", async () => {
  const { coverage } = await (await fixture(source, { pageSize: 2 })).open();
  const tracker = createCoverage(coverage, { policy: signaturePolicy });
  const other = createCoverage(coverage, { policy: signaturePolicy });
  for (const record of records) {
    const { result, claim } = await verify(tracker, record);
    expect(() => applyVerificationResult(other, claim, result)).toThrowError(error("CONFLICTING_EVIDENCE"));
  }
  expect(isCoverageComplete(tracker)).toBe(true);
  async function scan(expected: typeof coverage) {
    const batches = [];
    for await (const batch of verifyHistoricalStream(records, signaturePolicy, { coverage: expected, limits: { maxBatchRecords: 3 } })) batches.push(batch);
    return batches;
  }
  expect(await scan(coverage)).toEqual(await scan(inline));
});
it.each(["inline", "paged"])("resumes a %s checkpoint across layouts and preserves operation IDs", async (kind) => {
  const { coverage, manifestDigest } = await (await fixture(source, { pageSize: 2 })).open();
  const options = { ...cursorOptions, policy: signaturePolicy, store: createMemoryCoverageStore() };
  const session = await createRecoverySession(kind === "inline" ? inline : coverage, options);
  const first = await session.processBatch(records.slice(0, 3));
  const head = await session.commitProgress();
  expect(head.cursor.manifestDigest).toBe(manifestDigest);
  session.close();
  const resumed = await resumeRecovery(kind === "inline" ? coverage : inline, options, (h) => h.digest === head.digest);
  const replay = await resumed.processBatch([records[1]!]);
  expect(replay.results[0]).toMatchObject({ duplicate: true, operationId: first.results[1]!.operationId });
  expect(await resumed.commitProgress()).toEqual(head);
  await resumed.processBatch(records.slice(3));
  const final = await resumed.commitProgress();
  expect(final.cursor.complete).toBe(true);
  resumed.close();
  const repaged = await (await fixture(source, { pageSize: 3 })).open();
  const finalSession = await resumeRecovery(repaged.coverage, options, (h) => h.digest === final.digest);
  expect(finalSession.getRecoverySummary()).toMatchObject({ complete: true, readyRecords: 7n });
});
it("leaves recovery unchanged when an evicted page disappears during a batch", async () => {
  const file = await fixture(source);
  const { coverage } = await file.open({ limits: { maxActiveManifestPages: 1 } });
  const options = { ...cursorOptions, policy: signaturePolicy, store: createMemoryCoverageStore() };
  const session = await createRecoverySession(coverage, options);
  file.objects.delete(parse(file.objects.get(file.index.directoryRoot)!)[1]);
  await expect(session.processBatch(records.slice(0, 2))).rejects.toThrowError(error("MISSING_EVIDENCE"));
  expect(session.getRecoverySummary()).toMatchObject({ dirty: false, readyRecords: 0n, checkpoint: null });
});
