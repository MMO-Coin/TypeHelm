import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { IDBFactory } from "fake-indexeddb";
import { createExecutionJournal, liveApproval, type JournalStorage } from "../src/execution/journal.js";
import { createMemoryStorage } from "../src/execution/memory.js";
import { openSqliteStorage } from "../src/execution/sqlite.js";
import { openIndexedRows } from "../src/execution/indexeddb.js";
import type { ExecutionId, ExecutionIntent, ExecutionStatus } from "../src/execution/types.js";
import { append, example, fees, preparation, receipt, signed } from "./execution-journal.js";
import { key } from "./proof-f2.js";
import { commits, drivers, forbidden, perDriverVersion, reads, recovery, states } from "./fixtures/production/failure-matrix.js";

type Drift = (intent: Extract<ExecutionIntent, { kind: "transaction" }>) => ExecutionIntent;
type Observation = Parameters<typeof append>[1];
type Driver = (typeof drivers)[number];
type Version = 0 | 1;

function paths(version: Version): Record<ExecutionStatus, Observation[]> {
  const planned: Observation[] = [{ status: "planned" }];
  const prepared: Observation[] = [...planned, { status: "prepared", preparation: { ...preparation, lastValidBlockHeight: 700n } }];
  const review: Observation[] = [...prepared, { status: "awaiting-signatures" }];
  const authorized = [...review, signed];
  const submitting: Observation[] = [...authorized, { status: "submitting" }];
  const submitted: Observation[] = [...submitting, { status: "submitted" }];
  const unknown: Observation[] = [...submitting, { status: "unknown" }];
  const reconciling: Observation[] = [...unknown, { status: "reconciling" }];
  const confirmed: Observation[] = [...submitted, { status: "confirmed", receipt: { ...receipt, version } }];
  return {
    created: [],
    planned,
    prepared,
    "awaiting-signatures": review,
    signed: authorized,
    submitting,
    submitted,
    unknown,
    reconciling,
    disputed: [...reconciling, { status: "disputed" }],
    confirmed,
    finalized: [...confirmed, { status: "finalized", receipt: { ...receipt, version, commitment: "finalized" } }],
    failed: [...submitted, { status: "failed", receipt: { ...receipt, version, outcome: "failed" } }],
    expired: [...authorized, { status: "expired", blockHeight: 701n }],
    blocked: [...planned, { status: "blocked" }],
    cancelled: [...review, { status: "cancelled" }],
  };
}

function* schedules(full: boolean) {
  for (const status of states) {
    if (!full) {
      yield { status, commit: commits[0], read: reads[0], attempt: "submitting" as const };
      continue;
    }
    for (const commit of commits) for (const read of reads) for (const attempt of forbidden) yield { status, commit, read, attempt };
  }
}

