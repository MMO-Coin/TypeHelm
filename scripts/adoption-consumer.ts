/** No application source, RPC, signing device or dependency on the compiler checkout. */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getAddressDecoder } from "@solana/kit";
import { assertIsolatedInstructions, withInstructionPolicy, estimateTransactionSize } from "@typehelm/cli/transactions";
import { assertSameOperation, bindBusinessOperation, type BusinessOperation } from "@typehelm/cli/execution";
import {
  acquireExecutionReservation,
  applyExecutionMigration,
  assertLeaseParameters,
  inspectExecutionMigration,
  migrationReport,
  openSqliteLeaseStore,
  readExecutionMigration,
  type MigrationPolicy,
} from "@typehelm/cli/execution/node";
import { snapshotWalletEffects } from "@typehelm/cli/execution/wallet";

const key = (n: number) => getAddressDecoder().decode(new Uint8Array(32).fill(n));
const refund: BusinessOperation = {
  genesisHash: key(99),
  programAddress: key(100),
  scope: key(42),
  subject: key(43),
  action: "refund",
  nonce: 9007199254740993n,
  beneficiary: key(3),
};
const binding = await bindBusinessOperation(refund);
assert.equal(binding.operationId, "op:v1:c79fb651a37bb78c5ca752ee6b9e704628d47722f2013cda2c05d7a5eb13077a");
const ix = { programAddress: refund.programAddress, data: Uint8Array.of(7) };
assertIsolatedInstructions([ix]);
assert.throws(() => assertIsolatedInstructions([ix, ix]));
for (const version of [0, 1] as const) {
  const base = { feePayer: key(1), instructions: [ix] };
  const request = withInstructionPolicy(
    version === 1 ? { ...base, version, computeUnitLimit: 50000, loadedAccountsDataSizeLimit: 65536 } : { ...base, version },
    { kind: "isolated" },
  );
  assert(estimateTransactionSize(request).fits);
}
const amounts = [{ account: refund.beneficiary, mint: null, amount: 4n }];
const effects = snapshotWalletEffects({ tokenAmounts: [], expectedBalanceChanges: amounts, minimumOutput: null });
amounts[0].amount = 99n;
assert.equal(effects.expectedBalanceChanges[0].amount, 4n);

const dir = mkdtempSync(join(tmpdir(), "adoption-consumer-"));
try {
  const path = join(dir, "holds.json");
  const file = join(dir, "work.sqlite");
  const held = { ...refund, nonce: refund.nonce + 1n };
  const plan = await inspectExecutionMigration("a".repeat(64), [
    { key: "new", status: "created", operation: refund },
    { key: "old", status: "uncertain", operation: held },
  ]);
  const { digest } = migrationReport(plan);
  const migration: MigrationPolicy = { path, digest, review: [binding.operationId] };
  applyExecutionMigration(plan, path, digest);
  assert.deepEqual(migrationReport(readExecutionMigration(path, digest)), migrationReport(plan));
  assertLeaseParameters(binding.operationId, "first", 30000);
  const first = await openSqliteLeaseStore(file, { create: true });
  try {
    const owner = await acquireExecutionReservation(first, refund, [], "first", { migration });
    assert(owner);
    try {
      assertSameOperation(owner.bindings[0], binding);
      assert.equal(owner.action, "prepare");
      assert.equal(await acquireExecutionReservation(first, refund, [], "rival", { migration }), null);
    } finally {
      owner.release();
    }
  } finally {
    first.close();
  }
  const next = await openSqliteLeaseStore(file);
  try {
    await assert.rejects(acquireExecutionReservation(next, held, [], "restart", { migration }), { code: "RECOVERY_REQUIRED" });
    await assert.rejects(acquireExecutionReservation(next, { ...refund, beneficiary: key(7) }, [], "restart", { migration }), {
      code: "EXECUTION_ID_MISMATCH",
    });
  } finally {
    next.close();
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}
console.log("Installed adoption consumer passed");
