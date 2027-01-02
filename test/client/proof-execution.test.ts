import { blockhash, generateKeyPairSigner, getAddressEncoder } from "@solana/kit";
import { IDBFactory } from "fake-indexeddb";
import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { createExecutionCoordinator, resumeProofExecution, type ProofCoordinatorOptions } from "../../src/execution/coordinator.js";
import { openIndexedDbJournal } from "../../src/execution/indexeddb.js";
import { createMemoryJournal } from "../../src/execution/memory.js";
import { reply, status } from "../execution-retry.js";
import { key } from "../proof-f2.js";
import { genesis, planningInput } from "../proof-planning.js";

async function fixture() {
  const signer = await generateKeyPairSigner();
  const base = await planningInput(0, "utf8", undefined, signer.address);
  const { programAddress, proof, context, authority } = base.claim;
  const claim = { verifier: "f1" as const, programAddress, authority, proof, claimed: false, root: context.expected.root };
  const record = Buffer.concat([
    createHash("sha256").update("account:ClaimRecord").digest().subarray(0, 8),
    Uint8Array.from(getAddressEncoder().encode(authority)),
    Uint8Array.from(proof.network),
    Uint8Array.from(proof.market),
    Uint8Array.from(proof.checkpoint),
    claim.root,
    Buffer.of(proof.siblings.length, 1, 0),
  ]);
  const account = { owner: programAddress, executable: false };
  const slot = { slot: 155n };
  const methods = {
    getGenesisHash: vi.fn(() => reply(genesis)),
    getMultipleAccounts: vi.fn(() => reply({ context: { ...slot }, value: [{ ...account, data: [record.toString("base64"), "base64"] }] })),
    getLatestBlockhash: vi.fn(() => reply({ context: { ...slot }, value: { blockhash: blockhash(key(8)), lastValidBlockHeight: 500n } })),
    getBlockHeight: vi.fn(() => reply(200n)),
    simulateTransaction: vi.fn(() => reply({ context: { ...slot }, value: { err: null, fee: 5000n, unitsConsumed: 40000n, loadedAccountsDataSize: 64000 } })),
    getTransaction: vi.fn(() => reply(null)),
    getSignatureStatuses: vi.fn(() => status(null, null, 160n, 161n)),
    sendTransaction: vi.fn(() => ({
      send: async () => {
        throw new TypeError("connection lost");
      },
    })),
  };
  const rpc = methods as unknown as ProofCoordinatorOptions["rpc"];
  const config: ProofCoordinatorOptions = {
    rpc,
    journal: createMemoryJournal(),
    operationId: "approval:7",
    request: { ...base, claim, version: 0, v0: { ...base.v0, baseFeeLamports: 5000n } },
    policy: {
      version: 1,
      maxTransactions: 10,
      maxAttempts: 1,
      maxPriorityFeeLamports: 0n,
      maxTotalFeeLamports: 100000n,
      maxRentLamports: 0n,
      maxTipLamports: 0n,
    },
    submission: { rpcEvidence: { rpc, version: 0, genesisHash: genesis, operations: { submit: true, confirm: true, read: true } }, delivery: { kind: "rpc" } },
  };
  return { config, signer, record, methods, account, slot };
}

