import { expect, it } from "vitest";
import {
  createHistoricalProviderSet,
  createVerificationPolicy,
  encodeHistoricalRecord,
  verifyCheckpointedStream,
  verifyHistoricalRecord,
  verifyHistoricalStream,
  type CheckpointStore,
} from "../src/index.js";
import {
  applyVerificationResult,
  createCoverage,
  getCoverageStatus,
  getCoverageSummary,
  isCoverageComplete,
  markBlocked,
  markDisputed,
  markRetrieved,
  type Coverage,
} from "../src/coverage.js";
import { accepted, at, error, hash, reader, row, scope } from "./coverage-fixture.js";

function fixture(count = 1) {
  const rows = Array.from({ length: count }, (_, i) => row(i));
  const meta: unknown[] = [{ err: null }, { err: null }, { err: null }];
  const readers = new Map(meta.map((_, i) => [reader("source" + i, rows, () => meta[i]), "group" + i]));
  const providerSet = createHistoricalProviderSet(readers);
  const expected = accepted(rows);
  const tracker = createCoverage(expected, { providerSet });
  async function verify(record = rows[0]!, target = tracker) {
    return verifyHistoricalRecord(record, target.policy, {
      position: { coverage: target.expected, claim: at(BigInt(record.identity.transactionIndex)) },
      observations: await providerSet.readSlot(10n),
    });
  }
  return { tracker, expected, providerSet, rows, record: rows[0]!, verify, meta, readers };
}
const local = createVerificationPolicy(scope, { requireIndependentEvidence: false, requireInclusion: false, requireExecutionEvidence: false });
const position = (tracker: Coverage) => ({ coverage: tracker.expected, claim: at(0n) });

it("requires retrieval and an original matching result before verification", async () => {
  const { tracker, record, verify, expected } = fixture();
  const result = await verify();
  for (const change of [markBlocked, markDisputed, () => applyVerificationResult(tracker, at(0n), result)])
    expect(() => change(tracker, at(0n))).toThrowError(error("MISSING_EVIDENCE"));
  const claim = await markRetrieved(tracker, record);
  const plain = await verifyHistoricalRecord(record, local, { position: { coverage: expected, claim } });
  for (const forged of [plain, { ...result }, structuredClone(result), { ...plain, dependency: "ready" as const }]) {
    expect(() => applyVerificationResult(tracker, claim, forged)).toThrowError(error("MISSING_EVIDENCE"));
  }
  expect(isCoverageComplete(tracker)).toBe(false);
  expect(applyVerificationResult(tracker, claim, result)).toMatchObject({ record: "verified", dependency: "ready" });
  expect(isCoverageComplete(tracker)).toBe(true);
});

it("rejects another tracker, another indexed identity and stale claims", async () => {
  const { tracker, expected, verify, providerSet, record, rows } = fixture(2);
  const other = createCoverage(expected, { providerSet });
  const claim = await markRetrieved(tracker, record);
  await markRetrieved(tracker, rows[1]!);
  const result = await verify();
  expect(() => applyVerificationResult(tracker, at(1n), result)).toThrowError(error("CONFLICTING_EVIDENCE"));
  expect(() => applyVerificationResult(tracker, { ...claim, manifestRef: "old" }, result)).toThrowError(error("CONFLICTING_EVIDENCE"));
  const foreign = await verify(record, other);
  expect(() => applyVerificationResult(tracker, claim, foreign)).toThrowError(error("CONFLICTING_EVIDENCE"));
  expect(getCoverageSummary(tracker).verifiedRecords).toBe(0n);
});

it("rejects copied providers and invalid groups before tracking any records", () => {
  const { expected, providerSet, rows } = fixture();
  const rpc = reader("a", rows);
  expect(() => createCoverage(expected, { providerSet: { ...providerSet } })).toThrowError(error("INVALID_POLICY"));
  expect(() => createCoverage(expected, { trustedReaders: new Map([[{ ...rpc }, "a"]]) })).toThrowError(error("INVALID_POLICY"));
  expect(() => createCoverage(expected, { trustedReaders: new Map([[rpc, ""]]) })).toThrowError(error("INVALID_POLICY"));
});

it("rejects both trust configurations when they target a different network", () => {
  const { expected } = fixture();
  const trustedReaders = new Map([[reader("other", [], undefined, hash(5)), "other"]]);
  const providerSet = createHistoricalProviderSet(trustedReaders);
  for (const trust of [{ trustedReaders }, { providerSet }]) expect(() => createCoverage(expected, trust)).toThrowError(error("NETWORK_MISMATCH"));
});

