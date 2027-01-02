import { describe, it, expect, vi } from "vitest";
import { createExecutionCoordinator, resumeProofExecution } from "../../src/execution/coordinator.js";
import { createOperationJournal } from "../../src/execution/deduplication.js";
import { createMemoryOperationStore } from "../../src/execution/operation-store.js";
import { proofExecutionHarness } from "../proof-execution.js";
import { genesis } from "../proof-planning.js";

describe("operation binding with signed proof transactions in LiteSVM", () => {
  const { setup, deployment } = proofExecutionHarness();
  it.each([
    [0, "F1", false],
    [1, "F2", true],
    [0, "temporary", true],
    [1, "incremental", true],
    [0, "checkpoint", true],
  ] as const)("preserves a single v%i %s execution across a lost acknowledgement", async (version, route, sponsored) => {
    const { config, approve, claimed, authority, fee, balance } = await setup(version, route, sponsored);
    const programAddress = deployment().programId;
    const op = {
      programAddress,
      genesisHash: genesis,
      scope: programAddress,
      subject: authority.address,
      action: "claim",
      nonce: 1n,
      beneficiary: authority.address,
    };
    const store = createMemoryOperationStore();
    const journal = await createOperationJournal(store, op);
    const options = { ...config, journal, operationId: journal.operationId };
    const { rpc } = options;
    const send = rpc.sendTransaction!.bind(rpc);
    const packets: string[] = [];
    Reflect.set(rpc, "sendTransaction", (...args: Parameters<typeof send>) => ({
      send: async () => {
        packets.push(args[0]);
        const signature = await send(...args).send();
        if (packets.length === 1) journal.close();
        return signature;
      },
    }));
    const start = await createExecutionCoordinator(options);
    const competing = await createOperationJournal(store, op);
    await expect(
      createExecutionCoordinator({ ...options, journal: competing, policy: { ...config.policy, maxTotalFeeLamports: config.policy.maxTotalFeeLamports + 1n } }),
    ).rejects.toMatchObject({ code: "OPERATION_ALREADY_BOUND" });
    const before = balance();
    const review = vi.fn(approve);
    await expect(start.execute(review)).rejects.toMatchObject({ code: "JOURNAL_UNAVAILABLE" });
    expect(packets).toHaveLength(1);
    expect(await competing.lookup()).toEqual({ executionId: start.executionId, status: "submitting" });
    await expect(createOperationJournal(store, op, { replaceUnsent: start.executionId })).rejects.toMatchObject({ code: "OPERATION_RECONCILIATION_REQUIRED" });
    const resumed = await resumeProofExecution({ ...options, journal: competing }, start.executionId);
    expect(await resumed.execute(review)).toBe("completed");
    expect(claimed()).toBe(true);
    expect(await competing.list()).toHaveLength(1);
    expect(packets).toHaveLength(start.transactionCount);
    expect(new Set(packets).size).toBe(start.transactionCount);
    expect(review).toHaveBeenCalledTimes(start.transactionCount);
    expect(before - balance()).toBe(fee * BigInt(start.transactionCount));
    expect(resumed.budget.outstandingRentLamports).toBe(0n);
    competing.close();
    store.close();
  });
});
