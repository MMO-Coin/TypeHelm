import { generateKeyPairSync, sign } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  createHistoricalProviderSet,
  HistoryError,
  createHistoricalRpcReader,
  createRecordIdentity,
  createVerificationPolicy,
  resolveExpectedCoverage,
  resolveVerificationLimits,
  validateManifest,
  validateVerificationPolicy,
  verifyHistoricalRecord,
  verifyCheckpointedStream,
  type CheckpointStore,
  verifyTransactionSignatures,
  type HistoricalRecord,
  type HistoricalRpc,
  type HistoricalRpcReader,
  type HistoricalScope,
  type HistoricalSlot,
} from "../src/index.js";

const hash = (n: number) => "1".repeat(31) + "123456789ABCDEFGHJKLMNPQRSTUVWXYZ"[n]!;
const scope: HistoricalScope = {
  genesisHash: hash(1),
  programId: hash(2),
  startSlot: 10n,
  endSlotExclusive: 11n,
  commitment: "finalized",
  filterVersion: 1,
  orderingVersion: 1,
};
const strict = createVerificationPolicy(scope);
const single = createVerificationPolicy(scope, { requireIndependentEvidence: false });
const local = createVerificationPolicy(scope, { requireInclusion: false, requireExecutionEvidence: false, requireIndependentEvidence: false });
const failure = (code: string) => expect.objectContaining({ code, name: "HistoryError" });
const keys = [generateKeyPairSync("ed25519"), generateKeyPairSync("ed25519")];
const accounts = Buffer.concat([...keys.map((k) => k.publicKey.export({ type: "spki", format: "der" }).subarray(-32)), Buffer.alloc(31), Buffer.of(2)]);

function signed(version: "legacy" | 0 | 1, change?: (bytes: Buffer) => Buffer): HistoricalRecord {
  const header = Buffer.of(2, 1, 1);
  const lifetime = Buffer.alloc(32, 14);
  const message =
    version === 1
      ? Buffer.concat([Buffer.of(129), header, Buffer.of(7, 0, 0, 0), lifetime, Buffer.of(1, 3), accounts, Buffer.alloc(12), Buffer.of(2, 1, 2, 0, 1, 17, 18)])
      : Buffer.concat([
          version === 0 ? Buffer.of(128) : Buffer.alloc(0),
          header,
          Buffer.of(3),
          accounts,
          lifetime,
          Buffer.of(1, 2, 1, version === 0 ? 3 : 1, 2, 17, 18),
          version === 0 ? Buffer.concat([Buffer.of(1), Buffer.alloc(32, 8), Buffer.of(1, 0, 0)]) : Buffer.alloc(0),
        ]);
  const original = change ? change(message) : message;
  const signatures = keys.map((k) => sign(null, original, k.privateKey));
  const transactionBytes = version === 1 ? Buffer.concat([original, ...signatures]) : Buffer.concat([Buffer.of(2), ...signatures, original]);
  const identity = createRecordIdentity({
    genesisHash: scope.genesisHash,
    programId: scope.programId,
    slot: 10n,
    blockHash: hash(10),
    transactionIndex: 0,
    instructionPath: [0],
    transactionId: { transactionVersion: version, scheme: "ed25519", bytes: signatures[0]! },
  });
  return { schemaVersion: 1, identity, transactionBytes };
}

const base = signed(0);
function rpc(record = base, meta: unknown = { err: null }, patch: Record<string, unknown> = {}, genesis = scope.genesisHash): HistoricalRpc {
  return {
    getGenesisHash: () => ({ send: async () => genesis }),
    getSlot: () => ({ send: async () => 12n }),
    getBlock: () => ({
      send: async () => ({
        blockhash: hash(10),
        parentSlot: 9n,
        previousBlockhash: hash(9),
        transactions: [
          { version: record.identity.transactionId.transactionVersion, transaction: [Buffer.from(record.transactionBytes).toString("base64"), "base64"], meta },
        ],
        ...patch,
      }),
    }),
  };
}

