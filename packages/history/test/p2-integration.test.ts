import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import {
  computeMerkleRoot,
  createHistoricalProviderSet,
  createVerificationPolicy,
  decodeHistoricalRecord,
  encodeHistoricalArchive,
  encodeHistoricalRecord,
  resolveExpectedCoverage,
  validateManifest,
  verifyHistoricalRecord,
} from "../src/index.js";
import { createCoverage, applyVerificationResult, markRetrieved, getCoverageSummary, getCoverageStatus } from "../src/coverage.js";
import { createMemoryCoverageStore } from "../src/recoveryApi.js";
import {
  compareReconstructionReceipts,
  computeManifestDigest,
  createReconstructionCoordinator,
  encodeCoverageManifest,
  encodeReconstructionReceipt,
  exportReconstructionReceipt,
  importArchiveBundle,
  importHistoricalArchive,
  reconstructGlobalMerkle,
  resolveRecordIdentity,
  resolveRecordPosition,
  resumeReconstruction,
  verifyManifestPin,
  verifyReconstructionReceipt,
} from "../src/reconstructionApi.js";
import { accepted, at, error, manifest, range, reader, row, scope } from "./coverage-fixture.js";
import { fixture as pages, pin } from "./page-fixture.js";
import { memory } from "./import-fixture.js";
import { bundle, path, records } from "./bundle-fixture.js";

const label = { observerRef: "integration", evidenceRef: "local" };

it("E • conflicting execution survives a clean retry, checkpoint restore and receipt verification", async () => {
  const rows = [row(0), row(1), row(2)];
  let conflict = false,
    index = 0;
  const providers = createHistoricalProviderSet(
    new Map([
      [reader("first", rows), "a"],
      [reader("second", rows, () => ({ err: index++ % 3 === 1 && conflict ? "failed" : null })), "b"],
    ]),
  );
  const coverage = accepted(rows);
  const partitions = {
    partitionCount: 1,
    store: createMemoryCoverageStore(),
    policy: createVerificationPolicy(scope),
    providerSet: providers,
    evidenceRef: "blocks",
  };
  const inputs = async () => {
    const observations = await providers.readSlot(10n);
    return rows.map((record) => ({ record, observations }));
  };
  const c = await createReconstructionCoordinator(coverage, partitions);
  await c.processPartition(0, await inputs());
  const complete = await c.commitReconstructionProgress();
  expect(complete.coverage.complete).toBe(true);
  const pins = {
    schemaVersion: 1 as const,
    policy: partitions.policy,
    expectedRoot: await computeMerkleRoot(rows, { treeId: "execution", scope, coverage }),
    manifestDigest: complete.manifestDigest,
    catalogDigest: null,
  };
  const source = {
    coverage,
    partitions,
    progressDigest: complete.digest,
    readPartitionFrame: (_: number, p: bigint) => encodeHistoricalRecord(rows[Number(p)]!),
  };
  const clean = await exportReconstructionReceipt(source, pins, label);
  conflict = true;
  const report = await c.processPartition(0, await inputs());
  expect(report.results[1]).toMatchObject({ result: { sourceReport: { conflicts: ["execution"] } }, status: { record: "disputed" } });
  const saved = await c.commitReconstructionProgress();
  c.close();
  conflict = false;
  const restored = await resumeReconstruction(coverage, partitions, saved.digest);
  await restored.processPartition(0, await inputs());
  expect(await restored.commitReconstructionProgress()).toEqual(saved);
  expect(saved.coverage).toMatchObject({ complete: false, readyRecords: 2n, disputedRecords: 1n, remainingRecords: 1n });
  restored.close();
  const current = { ...source, progressDigest: saved.digest };
  await expect(reconstructGlobalMerkle(current, pins)).rejects.toThrowError(error("CONFLICTING_EVIDENCE"));
  const disputed = await exportReconstructionReceipt(current, pins, label);
  const checked = await verifyReconstructionReceipt(await encodeReconstructionReceipt(disputed), pins, current);
  expect(checked.localSummary).toMatchObject({ status: "disputed", disputedRecords: 1n, readyRecords: 2n });
  expect(await compareReconstructionReceipts([clean, disputed])).toMatchObject({ status: "evidence-conflict", rootsMatch: true });
});

it.each(["frame", "length", "pin"])("F • an unchanged footer cannot authenticate a damaged %s", async (kind) => {
  const b = await bundle(["none", kind === "frame" ? "none" : "prefix-rle"], true);
  const bytes = Buffer.from(b.files.get(path(1))!);
  const footer = bytes.subarray(-44).toString("hex");
  const start = 10 + bytes.readUInt16LE(8);
  if (kind === "frame") {
    const transaction = records[2]!.transactionBytes;
    const offset = bytes.indexOf(transaction);
    expect(offset).toBeGreaterThan(start);
    const last = offset + transaction.length - 1;
    bytes[last] = bytes[last]! ^ 1;
  }
  if (kind === "length") bytes.writeUInt32LE(0xffffffff, start + 8);
  b.files.set(path(1), bytes);
  const pins = kind === "pin" ? { ...b.options, expectedRoot: { ...b.options.expectedRoot, hash: "a".repeat(64) } } : b.options;
  const state = memory();
  await expect(importArchiveBundle(b.source, pins, state.store)).rejects.toThrowError(
    error(kind === "length" ? "INVALID_ARCHIVE" : "ARCHIVE_INTEGRITY_MISMATCH"),
  );
  expect(bytes.subarray(-44).toString("hex")).toBe(footer);
  expect(state.visible()).toEqual([]);
  expect(state.frames).toHaveLength(kind === "pin" ? 0 : 2);
});

