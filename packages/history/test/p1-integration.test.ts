import { expect, it } from "vitest";
import {
  computeMerkleRoot,
  createHistoricalProviderSet,
  createHistoricalRpcReader,
  decodeHistoricalArchive,
  encodeHistoricalArchive,
  encodeHistoricalRecord,
  resolveExpectedCoverage,
  validateManifest,
  verifyHistoricalRecord,
  type HistoricalSlot,
  type HistoricalRecord,
} from "../src/index.js";
import {
  applyVerificationResult,
  CoveragePartitions,
  createCoverage,
  getCoverageStatus,
  getCoverageSummary,
  getMissingIntervals,
  markRetrieved,
  MissingIntervals,
  PackedBitmap,
  type SegmentSnapshot,
  type SegmentStore,
} from "../src/coverage.js";
import { createMemoryCoverageStore, createRecoverySession, readHistoricalRecords, resumeRecovery, verifyHistoricalChunks } from "../src/recoveryApi.js";
import { accepted, at, countedWindow, error, hash, range, reader, row, scope } from "./coverage-fixture.js";
import { cursorOptions } from "./cursor-fixture.js";

function providers(records: HistoricalRecord[], second = (): unknown => ({ err: null })) {
  return createHistoricalProviderSet(
    new Map([
      [reader("a", records), "first"],
      [reader("b", records, second), "second"],
    ]),
  );
}

it.each(["not-finalized", "null", "pruned"] as const)("C • preserves %s responses across chunk verification and a recovery restart", async (reason) => {
  const record = row(0);
  const expected = accepted([record]);
  let online = false;
  const lagging = createHistoricalRpcReader(
    {
      getGenesisHash: () => ({ send: async () => scope.genesisHash }),
      getSlot: () => ({ send: async () => (!online && reason === "not-finalized" ? 9n : 10n) }),
      getBlock: () => ({
        send: async () => {
          if (!online) {
            if (reason === "pruned") throw Object.assign(new Error("pruned"), { code: -32001 });
            return null;
          }
          return {
            blockhash: hash(10),
            parentSlot: 9n,
            previousBlockhash: hash(9),
            transactions: [{ version: "legacy", transaction: [Buffer.from(record.transactionBytes).toString("base64"), "base64"], meta: { err: null } }],
          };
        },
      }),
    },
    { sourceId: "b", expectedGenesisHash: scope.genesisHash, limits: { maxBatchRecords: reason === "pruned" ? 1 : 2 } },
  );
  const providerSet = createHistoricalProviderSet(
    new Map([
      [reader("a", [record]), "one"],
      [lagging, "two"],
    ]),
  );
  const observations = await providerSet.readSlot(10n);
  const tracker = createCoverage(expected, { providerSet });
  const frame = encodeHistoricalRecord(record);
  const chunks = (snapshot: readonly HistoricalSlot[]) =>
    verifyHistoricalChunks([frame.subarray(0, 3), frame.subarray(3)], tracker.policy, { coverage: tracker.expected, observations: snapshot });
  const batch = await chunks(observations).next();
  if (batch.done) throw new Error("Missing verification batch");
  const finding = batch.value.results[0]!.result;
  expect(finding.dependency).toBe("blocked");
  expect(finding.sourceReport?.providers[1]).toMatchObject({ status: reason === "not-finalized" ? "unknown" : "unavailable", reason });
  expect(() => chunks([observations[0]!, structuredClone(observations[1]!)])).toThrowError(error("INVALID_RECORD"));
  await expect(chunks([...observations]).next()).rejects.toThrowError(error("MISSING_EVIDENCE"));
  const options = { ...cursorOptions, providerSet, store: createMemoryCoverageStore() };
  const session = await createRecoverySession(expected, options);
  const initial = await session.processBatch([{ record, observations }]);
  expect(initial.results[0]!.result).toEqual(finding);
  const head = await session.commitProgress();
  expect(head.cursor.complete).toBe(false);
  session.close();
  online = true;
  const restored = await resumeRecovery(expected, options, (h) => h.digest === head.digest);
  const retry = await restored.processBatch(async () => ({ record, observations: await providerSet.readSlot(10n) }));
  expect(retry.results[0]).toMatchObject({ operationId: initial.results[0]!.operationId, duplicate: false, status: { dependency: "ready" } });
  expect((await restored.commitProgress()).cursor.complete).toBe(true);
  restored.close();
});

