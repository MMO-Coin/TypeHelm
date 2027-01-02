import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createExecutionJournal } from "../../src/execution/journal.js";
import { createMemoryJournal, createMemoryStorage } from "../../src/execution/memory.js";
import { defaultRetention } from "../../src/execution/retention.js";
import { append, example, fees, preparation, prepare, receipt, sig, signed, submitting } from "../execution-journal.js";
import { key } from "../proof-f2.js";

const corrupt = { code: "JOURNAL_CORRUPTED" };
const unavailable = { code: "JOURNAL_UNAVAILABLE" };
const active = { code: "EXECUTION_ALREADY_ACTIVE" };

describe("execution journal", () => {
  it("rejects a mismatched recovery scope and fences an old writer after retention", async () => {
    const journal = createMemoryJournal(() => 42);
    const { attempt, intent, executionId } = await example();
    const scope = { genesisHash: intent.genesisHash, programAddress: intent.programAddress, sessionAddress: key(4) };
    const stale = await journal.begin(intent, attempt, scope.sessionAddress);
    for (const patch of [{ genesisHash: key(55) }, { programAddress: key(33) }, { sessionAddress: null }])
      await expect(journal.recover(executionId, { ...scope, ...patch })).rejects.toMatchObject({ code: "EXECUTION_ID_MISMATCH" });
    const recovered = (await journal.recover(executionId, scope))!;
    await append(recovered, { status: "cancelled" });
    expect(await journal.prune({ ...defaultRetention, maxSettled: 0 })).toBe(1);
    const fresh = await journal.begin(intent, attempt, scope.sessionAddress);
    await expect(append(stale, { status: "planned" })).rejects.toMatchObject(active);
    await append(fresh, { status: "planned" });
  });
  it("checks the intent, owns one operation across attempts and serializes concurrent updates", async () => {
    const { executionId, attempt, intent } = await example();
    const journal = createMemoryJournal();
    expect(await journal.recover(executionId)).toBeNull();
    await expect(journal.begin({ ...intent, beneficiary: key(66) }, attempt)).rejects.toMatchObject({ code: "EXECUTION_ID_MISMATCH" });
    const live = await journal.begin(intent, attempt);
    await expect(journal.begin(intent, { ...attempt, attempt: 2, version: 1 })).rejects.toMatchObject(active);
    const race = await Promise.allSettled([append(live, { status: "planned" }), append(live, { status: "planned" })]);
    expect(race.filter((item) => item.status === "fulfilled")).toHaveLength(1);
    expect(race.find((item) => item.status === "rejected")).toMatchObject({ reason: active });
    expect((await journal.list()).map((r) => r.state.revision)).toEqual([1]);
    expect(Object.isFrozen(live.entry)).toBe(true);
    journal.close();
    await expect(journal.list()).rejects.toMatchObject(unavailable);
  });

  it("persists only validated scalars and replays exact u64 evidence without trusting a receipt", async () => {
    const { executionId, attempt, intent } = await example("private-operation");
    const storage = createMemoryStorage();
    const journal = createExecutionJournal(storage);
    const extra = { signedBytes: [11, 22], rpcUrl: "secret", privateKey: "secret", proofMetadata: "secret", wallet: { seed: "secret" } };
    const live = await journal.begin({ ...intent, ...extra }, { ...attempt, ...extra }, key(8));
    await append(live, { status: "planned" });
    const prepared = { ...preparation, ...extra };
    const summary = { ...fees, ...extra };
    const pending = append(live, { status: "prepared", preparation: prepared }, { fees: summary });
    prepared.messageDigest = "bad";
    summary.tipLamports = 55n;
    await pending;
    await append(live, { status: "awaiting-signatures" });
    await append(live, { ...signed, ...extra });
    await append(live, { status: "submitting" });
    await append(live, { status: "submitted" });
    await append(live, { status: "confirmed", receipt: { ...receipt, ...extra } as typeof receipt }, { confirmedCursor: 9n });
    const raw = await storage.read(executionId);
    expect(raw).not.toMatch(/secret|private-operation|signedBytes|privateKey|proofMetadata|wallet|instructions|rpcUrl/);
    journal.close();
    const reopened = createExecutionJournal(storage);
    const saved = (await reopened.recover(executionId))!;
    expect(saved.action).toBe("verify-receipt");
    expect(saved.entry).toEqual(live.entry);
    expect(saved.entry).toMatchObject({
      genesisHash: intent.genesisHash,
      programAddress: intent.programAddress,
      sessionAddress: key(8),
      fees,
      confirmedCursor: 9n,
      state: { signature: sig, preparation, receipt },
    });
    expect(Object.isFrozen(saved.entry.fees)).toBe(true);
    const final = { status: "finalized", receipt: { ...receipt, commitment: "finalized" } } as const;
    await expect(append(saved, final, { confirmedCursor: 8n })).rejects.toMatchObject({ code: "INVALID_EXECUTION_STATE" });
    await append(saved, final);
    expect((await reopened.list())[0].confirmedCursor).toBe(9n);
  });

  it("keeps each pre-send restart inert, including an already signed attempt", async () => {
    const { attempt, intent, executionId } = await example();
    const journal = createMemoryJournal();
    const live = await journal.begin(intent, attempt);
    for (const event of [
      { status: "planned" },
      { status: "prepared", preparation },
      { status: "awaiting-signatures" },
      signed,
      { status: "submitting" },
    ] as const) {
      const recovered = (await journal.recover(executionId))!;
      expect(recovered.action).toBe("fresh-approval");
      await expect(append(recovered, event)).rejects.toMatchObject({ code: "RECOVERY_REQUIRED" });
      await append(live, event);
    }
    expect((await journal.recover(executionId))?.action).toBe("reconcile");
  });

  it("does not advance local or durable state on quota failure before signing or sending", async () => {
    const { attempt, intent, executionId } = await example();
    const store = createMemoryStorage();
    let full = false;
    const journal = createExecutionJournal({
      ...store,
      async compareAndSwap(...args) {
        if (full) throw new DOMException("secret RPC data", "QuotaExceededError");
        return store.compareAndSwap(...args);
      },
    });
    const live = await journal.begin(intent, attempt);
    await prepare(live);
    for (const status of ["awaiting-signatures", "submitting"] as const) {
      const before = live.entry;
      full = true;
      await expect(append(live, { status })).rejects.toMatchObject(unavailable);
      expect(live.entry).toBe(before);
      expect((await journal.recover(executionId))?.entry).toEqual(before);
      full = false;
      await append(live, { status });
      if (status === "awaiting-signatures") await append(live, signed);
    }
  });

  it("rejects corrupted, future, noncanonical and impossible records even with a recomputed checksum", async () => {
    const { attempt, intent, executionId } = await example();
    const store = createMemoryStorage();
    const journal = createExecutionJournal(store);
    await submitting(await journal.begin(intent, attempt));
    const raw = (await store.read(executionId))!;
    const body = raw.slice(65);
    for (const damaged of [
      body.replace('"schema":1', '"schema":2'),
      body.replace('"status":"planned"', '"status":"submitted"'),
      body.replace('"revision":1', '"revision":5'),
      body.replace('"signature":', '"credentials":"bad","signature":'),
      body.replace(executionId, "exec:v1:" + "0".repeat(64)),
      body.replace("9007199254740993", "09007199254740993"),
      body.replace(preparation.lastValidBlockHeight.toString(), (1n << 64n).toString()),
      body.slice(0, -1),
    ]) {
      expect(damaged).not.toBe(body);
      const bad = createHash("sha256").update(damaged).digest("hex") + ":" + damaged;
      expect(await store.compareAndSwap(executionId, raw, bad)).toBe(true);
      await expect(journal.recover(executionId)).rejects.toMatchObject(corrupt);
      await expect(journal.prune()).rejects.toMatchObject(corrupt);
      expect(await store.compareAndSwap(executionId, bad, raw)).toBe(true);
    }
    await store.compareAndSwap(executionId, raw, raw.replace("5000", "5001"));
    await expect(journal.list()).rejects.toMatchObject(corrupt);
  });

  it("retains unresolved and confirmed attempts regardless of age or capacity", async () => {
    let now = 0;
    const journal = createMemoryJournal(() => now);
    for (const status of ["finalized", "failed", "disputed", "unknown", "confirmed", "submitted"] as const) {
      const { attempt, intent } = await example(status);
      const live = await journal.begin(intent, attempt);
      await submitting(live);
      await append(live, { status: "submitted" });
      if (status === "finalized" || status === "confirmed") await append(live, { status, receipt: { ...receipt, commitment: status } });
      if (status === "failed") await append(live, { status, receipt: { ...receipt, outcome: "failed" } });
      if (status === "unknown" || status === "disputed") await append(live, { status });
    }
    now = defaultRetention.failureMs - 1;
    expect(await journal.prune()).toBe(0);
    now++;
    expect(await journal.prune()).toBe(1);
    now = defaultRetention.successMs;
    expect(await journal.prune()).toBe(1);
    const { intent, attempt } = await example("closed");
    await append(await journal.begin(intent, attempt), { status: "cancelled" });
    expect(await journal.prune({ ...defaultRetention, maxSettled: 0 })).toBe(1);
    expect((await journal.list()).map((r) => r.state.status)).toEqual(["disputed", "unknown", "confirmed", "submitted"]);
  });
});
