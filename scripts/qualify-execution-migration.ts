/** Offline rehearsal against a fresh local operation store. */
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getAddressDecoder, getBase58Decoder } from "@solana/kit";
import { createOperationJournal } from "@typehelm/cli/execution";
import {
  applyExecutionMigration,
  inspectExecutionMigration,
  migrationReport,
  openMigratedOperationStore,
  openSqliteOperationStore,
  reconcileExecutionMigration,
} from "@typehelm/cli/execution/node";

const root = mkdtempSync(join(tmpdir(), "execution-migration-"));
try {
  const file = join(root, "migration.json");
  const db = join(root, "operations.sqlite");
  const key = (n: number) => getAddressDecoder().decode(new Uint8Array(32).fill(n));
  const operation = {
    genesisHash: key(1),
    programAddress: key(2),
    scope: key(3),
    subject: key(4),
    beneficiary: key(5),
    action: "refund",
    nonce: 9007199254740993n,
  };
  const rows = (["uncertain", "expired", "finalized", "failed"] as const).map((status, i) => ({
    key: "attempt:" + i,
    status,
    operation: { ...operation, nonce: operation.nonce + BigInt(i) },
    signature: getBase58Decoder().decode(new Uint8Array(64).fill(i + 1)),
  }));
  const inspection = await inspectExecutionMigration("1".repeat(64), rows);
  const plan = await reconcileExecutionMigration(inspection, async (query) => {
    const i = rows.findIndex((row) => row.signature === query.signature);
    if (i < 2) return null;
    return {
      ...query,
      commitment: "finalized",
      coverage: "complete",
      level: i === 2 ? "E5" : "E3",
      status: i === 2 ? "verified" : "failed",
      feeLamports: 5000n,
      receiptDigest: String(i).repeat(64),
    };
  });
  const report = migrationReport(plan);
  assert.deepEqual(readdirSync(root), []);
  assert.deepEqual(report.counts, { reconcile: 2, verified: 1, failed: 1 });
  for (const create of [true, false]) {
    assert.equal(applyExecutionMigration(plan, file, report.digest).created, create);
    const store = openMigratedOperationStore(await openSqliteOperationStore(db, { create }), file, report.digest);
    try {
      for (const row of rows) await assert.rejects(createOperationJournal(store, row.operation), { code: "RECOVERY_REQUIRED" });
      const fresh = await createOperationJournal(store, { ...operation, nonce: 1n });
      assert.equal(await fresh.prune(), 0);
    } finally {
      store.close();
    }
  }
  console.log(JSON.stringify({ ...report, restart: "passed" }, null, 2));
} finally {
  rmSync(root, { recursive: true, force: true });
}
