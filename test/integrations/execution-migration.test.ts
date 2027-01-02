import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { getBase58Decoder } from "@solana/kit";
import { expect, it, onTestFinished, vi } from "vitest";
import {
  bindBusinessOperation,
  createMemoryOperationStore,
  createOperationJournal,
  createTransactionCoordinator,
  deriveExecutionId,
} from "../../src/execution.js";
import {
  applyExecutionMigration,
  inspectExecutionMigration,
  migrationReport,
  openMigratedOperationStore,
  readExecutionMigration,
  reconcileExecutionMigration,
  type LegacyExecution,
  type MigrationEvidence,
  type MigrationQuery,
} from "../../src/execution/node.js";
import { refund, payment } from "../fixtures/production/operations.js";
import { key } from "../proof-f2.js";
import { transactionExample } from "../transaction-execution.js";

const source = "d".repeat(64);
const signature = getBase58Decoder().decode(new Uint8Array(64).fill(7));
const uncertain = { key: "legacy-private-key", status: "uncertain", signature, operation: refund } as const;
function proof(query: MigrationQuery): MigrationEvidence {
  return { ...query, level: "E4", status: "verified", coverage: "complete", commitment: "finalized", receiptDigest: "e".repeat(64), feeLamports: 5000n };
}
function destination() {
  const root = mkdtempSync(join(tmpdir(), "legacy-holds-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  return { root, path: join(root, "migration.json") };
}

it("inspects all states without writes, importing authority or leaking raw fields into reports", async () => {
  const { root } = destination();
  const states = ["created", "prepared", "signed", "uncertain", "confirmed", "finalized", "failed", "expired", "disputed", "corrupt"] as const;
  const records = states.map((status, i) => ({
    ...uncertain,
    key: "private-" + i,
    status,
    signature: i < 2 ? undefined : signature,
    feeLamports: 5000n,
    secret: "seed",
    packet: "signed bytes",
    approval: true,
  }));
  const plan = await inspectExecutionMigration(source, records);
  expect(plan.entries.map((e) => e.decision)).toEqual([
    "approve-again",
    "rebuild",
    "approve-again",
    "reconcile",
    "verify-effects",
    "verify-effects",
    "verify-failure",
    "reconcile",
    "disputed",
    "quarantined",
  ]);
  expect(JSON.stringify(plan)).not.toMatch(/private-|seed|signed bytes|approval/);
  const report = migrationReport(plan);
  expect(report.total).toBe(10);
  for (const value of [signature, refund.beneficiary, "private-", "5000", "op:v1:"]) expect(JSON.stringify(report)).not.toContain(value);
  expect(Object.isFrozen(plan.entries[0])).toBe(true);
  expect(readdirSync(root)).toEqual([]);
});

it("checks the original signature and economic effects before keeping a finalized receipt", async () => {
  const plan = await inspectExecutionMigration(source, [{ ...uncertain, status: "confirmed", receiptDigest: "a".repeat(64) }]);
  const binding = await bindBusinessOperation(refund);
  const verify = vi.fn(async (q: MigrationQuery) => proof(q));
  const result = await reconcileExecutionMigration(plan, verify);
  expect(verify).toHaveBeenCalledWith({ signature, operationId: binding.operationId, beneficiary: refund.beneficiary });
  expect(result.entries[0]).toMatchObject({ decision: "verified", feeLamports: "5000", receiptDigest: "a".repeat(64), verifiedReceiptDigest: "e".repeat(64) });
  expect(plan.entries[0].decision).toBe("verify-effects");
  await reconcileExecutionMigration(result, verify);
  expect(verify).toHaveBeenCalledTimes(1);
});

it("retains failure fees and flags inconsistent outcomes, fees, signatures or beneficiaries", async () => {
  const plan = await inspectExecutionMigration(source, [{ ...uncertain, status: "failed", feeLamports: 5000n }]);
  const failed = await reconcileExecutionMigration(plan, async (q) => ({ ...proof(q), status: "failed", level: "E3" }));
  expect(failed.entries[0]).toMatchObject({ decision: "failed", feeLamports: "5000" });
  for (const mismatch of [
    {},
    { status: "failed", feeLamports: 1n },
    { status: "failed", beneficiary: key(9) },
    { status: "failed", signature: "wrong" },
    { status: "disputed" },
  ]) {
    const result = await reconcileExecutionMigration(plan, async (q) => ({ ...proof(q), ...mismatch }) as MigrationEvidence);
    expect(result.entries[0]).toMatchObject({ decision: "disputed", feeLamports: "5000" });
  }
});

it("leaves expired or uncertain submissions on hold for unavailable, incomplete and nonfinal history", async () => {
  const plan = await inspectExecutionMigration(source, [uncertain, { ...uncertain, key: "other", status: "expired" }]);
  for (const read of [
    async () => null,
    async () => {
      throw Error("private RPC");
    },
    async (q: MigrationQuery) => ({ ...proof(q), level: "E3" as const }),
    async (q: MigrationQuery) => ({ ...proof(q), coverage: "incomplete" as const }),
    async (q: MigrationQuery) => ({ ...proof(q), commitment: "confirmed" as const }),
  ]) {
    expect((await reconcileExecutionMigration(plan, read)).entries).toEqual(plan.entries);
  }
  expect((await reconcileExecutionMigration(plan, async (q) => proof(q))).entries[1].decision).toBe("verified");
});

it("restarts after interrupted publication and refuses stale reviews, changed sources or modified output", async () => {
  const { path } = destination();
  const plan = await inspectExecutionMigration(source, [uncertain]);
  const { digest } = migrationReport(plan);
  writeFileSync(path + ".interrupted.pending", "partial");
  expect(() => applyExecutionMigration(plan, path, source)).toThrow(/review/);
  expect(() => applyExecutionMigration({ ...plan }, path, digest)).toThrow(/inspected/);
  expect(existsSync(path)).toBe(false);
  expect(applyExecutionMigration(plan, path, digest).created).toBe(true);
  const original = readFileSync(path);
  const reopened = readExecutionMigration(path, digest);
  expect(applyExecutionMigration(reopened, path, digest).created).toBe(false);
  const other = await inspectExecutionMigration("f".repeat(64), [uncertain]);
  expect(() => applyExecutionMigration(other, path, migrationReport(other).digest)).toThrow(/digest/);
  expect(readFileSync(path)).toEqual(original);
  writeFileSync(path, "tampered");
  expect(() => openMigratedOperationStore(createMemoryOperationStore(), path, digest)).toThrow(/digest/);
});

it.each(["uncertain", "finalized", "failed", "expired", "disputed"] as const)(
  "keeps %s blocked across restart, direct CAS, fresh review and cleanup",
  async (status) => {
    const { path } = destination();
    const plan = await inspectExecutionMigration(source, [{ ...uncertain, status }]);
    const { digest } = migrationReport(plan);
    applyExecutionMigration(plan, path, digest);
    const id = (await bindBusinessOperation(refund)).operationId;
    const blocked = { code: "RECOVERY_REQUIRED" };
    for (let i = 0; i < 2; i++) {
      const store = openMigratedOperationStore(createMemoryOperationStore(), path, digest, [id]);
      await expect(createOperationJournal(store, refund)).rejects.toMatchObject(blocked);
      await expect(store.compareAndSwap(id, null, "bypass")).rejects.toMatchObject(blocked);
      const other = await createOperationJournal(store, { ...refund, nonce: 1n });
      expect(await other.prune()).toBe(0);
      expect(readExecutionMigration(path, digest).entries).toEqual(plan.entries);
      store.close();
    }
  },
);

it.each([0, 1] as const)("prevents approval and resubmission of a v%i refund after a lost acknowledgement", async (version) => {
  const { path } = destination();
  const { options, methods, approve } = await transactionExample(version);
  const plan = await inspectExecutionMigration(source, [uncertain, { ...uncertain, key: "review", status: "signed" }]);
  const pending = await reconcileExecutionMigration(plan, async () => null);
  const { digest } = migrationReport(pending);
  applyExecutionMigration(pending, path, digest);
  const id = (await bindBusinessOperation(refund)).operationId;
  const store = openMigratedOperationStore(options.store, path, digest, [id]);
  const execute = async () => (await createTransactionCoordinator({ ...options, store })).execute(approve);
  await expect(execute()).rejects.toMatchObject({ code: "RECOVERY_REQUIRED" });
  expect(approve).not.toHaveBeenCalled();
  expect(methods.sendTransaction).not.toHaveBeenCalled();
  expect(await options.store.read(id)).toBeNull();
});

it("requires fresh review of an unsent request and rejects a different recipient", async () => {
  const { path } = destination();
  const plan = await inspectExecutionMigration(source, [{ ...uncertain, status: "signed" }]);
  const { digest } = migrationReport(plan);
  applyExecutionMigration(plan, path, digest);
  const raw = createMemoryOperationStore();
  const id = (await bindBusinessOperation(refund)).operationId;
  await expect(openMigratedOperationStore(raw, path, digest).read(id)).rejects.toThrow();
  const store = openMigratedOperationStore(raw, path, digest, [id]);
  const { intent, attempt } = await payment(id);
  const changed = await createOperationJournal(store, { ...refund, beneficiary: key(4) });
  const redirected = { ...intent, beneficiary: key(4) };
  await expect(changed.begin(redirected, { ...attempt, executionId: await deriveExecutionId(redirected) })).rejects.toMatchObject({
    code: "EXECUTION_ID_MISMATCH",
  });
  expect(await raw.read(id)).toBeNull();
  const journal = await createOperationJournal(store, refund);
  expect(await journal.lookup()).toBeNull();
  await journal.begin(intent, attempt);
  expect((await journal.lookup())?.status).toBe("created");
});

it("quarantines malformed or unmapped rows, disputes conflicts and never requests history for them", async () => {
  const { path } = destination();
  const rows: LegacyExecution[] = [
    uncertain,
    { ...uncertain, key: "wrong", operation: { ...refund, beneficiary: key(9) } },
    { ...uncertain, key: "missing", operation: undefined },
    { ...uncertain, key: "malformed", feeLamports: -1n },
    { ...uncertain, key: "bad", signature: "wrong" },
  ];
  const plan = await inspectExecutionMigration(source, rows);
  expect(migrationReport(plan)).toMatchObject({ counts: { disputed: 2, quarantined: 3 }, unmapped: 3 });
  const reader = vi.fn(async () => null);
  await reconcileExecutionMigration(plan, reader);
  expect(reader).not.toHaveBeenCalled();
  const { digest } = migrationReport(plan);
  applyExecutionMigration(plan, path, digest);
  const store = openMigratedOperationStore(createMemoryOperationStore(), path, digest);
  await expect(createOperationJournal(store, { ...refund, nonce: 1n })).rejects.toThrow();
});