async function exercise(store: JournalStorage, version: Version, full: boolean, drift?: Drift) {
  const routes = paths(version);
  const keep = new Set<ExecutionId>();
  const clock = () => 1000;
  const journal = createExecutionJournal(store, clock);
  let count = 0;
  for (const { status, commit, read, attempt } of schedules(full)) {
    const id = [version, status, commit, read, attempt].join(":");
    const data = await example(id, version);
    const { intent, executionId } = data;
    if (intent.kind !== "transaction") throw Error(id);
    const scope = { genesisHash: intent.genesisHash, programAddress: intent.programAddress, sessionAddress: null };
    const route = routes[status];
    let writes = 0;
    const writer = createExecutionJournal(
      {
        ...store,
        async compareAndSwap(k, old, next) {
          if (writes++ !== route.length) return store.compareAndSwap(k, old, next);
          // Lose the final acknowledgement, race two committers, or try an
          // obsolete write after the winning revision has been persisted.
          if (commit === "competing-writer") {
            const result = await Promise.all([store.compareAndSwap(k, old, next), store.compareAndSwap(k, old, next)]);
            assert.equal(result.filter(Boolean).length, 1, id);
            return false;
          }
          assert.ok(await store.compareAndSwap(k, old, next), id);
          if (commit === "lost-ack") throw Error("interrupted after commit");
          assert.equal(await store.compareAndSwap(k, old, next), false, id);
          return true;
        },
      },
      clock,
    );
    async function persist() {
      const handle = await writer.begin(intent, { ...data.attempt, step: "direct", stepIndex: 0, attempt: 0 });
      for (const event of route) await append(handle, event, event.status === "prepared" ? { fees } : undefined);
    }
    if (commit === "stale-write") await persist();
    else await assert.rejects(persist(), { code: commit === "lost-ack" ? "JOURNAL_UNAVAILABLE" : "EXECUTION_ALREADY_ACTIVE" }, id);
    assert.equal(writes, route.length + 1, id);
    const raw = await store.read(executionId);
    assert.ok(raw, id);
    const bad = createExecutionJournal({
      ...store,
      async read() {
        if (read === "unavailable") throw Error("offline");
        if (read === "truncated") return raw.slice(0, -1);
        if (read === "checksum") return (raw[0] === "0" ? "1" : "0") + raw.slice(1);
        return raw;
      },
    });
    const wrong = {
      ...scope,
      ...(read === "cluster" && { genesisHash: key(8) }),
      ...(read === "program" && { programAddress: key(9) }),
      ...(read === "session" && { sessionAddress: key(10) }),
    };
    const code = read === "unavailable" ? "JOURNAL_UNAVAILABLE" : read === "truncated" || read === "checksum" ? "JOURNAL_CORRUPTED" : "EXECUTION_ID_MISMATCH";
    await assert.rejects(bad.recover(executionId, wrong), { code }, id);
    if (drift) {
      // A changed review must fail identity checks before it can replace the durable row.
      await assert.rejects(journal.begin(drift(intent), { ...data.attempt, step: "direct", stepIndex: 0, attempt: 0 }), { code: "EXECUTION_ID_MISMATCH" }, id);
      assert.equal(await store.read(executionId), raw, id);
    }
    const restored = await journal.recover(executionId, scope);
    assert.ok(restored, id);
    assert.equal(restored.action, recovery[status], id);
    assert.equal(restored.entry.state.status, status, id);
    assert.equal(restored.entry.state.version, version, id);
    assert.equal(restored.entry.state.revision, route.length, id);
    assert.equal(restored.entry.state.signature, route.includes(signed) ? signed.signature : undefined, id);
    assert.throws(() => liveApproval(restored), { code: "RECOVERY_REQUIRED" }, id);
    await assert.rejects(append(restored, routes[attempt].at(-1)!), { code: "RECOVERY_REQUIRED" }, id);
    assert.equal(await store.read(executionId), raw, id);
    if (!["finalized", "failed", "blocked", "expired", "cancelled"].includes(status)) keep.add(executionId);
    count++;
  }
  assert.equal(count, full ? perDriverVersion : states.length);
  assert.equal(await journal.prune({ maxSettled: 0, successMs: 0, failureMs: 0 }), count - keep.size);
  assert.deepEqual(new Set((await journal.list()).map((r) => r.state.executionId)), keep);
  return count;
}

export async function qualifySchedules(driver: Driver, version: Version, full: boolean, drift?: Drift) {
  const dir = mkdtempSync(join(existsSync("/dev/shm") ? "/dev/shm" : tmpdir(), "typehelm-faults-"));
  let store: JournalStorage | undefined;
  try {
    store =
      driver === "memory"
        ? createMemoryStorage()
        : driver === "sqlite"
          ? await openSqliteStorage(join(dir, "state.sqlite"), { create: true })
          : await openIndexedRows<ExecutionId>("faults", "executions", new IDBFactory());
    return await exercise(store, version, full, drift);
  } finally {
    store?.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
}