it("pins policy and source selection and rejects weaker contexts", async () => {
  const { record, tracker, readers, providerSet, expected } = fixture();
  const alternative = createHistoricalProviderSet(readers);
  await expect(verifyHistoricalRecord(record, local, { position: position(tracker) })).rejects.toThrowError(error("INVALID_POLICY"));
  await expect(verifyHistoricalRecord(record, tracker.policy, { position: position(tracker), providerSet: alternative })).rejects.toThrowError(
    error("INVALID_POLICY"),
  );
  expect(() => createCoverage(expected, { providerSet, trustedReaders: readers })).toThrowError(error("INVALID_POLICY"));
  const manual = createCoverage(expected, { trustedReaders: readers });
  const observations = await Promise.all([...readers.keys()].map((r) => r.readSlot(10n)));
  for (const r of readers.keys()) readers.set(r, "related");
  await expect(verifyHistoricalRecord(record, manual.policy, { position: position(manual), observations, trustedReaders: readers })).rejects.toThrowError(
    error("INVALID_POLICY"),
  );
  const result = await verifyHistoricalRecord(record, manual.policy, { position: position(manual), observations });
  expect(applyVerificationResult(manual, await markRetrieved(manual, record), result).dependency).toBe("ready");
});

it("recovers insufficient evidence while retaining the original manifest status", async () => {
  const { record, providerSet, verify, meta } = fixture();
  const tracker = createCoverage(accepted([record], "missing"), { providerSet });
  const claim = await markRetrieved(tracker, record);
  meta.fill(null);
  const partial = await verify(record, tracker);
  expect(applyVerificationResult(tracker, claim, partial)).toMatchObject({ record: "retrieved", dependency: "blocked", availability: "unavailable" });
  meta.fill({ err: null });
  const good = await verify(record, tracker);
  for (const replay of [good, partial, good]) applyVerificationResult(tracker, claim, replay);
  expect(getCoverageSummary(tracker)).toMatchObject({ missingRecords: 0n, verifiedRecords: 1n, readyRecords: 1n, complete: true });
  expect(tracker.expected.missingRecords).toBe(1n);
});

it.each([true, false])("manual blocks keep verification separate before or after a valid result (%s)", async (before) => {
  const { tracker, record, verify } = fixture();
  const claim = await markRetrieved(tracker, record);
  const result = await verify();
  if (before) markBlocked(tracker, claim);
  applyVerificationResult(tracker, claim, result);
  for (let i = 0; i < 2; i++) markBlocked(tracker, claim);
  expect(applyVerificationResult(tracker, claim, result)).toMatchObject({ retrieved: true, record: "verified", dependency: "blocked" });
  expect(getCoverageSummary(tracker)).toMatchObject({ verifiedRecords: 1n, readyRecords: 0n, blockedRecords: 1n, complete: false });
});

it.each(["manual", "minority", "changed outcome", "different metadata", "different wire"])("makes a late %s dispute sticky across replay", async (conflict) => {
  const { tracker, record, meta, verify } = fixture();
  const claim = await markRetrieved(tracker, record);
  const good = await verify();
  applyVerificationResult(tracker, claim, good);
  expect(isCoverageComplete(tracker)).toBe(true);
  if (conflict === "manual") markDisputed(tracker, claim);
  else if (conflict === "different metadata") {
    const other = await verify({ ...record, executionMetadataBytes: new Uint8Array() });
    expect(other.dependency).toBe("ready");
    applyVerificationResult(tracker, claim, other);
  } else if (conflict === "different wire") {
    await markRetrieved(tracker, { ...record, transactionBytes: Uint8Array.of(1) });
  } else {
    if (conflict === "minority") meta[2] = { err: "failed" };
    else meta.fill({ err: "failed" });
    const failed = await verify();
    expect(failed.sourceAgreement).toBe(conflict === "minority" ? "disputed" : "agreed");
    applyVerificationResult(tracker, claim, failed);
  }
  expect(getCoverageStatus(tracker, claim)).toMatchObject({ record: "disputed", retrieved: true, dependency: "blocked" });
  await markRetrieved(tracker, record);
  markDisputed(tracker, claim);
  applyVerificationResult(tracker, claim, good);
  expect(getCoverageSummary(tracker)).toMatchObject({
    verifiedRecords: 0n,
    readyRecords: 0n,
    retrievedRecords: 1n,
    disputedRecords: 1n,
    blockedRecords: 1n,
    complete: false,
  });
});

