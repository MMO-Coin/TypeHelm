import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readFileSync, copyFileSync, constants } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync, backup } from "node:sqlite";
import { bindBusinessOperation, createOperationJournal } from "@typehelm/cli/execution";
import {
  openSqliteLeaseStore,
  acquireExecutionReservation,
  executeReservedTransaction,
  inspectExecutionMigration,
  reconcileExecutionMigration,
  migrationReport,
  type ExecutionMigration,
} from "@typehelm/cli/execution/node";
import { sdkRoot } from "./mmo-public.ts";
import { checkInstallation, fee, localBank, scenarios } from "./mmo-rehearsal-bank.ts";
import { digest, fingerprint, openCutover, type Review } from "./mmo-cutover.ts";

type Bank = Awaited<ReturnType<typeof localBank>>;
export type Scenario = "candidate" | "adopted" | "partial" | "accepted" | "corrupt";
async function snapshot(directory: string, bank: Bank, native: boolean) {
  const file = join(directory, "closed.sqlite");
  const live = join(directory, "legacy.sqlite");
  const { originals, signatures, records } = bank;
  const scope = JSON.stringify([
    1,
    originals[0].programAddress,
    originals[0].genesisHash,
    bank.authority,
    originals[0].subject,
    bank.binding.scope,
    bank.binding.beneficiary,
  ]);
  const bindings = await Promise.all(originals.map((op) => bindBusinessOperation(op)));
  const state = {
    height: 20,
    history: [],
    records: scenarios.inventory.map((status, i) => ({
      status,
      signature: signatures[i],
      operation: digest(bindings[i].operationId),
      height: 10,
      lastValidBlockHeight: 40,
      feeLamports: fee.toString(),
    })),
  };
  const confirmation = native ? (await bank.app("confirmation")).confirmationStore : null;
  const writer = new DatabaseSync(live);
  try {
    writer.exec("PRAGMA journal_mode=WAL;CREATE TABLE identity(id INTEGER PRIMARY KEY, scope TEXT NOT NULL)");
    writer.prepare("INSERT INTO identity VALUES(1,?)").run(scope);
    if (confirmation) confirmation(writer, scope).load(state);
    else {
      writer.exec("CREATE TABLE submission_state(id INTEGER PRIMARY KEY,revision INTEGER,data TEXT,digest TEXT)");
      const data = JSON.stringify(state);
      writer.prepare("INSERT INTO submission_state VALUES(1,1,?,?)").run(data, digest(JSON.stringify(["submission-v1", scope, 1, data])));
    }
    // SQLite backup includes committed WAL frames and never edits the source.
    await backup(writer, file);
  } finally {
    writer.close();
  }
  // Convert only the copy to a standalone database before pinning it.
  const copy = new DatabaseSync(file);
  try {
    copy.exec("PRAGMA journal_mode=DELETE");
  } finally {
    copy.close();
  }
  const hash = fingerprint(file);
  const check = () => {
    assert.equal(fingerprint(file), hash);
    for (const path of [live, file]) {
      const db = new DatabaseSync(path, { readOnly: true });
      try {
        const row = db.prepare("SELECT data,revision,digest FROM submission_state WHERE id=1").get()!;
        assert.equal(db.prepare("SELECT scope FROM identity WHERE id=1").get()?.scope, scope);
        assert.equal(row.revision, 1);
        assert.equal(row.data, JSON.stringify(state));
        assert.equal(row.digest, digest(JSON.stringify(["submission-v1", scope, 1, row.data])));
      } finally {
        db.close();
      }
    }
    return hash;
  };
  const inventory = async (): Promise<ExecutionMigration> => {
    check();
    if (native) {
      const { inspectLegacyJournal } = await bank.app("typehelm-migration");
      return inspectLegacyJournal(file, {
        scope,
        resolve: ({ signature, fingerprint }: { signature: string; fingerprint: string }) => {
          const i = state.records.findIndex((row) => row.signature === signature && row.operation === fingerprint);
          return records[i];
        },
      });
    }
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      const saved: typeof state = JSON.parse(String(db.prepare("SELECT data FROM submission_state WHERE id=1").get()?.data));
      return inspectExecutionMigration(
        hash,
        saved.records.map((row, i) => ({
          key: "submission:" + row.signature,
          status: row.status === "finalized" ? "finalized" : row.status === "submitted" ? "uncertain" : "signed",
          signature: row.signature,
          operation: originals[i],
          receiptDigest: digest(JSON.stringify(row)),
          feeLamports: BigInt(row.feeLamports),
        })),
      );
    } finally {
      db.close();
    }
  };
  const initial = await inventory();
  assert.deepEqual(
    initial.entries.map((e) => e.operationId),
    bindings.map((b) => b.operationId),
  );
  assert.deepEqual(
    initial.entries.map((e) => e.signature),
    signatures,
  );
  const reconcile = () =>
    reconcileExecutionMigration(initial, async (query) => {
      if (query.signature !== signatures[0]) return null;
      assert.equal(query.operationId, bindings[0].operationId);
      assert.equal(query.beneficiary, bindings[0].beneficiary);
      return {
        ...query,
        commitment: "finalized",
        status: "verified",
        coverage: "complete",
        level: "E4",
        feeLamports: fee,
        receiptDigest: await bank.historical(),
      };
    });
  return {
    hash,
    initial,
    check,
    inventory,
    reconcile,
    async verifyLegacy() {
      assert.deepEqual(await inventory(), initial);
      if (confirmation) {
        // The legacy API starts a transaction, so exercise it only on another copy.
        const reopened = join(directory, "legacy-reopened.sqlite");
        copyFileSync(file, reopened, constants.COPYFILE_EXCL);
        const db = new DatabaseSync(reopened);
        try {
          assert.deepEqual(confirmation(db, scope).load(null), state);
        } finally {
          db.close();
        }
      }
      check();
    },
  };
}