function reader(sourceId: string, client = rpc(), expectedGenesisHash = scope.genesisHash) {
  return createHistoricalRpcReader(client, { sourceId, expectedGenesisHash });
}
async function evidence(...readers: HistoricalRpcReader[]) {
  return { observations: await Promise.all(readers.map((r) => r.readSlot(10n))), trustedReaders: new Map(readers.map((r, i) => [r, "group" + i])) };
}

describe("verification policy", () => {
  it("defaults to all checks and snapshots host configuration", () => {
    const mutable = { ...scope };
    const policy = createVerificationPolicy(mutable);
    mutable.filterVersion++;
    expect(policy).toEqual({
      scope,
      version: 1,
      requireSignature: true,
      requireExecutionEvidence: true,
      requireInclusion: true,
      requireIndependentEvidence: true,
    });
    expect(Object.isFrozen(policy.scope)).toBe(true);
    expect(Object.isFrozen(policy)).toBe(true);
    expect(validateVerificationPolicy(structuredClone(policy))).toEqual(policy);
  });
  it.each([
    null,
    {},
    { ...strict, requireSignature: 1 },
    { ...strict, requireExecutionEvidence: undefined },
    { ...strict, scope: { ...scope, commitment: "confirmed" } },
    { ...strict, scope: { ...scope, programId: "invalid" } },
    { ...strict, scope: { ...scope, startSlot: 11n } },
    { ...strict, allowUnsigned: true },
    Object.defineProperty({ ...strict }, "requireSignature", {
      get() {
        throw Error("getter ran");
      },
    }),
  ])("rejects an invalid policy %#", (value) => {
    expect(() => validateVerificationPolicy(value)).toThrowError(failure("INVALID_POLICY"));
  });
  it("rejects unknown versions and invalid overrides", () => {
    expect(() => validateVerificationPolicy({ ...strict, version: 2 })).toThrowError(failure("UNSUPPORTED_SCHEMA"));
    expect(() => createVerificationPolicy(scope, { requireSignature: 0 as unknown as boolean })).toThrowError(failure("INVALID_POLICY"));
    expect(() => createVerificationPolicy(scope, { scope } as never)).toThrowError(failure("INVALID_POLICY"));
  });
});

