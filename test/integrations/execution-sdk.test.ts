import { getSignatureFromTransaction } from "@solana/kit";
import { IDBFactory } from "fake-indexeddb";
import { describe, expect, it, vi } from "vitest";
import * as sdk from "@typehelm/cli/execution";
import { decodeTransaction } from "@typehelm/cli/transactions";
import { proofExecutionHarness } from "../proof-execution.js";

describe("public execution SDK with signed LiteSVM transactions", () => {
  const { setup } = proofExecutionHarness();
  it.each([
    [0, "F1", false],
    [1, "F2", true],
    [0, "checkpoint", true],
    [0, "temporary", true],
    [1, "incremental", true],
  ] as const)("recovers v%i %s after a crash between network acceptance and the journal commit", async (version, route, sponsored) => {
    const { config, approve, claimed, balance, fee } = await setup(version, route, sponsored);
    const factory = new IDBFactory();
    const open = () => sdk.openIndexedDbJournal("consumer", factory);
    const journal = await open();
    const { rpc } = config;
    const before = balance();
    const send = rpc.sendTransaction!.bind(rpc);
    const wires: string[] = [];
    Reflect.set(rpc, "sendTransaction", (...args: Parameters<typeof send>) => ({
      send: async () => {
        wires.push(args[0]);
        const signature = await send(...args).send();
        if (wires.length === 1) journal.close();
        return signature;
      },
    }));
    const start = await sdk.createExecutionCoordinator({ ...config, journal });
    const id: sdk.ExecutionId = start.executionId;
    const review = vi.fn<sdk.ApproveProofStep>(approve);
    await expect(start.execute(review)).rejects.toMatchObject({ code: "JOURNAL_UNAVAILABLE" });
    expect(wires).toHaveLength(1);
    const reopened = await open();
    try {
      expect((await reopened.recover(id))?.action).toBe("reconcile");
      const options: sdk.ProofCoordinatorOptions = { ...config, journal: reopened };
      const restored = await sdk.resumeProofExecution(options, id);
      expect(await restored.execute(review)).toBe("completed");
      expect(claimed()).toBe(true);
      expect(wires).toHaveLength(start.transactionCount);
      expect(new Set(wires).size).toBe(wires.length);
      expect(review).toHaveBeenCalledTimes(wires.length);
      const budget: sdk.ExecutionBudget = restored.budget;
      expect(before - balance()).toBe(fee * BigInt(wires.length));
      expect(budget.networkFeeLamports).toEqual(before - balance());
      expect(budget.outstandingRentLamports).toBe(0n);
      const terminal = await sdk.resumeProofExecution(options, id);
      expect(await terminal.execute(review)).toBe("completed");
      expect(review).toHaveBeenCalledTimes(start.transactionCount);
      const entries = await reopened.list();
      for (const format of ["jsonl", "csv"] as const) {
        const evidence = sdk.exportExecutionEvidence(entries, format);
        const { hints, verified } = sdk.importExecutionEvidence(evidence, format);
        expect(verified).toBe(false);
        expect(hints.map((h) => h.signature)).toEqual(wires.map((w) => getSignatureFromTransaction(decodeTransaction(w))));
        for (const [i, wire] of wires.entries()) {
          const tx = decodeTransaction(wire);
          expect(tx.version).toBe(version);
          expect(tx.messageBytes).toEqual(review.mock.calls[i][0].transaction.messageBytes);
          expect(evidence).not.toContain(wire);
        }
      }
    } finally {
      reopened.close();
    }
  });
});