export async function rehearse(scenario: Scenario, version: 0 | 1, root?: string) {
  assert([...scenarios.adoption, ...scenarios.rollback].includes(scenario) && scenarios.versions.includes(version));
  const directory = mkdtempSync(join(tmpdir(), "typehelm-adoption-"));
  const control = join(directory, "control.sqlite"),
    file = join(directory, "holds.json");
  const journal = join(directory, "candidate.sqlite");
  const generation = BigInt(scenarios.authorityGeneration);
  let gate: ReturnType<typeof openCutover> | undefined;
  try {
    const installation = checkInstallation(root);
    const bank = await localBank(version, root);
    const archive = await snapshot(directory, bank, !!root);
    const plan = await archive.reconcile();
    const report = migrationReport(plan);
    assert.deepEqual(report.counts, { verified: 1, reconcile: 1, "approve-again": 1 });
    // The MMO importer hashes the snapshot together with the parsed records.
    const review: Review = {
      binding: bank.binding,
      authority: bank.authority,
      generation,
      snapshot: archive.hash,
      inventory: archive.initial.sourceDigest,
      installation,
      migration: report.digest,
    };
    gate = openCutover(control, review, true);
    const stale = gate.ticket("legacy");
    gate.switchMode("shadow");
    const before = await bank.current.read();
    const expected = await bank.current.reference();
    assert.deepEqual(await archive.inventory(), archive.initial);
    assert.deepEqual(await bank.current.read(), before);
    assert.throws(() => gate!.ticket("sdk"));
    gate.switchMode("disabled");
    assert.throws(() => gate!.ticket("legacy"));
    assert.deepEqual(await archive.inventory(), archive.initial);
    gate.publish(plan, file, archive.check(), checkInstallation(root));
    const migration = { path: file, digest: report.digest, review: [bank.binding.operationId] };
    const result = {
      scenario,
      version,
      lane: root ? "mmo-litesvm" : "portable",
      generation: String(generation),
      inventory: report.total,
      unresolved: report.counts.reconcile,
    };
    if (scenario === "partial") {
      // Publication succeeded, but activation never committed. No writer may infer ownership.
      gate.close();
      gate = openCutover(control, review);
      assert.equal(gate.read().mode, "disabled");
      assert.throws(() => gate!.ticket("sdk"));
      gate.switchMode("reconcile-only");
      await archive.verifyLegacy();
      assert.deepEqual(gate.inspectPlan(file), plan);
      gate.switchMode("legacy");
      assert.deepEqual(await bank.current.read(), before);
      assert.deepEqual(bank.counters, { sends: 0, approvals: 0 });
      return { ...result, ...bank.counters, mode: gate.read().mode, economics: "unchanged" };
    }
    gate.switchMode("candidate", { file });
    if (scenario === "adopted") gate.switchMode("adopted", { file, explicit: true });
    const { binding, authority } = bank;
    const peer = openCutover(control, review);
    try {
      await assert.rejects(
        peer.dispatch(stale, binding, authority, generation, async () => assert.fail("stale writer ran")),
        /Stale/,
      );
      assert.throws(() => peer.ticket("legacy"));
    } finally {
      peer.close();
    }
    const interrupted = scenario === "accepted" || scenario === "corrupt";
    bank.visibility.hidden = interrupted;
    const leases = await openSqliteLeaseStore(journal, { create: true });
    const reserve = (store: typeof leases, worker: string) => acquireExecutionReservation(store, binding, [], worker, { migration });
    try {
      for (const held of bank.originals.slice(0, 2)) {
        await assert.rejects(acquireExecutionReservation(leases, held, [], "blocked", { migration }), { code: "RECOVERY_REQUIRED" });
      }
      const owner = await reserve(leases, "coordinator");
      assert(owner);
      try {
        assert.equal(await reserve(leases, "rival"), null);
        const options = bank.options((sig) => gate!.recordSignature(sig));
        const status = await gate.dispatch(gate.ticket("sdk"), binding, options.authority, options.authorityGeneration, () =>
          executeReservedTransaction(owner, options, bank.approve),
        );
        assert.equal(status, interrupted ? "pending" : "completed");
      } finally {
        owner.release();
      }
    } finally {
      leases.close();
    }
    const signature = gate.read().signature;
    assert(signature);
    if (interrupted) gate.switchMode("reconcile-only");
    gate.close();
    gate = openCutover(control, review);
    assert.equal(gate.read().signature, signature);
    assert.throws(() => gate!.ticket("legacy"));
    assert.throws(() => gate!.ticket("sdk"));
    let active = journal;
    if (scenario === "corrupt") {
      const saved = join(directory, "checkpoint.sqlite");
      const broken = new DatabaseSync(journal);
      try {
        await backup(broken, saved);
        const pin = fingerprint(saved);
        assert.equal(broken.prepare("UPDATE execution_leases SET payload=? WHERE id=?").run(Buffer.from("damaged"), binding.operationId).changes, 1);
        const bad = await openSqliteLeaseStore(journal);
        try {
          await assert.rejects(reserve(bad, "reader"), { code: "JOURNAL_CORRUPTED" });
        } finally {
          bad.close();
        }
        assert.equal(fingerprint(saved), pin);
        active = join(directory, "restored.sqlite");
        copyFileSync(saved, active, constants.COPYFILE_EXCL);
        assert.equal(fingerprint(active), pin);
      } finally {
        broken.close();
      }
    }
    const restart = await openSqliteLeaseStore(active);
    try {
      const owner = await reserve(restart, "recovery");
      assert(owner?.existing);
      try {
        const options = bank.options(() => assert.fail("Recovery tried to send"), true);
        await assert.rejects(executeReservedTransaction(owner, { ...options, authorityGeneration: generation - 1n }), { code: "EXECUTION_ID_MISMATCH" });
        if (interrupted) {
          assert.equal(gate.read().mode, "reconcile-only");
          assert.equal(await executeReservedTransaction(owner, options), "pending");
          assert.throws(() => gate!.switchMode("legacy"), /Unresolved/);
          bank.visibility.hidden = false;
        }
        assert.equal(await executeReservedTransaction(owner, options), "completed");
        const journal = await createOperationJournal(owner.store, binding);
        const record = await journal.recover(owner.existing.executionId);
        assert.equal(record?.entry.state.signature, signature);
        assert.equal(record?.entry.state.status, "finalized");
      } finally {
        owner.release();
      }
    } finally {
      restart.close();
    }
    const receipt = await bank.inspect(signature, expected);
    gate.settled(signature, receipt);
    assert.deepEqual(bank.counters, { approvals: 1, sends: 1 });
    assert.deepEqual(gate.inspectPlan(file), plan);
    assert.deepEqual(await archive.reconcile(), plan);
    await archive.verifyLegacy();
    if (interrupted) {
      gate.switchMode("legacy");
      assert.throws(() => gate!.ticket("legacy"));
    }
    assert.equal(gate.read().receipt, receipt);
    return { ...result, ...bank.counters, mode: gate.read().mode, economics: "matched" };
  } finally {
    gate?.close();
    rmSync(directory, { force: true, recursive: true, maxRetries: 4 });
  }
}

export async function qualify(group: "adoption" | "rollback") {
  const args = process.argv.slice(2);
  if (args.length && !(args.length === 2 && args[0] === "--mmo-root" && args[1])) throw Error("Expected --mmo-root <isolated built MMO checkout>");
  const root = args.length ? resolve(args[1]) : undefined;
  if (root) {
    checkInstallation(root);
    process.env.TYPEHELM_ROOT = sdkRoot;
    process.env.TYPEHELM_SDK_ROOT = sdkRoot;
    process.chdir(root);
  }
  const results = [];
  for (const version of scenarios.versions) for (const scenario of scenarios[group]) results.push(await rehearse(scenario as Scenario, version, root));
  console.log(JSON.stringify({ schema: 1, group, results }, null, 2));
}
