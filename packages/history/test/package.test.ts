import { execFileSync, execSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import { expect, it } from "vitest";

it("loads the actual tarball and declarations in an offline consumer with no other packages", () => {
  const cwd = mkdtempSync(join(tmpdir(), "typehelm-history-"));
  try {
    const env = { ...process.env, NODE_OPTIONS: "", NODE_PATH: "" };
    const [pack] = JSON.parse(
      execSync("npm pack --json --ignore-scripts --offline", {
        cwd: new URL("../", import.meta.url),
        encoding: "utf8",
        env: { ...env, npm_config_pack_destination: cwd },
      }),
    );
    const files = pack.files.map((file: { path: string }) => file.path);
    expect(files).toContain("dist/index.js");
    expect(files).toContain("dist/index.d.ts");
    expect(files).toContain("dist/reconstructionApi.js");
    expect(files).toContain("dist/reconstructionApi.d.ts");
    expect(files).toContain("schemas/v1/manifest.json");
    expect(files).toContain("schemas/v1/manifest-index.json");
    expect(files).toContain("schemas/v1/manifest-page.json");
    expect(files).toContain("schemas/v1/archive-catalog.json");
    expect(files).toContain("schemas/v1/import-checkpoint.json");
    expect(files).toContain("schemas/v1/reconstruction-receipt.json");
    expect(files).toContain("schemas/v1/checkpoint.json");
    expect(
      files.filter(
        (file: string) =>
          !/^(README\.md|package\.json|schemas\/v1\/(manifest|manifest-index|manifest-page|archive-catalog|import-checkpoint|checkpoint|reconstruction-receipt)\.json|dist\/(adapters\/)?\w+\.(js|d\.ts))$/.test(
            file,
          ),
      ),
    ).toEqual([]);
    const target = join(cwd, "node_modules", "@typehelm", "history");
    mkdirSync(target, { recursive: true });
    execFileSync("tar", ["-xf", join(cwd, pack.filename), "-C", target, "--strip-components=1"]);
    const before = readdirSync(cwd, { recursive: true });
    const result = execFileSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `
      import assert from "node:assert/strict";
      const unexpected = () => { throw new Error("Unexpected import side effect"); };
      globalThis.fetch = globalThis.WebSocket = globalThis.setTimeout = globalThis.setInterval = unexpected;
      Object.defineProperty(globalThis, "solana", { get: unexpected });
      const reconstruction = await import("@typehelm/history/reconstruction");
      assert.equal(reconstruction.defaultReconstructionLimits.maxArchiveParts, 10000);
      reconstruction.assertReconstructionLimit("maxActiveImports", 1n);
      await assert.rejects(import("@typehelm/history/dist/reconstructionLimits.js"), { code: "ERR_PACKAGE_PATH_NOT_EXPORTED" });
      await assert.rejects(import("@typehelm/history/dist/receiptVerification.js"), { code: "ERR_PACKAGE_PATH_NOT_EXPORTED" });
      await assert.rejects(import("@typehelm/history/dist/manifestPages.js"), { code: "ERR_PACKAGE_PATH_NOT_EXPORTED" });
      await assert.rejects(import("@typehelm/history/dist/bundle.js"), { code: "ERR_PACKAGE_PATH_NOT_EXPORTED" });
      const api = await import("@typehelm/history");
      assert.deepEqual(Object.keys(api), [
        "HistoryError", "assertIdentifierBytes", "assertWithinLimit", "compareManifests", "compareRecordIdentity", "compareTransactionId",
        "compressHistoricalArchive", "computeMerkleRoot", "createHistoricalProviderSet", "createHistoricalRpcReader", "createMerkleAccumulator", "createMerkleProof", "createRecordIdentity", "createSqliteCheckpointStore", "createSqliteCompressionStore", "createTransactionId", "createVerificationPolicy",
        "decodeHistoricalArchive", "decodeHistoricalRecord", "decodeRecordIdentity", "decodeVerificationCheckpoint",
        "defaultVerificationLimits", "deriveRecordPosition", "encodeHistoricalArchive", "encodeHistoricalRecord", "encodeRecordIdentity",
        "equalRecordIdentity", "equalTransactionId", "reconstructHistoricalArchive", "resolveExpectedCoverage", "resolveVerificationLimits",
        "validateManifest", "validateRecordIdentity", "validateRecordPosition", "validateTransactionId",
        "validateVerificationPolicy", "verifyCheckpointedStream", "verifyHistoricalArchive", "verifyHistoricalRecord", "verifyHistoricalStream", "verifyMerkleProof", "verifyTransactionSignatures"
      ]);
      const hash = "1".repeat(32);
      const reader = api.createHistoricalRpcReader({
        getGenesisHash: () => ({ send: async () => hash }),
        getSlot: () => ({ send: async () => 8n }),
        getBlock: () => ({ send: async () => null }),
      }, { expectedGenesisHash: hash, sourceId: "offline" });
      assert.equal((await reader.readSlot(8n)).status, "unavailable");
      const providerSet=api.createHistoricalProviderSet(new Map([[reader,"group"]]));
      const input = {
        genesisHash: hash, programId: hash, slot: 8n, blockHash: hash, transactionIndex: 0, instructionPath: [],
        transactionId: api.createTransactionId({ transactionVersion: "legacy", scheme: "ed25519", bytes: new Uint8Array(64) }),
      };
      const record = api.createRecordIdentity(input);
      api.validateRecordIdentity(record);
      assert.ok(api.compareRecordIdentity(record, api.createRecordIdentity({ ...input, slot: 10n })) < 0);
      assert.deepEqual(api.encodeRecordIdentity(record), api.encodeRecordIdentity(structuredClone(record)));
      const frame = api.encodeHistoricalRecord({ schemaVersion: 1, identity: record, transactionBytes: Uint8Array.of(0, 255) });
      const restored = api.decodeHistoricalRecord(frame);
      assert.ok(api.equalRecordIdentity(restored.identity, api.decodeRecordIdentity(api.encodeRecordIdentity(record))));
      assert.deepEqual(api.encodeHistoricalRecord(restored), frame);
      const manifest = api.validateManifest({
        schemaVersion: 1, manifestRef: "fixture", expectedRecords: 1n,
        scope: { genesisHash: hash, programId: hash, commitment: "finalized", startSlot: 8n, endSlotExclusive: 9n, orderingVersion: 1, filterVersion: 1 },
        ranges: [{status: "missing", startSlot: 8n, endSlotExclusive: 9n, evidenceRef: "fixture:block",
          blocks: [{slot: 8n, blockHash: hash, parentSlot: 7n, previousBlockhash: "1".repeat(31) + "2", expectedRecords: 1n, identities: [record]}]}]
      });
      assert.equal(api.resolveExpectedCoverage(manifest).status, "unknown");
      const policy = api.createVerificationPolicy(manifest.scope);
      const expectedRoot = await api.computeMerkleRoot([], { treeId: "standalone", scope: policy.scope });
      const optionsForRebuild = await reconstruction.validateReconstructionOptions({
        schemaVersion: 1, policy, expectedRoot, catalogDigest: null, manifestDigest: null,
      });
      assert.deepEqual(optionsForRebuild.expectedRoot, expectedRoot);
      assert.throws(() => reconstruction.assertReconstructionLimit("maxArchiveParts", 10001), api.HistoryError);
      const verification = await api.verifyHistoricalRecord(restored, policy);
      assert.equal(verification.dependency, "blocked");
      assert.equal(verification.structure, "invalid");
      const multi=await api.verifyHistoricalRecord(restored,policy,{providerSet,observations:await providerSet.readSlot(8n)});
      assert.equal(multi.sourceReport.providers[0].status,"unavailable");
      const stream = api.verifyHistoricalStream([frame], policy);
      const batch = (await stream.next()).value;
      assert.equal(batch.byteLength, frame.length);
      assert.deepEqual(batch.results[0].result, verification);
      assert.equal((await stream.next()).done, true);
      const resolved = api.resolveExpectedCoverage(manifest, candidate => candidate === manifest);
      const coverage = await import("@typehelm/history/coverage");
      const tracker = coverage.createCoverage(resolved);
      const gaps = coverage.getMissingIntervals(tracker);
      assert.equal(coverage.MissingIntervals.fromJSON(gaps.toJSON()).contains(0n), true);
      assert.equal(coverage.bitmapCapacity, 65536);
      const bits = coverage.getMissingBitmap(tracker, 0n);
      assert.equal(coverage.PackedBitmap.fromBytes(bits.toBytes(), 1).has(0), true);
      const claim = await coverage.markRetrieved(tracker, frame);
      const layout = new coverage.CoveragePartitions(resolved, 2);
      const recovery = await import("@typehelm/history/recovery");
      assert.equal(typeof recovery.createPagedCoverage, "function");
      assert.equal(typeof recovery.createPagedRecoverySession, "function");
      assert.equal(typeof recovery.resumePagedRecovery, "function");
      assert.equal(typeof recovery.reclaimPagedCheckpoints, "function");
      await assert.rejects(import("@typehelm/history/dist/findingPage.js"), { code: "ERR_PACKAGE_PATH_NOT_EXPORTED" });
      const fragments = [frame.subarray(0, 2), frame.subarray(2)];
      const decoded = await recovery.readHistoricalRecords(fragments).next();
      assert.deepEqual(decoded.value, restored);
      const incremental = recovery.verifyHistoricalChunks(fragments, policy, {limits: recovery.streamingProfiles[128]});
      assert.deepEqual((await incremental.next()).value, batch);
      assert.equal((await incremental.next()).done, true);
      const optionalNode = await import("@typehelm/history/node");
      assert.deepEqual(Object.keys(optionalNode),["createFilesystemCoverageStore","createFilesystemPagedStore"]);
      assert.equal(recovery.createFilesystemCoverageStore, undefined);
      const cursorOptions = { partitionCount: 2, partitionId: 0, evidenceRef: "fixture" };
      const recoveryOptions = {...cursorOptions, store: recovery.createMemoryCoverageStore()};
      const session = await recovery.createRecoverySession(resolved, recoveryOptions);
      const outcome = await session.processBatch(() => frame);
      assert.equal(outcome.results[0].status.dependency, "blocked");
      const savedHead = await session.commitProgress();
      const coordination = {...cursorOptions,store:recovery.createMemoryCoverageStore()};
      const coordinator = await reconstruction.createReconstructionCoordinator(resolved,coordination);
      await coordinator.processPartition(0,[frame]);
      const progress = await coordinator.commitReconstructionProgress();
      assert.equal(progress.heads[0].digest,savedHead.digest);
      coordinator.close();
      const restarted = await reconstruction.resumeReconstruction(resolved,coordination,progress.digest);
      assert.deepEqual(restarted.getGlobalCoverage(),progress.coverage);
      restarted.close();
      const manifestBytes = reconstruction.encodeCoverageManifest(manifest);
      const reopened = reconstruction.decodeCoverageManifest(manifestBytes);
      assert.equal(api.compareManifests(manifest, reopened), "identical");
      assert.equal(await reconstruction.computeManifestDigest(reopened), savedHead.cursor.manifestDigest);
      const objects = new Map();
      const packedIndex = await reconstruction.writePagedManifest(reopened, (key, bytes) => { objects.set(key, bytes); });
      const paged = await reconstruction.openPagedManifest(packedIndex.index, packedIndex.indexSha256, key => objects.get(key));
      assert.equal(paged.manifestDigest, savedHead.cursor.manifestDigest);
      const pagedClaim = await reconstruction.resolveRecordPosition(paged.coverage, record);
      assert.equal(pagedClaim.position, 0n);
      assert.ok(api.equalRecordIdentity(record, await reconstruction.resolveRecordIdentity(paged.coverage, pagedClaim)));
      const sharded = await reconstruction.writeManifestDirectory(reopened, (key, bytes) => { objects.set(key, bytes); });
      const directory = await reconstruction.openManifestDirectory(sharded.index, sharded.indexSha256, key => objects.get(key));
      assert.equal(directory.manifestDigest, paged.manifestDigest);
      assert.deepEqual(await reconstruction.resolveRecordPosition(directory.coverage, record), pagedClaim);
      await assert.rejects(import("@typehelm/history/dist/directoryReader.js"), {code:"ERR_PACKAGE_PATH_NOT_EXPORTED"});
      const filePin = Buffer.from(await crypto.subtle.digest("SHA-256", manifestBytes)).toString("hex");
      assert.equal(api.compareManifests(manifest, await reconstruction.verifyManifestPin(manifestBytes, filePin)), "identical");
      await assert.rejects(import("@typehelm/history/dist/portableManifest.js"), {code:"ERR_PACKAGE_PATH_NOT_EXPORTED"});
      session.close();
      const resumed = await recovery.resumeRecovery(resolved, recoveryOptions, h => h.digest === savedHead.digest);
      assert.deepEqual([...resumed.listMissingRanges()], [{start:0n,endExclusive:1n}]);
      assert.equal((await resumed.processBatch([frame])).results[0].duplicate, true);
      assert.equal(resumed.getRecoverySummary().dirty, false);
      resumed.close();
      await assert.rejects(import("@typehelm/history/dist/recoverySession.js"), {code:"ERR_PACKAGE_PATH_NOT_EXPORTED"});
      const cursor = await recovery.createCoverageCursor(tracker, cursorOptions);
      const snapshots = recovery.createMemoryCoverageStore();
      const manager = new recovery.CoveragePersistence(tracker,cursorOptions,snapshots);
      const published = await (await manager.begin(null)).commit();
      const fresh = coverage.createCoverage(resolved);
      const restoredHead = await new recovery.CoveragePersistence(fresh,cursorOptions,snapshots).recover(head=>head.digest===published.digest);
      assert.equal(restoredHead.cursor.operationId,cursor.operationId);
      assert.equal(coverage.getCoverageSummary(fresh).retrievedRecords,1n);
      await assert.rejects(import("@typehelm/history/dist/adapters/filesystem.js"), {code:"ERR_PACKAGE_PATH_NOT_EXPORTED"});
      assert.equal(cursor.nextPosition, 0n);
      assert.equal(cursor.highestObservedPosition, 0n);
      assert.deepEqual(await recovery.resumeCoverageCursor(tracker, cursorOptions, structuredClone(cursor)), cursor);
      await assert.rejects(import("@typehelm/history/dist/coverageState.js"), {code:"ERR_PACKAGE_PATH_NOT_EXPORTED"});
      await assert.rejects(import("@typehelm/history/dist/cursor.js"), {code:"ERR_PACKAGE_PATH_NOT_EXPORTED"});
      const location = layout.locate(claim);
      assert.deepEqual(location, {partitionId:0,segmentIndex:0n,offset:0});
      const original = await layout.read(location.partitionId, location.segmentIndex);
      const positions = original.toBitmap();
      positions.remove(location.offset);
      assert.equal(layout.update(original, positions).representation, "empty");
      assert.equal(layout.partition(1).segmentCount, 0n);
      await assert.rejects(import("@typehelm/history/dist/segments.js"), {code:"ERR_PACKAGE_PATH_NOT_EXPORTED"});
      await assert.rejects(import("@typehelm/history/dist/partitions.js"), {code:"ERR_PACKAGE_PATH_NOT_EXPORTED"});
      assert.equal(coverage.getMissingIntervals(tracker).count(), 0n);
      assert.equal(coverage.getMissingBitmap(tracker, 0n).count(), 0);
      assert.equal(bits.count(), 1);
      assert.equal(gaps.count(), 1n);
      await assert.rejects(import("@typehelm/history/dist/intervals.js"), {code:"ERR_PACKAGE_PATH_NOT_EXPORTED"});
      await assert.rejects(import("@typehelm/history/dist/bitmap.js"), {code:"ERR_PACKAGE_PATH_NOT_EXPORTED"});
      const checked = await api.verifyHistoricalRecord(restored, tracker.policy, {position:{coverage:tracker.expected,claim}});
      assert.equal(coverage.applyVerificationResult(tracker, claim, checked).record, "retrieved");
      assert.equal(coverage.isCoverageComplete(tracker), false);
      assert.equal(coverage.getCoverageSummary(tracker).retrievedRecords, 1n);
      assert.equal(coverage.markVerified, undefined);
      await assert.rejects(import("@typehelm/history/dist/coverageBinding.js"), {code:"ERR_PACKAGE_PATH_NOT_EXPORTED"});
      const merkleOptions={treeId:"offline",scope:manifest.scope,coverage:resolved};
      const root=await api.computeMerkleRoot([frame],merkleOptions);
      const portableFiles = new Map([["manifest.json",manifestBytes]]);
      const bundleSource = {seekable:false,readFile:key=>portableFiles.get(key)??null,openPart:()=>api.encodeHistoricalArchive([frame],merkleOptions)};
      const bundleOutput=await reconstruction.createArchiveCatalog(bundleSource,{manifestKind:"inline",partCount:1,treeId:"offline"});
      portableFiles.set("catalog.json",bundleOutput.bytes);
      const bundleResult=await reconstruction.verifyArchiveBundle(bundleSource,{schemaVersion:1,policy,expectedRoot:root,
        manifestDigest:savedHead.cursor.manifestDigest,catalogDigest:bundleOutput.catalogDigest});
      assert.deepEqual(bundleResult.root,root);
      let importedBatch;
      const archiveStore={load:()=>null, readFrame:i=>importedBatch.frames[Number(i)]??null,
        commit:batch=>{importedBatch=batch;return "committed";},publish:()=>"committed"};
      const importedResult=await reconstruction.importHistoricalArchive(bundleSource,root,merkleOptions,archiveStore);
      assert.equal(importedResult.status,"published");
      assert.equal((await reconstruction.decodeImportCheckpoint(importedBatch.bytes)).digest,importedResult.checkpoint.digest);
      const globalSource={coverage:resolved,archive:{
        load:()=>({published:true,bytes:importedBatch.bytes}),readFrame:i=>i===0n?frame:null
      }};
      const globalPins={schemaVersion:1,policy,expectedRoot:root,manifestDigest:savedHead.cursor.manifestDigest,catalogDigest:null};
      const rebuilt=await reconstruction.reconstructGlobalMerkle(globalSource,globalPins);
      const exported=await reconstruction.exportReconstructionReceipt(globalSource,globalPins,{observerRef:"observer",evidenceRef:"archive"});
      const wire=await reconstruction.encodeReconstructionReceipt(exported);
      assert.equal((await reconstruction.compareReconstructionReceipts(wire,exported)).status,"incomplete");
      assert.equal(reconstruction.compareReconstructionRoots(root,root).status,"matched");
      const observation={source:globalSource,pins:globalPins,receipt:wire};
      assert.equal((await reconstruction.listReconstructionDifferences(observation,observation)).totalDifferences,0n);
      await assert.rejects(import("@typehelm/history/dist/discrepancies.js"),{code:"ERR_PACKAGE_PATH_NOT_EXPORTED"});
      assert.equal((await reconstruction.verifyReconstructionReceipt(wire,globalPins,globalSource)).localSummary.status,"reconstructed");
      assert.equal(rebuilt.status,"reconstructed");
      assert.deepEqual(rebuilt.root,root);
      const globalProof=await reconstruction.createReconstructionProof(globalSource,globalPins,0n);
      assert.equal(await api.verifyMerkleProof(frame,globalProof,root,merkleOptions),true);
      await assert.rejects(import("@typehelm/history/dist/orderedFrames.js"),{code:"ERR_PACKAGE_PATH_NOT_EXPORTED"});
      await assert.rejects(import("@typehelm/history/dist/importCheckpoint.js"),{code:"ERR_PACKAGE_PATH_NOT_EXPORTED"});
      const proof=await api.createMerkleProof([restored],0n,merkleOptions);
      assert.equal(await api.verifyMerkleProof(frame,proof,root,merkleOptions),true);
      const archive=await api.decodeHistoricalArchive(api.encodeHistoricalArchive([frame],merkleOptions),root,merkleOptions);
      assert.deepEqual(api.encodeHistoricalRecord(archive.records[0]),frame);
      assert.equal(archive.archiveIntegrity,"matched");
      const packed=api.encodeHistoricalArchive([frame],{...merkleOptions,compression:"prefix-rle"});
      assert.deepEqual((await api.verifyHistoricalArchive(packed,root,merkleOptions)).root,root);
      let head = null;
      const options = {
        partitionId:"test",sourceRef:"offline",coverage:resolved,
        store:{load:()=>head, commit: change => { head = change.checkpoint; return "committed"; }}
      };
      const checkpointed = api.verifyCheckpointedStream(()=>[frame],policy,options);
      const saved = (await checkpointed.next()).value;
      assert.equal(saved.cursor.nextIndex,1n);
      assert.equal((await api.decodeVerificationCheckpoint(head)).operationId,saved.cursor.operationId);
      assert.equal((await api.verifyCheckpointedStream(()=>[frame],policy,options).next()).done,true);
      api.validateRecordPosition(resolved, restored.identity, { manifestRef: "fixture", position: 0n });
      api.assertWithinLimit("maxBatchRecords", 1, api.resolveVerificationLimits({ maxBatchRecords: 1 }));
      await assert.rejects(import("@typehelm/history/dist/limits.js"), { code: "ERR_PACKAGE_PATH_NOT_EXPORTED" });
    `,
      ],
      { cwd, env, encoding: "utf8", timeout: 10000 },
    );
    expect(result).toBe("");
    expect(readdirSync(cwd, { recursive: true })).toEqual(before);
    writeFileSync(
      join(cwd, "consumer.mts"),
      `
      import { createRecordIdentity, compareRecordIdentity, encodeRecordIdentity, validateRecordIdentity,
        encodeHistoricalRecord, decodeHistoricalRecord, decodeRecordIdentity, type HistoricalRecord,
        validateManifest, resolveExpectedCoverage, deriveRecordPosition, type RecordPosition, type CoverageManifest,
        createHistoricalRpcReader, createHistoricalProviderSet, type HistoricalRpc, type HistoricalSlot,
        createVerificationPolicy, verifyHistoricalRecord, verifyHistoricalStream, type VerificationBatch, type VerificationResult,
        verifyCheckpointedStream, type CheckpointStore, type CommittedVerificationBatch,
        createMerkleAccumulator, createMerkleProof, verifyMerkleProof, type MerkleOptions, type MerkleProof, type MerkleRoot,
        encodeHistoricalArchive, verifyHistoricalArchive, type ArchiveSource, type VerifiedArchive,
        resolveVerificationLimits, type CoverageExpectation, type VerificationLimits, type RecordIdentityInput } from "@typehelm/history";
      import {createCoverage,markRetrieved,applyVerificationResult,type CoverageStatus,
        MissingIntervals,getMissingIntervals,type PositionInterval,PackedBitmap,getMissingBitmap,bitmapCapacity,
        CoveragePartitions,type CoverageSegment,type PartitionInfo,type SegmentAddress,type SegmentRepresentation,
        type SegmentSnapshot,type SegmentStore} from "@typehelm/history/coverage";
      import { validateReconstructionOptions, resolveReconstructionLimits, assertReconstructionBudget,
        encodeCoverageManifest, decodeCoverageManifest, computeManifestDigest, verifyManifestPin,
        createArchiveCatalog, decodeArchiveCatalog, verifyArchiveBundle, reconstructArchiveBundle,
        importArchiveBundle, importHistoricalArchive, decodeImportCheckpoint,type ImportCheckpoint,type ReconstructionStore,type ArchiveImportResult,
        createReconstructionCoordinator, resumeReconstruction, type ReconstructionCoordinator, type ReconstructionProgress,
        exportReconstructionReceipt,encodeReconstructionReceipt,verifyReconstructionReceipt,type PortableReconstructionReceipt,type ReceiptVerification,
        compareReconstructionReceipts,compareReconstructionRoots,comparePartitionSummaries,listReconstructionDifferences,type DifferenceReport,type ReconstructionComparison,
        reconstructGlobalMerkle, createReconstructionProof, type GlobalMerkleSource, type GlobalMerkleResult, type GlobalMerkleCheckpoint, type SavedGlobalFrontier,
        type CoordinatorOptions, type GlobalCoverage, type PartitionHead, type PartitionSnapshot, type PartitionResult,
        type ArchiveBundleSource, type ArchiveCatalog, type BundleSink, type VerifiedBundle,
        openPagedManifest, writePagedManifest, resolveRecordPosition, resolveRecordIdentity, type ManifestPageReader, type ManifestPageWriter, type PagedManifest,
        type ReconstructionOptions, type ReconstructionSource, type ReconstructionStatus, type ReconstructionSummary,
        type ReconstructionLimits, type ReconstructionCheckpoint, type ReconstructionReceipt } from "@typehelm/history/reconstruction";
      declare const input: RecordIdentityInput, imported: unknown;
      import { createCoverageCursor, resumeCoverageCursor, type CoverageCursor, type CoverageCursorOptions,
        createRecoverySession, resumeRecovery, type RecoverySession, type RecoveryOptions, type RecoveryReader,
        type RecoverySummary, type RecoveryBatch, type RecoveryResult,
        type CursorBatch, type CursorExtensions, readHistoricalRecords, verifyHistoricalChunks, streamingProfiles,
        type HistoricalChunks, type ChunkReadOptions, type ChunkVerificationOptions } from "@typehelm/history/recovery";
      declare const rpc: HistoricalRpc;
      const reader = createHistoricalRpcReader(rpc, {expectedGenesisHash: input.genesisHash, sourceId: "offline"});
      const providerSet=createHistoricalProviderSet(new Map([[reader,"group"]]));
      const observations:readonly HistoricalSlot[]=await providerSet.readSlot(8n);
      const slots: AsyncIterable<HistoricalSlot> = reader.readRange(0n, 10n);
      validateRecordIdentity(imported);
      const keys: Uint8Array[] = [createRecordIdentity(input), imported].sort(compareRecordIdentity).map(id => encodeRecordIdentity(id));
      const record: HistoricalRecord = { schemaVersion: 1, identity: decodeRecordIdentity(keys[0]), transactionBytes: Uint8Array.of(1) };
      const restored: HistoricalRecord = decodeHistoricalRecord(encodeHistoricalRecord(record));
      declare const rawManifest: unknown, approve: (snapshot: CoverageManifest) => boolean;
      const manifest = validateManifest(rawManifest);
      const portable: Uint8Array = encodeCoverageManifest(manifest);
      const fingerprint: string = await computeManifestDigest(decodeCoverageManifest(portable));
      declare const manifestSha256: string;
      const pinnedManifest: CoverageManifest = await verifyManifestPin(portable, manifestSha256);
      declare const read: ManifestPageReader, write: ManifestPageWriter;
      const index = await writePagedManifest(pinnedManifest, write, {pageSize: 2});
      const paged: PagedManifest = await openPagedManifest(index.index, manifestSha256, read);
      const opts: MerkleOptions = {treeId:"offline",scope:manifest.scope};
      const tree = createMerkleAccumulator(opts);
      await tree.append(record);
      const root: MerkleRoot = await tree.root();
      const reconstruction: ReconstructionOptions = {
        schemaVersion:1, expectedRoot:root, policy:createVerificationPolicy(manifest.scope), catalogDigest:null, manifestDigest:null,
      };
      const resolvedOptions = await validateReconstructionOptions(reconstruction);
      declare const bundleFiles:ArchiveBundleSource, bundleSink:BundleSink;
      const produced=await createArchiveCatalog(bundleFiles,{treeId:"tree",manifestKind:"paged",partCount:1});
      const catalog:ArchiveCatalog=await decodeArchiveCatalog(produced.bytes,produced.catalogDigest);
      const checkedBundle:VerifiedBundle=await verifyArchiveBundle(bundleFiles,resolvedOptions);
      declare const archiveStore:ReconstructionStore;
      const importedBundle:ArchiveImportResult=await importArchiveBundle(bundleFiles,resolvedOptions,archiveStore);
      const originalFrames:GlobalMerkleSource={archive:archiveStore,coverage:paged.coverage};
      const globalReplay:GlobalMerkleResult=await reconstructGlobalMerkle(originalFrames,resolvedOptions);
      const frontier:GlobalMerkleCheckpoint=globalReplay.checkpoint;
      const resumeGlobal:SavedGlobalFrontier={bytes:globalReplay.bytes,digest:frontier.digest};
      await reconstructGlobalMerkle(originalFrames,resolvedOptions,{resume:resumeGlobal});
      await createReconstructionProof(originalFrames,resolvedOptions,0n);
      const exported:PortableReconstructionReceipt=await exportReconstructionReceipt(originalFrames,resolvedOptions,{observerRef:"o",evidenceRef:"e"});
      const matched:ReceiptVerification=await verifyReconstructionReceipt(await encodeReconstructionReceipt(exported),resolvedOptions,originalFrames);
      const comparison:ReconstructionComparison=await compareReconstructionReceipts([exported,matched.receipt]);
      const differenceReport:DifferenceReport=await listReconstructionDifferences(exported,matched.receipt);
      compareReconstructionRoots(exported.summary.root,matched.receipt.summary.root);
      const importHead:ImportCheckpoint=await decodeImportCheckpoint(portable);
      await importHistoricalArchive(bundleFiles,root,opts,archiveStore,{expectedDigest:importHead.digest});
      await reconstructArchiveBundle(bundleFiles,resolvedOptions,bundleSink);
      const caps: ReconstructionLimits = resolveReconstructionLimits({maxActiveImports:1});
      assertReconstructionBudget({catalogBytes:0, manifestPageBytes:[], importBytes:[1n], pendingBatchBytes:[], receiptBytes:0, otherBytes:0},
        caps, resolvedOptions.verificationLimits);
      const source: ReconstructionSource = {seekable:false,openPart:()=>[encodeHistoricalRecord(record)]};
      declare const receipt: ReconstructionReceipt;
      const snapshot: ReconstructionSummary = receipt.summary;
      const lifecycle: ReconstructionStatus = snapshot.status;
      const checkpoint: ReconstructionCheckpoint | null = snapshot.checkpoint;
      const chunks: ArchiveSource = encodeHistoricalArchive([record],{...opts,compression:"prefix-rle",maxExpansionRatio:64});
      const archive: VerifiedArchive = await verifyHistoricalArchive(chunks,root,opts);
      const proof: MerkleProof = await createMerkleProof([record],0n,opts);
      const member: boolean = await verifyMerkleProof(restored,proof,root,opts);
      const batches: AsyncIterable<VerificationBatch> = verifyHistoricalStream([record], createVerificationPolicy(manifest.scope));
      const pieces: HistoricalChunks = [encodeHistoricalRecord(record)];
      const settings: ChunkReadOptions = {limits: streamingProfiles[256]};
      const decodedRows: AsyncIterable<HistoricalRecord> = readHistoricalRecords(pieces, settings);
      const scan: ChunkVerificationOptions = {...settings, providerSet, observations};
      const incremental: AsyncIterable<VerificationBatch> = verifyHistoricalChunks(pieces, createVerificationPolicy(manifest.scope), scan);
      declare const store: CheckpointStore;
      const saved: AsyncIterable<CommittedVerificationBatch> = verifyCheckpointedStream(cursor => [record], createVerificationPolicy(manifest.scope),
        {partitionId:"test",sourceRef:"archive",store});
      const verification: VerificationResult = await verifyHistoricalRecord(record, createVerificationPolicy(manifest.scope),
        {trustedReaders: new Map([[reader,"a"]]), observations: [await reader.readSlot(10n)]});
      const position: RecordPosition = deriveRecordPosition(resolveExpectedCoverage(manifest, approve), record.identity);
      const pagePosition: RecordPosition = await resolveRecordPosition(paged.coverage, await resolveRecordIdentity(paged.coverage, position));
      const tracker = createCoverage(resolveExpectedCoverage(manifest, approve));
      const extensions: CursorExtensions = {schemaVersion: 1, archiveFrameRef: "archive"};
      const cursorOptions: CoverageCursorOptions = { partitionCount: 10, partitionId: 1, evidenceRef: "test", extensions };
      const head: CoverageCursor = await createCoverageCursor(tracker, cursorOptions);
      const { CoveragePersistence,createMemoryCoverageStore }=await import("@typehelm/history/recovery");
      const recoveryOptions: RecoveryOptions = {...cursorOptions,store:createMemoryCoverageStore()};
      const partitions:CoordinatorOptions=recoveryOptions;
      const coordinated:ReconstructionCoordinator=await createReconstructionCoordinator(tracker.expected,partitions);
      const partitionResult:PartitionResult=await coordinated.processPartition(0,[record]);
      const globalProgress:ReconstructionProgress=await coordinated.commitReconstructionProgress();
      const globalStatus:GlobalCoverage=globalProgress.coverage;
      const references:readonly PartitionHead[]=globalProgress.heads;
      await resumeReconstruction(tracker.expected,partitions,(s:PartitionSnapshot)=>s.digest===globalProgress.digest);
      const session: RecoverySession = await createRecoverySession(tracker.expected,recoveryOptions);
      const retrieve: RecoveryReader = position => ({record,position,observations});
      const work: RecoveryBatch = await session.processBatch(retrieve);
      const outcome: RecoveryResult = work.results[0];
      const summary: RecoverySummary = session.getRecoverySummary();
      const pendingRanges: Iterable<PositionInterval> = session.listMissingRanges();
      const pin = await session.commitProgress();
      session.close();
      const restarted: RecoverySession = await resumeRecovery(tracker.expected,recoveryOptions,h=>h.digest===pin.digest);
      restarted.close();
      const { createFilesystemCoverageStore }=await import("@typehelm/history/node");
      const persistence=new CoveragePersistence(tracker,cursorOptions,createMemoryCoverageStore());
      const candidate=await persistence.begin(await persistence.load());
      const durable=new CoveragePersistence(tracker,cursorOptions,createFilesystemCoverageStore("fixture"));
      await durable.recover(saved=>saved.digest===candidate.checkpoint.digest);
      const next: CursorBatch | null = (await resumeCoverageCursor(tracker, cursorOptions, head)).batch;
      const gaps: MissingIntervals = getMissingIntervals(tracker);
      const bits: PackedBitmap = getMissingBitmap(tracker, 0n);
      const all = new PackedBitmap(bitmapCapacity);
      all.addRange(0, bitmapCapacity);
      const offsets: Iterable<number> = bits.intersection(PackedBitmap.fromBytes(bits.toBytes(), bits.validPositions)).iterate();
      const runs: Iterable<readonly PositionInterval[]> = gaps.iterate(1);
      const remaining: bigint = gaps.difference(MissingIntervals.fromJSON([])).count();
      const claim = await markRetrieved(tracker, record);
      declare const segmentStore: SegmentStore;
      const layout = new CoveragePartitions(tracker.expected, 10, {store:segmentStore});
      const {partitionId,segmentIndex,offset} = layout.locate(claim);
      const info: PartitionInfo = layout.partition(partitionId);
      const segment: CoverageSegment = await layout.read(partitionId,segmentIndex);
      const address: SegmentAddress = segment;
      const savedSegment: SegmentSnapshot = segment.snapshot();
      const format: SegmentRepresentation = savedSegment.representation;
      const pending = segment.toBitmap();
      pending.remove(offset);
      await layout.commit(layout.update(segment,pending,"interval"));
      const report = await verifyHistoricalRecord(record, tracker.policy, {position:{coverage:tracker.expected,claim}});
      const status: CoverageStatus = applyVerificationResult(tracker, claim, report);
      const limits: VerificationLimits = resolveVerificationLimits();
      declare const expected: CoverageExpectation;
      if (expected.status === "known") { const count: bigint = expected.expectedRecords; }
    `,
    );
    const compiler = createRequire(import.meta.url).resolve("typescript/bin/tsc");
    writeFileSync(
      join(cwd, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: { noEmit: true, strict: true, module: "NodeNext", target: "ES2022", lib: ["ES2022"], types: [] },
        files: ["consumer.mts"],
      }),
    );
    execFileSync(process.execPath, [compiler, "-p", "."], { cwd, env, timeout: 20000 });
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