describe("signed wire verification", () => {
  it.each(["legacy", 0, 1] as const)("checks both signatures and the original %s message", async (version) => {
    const record = signed(version);
    expect(await verifyTransactionSignatures(record.transactionBytes)).toBe("valid");
    const result = await verifyHistoricalRecord(record, strict, await evidence(reader("one", rpc(record)), reader("two", rpc(record))));
    expect(result).toMatchObject({
      structure: "valid",
      identity: "matched",
      signature: "valid",
      inclusion: "verified",
      execution: "successful",
      sourceAgreement: "agreed",
      coverage: "unknown",
      archiveIntegrity: "unknown",
      dependency: "ready",
    });
    expect(Object.isFrozen(result)).toBe(true);
    expect(Object.isFrozen(result.evidence[0])).toBe(true);
    expect(result.evidence.map((x) => x.sourceId)).toEqual(["one", "two"]);
    for (const offset of version === 1
      ? [record.transactionBytes.length - 128, record.transactionBytes.length - 64, 8]
      : [1, 65, 129 + (version === 0 ? 101 : 100)]) {
      const bytes = Uint8Array.from(record.transactionBytes);
      bytes[offset] = bytes[offset]! ^ 1;
      expect(await verifyTransactionSignatures(bytes)).toBe("invalid");
      expect(await verifyHistoricalRecord({ ...record, transactionBytes: bytes }, local)).toMatchObject({ signature: "invalid", dependency: "blocked" });
    }
  });

  it("separates a valid signature from the claimed identity, scope, slot and path", async () => {
    const id = base.identity;
    for (const patch of [
      { genesisHash: hash(2) },
      { programId: hash(8) },
      { slot: 11n },
      { instructionPath: [1] },
      { transactionId: { ...id.transactionId, bytes: new Uint8Array(64) } },
      { transactionId: { ...id.transactionId, transactionVersion: "legacy" as const } },
    ]) {
      const result = await verifyHistoricalRecord({ ...base, identity: { ...id, ...patch } }, local);
      expect(result).toMatchObject({ signature: "valid", identity: "mismatched", dependency: "blocked" });
    }
    const other = { ...base, identity: { ...id, programId: hash(5) } };
    expect(await verifyHistoricalRecord(other, { ...local, scope: { ...scope, programId: hash(5) } })).toMatchObject({
      identity: "mismatched",
      dependency: "blocked",
    });
  });

  it.each([{ scheme: "other" }, { transactionVersion: 2 }])("preserves unsupported formats %#", async (change) => {
    const identity = { ...base.identity, transactionId: { ...base.identity.transactionId, ...change } };
    expect(await verifyHistoricalRecord({ ...base, identity }, local)).toMatchObject({
      structure: "unsupported",
      signature: "unsupported",
      dependency: "blocked",
    });
  });

  it("rejects malformed messages even when signed by both signers", async () => {
    for (const record of [
      signed(0, (b) => Buffer.concat([b, Buffer.of(0)])),
      signed(0, (b) => b.subarray(0, -1)),
      signed(0, (b) => Buffer.concat([b.subarray(0, 4), Buffer.of(131, 0), b.subarray(5)])),
      signed(0, (b) => {
        b[134] = 8;
        return b;
      }),
      signed(0, (b) => {
        b[136] = 4;
        return b;
      }),
      signed("legacy", (b) => {
        b[1] = 2;
        return b;
      }),
      signed(1, (b) => {
        b[4] = 1;
        return b;
      }),
      signed(1, (b) => {
        b[150] = 3;
        return b;
      }),
      signed(1, (b) => {
        b[154] = 3;
        return b;
      }),
      signed(1, (b) => {
        b.copy(b, 74, 42, 74);
        return b;
      }),
    ]) {
      expect(await verifyHistoricalRecord(record, local)).toMatchObject({ structure: "invalid", dependency: "blocked" });
    }
    for (const bytes of [new Uint8Array(), Uint8Array.of(129, 3), Uint8Array.of(0)]) expect(await verifyTransactionSignatures(bytes)).toBe("invalid");
    expect(await verifyTransactionSignatures(Uint8Array.of(130, 1))).toBe("unsupported");
  });

  it("keeps invalid signatures blocked even when signature checks are optional", async () => {
    const record = signed(1);
    record.transactionBytes.fill(0, record.transactionBytes.length - 64);
    expect(await verifyHistoricalRecord(record, { ...local, requireSignature: false })).toMatchObject({ signature: "invalid", dependency: "blocked" });
  });

  it("handles absent platform verification without claiming signature validity", async () => {
    vi.stubGlobal("crypto", undefined);
    try {
      expect(await verifyHistoricalRecord(base, local)).toMatchObject({ signature: "unavailable", dependency: "blocked" });
      expect(await verifyHistoricalRecord(base, { ...local, requireSignature: false })).toMatchObject({ signature: "unavailable", dependency: "ready" });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("snapshots bytes before awaiting Web Crypto and checks size limits", async () => {
    const record = signed(1);
    const check = verifyHistoricalRecord(record, local);
    record.transactionBytes.fill(0);
    expect((await check).signature).toBe("valid");
    const limits = resolveVerificationLimits({ maxIdentifierBytes: 64, maxRecordBytes: 100 });
    await expect(verifyTransactionSignatures(base.transactionBytes, limits)).rejects.toThrowError(failure("LIMIT_EXCEEDED"));
    await expect(verifyHistoricalRecord(base, local, { limits })).rejects.toThrowError(failure("LIMIT_EXCEEDED"));
  });
});

describe("multi-provider finalized evidence", () => {
  function pool(...clients: HistoricalRpc[]) {
    return new Map(clients.map((client, i) => [reader("source" + i, client), "group" + i]));
  }
  async function check(clients: HistoricalRpc[], minIndependentSources = 2) {
    const providerSet = createHistoricalProviderSet(pool(...clients), { minIndependentSources });
    return verifyHistoricalRecord(base, strict, { providerSet, observations: await providerSet.readSlot(10n) });
  }
  const offline: HistoricalRpc = {
    ...rpc(),
    getSlot: () => ({
      send: async () => {
        throw new HistoryError("PROVIDER_UNAVAILABLE", "offline");
      },
    }),
  };
  const gap: HistoricalRpc = {
    ...rpc(),
    getBlock: (slot) => ({ send: async () => (slot === 10n ? null : { blockhash: hash(11), parentSlot: 9n, previousBlockhash: hash(9), transactions: [] }) }),
  };

  it("snapshots operator groups and counts each group once", async () => {
    const readers = new Map([
      [reader("c"), "one"],
      [reader("a"), "one"],
      [reader("b"), "two"],
    ]);
    const providerSet = createHistoricalProviderSet(readers, { minIndependentSources: 3 });
    readers.clear();
    const observations = await providerSet.readSlot(10n);
    const result = await verifyHistoricalRecord(base, strict, { providerSet, observations });
    expect(result).toMatchObject({
      sourceAgreement: "insufficient",
      dependency: "blocked",
      sourceReport: {
        minIndependentSources: 3,
        matchingGroups: ["one", "two"],
        conflicts: [],
        providers: [{ sourceId: "a" }, { sourceId: "b" }, { sourceId: "c" }],
      },
    });
    expect(Object.isFrozen(result.sourceReport!.providers[0])).toBe(true);
    expect(await check([rpc(), rpc(), rpc()], 3)).toMatchObject({ sourceAgreement: "agreed", dependency: "ready" });
    expect(await check([rpc(), rpc(), rpc(base, null)], 3)).toMatchObject({ sourceAgreement: "insufficient", dependency: "blocked" });
    expect(await check([rpc(base, { err: "failed" }), rpc(base, { err: "failed" })])).toMatchObject({
      sourceAgreement: "agreed",
      execution: "failed",
      dependency: "blocked",
    });
  });

  it("rejects aliases, forged readers, invalid thresholds and mixed networks", () => {
    const client = rpc();
    for (const readers of [
      pool(),
      pool(client, client),
      new Map([
        [reader("a"), "g"],
        [reader("a"), "h"],
      ]),
      new Map([[{ ...reader("a") }, "g"]]),
      new Map([[reader("a"), ""]]),
    ])
      expect(() => createHistoricalProviderSet(readers)).toThrowError(failure("INVALID_POLICY"));
    for (const n of [1, 2.5, 9, NaN])
      expect(() => createHistoricalProviderSet(pool(rpc()), { minIndependentSources: n })).toThrowError(failure("INVALID_POLICY"));
    expect(() => createHistoricalProviderSet(pool(...Array.from({ length: 9 }, () => rpc())))).toThrowError(failure("LIMIT_EXCEEDED"));
    expect(() =>
      createHistoricalProviderSet(
        new Map([
          [reader("a"), "g"],
          [reader("b", rpc(), hash(5)), "h"],
        ]),
      ),
    ).toThrowError(failure("NETWORK_MISMATCH"));
  });

  it("rejects filtered, substituted and wrong-slot snapshots", async () => {
    const readers = pool(rpc(), rpc(), rpc(base, { err: "failed" }));
    const providerSet = createHistoricalProviderSet(readers);
    const all = await providerSet.readSlot(10n);
    for (const observations of [all.slice(0, 2), [...all], await providerSet.readSlot(11n), await createHistoricalProviderSet(readers).readSlot(10n)])
      await expect(verifyHistoricalRecord(base, strict, { providerSet, observations })).rejects.toThrowError(failure("MISSING_EVIDENCE"));
    await expect(verifyHistoricalRecord(base, strict, { providerSet, observations: all, trustedReaders: readers })).rejects.toThrowError(
      failure("INVALID_POLICY"),
    );
  });

  it("vetoes a minority conflict even from a related endpoint", async () => {
    const readers = new Map([
      [reader("a"), "x"],
      [reader("b"), "y"],
      [reader("c", rpc(base, { err: "failed" })), "y"],
    ]);
    const providerSet = createHistoricalProviderSet(readers);
    expect(await verifyHistoricalRecord(base, local, { providerSet, observations: await providerSet.readSlot(10n) })).toMatchObject({
      inclusion: "verified",
      execution: "unknown",
      sourceAgreement: "disputed",
      dependency: "blocked",
      sourceReport: { conflicts: ["execution"] },
    });
    const result = await check([rpc(), rpc(), rpc(base, { err: null, status: { Err: "failure" } })]);
    expect(result).toMatchObject({ sourceAgreement: "disputed", dependency: "blocked", sourceReport: { conflicts: ["execution"] } });
    expect(result.sourceReport!.providers[2]).toMatchObject({ execution: "unknown", executionConflict: true });
  });

  it("compares parent links, indexed bytes and the whole ordered block even with two matching providers", async () => {
    const wire = (row: HistoricalRecord) => ({
      version: row.identity.transactionId.transactionVersion,
      transaction: [Buffer.from(row.transactionBytes).toString("base64"), "base64"],
      meta: { err: null },
    });
    const changed = { ...base, transactionBytes: Uint8Array.from(base.transactionBytes) };
    changed.transactionBytes[65] = changed.transactionBytes[65]! ^ 1;
    const cases: [HistoricalRpc, string[]][] = [
      [rpc(base, undefined, { blockhash: hash(7) }), ["block-hash"]],
      [rpc(base, undefined, { parentSlot: 8n }), ["parent-slot"]],
      [rpc(base, undefined, { previousBlockhash: hash(8) }), ["previous-blockhash"]],
      [rpc(base, undefined, { transactions: [] }), ["missing-transaction", "transaction-list"]],
      [rpc(changed), ["transaction-bytes", "transaction-list"]],
      [rpc(signed(1)), ["transaction-bytes", "transaction-id", "transaction-list"]],
      [rpc(base, undefined, { transactions: [wire(base), wire(signed(1))] }), ["transaction-list"]],
    ];
    for (const [client, conflicts] of cases)
      expect(await check([rpc(), rpc(), client])).toMatchObject({
        inclusion: "disputed",
        sourceAgreement: "disputed",
        dependency: "blocked",
        sourceReport: { conflicts },
      });
    const a = wire(signed("legacy")),
      b = wire(signed(1));
    const other = (transactions: unknown[]) => rpc(base, undefined, { transactions: [wire(base), ...transactions] });
    expect(await check([other([a, b]), other([b, a])])).toMatchObject({ sourceReport: { conflicts: ["transaction-list"] } });
  });

  it("distinguishes null, lag, outage and proven skips", async () => {
    const lag = { ...rpc(), getSlot: () => ({ send: async () => 9n }) };
    expect(await check([rpc(), rpc(), gap, lag, offline])).toMatchObject({
      sourceAgreement: "agreed",
      dependency: "ready",
      sourceReport: {
        matchingGroups: ["group0", "group1"],
        providers: [
          { status: "available" },
          { status: "available" },
          { status: "unavailable", reason: "null" },
          { status: "unknown", reason: "not-finalized" },
          { status: "unreachable" },
        ],
      },
    });
    expect(await check([rpc(), offline])).toMatchObject({ sourceAgreement: "insufficient", dependency: "blocked" });
    const providerSet = createHistoricalProviderSet(pool(rpc(), rpc(), gap));
    const observations = await providerSet.readSlot(10n, { endSlotExclusive: 12n });
    expect(await verifyHistoricalRecord(base, strict, { providerSet, observations })).toMatchObject({
      sourceAgreement: "disputed",
      sourceReport: { conflicts: ["skipped-slot"] },
    });
    await expect(check([offline])).rejects.toThrowError(failure("PROVIDER_UNAVAILABLE"));
    await expect(check([rpc(), rpc(), rpc(base, undefined, {}, hash(4))])).rejects.toThrowError(failure("NETWORK_MISMATCH"));
    await expect(check([rpc(), rpc(), rpc(base, undefined, { transactions: null })])).rejects.toThrowError(failure("INVALID_RECORD"));
  });

  it("bounds concurrent reads and aggregate retained bytes and honors cancellation", async () => {
    let active = 0,
      peak = 0;
    const clients = Array.from({ length: 5 }, () => ({
      ...rpc(),
      getSlot: () => ({
        send: async () => {
          peak = Math.max(peak, ++active);
          await Promise.resolve();
          active--;
          return 12n;
        },
      }),
    }));
    const readers = pool(...clients);
    const providerSet = createHistoricalProviderSet(readers, { limits: { maxConcurrency: 2 } });
    await expect(providerSet.readSlot(10n, { abortSignal: { aborted: true } })).rejects.toThrowError(failure("ABORTED"));
    expect(peak).toBe(0);
    expect(await providerSet.readSlot(10n)).toHaveLength(5);
    expect(peak).toBe(2);
    const small = createHistoricalProviderSet(readers, {
      limits: { maxIdentifierBytes: 64, maxRecordBytes: 512, maxBatchBytes: 512, maxCheckpointBytes: 512, maxInFlightBytes: 512 },
    });
    await expect(small.readSlot(10n)).rejects.toThrowError(failure("LIMIT_EXCEEDED"));
  });

  it("pins threshold, groups and individual outcomes on replay even when the aggregate still agrees", async () => {
    let stored: Uint8Array | null = null;
    const store: CheckpointStore = {
      load: () => stored,
      commit({ checkpoint }) {
        stored = checkpoint;
        return "committed";
      },
    };
    async function run(reverse: boolean, meta: unknown = null, minimum = 2, group = "z") {
      const members: [HistoricalRpcReader, string][] = [
        [reader("a"), "x"],
        [reader("b"), "y"],
        [reader("c", rpc(base, meta)), group],
      ];
      const providerSet = createHistoricalProviderSet(new Map(reverse ? members.reverse() : members), { minIndependentSources: minimum });
      const observations = await providerSet.readSlot(10n);
      const scan = verifyCheckpointedStream(() => [{ record: base, observations }], strict, {
        store,
        partitionId: "providers",
        sourceRef: "snapshot",
        providerSet,
      });
      let count = 0;
      for await (const row of scan) {
        expect(row.batch.results[0]!.result.dependency).toBe("ready");
        count++;
      }
      return count;
    }
    expect(await run(false)).toBe(1);
    expect(await run(true)).toBe(0);
    await expect(run(true, { err: null })).rejects.toThrowError(failure("STALE_CHECKPOINT"));
    await expect(run(true, null, 3)).rejects.toThrowError(failure("STALE_CHECKPOINT"));
    await expect(run(true, null, 2, "x")).rejects.toThrowError(failure("STALE_CHECKPOINT"));
  });
});

describe("finalized inclusion and execution evidence", () => {
  it("recognizes equivalent new readers on restart and detects changed execution evidence", async () => {
    let stored: Uint8Array | null = null;
    let writes = 0;
    const store: CheckpointStore = {
      load() {
        return stored;
      },
      commit({ checkpoint, batch }) {
        expect(batch.results[0]!.result.dependency).toBe("ready");
        stored = checkpoint;
        writes++;
        return "committed";
      },
    };
    async function run(failed: boolean) {
      const { observations, trustedReaders } = await evidence(reader("a"), reader("b", rpc(base, { err: failed ? "AccountNotFound" : null })));
      const scan = verifyCheckpointedStream(() => [{ record: base, observations }], strict, {
        partitionId: "signed",
        sourceRef: "test",
        trustedReaders,
        store,
      });
      let count = 0;
      for await (const _ of scan) count++;
      return count;
    }
    expect(await run(false)).toBe(1);
    expect(await run(false)).toBe(0);
    await expect(run(true)).rejects.toThrowError(failure("STALE_CHECKPOINT"));
    expect(writes).toBe(1);
  });
  it("does not infer inclusion or success from signatures, opaque archive bytes or self-reported labels", async () => {
    const options = await evidence(reader("source"));
    const record = { ...base, executionMetadataBytes: Buffer.from('{"err":null}') };
    for (const input of [
      {},
      { observations: options.observations },
      { ...options, observations: structuredClone(options.observations) },
      { ...options, observations: [{ ...options.observations[0]!, sourceId: "source" }] },
    ]) {
      expect(await verifyHistoricalRecord(record, strict, input)).toMatchObject({
        signature: "valid",
        inclusion: "unverified",
        execution: "unknown",
        sourceAgreement: "insufficient",
        dependency: "blocked",
        evidence: [],
      });
    }
    expect(await verifyHistoricalRecord(record, single, options)).toMatchObject({ inclusion: "verified", execution: "successful", dependency: "ready" });
    expect(await verifyHistoricalRecord(record, strict, options)).toMatchObject({
      inclusion: "verified",
      execution: "successful",
      sourceAgreement: "insufficient",
      dependency: "blocked",
    });
  });

  it("requires independent readers, transports, group names and source IDs", async () => {
    const client = rpc();
    const a = reader("a", client);
    const sameGroup = await evidence(a, reader("b"));
    sameGroup.trustedReaders.forEach((_, key) => sameGroup.trustedReaders.set(key, "same"));
    const replay = await evidence(a);
    replay.observations.push(replay.observations[0]!);
    for (const input of [replay, sameGroup, await evidence(a, a), await evidence(a, reader("a")), await evidence(a, reader("alias", client))]) {
      expect(await verifyHistoricalRecord(base, strict, input)).toMatchObject({
        inclusion: "verified",
        sourceAgreement: "insufficient",
        dependency: "blocked",
      });
    }
    expect((await verifyHistoricalRecord(base, single, replay)).evidence).toHaveLength(1);
    await expect(verifyHistoricalRecord(base, strict, { ...replay, limits: { maxBatchRecords: 1 } })).rejects.toThrowError(failure("LIMIT_EXCEEDED"));
  });

  it("retains inconclusive execution and requires independent evidence for every required observation", async () => {
    const missing = reader("b", rpc(base, null));
    const input = await evidence(reader("a"), missing);
    expect(await verifyHistoricalRecord(base, strict, input)).toMatchObject({
      execution: "successful",
      sourceAgreement: "insufficient",
      dependency: "blocked",
    });
    expect(await verifyHistoricalRecord(base, { ...strict, requireExecutionEvidence: false }, input)).toMatchObject({
      sourceAgreement: "agreed",
      dependency: "ready",
    });
    expect(await verifyHistoricalRecord(base, single, await evidence(missing))).toMatchObject({
      inclusion: "verified",
      execution: "unknown",
      dependency: "blocked",
    });
  });

  it.each([{ err: 42 }, { err: false }, { err: {} }, { err: null, status: { Err: "failure" } }, { err: "failure", status: { Ok: null } }])(
    "does not promote bad metadata %#",
    async (meta) => {
      expect(await verifyHistoricalRecord(base, single, await evidence(reader("a", rpc(base, meta))))).toMatchObject({
        execution: "unknown",
        dependency: "blocked",
      });
    },
  );

  it("keeps a failed transaction included and blocks conflicting outcomes", async () => {
    const failed = reader("b", rpc(base, { err: { InstructionError: [0, "Custom"] } }));
    expect(await verifyHistoricalRecord(base, local, await evidence(failed))).toMatchObject({
      inclusion: "verified",
      execution: "failed",
      dependency: "blocked",
    });
    const inputs = await evidence(reader("a"), failed);
    for (const observations of [inputs.observations, [...inputs.observations].reverse()])
      expect(await verifyHistoricalRecord(base, single, { ...inputs, observations })).toMatchObject({
        inclusion: "verified",
        execution: "unknown",
        sourceAgreement: "disputed",
        dependency: "blocked",
      });
  });

  it("checks the block hash, parent, original index and exact signed bytes", async () => {
    const changed = { ...base, transactionBytes: Uint8Array.from(base.transactionBytes) };
    changed.transactionBytes[65] = changed.transactionBytes[65]! ^ 1;
    for (const client of [
      rpc(base, undefined, { blockhash: hash(12) }),
      rpc(base, undefined, { previousBlockhash: hash(8) }),
      rpc(base, undefined, { transactions: [] }),
      rpc(changed),
      rpc(signed(1)),
    ]) {
      const inputs = await evidence(reader("a"), reader("b", client));
      expect(await verifyHistoricalRecord(base, single, inputs)).toMatchObject({
        inclusion: "disputed",
        execution: "unknown",
        sourceAgreement: "disputed",
        dependency: "blocked",
      });
    }
    const wrongIndex = { ...base, identity: { ...base.identity, transactionIndex: 1 } };
    expect(await verifyHistoricalRecord(wrongIndex, single, await evidence(reader("one")))).toMatchObject({ inclusion: "disputed", dependency: "blocked" });
  });

  it("rejects evidence for a different cluster and ignores other slots or unavailable blocks", async () => {
    const other = reader("other", rpc(base, undefined, {}, hash(8)), hash(8));
    await expect(verifyHistoricalRecord(base, single, await evidence(other))).rejects.toThrowError(failure("NETWORK_MISMATCH"));
    const a = reader("source");
    const empty = reader("empty", { ...rpc(), getBlock: () => ({ send: async () => null }) });
    const inputs = await evidence(a, empty);
    inputs.observations[0] = await a.readSlot(11n);
    expect(await verifyHistoricalRecord(base, single, inputs)).toMatchObject({ inclusion: "unverified", execution: "unknown", dependency: "blocked" });
  });

  it("reports a proven skip as conflicting inclusion", async () => {
    const r = reader("skip", {
      ...rpc(),
      getBlock: (slot) => ({ send: async () => (slot === 10n ? null : { blockhash: hash(11), parentSlot: 9n, previousBlockhash: hash(9), transactions: [] }) }),
    });
    const observations: HistoricalSlot[] = [];
    for await (const row of r.readRange(10n, 12n)) observations.push(row);
    const result = await verifyHistoricalRecord(base, single, { trustedReaders: new Map([[r, "a"]]), observations });
    expect(result).toMatchObject({ inclusion: "disputed", execution: "unknown", dependency: "blocked" });
  });

  it("keeps provider bytes and execution outcomes stable across later caller mutations", async () => {
    const meta: { err: string | null } = { err: "AccountNotFound" };
    const input = await evidence(reader("a", rpc(base, meta)));
    meta.err = null;
    const slot = input.observations[0]!;
    if (slot.status !== "available") throw Error("expected a block");
    slot.block.transactions[0]!.transactionBytes.fill(0);
    expect(await verifyHistoricalRecord(base, single, input)).toMatchObject({ inclusion: "verified", execution: "failed", dependency: "blocked" });
  });

  it.each([{ instructionPath: [0, 0] }, { eventOrdinal: 3 }])(
    "requires an exact independently indexed identity for inner calls and events %#",
    async (patch) => {
      const identity = createRecordIdentity({ ...base.identity, ...patch });
      const record = { ...base, identity };
      const input = await evidence(reader("a"));
      expect(await verifyHistoricalRecord(record, single, input)).toMatchObject({ identity: "unknown", dependency: "blocked" });
      const manifest = validateManifest({
        schemaVersion: 1,
        manifestRef: "test",
        scope,
        expectedRecords: 1n,
        ranges: [
          {
            status: "available",
            startSlot: 10n,
            endSlotExclusive: 11n,
            evidenceRef: "index",
            blocks: [{ slot: 10n, blockHash: hash(10), parentSlot: 9n, previousBlockhash: hash(9), expectedRecords: 1n, identities: [identity] }],
          },
        ],
      });
      const position = { coverage: resolveExpectedCoverage(manifest, () => true), claim: { manifestRef: "test", position: 0n } };
      expect(await verifyHistoricalRecord(record, single, { ...input, position })).toMatchObject({
        identity: "matched",
        dependency: "ready",
        coverage: "unknown",
      });
      expect(await verifyHistoricalRecord(record, single, { position })).toMatchObject({
        inclusion: "unverified",
        execution: "unknown",
        dependency: "blocked",
      });
      await expect(verifyHistoricalRecord(record, single, { position: { ...position, coverage: resolveExpectedCoverage(manifest) } })).rejects.toThrowError(
        failure("MISSING_EVIDENCE"),
      );
      await expect(verifyHistoricalRecord(record, { ...single, scope: { ...scope, filterVersion: 2 } }, { position })).rejects.toThrowError(
        failure("CONFLICTING_EVIDENCE"),
      );
      await expect(verifyHistoricalRecord(record, single, { position: { ...position, claim: { manifestRef: "test", position: 2n } } })).rejects.toThrowError(
        failure("CONFLICTING_EVIDENCE"),
      );
    },
  );
});
