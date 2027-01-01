import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { generateKeyPairSync, sign } from "node:crypto";
import { createReadStream, createWriteStream, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pipeline } from "node:stream/promises";
import {
  computeMerkleRoot,
  createRecordIdentity,
  createVerificationPolicy,
  encodeHistoricalArchive,
  resolveExpectedCoverage,
  validateManifest,
} from "../dist/index.js";
import { CoveragePartitions } from "../dist/coverage.js";
import { streamingProfiles } from "../dist/recoveryApi.js";
import {
  createArchiveCatalog,
  createReconstructionCoordinator,
  defaultReconstructionLimits,
  importArchiveBundle,
  openPagedManifest,
  writePagedManifest,
  exportReconstructionReceipt,
  verifyReconstructionReceipt,
  encodeReconstructionReceipt,
} from "../dist/reconstructionApi.js";
import { createReconstructionStore, initializeWorkflow, partitionStore, saveWorkflow } from "../../observer/dist/reconstructionState.js";
import { frameStore } from "../../observer/dist/frameStore.js";
import { hash, scope as base } from "./measure.mjs";

const count = 2001;
const scope = { ...base, endSlotExclusive: 2n };
const treeId = "reconstruction";
const policy = createVerificationPolicy(scope, { requireInclusion: false, requireExecutionEvidence: false, requireIndependentEvidence: false });
const profile = process.argv[2];
const chunks = process.argv[3] === "v3";
assert(process.argv[3] === undefined || chunks || process.argv[3] === "v2", "Choose v2 or v3");
if (!profile) {
  // A fresh process gives each run its own RSS high-water mark.
  for (const key of Object.keys(streamingProfiles)) {
    const child = spawnSync(process.execPath, ["--max-old-space-size=64", "--max-semi-space-size=4", process.argv[1], key], { stdio: "inherit" });
    if (child.error) throw child.error;
    assert.equal(child.status, 0, "Failed profile " + key);
  }
} else {
  assert(Object.hasOwn(streamingProfiles, profile), "Choose a streaming profile in MiB");
  const dir = mkdtempSync(join(tmpdir(), "th-reconstruction-"));
  try {
    await measure(dir, streamingProfiles[profile]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function prepare(file, limits) {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const prefix = Buffer.concat([
    Buffer.of(1, 0, 1, 2),
    publicKey.export({ format: "der", type: "spki" }).subarray(-32),
    Buffer.alloc(31),
    Buffer.of(2),
    Buffer.alloc(32, 5),
    Buffer.of(1, 1, 1, 0, 4),
  ]);
  const blockHash = hash(11);
  const rows = Array.from({ length: count }, (_, transactionIndex) => {
    const data = Buffer.alloc(4);
    data.writeUInt32LE(transactionIndex);
    const message = Buffer.concat([prefix, data]);
    const bytes = sign(null, message, privateKey);
    const identity = createRecordIdentity({
      ...scope,
      slot: 1n,
      blockHash,
      transactionIndex,
      instructionPath: [0],
      transactionId: { transactionVersion: "legacy", scheme: "ed25519", bytes },
    });
    return { schemaVersion: 1, identity, transactionBytes: Buffer.concat([Buffer.of(1), bytes, message]) };
  });
  const expectedRecords = BigInt(count);
  const block = { slot: 1n, parentSlot: 0n, blockHash, previousBlockhash: hash(10), expectedRecords, identities: rows.map((r) => r.identity) };
  const manifest = validateManifest(
    {
      schemaVersion: 1,
      manifestRef: "bench",
      scope,
      expectedRecords,
      ranges: [{ startSlot: 1n, endSlotExclusive: 2n, status: "available", evidenceRef: "fixture", blocks: [block] }],
    },
    limits,
  );
  const tree = { treeId, scope, coverage: resolveExpectedCoverage(manifest, () => true), limits };
  const expectedRoot = await computeMerkleRoot(rows, tree);
  await pipeline(encodeHistoricalArchive(rows, { ...tree, compression: "prefix-rle" }), createWriteStream(file));
  const metadata = new Map();
  const pages = await writePagedManifest(
    manifest,
    (id, bytes) => {
      metadata.set("indexes/" + id + ".json", bytes);
    },
    { pageSize: 128 },
  );
  const pageBytes = Array.from(metadata.values()).reduce((n, b) => n + b.length, 0);
  metadata.set("indexes/index.json", pages.index);
  const source = {
    seekable: true,
    readFile(path, max) {
      const bytes = metadata.get(path);
      assert(bytes && bytes.length <= max);
      return bytes;
    },
    openPart(part, offset) {
      assert.equal(part, 0);
      return createReadStream(file, { start: Number(offset), highWaterMark: 32768 });
    },
  };
  const built = await createArchiveCatalog(source, { treeId, partCount: 1, manifestKind: "paged", verificationLimits: limits });
  metadata.set("catalog.json", built.bytes);
  assert.deepEqual(built.catalog.expectedRoot, expectedRoot);
  const pins = { schemaVersion: 1, policy, expectedRoot, manifestDigest: pages.manifestDigest, catalogDigest: built.catalogDigest, verificationLimits: limits };
  return { pages, pageBytes, pins, source, part: built.catalog.parts[0] };
}

async function measure(dir, limits) {
  const started = performance.now();
  const file = join(dir, "state.db");
  const { maxBatchRecords, maxInFlightBytes } = limits;
  const { pages, pageBytes, pins, source, part } = await prepare(join(dir, "records.thar"), limits);
  const size = (suffix) => statSync(file + suffix, { throwIfNoEntry: false })?.size ?? 0;
  let db, archive, restartAt, restartMs, files;
  let peakHeapBytes = 0,
    peakExternalBytes = 0,
    peakArrayBufferBytes = 0,
    peakWalBytes = 0,
    peakActivePages = 0,
    peakActivePartitions = 0,
    maxCheckpointBytes = 0,
    replayRecords = 0;
  function sample() {
    const m = process.memoryUsage();
    peakHeapBytes = Math.max(peakHeapBytes, m.heapUsed);
    peakExternalBytes = Math.max(peakExternalBytes, m.external);
    peakArrayBufferBytes = Math.max(peakArrayBufferBytes, m.arrayBuffers);
    peakWalBytes = Math.max(peakWalBytes, size("-wal"));
  }
  function open(create) {
    db = new DatabaseSync(file);
    db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA wal_autocheckpoint=0");
    files = chunks ? frameStore(db, file, create, limits.maxBatchBytes + 20 + 4 * maxBatchRecords) : undefined;
    const store = createReconstructionStore(db, undefined, create, files);
    archive = {
      ...store,
      readFrame(ordinal, max) {
        if (restartAt !== undefined && restartMs === undefined) replayRecords++;
        return store.readFrame(ordinal, max);
      },
      commit(batch) {
        assert(batch.frames.length <= maxBatchRecords);
        assert(batch.frames.reduce((n, f) => n + f.length, 0) <= limits.maxBatchBytes);
        assert(batch.bytes.length <= limits.maxCheckpointBytes);
        maxCheckpointBytes = Math.max(maxCheckpointBytes, batch.bytes.length);
        const result = store.commit(batch);
        assert.equal(result, "committed");
        if (restartAt !== undefined && restartMs === undefined) restartMs = performance.now() - restartAt;
        sample();
        return result;
      },
    };
  }
  let coordinator;
  try {
    open(true);
    const first = await importArchiveBundle(source, pins, archive, { maxBatches: 1 });
    assert.equal(first.status, "paused");
    assert.equal(first.checkpoint.nextRecordOrdinal, BigInt(maxBatchRecords));
    db.close();
    db = undefined;
    restartAt = performance.now();
    open(false);
    const restored = await importArchiveBundle(source, pins, archive, { expectedDigest: first.checkpoint.digest });
    assert.equal(restored.status, "published");
    assert.deepEqual(restored.root, pins.expectedRoot);
    assert.equal(replayRecords, maxBatchRecords);
    assert(Number.isFinite(restartMs));
    sample();
    const paged = await openPagedManifest(pages.index, pages.indexSha256, (id, max) => source.readFile("indexes/" + id + ".json", max), {
      verificationLimits: limits,
    });
    const { coverage } = paged;
    const partitionCount = 2;
    let work = {
      binding: pins.catalogDigest,
      rootHash: pins.expectedRoot.hash,
      leafCount: String(count),
      expectedRecords: String(count),
      knownMissing: null,
      partitionCount,
      nextOrdinal: "0",
      progressDigest: null,
      commitmentDigest: null,
      status: null,
    };
    initializeWorkflow(db, work);
    const partitions = {
      partitionCount,
      policy,
      store: partitionStore(db),
      ...(files ? { paged: { store: files.pages } } : {}),
      evidenceRef: work.binding,
      batchSize: maxBatchRecords,
    };
    coordinator = await createReconstructionCoordinator(coverage, partitions);
    const layout = new CoveragePartitions(coverage, partitionCount);
    for (let id = 0; id < partitionCount; id++) {
      const range = layout.partition(id);
      let next = range.startPosition;
      while (next < range.startPosition + range.expectedRecords) {
        const batch = [];
        while (batch.length < maxBatchRecords && next < range.startPosition + range.expectedRecords) {
          batch.push(archive.readFrame(next++, limits.maxRecordBytes));
        }
        db.exec("BEGIN IMMEDIATE");
        try {
          const pending = coordinator.processPartition(id, batch);
          peakActivePartitions = Math.max(peakActivePartitions, coordinator.getGlobalCoverage().activePartitions);
          const { summary } = await pending;
          const after = { ...work, nextOrdinal: String(next) };
          saveWorkflow(db, work, after, summary);
          db.exec("COMMIT");
          work = after;
        } catch (error) {
          db.exec("ROLLBACK");
          throw error;
        }
        peakActivePages = Math.max(peakActivePages, paged.stats().activePages);
        sample();
      }
    }
    const progress = await coordinator.commitReconstructionProgress();
    assert.equal(progress.coverage.readyRecords, BigInt(count));
    assert(peakActivePages > 0 && peakActivePages <= defaultReconstructionLimits.maxActiveManifestPages);
    assert(peakActivePartitions > 0 && peakActivePartitions <= limits.maxActivePartitions);
    const evidence = { coverage, archive, partitions, progressDigest: progress.digest };
    const receipt = await exportReconstructionReceipt(evidence, pins, { observerRef: "benchmark", evidenceRef: work.binding });
    const bytes = await encodeReconstructionReceipt(receipt);
    const verified = await verifyReconstructionReceipt(bytes, pins, evidence);
    assert.equal(verified.localSummary.status, "verified");
    assert.deepEqual(verified.localSummary.root, pins.expectedRoot);
    saveWorkflow(db, work, { ...work, status: "verified", knownMissing: "0", progressDigest: progress.digest, commitmentDigest: receipt.commitmentDigest });
    sample();
    const partitionCheckpointBytes = db.prepare("SELECT max(length(body)) AS n FROM coverage_slots").get().n;
    assert(partitionCheckpointBytes <= limits.maxCheckpointBytes);
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    const chunkBytes = files ? readdirSync(files.root).reduce((n, name) => n + statSync(join(files.root, name)).size, 0) : 0;
    console.log(
      JSON.stringify({
        mode: "reconstruction",
        node: process.version,
        platform: process.platform,
        profileMiB: Number(profile),
        records: count,
        maxBatchRecords,
        maxInFlightBytes,
        peakRssBytes: process.resourceUsage().maxRSS * 1024,
        peakHeapBytes,
        peakExternalBytes,
        peakArrayBufferBytes,
        archiveBytes: Number(part.byteLength),
        decodedBytes: Number(part.decodedByteLength),
        manifestIndexBytes: pages.index.length,
        pageBytes,
        peakActivePages,
        peakActivePartitions,
        databaseBytes: size(""),
        layout: files ? "v3" : "v2",
        chunkBytes,
        stateBytes: size("") + chunkBytes,
        storageFactor: (size("") + chunkBytes) / Number(part.byteLength),
        peakWalBytes,
        maxCheckpointBytes,
        partitionCheckpointBytes,
        receiptBytes: bytes.length,
        restartMs: Math.round(restartMs),
        replayRecords,
        elapsedMs: Math.round(performance.now() - started),
      }),
    );
  } finally {
    coordinator?.close();
    db?.close();
  }
}