describe("automatic proof coordinator", () => {
  it("keeps the two-account F1 ABI, review object and plan isolated from caller edits", async () => {
    const { config, signer, methods } = await fixture();
    const c = await createExecutionCoordinator(config);
    expect(c.format).toBe("F1");
    expect(c.version).toBe(0);
    expect(c.entry.state.status).toBe("created");
    Reflect.set(config.request.claim.proof.metadata, 0, 99);
    const step = await c.prepareNextExecutionStep();
    expect(await c.prepareNextExecutionStep()).toBe(step);
    expect(c.entry.state.status).toBe("awaiting-signatures");
    await expect(c.submitExecutionStep({ ...step }, [signer])).rejects.toMatchObject({ code: "RECOVERY_REQUIRED" });
    Reflect.set(step.transaction.messageBytes, 0, 255);
    await expect(c.submitExecutionStep(step, [signer])).rejects.toMatchObject({ code: "MESSAGE_CHANGED" });
    expect(methods.sendTransaction).not.toHaveBeenCalled();
  });
  it.each(["authority", "root", "claimed", "owner", "executable", "slot"])("stops before signing after %s changes", async (field) => {
    const { config, signer, methods, record, account, slot } = await fixture();
    const c = await createExecutionCoordinator(config);
    const step = await c.prepareNextExecutionStep();
    if (field === "owner") account.owner = key(50);
    if (field === "authority") record[8] ^= 1;
    if (field === "root") record[145] ^= 1;
    if (field === "claimed") record[170] = 1;
    if (field === "executable") account.executable = true;
    if (field === "slot") slot.slot--;
    await expect(c.submitExecutionStep(step, [signer])).rejects.toThrow();
    expect(methods.getBlockHeight).not.toHaveBeenCalled();
    expect(methods.sendTransaction).not.toHaveBeenCalled();
  });
  it("blocks a sizing-only plan, an unapproved sponsor and a changed delivery channel", async () => {
    const { config } = await fixture();
    for (const patch of [{ mode: "fixed" as const }, { feePayer: key(2) }]) {
      await expect(createExecutionCoordinator({ ...config, request: { ...config.request, ...patch } })).rejects.toMatchObject({
        code: "INVALID_EXECUTION_INTENT",
      });
    }
    const c = await createExecutionCoordinator(config);
    const changed = { ...config, submission: { ...config.submission, delivery: { kind: "protected" as const, send: vi.fn() } } };
    await expect(resumeProofExecution(changed, c.executionId)).rejects.toMatchObject({ code: "EXECUTION_ATTEMPT_MISMATCH" });
    await expect(createExecutionCoordinator(config)).rejects.toMatchObject({ code: "EXECUTION_ALREADY_ACTIVE" });
  });
  it("never creates a new execution when the caller lost the ID or journal", async () => {
    const { config } = await fixture();
    await expect(resumeProofExecution(config, undefined!)).rejects.toMatchObject({ code: "EXECUTION_ID_MISMATCH" });
    const c = await createExecutionCoordinator(config);
    await expect(resumeProofExecution({ ...config, journal: createMemoryJournal() }, c.executionId)).rejects.toMatchObject({ code: "RECOVERY_REQUIRED" });
  });
  it("requires a new review after a wallet interruption and respects local cancellation", async () => {
    const { config, methods } = await fixture();
    const c = await createExecutionCoordinator(config);
    await expect(
      c.execute(async () => {
        throw new Error("approval interrupted");
      }),
    ).rejects.toThrow("approval interrupted");
    const resumed = await resumeProofExecution(config, c.executionId);
    expect(resumed.entry.state.attempt).toBe(1);
    expect(await resumed.cancelProofExecution()).toBe("cancelled");
    expect((await resumeProofExecution(config, c.executionId)).status).toBe("cancelled");
    await expect(resumed.prepareNextExecutionStep()).rejects.toMatchObject({ code: "RECOVERY_REQUIRED" });
    expect(methods.sendTransaction).not.toHaveBeenCalled();
  });
  it("does not re-sign or repeat an unresolved claim after a restart", async () => {
    const { config, methods, signer } = await fixture();
    const c = await createExecutionCoordinator(config);
    const approve = vi.fn(async () => [signer]);
    expect(await c.execute(approve)).toBe("pending");
    const restored = await resumeProofExecution(config, c.executionId);
    expect(await restored.execute(approve)).toBe("pending");
    await expect(restored.cancelProofExecution()).rejects.toMatchObject({ code: "RECOVERY_REQUIRED" });
    expect(methods.sendTransaction).toHaveBeenCalledTimes(1);
    expect(approve).toHaveBeenCalledTimes(1);
  });
  it("fences concurrent IndexedDB workers before either can duplicate a send", async () => {
    const { config, signer, methods } = await fixture();
    const factory = new IDBFactory();
    const journals = await Promise.all([openIndexedDbJournal("proof", factory), openIndexedDbJournal("proof", factory)]);
    const original = await createExecutionCoordinator({ ...config, journal: journals[0] });
    const review = await original.prepareNextExecutionStep();
    const results = await Promise.allSettled(journals.map((journal) => resumeProofExecution({ ...config, journal }, original.executionId)));
    const workers = results.filter((row) => row.status === "fulfilled").map((row) => row.value);
    expect(workers.length).toBeGreaterThanOrEqual(1);
    await expect(original.submitExecutionStep(review, [signer])).rejects.toMatchObject({ code: "EXECUTION_ALREADY_ACTIVE" });
    const runs = await Promise.allSettled(workers.map((worker) => worker.execute(async () => [signer])));
    expect(runs.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(methods.sendTransaction).toHaveBeenCalledTimes(1);
    journals.forEach((journal) => journal.close());
  });
});