it("snapshots mutable input before awaiting and deduplicates simultaneous object and frame retrievals", async () => {
  const { tracker, record, verify } = fixture();
  const frame = encodeHistoricalRecord(record);
  const pending = Promise.all([markRetrieved(tracker, frame), markRetrieved(tracker, record)]);
  frame.fill(0);
  expect(await pending).toEqual([at(0n), at(0n)]);
  applyVerificationResult(tracker, at(0n), await verify());
  expect(getCoverageSummary(tracker)).toMatchObject({ retrievedRecords: 1n, disputedRecords: 0n, complete: true });
});

it("rejects out-of-scope retrievals without mutating progress", async () => {
  const { tracker, record } = fixture();
  const before = getCoverageSummary(tracker);
  for (const patch of [{ slot: 9n }, { transactionIndex: 1 }, { instructionPath: [2] }]) {
    await expect(markRetrieved(tracker, { ...record, identity: { ...record.identity, ...patch } })).rejects.toThrowError(error("CONFLICTING_EVIDENCE"));
  }
  expect(getCoverageSummary(tracker)).toEqual(before);
});

it("keeps a hole visible during out-of-order progress and duplicate stream replay", async () => {
  const { rows, providerSet, tracker } = fixture(5);
  const observations = await providerSet.readSlot(10n);
  const input = rows.map((record) => ({ record, observations }));
  const results = [];
  for await (const batch of verifyHistoricalStream(input, tracker.policy, { coverage: tracker.expected, providerSet, limits: { maxBatchRecords: 2 } }))
    results.push(...batch.results);
  for (const index of [0, 4, 1, 3, 4, 3, 0, 2]) {
    expect(isCoverageComplete(tracker)).toBe(false);
    const claim = await markRetrieved(tracker, rows[index]!);
    applyVerificationResult(tracker, claim, results[index]!.result);
    if (index === 3) expect(getCoverageSummary(tracker)).toMatchObject({ missingRecords: 1n, verifiedRecords: 4n, complete: false });
  }
  expect(getCoverageSummary(tracker)).toMatchObject({ verifiedRecords: 5n, readyRecords: 5n, missingRecords: 0n, complete: true });
});

it.each([true, false])("never lets optional missing evidence override known failed execution (%s)", async (failedFirst) => {
  const record = row(0);
  const rpc = reader("a", [record], () => ({ err: "failed" }));
  const tracker = createCoverage(accepted([record]), { policy: local, trustedReaders: new Map([[rpc, "group"]]) });
  const claim = await markRetrieved(tracker, record);
  const partial = await verifyHistoricalRecord(record, local, { position: position(tracker) });
  const failed = await verifyHistoricalRecord(record, local, { position: position(tracker), observations: [await rpc.readSlot(10n)] });
  expect(partial.dependency).toBe("ready");
  expect(failed.execution).toBe("failed");
  for (const result of failedFirst ? [failed, partial] : [partial, failed]) applyVerificationResult(tracker, claim, result);
  expect(getCoverageSummary(tracker)).toMatchObject({ readyRecords: 0n, verifiedRecords: 0n, complete: false });
});

it("detects a changed transaction list between otherwise agreeing provider rounds", async () => {
  const record = row(0),
    records = [record];
  const providerSet = createHistoricalProviderSet(
    new Map([
      [reader("a", records), "a"],
      [reader("b", records), "b"],
    ]),
  );
  const tracker = createCoverage(accepted(records), { providerSet });
  const claim = await markRetrieved(tracker, record);
  for (const count of [1, 2]) {
    const verified = await verifyHistoricalRecord(record, tracker.policy, { position: position(tracker), observations: await providerSet.readSlot(10n) });
    expect(verified.dependency).toBe("ready");
    const current = applyVerificationResult(tracker, claim, verified);
    expect(current.record).toBe(count === 1 ? "verified" : "disputed");
    if (count === 1) records.push(row(1));
  }
});

it("accepts checkpointed verifier results without changing the P0 operation ID", async () => {
  const { tracker, providerSet, expected, record } = fixture();
  const observations = await providerSet.readSlot(10n);
  const store: CheckpointStore = { load: () => null, commit: () => "committed" };
  async function run(coverage: typeof expected) {
    const scan = verifyCheckpointedStream(() => [{ record, observations }], tracker.policy, {
      coverage,
      ...(coverage === expected ? { providerSet } : {}),
      store,
      sourceRef: "same",
      partitionId: "test",
      merkleTreeId: "same",
    });
    for await (const commit of scan) return commit;
    throw new Error("expected a commit");
  }
  const plain = await run(expected),
    bound = await run(tracker.expected);
  expect(bound.cursor.operationId).toBe(plain.cursor.operationId);
  const claim = await markRetrieved(tracker, record);
  expect(applyVerificationResult(tracker, claim, bound.batch.results[0]!.result).dependency).toBe("ready");
});
