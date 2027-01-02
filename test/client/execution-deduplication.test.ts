import { IDBFactory } from "fake-indexeddb";
import { describe, it, expect } from "vitest";
import { createOperationJournal, type OperationJournal } from "../../src/execution/deduplication.js";
import { createMemoryOperationStore, openIndexedDbOperationStore } from "../../src/execution/operation-store.js";
import { exportExecutionEvidence, importExecutionEvidence } from "../../src/execution/export.js";
import { deriveExecutionId } from "../../src/execution/identity.js";
import { openIndexedDbJournal } from "../../src/execution/indexeddb.js";
import { payment, refund } from "../fixtures/production/operations.js";
import { append, submitting, receipt } from "../execution-journal.js";
import { key } from "../proof-f2.js";

const bound = { code: "OPERATION_ALREADY_BOUND" };
const pending = { code: "OPERATION_RECONCILIATION_REQUIRED" };
const mismatch = { code: "OPERATION_MISMATCH" };
const pressure = { successMs: 0, failureMs: 0, maxSettled: 0 };

async function begin(view: OperationJournal, payer = 2, version: 0 | 1 = 0) {
  const { intent, attempt } = await payment(view.operationId, payer, version);
  return view.begin(intent, attempt);
}

describe("one execution binding per business operation", () => {
  it("admits a single writer across simultaneous payers, policies and versions", async () => {
    const store = createMemoryOperationStore();
    const views = await Promise.all(Array.from({ length: 20 }, () => createOperationJournal(store, refund)));
    const attempts = await Promise.allSettled(
      views.map(async (view, i) => {
        const { intent, attempt } = await payment(view.operationId, i + 1, i % 2 ? 1 : 0);
        intent.policy.maxPriorityFeeLamports += BigInt(i);
        return view.begin(intent, { ...attempt, executionId: await deriveExecutionId(intent) });
      }),
    );
    const winners = attempts.filter((r) => r.status === "fulfilled");
    expect(winners).toHaveLength(1);
    for (const r of attempts) if (r.status === "rejected") expect(r.reason).toMatchObject(bound);
    const id = winners[0].value.entry.state.executionId;
    expect(await views[0].lookup()).toEqual({ executionId: id, status: "created" });
    const reopened = await createOperationJournal(store, refund);
    expect((await reopened.recover(id))?.action).toBe("fresh-approval");
    await expect(begin(reopened)).rejects.toMatchObject(bound);
  });

  it("separates a rebate and the same nonce in a second market", async () => {
    const store = createMemoryOperationStore();
    const ops = [refund, { ...refund, action: "rebate" }, { ...refund, scope: key(6) }];
    const handles = await Promise.all(ops.map(async (op) => begin(await createOperationJournal(store, op))));
    expect(new Set(handles.map((h) => h.entry.state.executionId)).size).toBe(3);
  });

  it("compares the same beneficiary snapshot used to derive the execution ID", async () => {
    const view = await createOperationJournal(createMemoryOperationStore(), refund);
    const { intent, attempt } = await payment(view.operationId);
    const changed = { ...intent, beneficiary: key(8) };
    const executionId = await deriveExecutionId(changed);
    let reads = 0;
    const unstable = {
      ...intent,
      get beneficiary() {
        return ++reads === 1 ? intent.beneficiary : changed.beneficiary;
      },
    };
    await expect(view.begin(unstable, { ...attempt, executionId })).rejects.toMatchObject({ code: "EXECUTION_ID_MISMATCH" });
    expect(await view.lookup()).toBeNull();
  });

  it("rejects changed beneficiaries and out-of-scope executions before writing", async () => {
    const store = createMemoryOperationStore();
    const view = await createOperationJournal(store, refund);
    const other = { ...refund, beneficiary: key(11) };
    const race = await createOperationJournal(store, other);
    const { intent, attempt } = await payment(view.operationId);
    for (const change of [{ operationId: "alias" }, { genesisHash: key(8) }, { programAddress: key(8) }, { beneficiary: other.beneficiary }]) {
      await expect(view.begin({ ...intent, ...change }, attempt)).rejects.toMatchObject(mismatch);
    }
    await expect(view.begin(intent, { ...attempt, stepIndex: 1 })).rejects.toMatchObject({ code: "INVALID_OPERATION" });
    await expect(view.begin({ ...intent, feePayer: key(9) }, attempt)).rejects.toMatchObject({ code: "EXECUTION_ID_MISMATCH" });
    expect(await view.lookup()).toBeNull();
    await begin(view);
    const changed = { ...intent, beneficiary: other.beneficiary };
    await expect(race.begin(changed, { ...attempt, executionId: await deriveExecutionId(changed) })).rejects.toMatchObject(mismatch);
    await expect(createOperationJournal(store, other)).rejects.toMatchObject(mismatch);
  });

  it.each(["submitting", "submitted", "unknown", "reconciling", "disputed"] as const)(
    "blocks replacement after %s and preserves the original signature",
    async (status) => {
      const store = createMemoryOperationStore();
      const view = await createOperationJournal(store, refund);
      const h = await begin(view);
      await submitting(h);
      if (status !== "submitting") await append(h, { status });
      const id = h.entry.state.executionId;
      view.close();
      const next = await createOperationJournal(store, refund);
      expect(await next.prune(pressure)).toBe(0);
      await expect(begin(next, 9, 1)).rejects.toMatchObject(pending);
      await expect(createOperationJournal(store, refund, { replaceUnsent: id })).rejects.toMatchObject(pending);
      const old = await next.recover(id);
      expect(old?.entry.state.signature).toBe(receipt.signature);
      expect(old?.action).toBe(status === "disputed" ? "disputed" : "reconcile");
    },
  );

  it("retains a compact guard after finalized receipt pruning", async () => {
    const store = createMemoryOperationStore();
    const view = await createOperationJournal(store, refund);
    const h = await begin(view);
    await submitting(h);
    await append(h, { status: "submitted" });
    await append(h, { status: "confirmed", receipt });
    await expect(begin(view, 4, 1)).rejects.toMatchObject(bound);
    expect(await view.prune(pressure)).toBe(0);
    await append(h, { status: "finalized", receipt: { ...receipt, commitment: "finalized" } });
    const id = h.entry.state.executionId;
    expect(await view.prune(pressure)).toBe(1);
    expect(await view.list()).toEqual([]);
    const reopened = await createOperationJournal(store, refund);
    expect(await reopened.lookup()).toEqual({ executionId: id, status: "pruned" });
    expect(await store.read(view.operationId)).not.toContain(receipt.signature);
    await expect(begin(reopened, 5)).rejects.toMatchObject(bound);
    await expect(createOperationJournal(store, refund, { replaceUnsent: id })).rejects.toMatchObject(pending);
  });

  it("permits explicit replacement only against an exact stopped unsent row", async () => {
    const store = createMemoryOperationStore();
    const view = await createOperationJournal(store, refund);
    const h = await begin(view);
    const replaceUnsent = h.entry.state.executionId;
    await expect(createOperationJournal(store, refund, { replaceUnsent })).rejects.toMatchObject(pending);
    await append(h, { status: "cancelled" });
    await expect(begin(view, 4)).rejects.toMatchObject(bound);
    const a = await createOperationJournal(store, refund, { replaceUnsent });
    const b = await createOperationJournal(store, refund, { replaceUnsent });
    const replacement = await begin(a, 4, 1);
    await expect(begin(b, 6)).rejects.toMatchObject(bound);
    expect(await view.recover(replaceUnsent)).toBeNull();
    expect(await view.lookup()).toMatchObject({ executionId: replacement.entry.state.executionId });
    await expect(createOperationJournal(store, refund, { replaceUnsent })).rejects.toMatchObject(mismatch);
  });

  it("does not trust a failed landing or imported evidence as permission to retry", async () => {
    const store = createMemoryOperationStore();
    const view = await createOperationJournal(store, refund);
    const h = await begin(view);
    await submitting(h);
    await append(h, { status: "submitted" });
    await append(h, { status: "failed", receipt: { ...receipt, outcome: "failed" } });
    const id = h.entry.state.executionId;
    for (const format of ["jsonl", "csv"] as const) {
      const evidence = importExecutionEvidence(exportExecutionEvidence(await view.list(), format), format);
      expect(evidence.verified).toBe(false);
      await expect(createOperationJournal(store, evidence.hints[0] as unknown as typeof refund)).rejects.toMatchObject({ code: "INVALID_OPERATION" });
      await expect(createOperationJournal(store, refund, { replaceUnsent: id })).rejects.toMatchObject(pending);
      await expect(begin(view, 3)).rejects.toMatchObject(bound);
    }
  });

  it("fails closed on a corrupt binding or failed commit", async () => {
    const store = createMemoryOperationStore();
    const broken = await createOperationJournal(
      {
        ...store,
        async compareAndSwap() {
          throw Error("quota");
        },
      },
      refund,
    );
    await expect(begin(broken)).rejects.toMatchObject({ code: "JOURNAL_UNAVAILABLE" });
    expect(await broken.lookup()).toBeNull();
    const view = await createOperationJournal(store, refund);
    await begin(view);
    const raw = (await store.read(view.operationId))!;
    await store.compareAndSwap(view.operationId, raw, raw.slice(0, -1));
    await expect(createOperationJournal(store, refund)).rejects.toMatchObject({ code: "JOURNAL_CORRUPTED" });
    await expect(begin(view, 4)).rejects.toMatchObject({ code: "JOURNAL_CORRUPTED" });
  });

  it("survives a lost commit acknowledgement without allocating a second execution", async () => {
    const store = createMemoryOperationStore();
    const broken = await createOperationJournal(
      {
        ...store,
        async compareAndSwap(...args) {
          await store.compareAndSwap(...args);
          throw Error("lost reply");
        },
      },
      refund,
    );
    await expect(begin(broken)).rejects.toMatchObject({ code: "JOURNAL_UNAVAILABLE" });
    const next = await createOperationJournal(store, refund);
    await expect(begin(next, 8)).rejects.toMatchObject(bound);
    expect(await next.lookup()).toMatchObject({ status: "created" });
  });

  it("persists across IndexedDB connections and refuses to open a legacy database as empty", async () => {
    const factory = new IDBFactory();
    const legacy = await openIndexedDbJournal("legacy", factory);
    legacy.close();
    await expect(openIndexedDbOperationStore("legacy", factory)).rejects.toMatchObject({ code: "JOURNAL_UNAVAILABLE" });
    const stores = await Promise.all([1, 2].map(() => openIndexedDbOperationStore("business", factory)));
    const results = await Promise.allSettled(stores.map(async (store, i) => begin(await createOperationJournal(store, refund), i + 1)));
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const winner = results.find((r) => r.status === "fulfilled")!.value;
    await submitting(winner);
    await append(winner, { status: "unknown" });
    for (const store of stores) store.close();
    const db = await openIndexedDbOperationStore("business", factory);
    const view = await createOperationJournal(db, refund);
    expect(await view.lookup()).toMatchObject({ status: "unknown" });
    expect((await view.recover(winner.entry.state.executionId))?.action).toBe("reconcile");
    await expect(begin(view, 4, 1)).rejects.toMatchObject(pending);
    db.close();
  });
});
