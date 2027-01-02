import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, expect, vi, onTestFinished } from "vitest";
import { createExecutionCoordinator, resumeProofExecution } from "../../src/execution/coordinator.js";
import { createOperationJournal } from "../../src/execution/deduplication.js";
import { openSqliteOperationStore } from "../../src/execution/sqlite.js";
import { proofExecutionHarness } from "../proof-execution.js";
import { genesis } from "../proof-planning.js";

describe("SQLite proof execution in LiteSVM", () => {
  const { setup, deployment } = proofExecutionHarness();
  it.each([
    [0, "F1", false],
    [1, "F2", true],
    [0, "temporary", true],
    [1, "incremental", true],
  ] as const)("reopens a v%i %s claim after the packet landed but before acknowledgement", async (version, route, sponsored) => {
    const { config, approve, authority, claimed, balance, fee } = await setup(version, route, sponsored);
    const programAddress = deployment().programId;
    const operation = {
      genesisHash: genesis,
      programAddress,
      scope: programAddress,
      subject: authority.address,
      beneficiary: authority.address,
      nonce: 1n,
      action: "claim",
    };
    const dir = mkdtempSync(join(tmpdir(), "typehelm-proof-"));
    const file = join(dir, "store.sqlite");
    let store = await openSqliteOperationStore(file, { create: true });
    onTestFinished(() => {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    });
    const journal = await createOperationJournal(store, operation);
    const options = { ...config, journal, operationId: journal.operationId };
    const send = config.rpc.sendTransaction!.bind(config.rpc);
    const packets: string[] = [];
    const before = balance();
    const review = vi.fn(approve);
    const start = await createExecutionCoordinator(options);
    // For multi-step proofs, also test persistence of completed receipts.
    const interrupt = Math.min(2, start.transactionCount);
    Reflect.set(config.rpc, "sendTransaction", (...args: Parameters<typeof send>) => ({
      send: async () => {
        const signature = await send(...args).send();
        packets.push(args[0]);
        if (packets.length === interrupt) store.close();
        return signature;
      },
    }));
    await expect(start.execute(review)).rejects.toMatchObject({ code: "JOURNAL_UNAVAILABLE" });
    expect(packets).toHaveLength(interrupt);
    store = await openSqliteOperationStore(file);
    const next = await createOperationJournal(store, operation);
    expect(await next.lookup()).toEqual({ executionId: start.executionId, status: "submitting" });
    expect((await next.recover(start.executionId))?.entry.proof?.completed).toHaveLength(interrupt - 1);
    await expect(createExecutionCoordinator({ ...options, journal: next })).rejects.toMatchObject({ code: "OPERATION_RECONCILIATION_REQUIRED" });
    const recovered = await resumeProofExecution({ ...options, journal: next }, start.executionId);
    expect(await recovered.execute(review)).toBe("completed");
    expect(claimed()).toBe(true);
    expect(packets).toHaveLength(start.transactionCount);
    expect(new Set(packets).size).toBe(start.transactionCount);
    expect(review).toHaveBeenCalledTimes(start.transactionCount);
    expect(before - balance()).toBe(fee * BigInt(start.transactionCount));
    expect(recovered.budget.outstandingRentLamports).toBe(0n);
  });
});
