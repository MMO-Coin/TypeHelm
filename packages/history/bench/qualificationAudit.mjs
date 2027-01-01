import assert from "node:assert/strict";
import { scope, hash } from "./measure.mjs";
import { frontier, sha, treeId, width } from "./qualificationDataset.mjs";
import {
  decodeHistoricalArchive,
  encodeHistoricalRecord,
  createHistoricalProviderSet,
  createHistoricalRpcReader,
  createVerificationPolicy,
  verifyHistoricalStream,
  validateManifest,
  resolveExpectedCoverage,
} from "../dist/index.js";
export async function audit(part, meta, bytes, profile) {
  const started = performance.now();
  assert.equal(sha(bytes), meta.sha256);
  const { records } = await decodeHistoricalArchive(
    bytes,
    { ...meta.root, leafCount: BigInt(meta.root.leafCount) },
    { scope, treeId, limits: { maxBatchRecords: width } },
  );
  const decoded = performance.now();
  const slot = BigInt(part + 1),
    window = { ...scope, startSlot: slot, endSlotExclusive: slot + 1n },
    blockHash = hash(part + 11),
    previousBlockhash = hash(part + 10),
    parentSlot = slot - 1n;
  const expectedRecords = BigInt(records.length);
  const coverage = resolveExpectedCoverage(
    validateManifest({
      schemaVersion: 1,
      manifestRef: "synthetic-" + part,
      scope: window,
      expectedRecords,
      ranges: [
        {
          status: "available",
          startSlot: slot,
          endSlotExclusive: slot + 1n,
          evidenceRef: "fixture",
          blocks: [{ slot, blockHash, parentSlot, previousBlockhash, expectedRecords, identities: records.map((r) => r.identity) }],
        },
      ],
    }),
    () => true,
  );
  const transactions = records.map((r) => ({
    version: "legacy",
    transaction: [Buffer.from(r.transactionBytes).toString("base64"), "base64"],
    meta: { err: null },
  }));
  function reader(sourceId) {
    return createHistoricalRpcReader(
      {
        getGenesisHash: () => ({ send: async () => scope.genesisHash }),
        getSlot: () => ({ send: async () => slot }),
        getBlock: () => ({ send: async () => ({ blockhash: blockHash, parentSlot, previousBlockhash, transactions }) }),
      },
      { sourceId, expectedGenesisHash: scope.genesisHash },
    );
  }
  const providerSet = createHistoricalProviderSet(
    new Map([
      [reader("a"), "group1"],
      [reader("b"), "group2"],
    ]),
  );
  const tracker = profile?.create(coverage, providerSet);
  const reading = performance.now();
  const observations = await providerSet.readSlot(slot),
    global = frontier();
  const fetched = performance.now();
  const results = [];
  let n = 0;
  for await (const batch of verifyHistoricalStream(
    records.map((record) => ({ record, observations })),
    createVerificationPolicy(window),
    { providerSet, coverage: tracker?.expected ?? coverage, limits: { maxConcurrency: 4, maxBatchRecords: 64 } },
  )) {
    for (const item of batch.results) {
      if (profile) results.push(item);
      assert.equal(item.result.dependency, "ready");
      assert.equal(item.result.signature, "valid");
      assert.equal(item.result.sourceAgreement, "agreed");
      assert.equal(item.position.position, BigInt(n));
      assert.equal(item.identity.transactionIndex, n);
      global.add(part * width + n, encodeHistoricalRecord(records[n++]));
    }
  }
  assert.equal(n, records.length);
  assert.deepEqual(global.peaks, meta.peaks);
  if (profile)
    await profile.finish(
      { decode: decoded - started, manifest: reading - decoded, providers: fetched - reading, verifyAndHash: performance.now() - fetched },
      tracker,
      records,
      results,
    );
  return n;
}