it.each(["unknown", "unavailable"] as const)("C • keeps the %s slot unresolved even with a verified prefix and a proven empty suffix", async (status) => {
  const records = [row(0)];
  const input = {
    schemaVersion: 1,
    manifestRef: "mixed",
    scope: { ...scope, endSlotExclusive: 13n },
    expectedRecords: null,
    ranges: [range(10, "available", 1n, records), { startSlot: 11n, endSlotExclusive: 12n, status }, range(12, "verified-empty", 0n)],
  };
  const expected = resolveExpectedCoverage(validateManifest(input), () => true);
  const providerSet = providers(records);
  const tracker = createCoverage(expected, { providerSet });
  const record = records[0]!;
  const claim = await markRetrieved(tracker, record);
  const result = await verifyHistoricalRecord(record, tracker.policy, {
    position: { coverage: tracker.expected, claim },
    observations: await providerSet.readSlot(10n),
  });
  applyVerificationResult(tracker, claim, result);
  expect(getCoverageStatus(tracker, { slot: 11n }).availability).toBe(status);
  expect(getCoverageStatus(tracker, { slot: 12n }).availability).toBe("verified-empty");
  expect(getCoverageSummary(tracker)).toMatchObject({ knownRecords: 1n, readyRecords: 1n, missingRecords: 0n, expectedRecords: null, complete: false });
  expect(() => getMissingIntervals(tracker)).toThrowError(error("MISSING_EVIDENCE"));
  expect(() => validateManifest({ ...input, expectedRecords: 1n })).toThrowError(error("INVALID_MANIFEST"));
  await expect(createRecoverySession(expected, { ...cursorOptions, providerSet, store: createMemoryCoverageStore() })).rejects.toThrowError(
    error("MISSING_EVIDENCE"),
  );
});

it("D • preserves operation IDs, counts and the final cursor across seeded order, compression, replay and different restart points", async () => {
  const records = Array.from({ length: 37 }, (_, i) => row(i));
  const expected = accepted(records);
  const tree = { treeId: "replay", scope, coverage: expected };
  const root = await computeMerkleRoot(records, tree);
  const providerSet = providers(records);
  const observations = await providerSet.readSlot(10n);
  const ids = new Map<bigint, string>();
  async function run(seed: number, restartEvery: number, compression: "none" | "prefix-rle") {
    const config = { ...tree, compression };
    const archive = await decodeHistoricalArchive(encodeHistoricalArchive(records, config), root, config);
    expect(archive.root).toEqual(root);
    const inputs = [...archive.records];
    for (let i = inputs.length - 1; i > 0; i--) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      const j = seed % (i + 1);
      [inputs[i], inputs[j]] = [inputs[j]!, inputs[i]!];
    }
    const options = { ...cursorOptions, providerSet, store: createMemoryCoverageStore() };
    let session = await createRecoverySession(expected, options);
    let batch = 0;
    while (inputs.length) {
      const items = inputs.splice(0, options.batchSize).map((record) => ({ record, observations }));
      const first = await session.processBatch(items);
      for (const outcome of first.results) {
        const p = outcome.position.position;
        if (!ids.has(p)) ids.set(p, outcome.operationId);
        expect(outcome.operationId).toBe(ids.get(p));
        expect(outcome.duplicate).toBe(false);
      }
      if (++batch % restartEvery === 0 || !inputs.length) {
        const head = await session.commitProgress();
        session.close();
        session = await resumeRecovery(expected, options, (h) => h.digest === head.digest);
      }
      const before = session.getRecoverySummary();
      for (let retry = 0; retry < 2; retry++) {
        const replay = await session.processBatch(items);
        expect(replay.results.every((r) => r.duplicate && r.status.dependency === "ready")).toBe(true);
        expect(session.getRecoverySummary()).toEqual(before);
      }
    }
    const head = await session.commitProgress();
    expect(session.getRecoverySummary()).toMatchObject({ complete: true, readyRecords: 37n, remainingRecords: 0n });
    session.close();
    return head.cursor;
  }
  const reference = await run(42, 1, "none");
  expect(ids.size).toBe(37);
  expect(await run(91, 3, "prefix-rle")).toEqual(reference);
});