it("G • a verified prefix and empty suffix cannot close an unknown middle window", async () => {
  const record = row(0);
  const window = { ...scope, endSlotExclusive: 13n };
  const snapshot = validateManifest({
    schemaVersion: 1,
    manifestRef: "partial",
    scope: window,
    expectedRecords: null,
    ranges: [range(10, "available", 1n, [record]), { startSlot: 11n, endSlotExclusive: 12n, status: "unknown" }, range(12, "verified-empty", 0n)],
  });
  const coverage = resolveExpectedCoverage(snapshot, (m) => m === snapshot);
  const providerSet = createHistoricalProviderSet(
    new Map([
      [reader("a", [record]), "first"],
      [reader("b", [record]), "second"],
    ]),
  );
  const tracker = createCoverage(coverage, { providerSet });
  const claim = await markRetrieved(tracker, record);
  applyVerificationResult(
    tracker,
    claim,
    await verifyHistoricalRecord(record, tracker.policy, { position: { coverage: tracker.expected, claim }, observations: await providerSet.readSlot(10n) }),
  );
  expect(getCoverageSummary(tracker)).toMatchObject({ readyRecords: 1n, complete: false, expectedRecords: null });
  expect(getCoverageStatus(tracker, { slot: 12n }).availability).toBe("verified-empty");
  const tree = { coverage, treeId: "partial", scope: window };
  const expectedRoot = await computeMerkleRoot([record], tree);
  const state = memory();
  await importHistoricalArchive({ seekable: false, openPart: () => encodeHistoricalArchive([record], tree) }, expectedRoot, tree, state.store);
  const pins = { schemaVersion: 1 as const, policy: tracker.policy, expectedRoot, manifestDigest: await computeManifestDigest(snapshot), catalogDigest: null };
  const receipt = await exportReconstructionReceipt({ coverage, archive: state.store }, pins, label);
  expect(receipt.summary).toMatchObject({ root: expectedRoot, status: "reconstructed", expectedRecords: null, remainingRecords: null });
  expect((await compareReconstructionReceipts([receipt, receipt])).status).toBe("insufficient-data");
  await expect(
    createReconstructionCoordinator(coverage, { partitionCount: 1, store: createMemoryCoverageStore(), providerSet, evidenceRef: "partial" }),
  ).rejects.toThrowError(error("MISSING_EVIDENCE"));
});

it.each([1, 3, 5])("I • inline and paged manifests preserve the digest, positions and THMR root at page size %i", async (pageSize) => {
  const snapshot = manifest(records);
  const bytes = encodeCoverageManifest(snapshot);
  const inline = await verifyManifestPin(bytes, pin(bytes));
  const coverage = resolveExpectedCoverage(inline, (m) => m === inline);
  const paged = await (await pages(snapshot, { pageSize })).open({ limits: { maxActiveManifestPages: 1 } });
  expect(paged.manifestDigest).toBe(await computeManifestDigest(inline));
  for (const [i, r] of records.entries()) {
    const claim = at(BigInt(i));
    expect(await resolveRecordPosition(coverage, r.identity)).toEqual(claim);
    expect(await resolveRecordPosition(paged.coverage, r.identity)).toEqual(claim);
    expect(await resolveRecordIdentity(paged.coverage, claim)).toEqual(await resolveRecordIdentity(coverage, claim));
  }
  const tree = { treeId: "portable", scope, coverage };
  expect(await computeMerkleRoot(records, { ...tree, coverage: paged.coverage })).toEqual(await computeMerkleRoot(records, tree));
});

it.each(["none", "prefix-rle"] as const)("J • imports and resumes the original %s THAR golden bytes", async (compression) => {
  const read = (name: string) => JSON.parse(readFileSync(new URL("./fixtures/" + name, import.meta.url), "utf8"));
  const raw = read("archive-v1.json")[1];
  const bytes = Buffer.from(compression === "none" ? raw.hex : read("archive-prefix-rle-v1.json").hex, "hex");
  const original = Buffer.from(raw.hex, "hex");
  const record = decodeHistoricalRecord(original.subarray(14 + original.readUInt16LE(8), -44));
  const { genesisHash, programId } = record.identity;
  const tree = { treeId: "golden", scope: { ...scope, genesisHash, programId, startSlot: 0n, endSlotExclusive: 1n << 64n }, compression };
  const expectedRoot = await computeMerkleRoot([record], tree);
  expect(expectedRoot.hash).toBe(raw.root);
  const archive = memory();
  const source = { seekable: false as const, openPart: () => bytes };
  const paused = await importHistoricalArchive(source, expectedRoot, tree, archive.store, { maxBatches: 1 });
  expect(paused.status).toBe("paused");
  await importHistoricalArchive(source, expectedRoot, tree, archive.store, { expectedDigest: paused.checkpoint.digest });
  const rebuilt = await reconstructGlobalMerkle(
    { archive: archive.store },
    { schemaVersion: 1, expectedRoot, policy: createVerificationPolicy(tree.scope), catalogDigest: null, manifestDigest: null },
  );
  expect(rebuilt).toMatchObject({ root: expectedRoot, status: "reconstructed", readyRecords: 0n });
  expect(archive.visible()).toEqual([encodeHistoricalRecord(record)]);
});
