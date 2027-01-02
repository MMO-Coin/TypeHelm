import { describe, expect, it, vi } from "vitest";
import { createExecutionCoordinator, resumeProofExecution } from "../../src/execution/coordinator.js";
import { createOperationJournal } from "../../src/execution/deduplication.js";
import { acquireExecutionOwnership } from "../../src/execution/ownership.js";
import { leaseFile, lost } from "../execution-lease.js";
import { proofExecutionHarness } from "../proof-execution.js";
import { genesis } from "../proof-planning.js";

describe("proof ownership transfer in LiteSVM", () => {
  const { setup, deployment } = proofExecutionHarness();
  it.each([
    [0, "F1"],
    [1, "F2"],
    [1, "incremental"],
  ] as const)("reconciles the original v%i %s packet before continuing", async (version, route) => {
    const { open } = leaseFile();
    const a = await open(true),
      b = await open();
    const { config, approve, authority, claimed } = await setup(version, route, route !== "F1");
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
    const time = vi.spyOn(Date, "now").mockReturnValue(10000);
    const owner = (await acquireExecutionOwnership(a, operation, "first", { durationMs: 120000, heartbeatMs: 60000 }))!;
    const journal = await createOperationJournal(owner.store, operation);
    const options = { ...config, journal, operationId: journal.operationId };
    const send = config.rpc.sendTransaction!.bind(config.rpc);
    const packets: string[] = [];
    const review = vi.fn(approve);
    Reflect.set(config.rpc, "sendTransaction", (...args: Parameters<typeof send>) => ({
      send: async () => {
        const signature = await send(...args).send();
        packets.push(args[0]);
        if (packets.length === 1) time.mockReturnValue(owner.lease.expiresAt);
        return signature;
      },
    }));
    try {
      const original = await createExecutionCoordinator(options);
      await expect(original.execute(review)).rejects.toMatchObject(lost);
      const next = (await acquireExecutionOwnership(b, operation, "second"))!;
      try {
        expect(next.existing).toEqual({ executionId: original.executionId, status: "submitting" });
        const recovered = await resumeProofExecution({ ...options, journal: await createOperationJournal(next.store, operation) }, original.executionId);
        expect(await recovered.execute(review)).toBe("completed");
        expect(claimed()).toBe(true);
        expect(packets).toHaveLength(original.transactionCount);
        expect(new Set(packets).size).toBe(original.transactionCount);
        expect(review).toHaveBeenCalledTimes(original.transactionCount);
      } finally {
        next.release();
      }
    } finally {
      owner.release();
    }
  });
});