it("E • blocks only the disputed position after conflicting provider evidence and a subsequent clean replay", async () => {
  const records = [row(0), row(1), row(2)];
  const expected = accepted(records);
  let conflict = false,
    index = 0;
  const providerSet = providers(records, () => ({ err: index++ % records.length === 1 && conflict ? "failed" : null }));
  const options = { ...cursorOptions, providerSet, store: createMemoryCoverageStore() };
  const bytes = Buffer.concat(records.map((record) => encodeHistoricalRecord(record)));
  async function inputs() {
    const observations = await providerSet.readSlot(10n);
    const items = [];
    for await (const record of readHistoricalRecords([bytes.subarray(0, 7), bytes.subarray(7)])) items.push({ record, observations });
    return items;
  }
  const session = await createRecoverySession(expected, options);
  await session.processBatch(await inputs());
  const complete = await session.commitProgress();
  expect(complete.cursor.complete).toBe(true);
  conflict = true;
  const report = await session.processBatch(await inputs());
  expect(report.results[1]).toMatchObject({ result: { sourceReport: { conflicts: ["execution"] } }, status: { record: "disputed", dependency: "blocked" } });
  const disputed = await session.commitProgress();
  expect(disputed.cursor.nextPosition).toBe(1n);
  session.close();
  conflict = false;
  const restored = await resumeRecovery(expected, options, (h) => h.digest === disputed.digest);
  const retry = await restored.processBatch(await inputs());
  expect(retry.results.map((r) => r.status.dependency)).toEqual(["ready", "blocked", "ready"]);
  expect([...restored.listMissingRanges()]).toEqual([{ start: 1n, endExclusive: 2n }]);
  expect(restored.getRecoverySummary()).toMatchObject({ complete: false, readyRecords: 2n, disputedRecords: 1n, remainingRecords: 1n, missingRecords: 0n });
  expect(await restored.commitProgress()).toEqual(disputed);
  restored.close();
});

it("F • maps 300M positions over 10,000 partitions and restores sparse and dense tails under cache eviction", async () => {
  const expected = countedWindow(300_000_000n);
  const snapshots = new Map<number, SegmentSnapshot>();
  const store: SegmentStore = {
    load: (address) => structuredClone(snapshots.get(address.partitionId) ?? null),
    commit(snapshot, prior) {
      if ((snapshots.get(snapshot.partitionId)?.generation ?? 0n) !== prior) return "conflict";
      snapshots.set(snapshot.partitionId, structuredClone(snapshot));
      return "committed";
    },
  };
  const settings = { store, limits: { maxActivePartitions: 1, maxActiveSegments: 1 } };
  const layout = new CoveragePartitions(expected, 10000, settings);
  const missing = new MissingIntervals();
  missing.addRange(0n, 300_000_000n);
  const selected = [0, 1, 4999, 5000, 9999];
  for (const id of selected) {
    const original = await layout.read(id, 0n);
    const start = original.startPosition;
    expect(original.validPositions).toBe(30000);
    expect(layout.locate(at(start))).toEqual({ partitionId: id, segmentIndex: 0n, offset: 0 });
    expect(layout.locate(at(start + 29999n))).toEqual({ partitionId: id, segmentIndex: 0n, offset: 29999 });
    const dense = id % 2 === 0;
    const bits = new PackedBitmap(original.validPositions);
    if (dense) {
      bits.addRange(1, 29999);
      missing.removeRange(start, start + 1n);
      missing.removeRange(start + 29999n, start + 30000n);
    } else {
      bits.add(0);
      bits.add(29999);
      missing.removeRange(start + 1n, start + 29999n);
    }
    const changed = layout.update(original, bits, dense ? "bitmap" : "sparse");
    await layout.commit(changed);
    expect(layout.stats()).toEqual({ activePartitions: 1, activeSegments: 1, dirtySegments: 0 });
  }
  expect(snapshots.size).toBe(selected.length);
  const restored = new CoveragePartitions(expected, 10000, settings);
  const ranges = MissingIntervals.fromJSON(missing.toJSON());
  expect(ranges.count()).toBe(300_000_000n - 2n * 2n - 3n * 29998n);
  for (const id of selected) {
    const segment = await restored.read(id, 0n);
    expect(segment.snapshot()).toEqual(snapshots.get(id));
    for (let i = 0; i < segment.validPositions; i++) {
      if (segment.has(i) !== ranges.contains(segment.startPosition + BigInt(i))) throw new Error("Restored offset differs from interval index");
    }
    expect(() => segment.has(30000)).toThrowError(error("INVALID_RECORD"));
  }
  expect(() => restored.locate(at(300_000_000n))).toThrowError(error("INVALID_RECORD"));
  // The retrieval cache alone can never certify a count-only manifest.
  const session = await createRecoverySession(expected, { ...cursorOptions, partitionCount: 10000, partitionId: 9999, store: createMemoryCoverageStore() });
  expect([...session.listMissingRanges()]).toEqual([{ start: 299970000n, endExclusive: 300000000n }]);
  expect(session.getRecoverySummary()).toMatchObject({ readyRecords: 0n, remainingRecords: 30000n, complete: false });
  session.close();
});
