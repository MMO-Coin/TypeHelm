import type { Signature } from "@solana/kit";
import { describe, it, expect } from "vitest";
import { createExecutionCoordinator, createMemoryJournal, resumeProofExecution } from "@typehelm/cli/execution";
import { readProofTransaction } from "@typehelm/cli/proofs";
import { decodeTransaction } from "@typehelm/cli/transactions";
import { proofExecutionHarness } from "../proof-execution.js";

describe("synthetic MMO historical claims", () => {
  const { setup } = proofExecutionHarness();
  for (const version of [0, 1] as const) {
    it.each([
      ["F1", false],
      ["F2", false],
      ["incremental", false],
      ["F2", true],
    ] as const)("v" + version + " %s sponsored=%s", async (route, sponsored) => {
      const { config: bank, claimed, approve, fee, balance, authority } = await setup(version, route, sponsored);
      const config = { ...bank, journal: createMemoryJournal() };
      const { request, rpc } = config;
      const { claim, expectedGenesisHash, feePayer } = request;
      if (claim.verifier !== "evidence") throw Error("Expected historical evidence");
      const history: { signature: Signature; instructionIndex: number }[] = [];
      const send = rpc.sendTransaction!.bind(rpc);
      Reflect.set(rpc, "sendTransaction", (...args: Parameters<typeof send>) => ({
        send: async () => {
          const packet = decodeTransaction(args[0]);
          expect(packet.version).toBe(version);
          const signature = await send(...args).send();
          history.push({ signature, instructionIndex: packet.instructions.findIndex((ix) => ix.programAddress === claim.programAddress) });
          return signature;
        },
      }));
      const initial = balance();
      const coordinator = await createExecutionCoordinator(config);
      expect(coordinator.format ?? coordinator.route).toBe(route);
      expect(await coordinator.execute(approve)).toBe("completed");
      expect(claimed()).toBe(true);
      expect(history.length).toBe(coordinator.transactionCount);
      expect(new Set(history.map((h) => h.signature)).size).toBe(history.length);
      const incremental = route === "incremental";
      expect(history.length > 1).toBe(incremental);
      for (const item of history) {
        const tx = await readProofTransaction(rpc, item.signature, {
          expectedGenesisHash,
          programAddress: claim.programAddress,
          verifier: "evidence",
          archives: incremental ? [] : [{ ...item, genesisHash: expectedGenesisHash, context: claim.context, profile: claim.profile }],
        });
        expect(tx).toMatchObject({ version, feePayer, status: "succeeded" });
        if (item !== history.at(-1)) expect(tx?.claims).toEqual([]);
        else
          expect(tx?.claims).toMatchObject([
            {
              authority: authority.address,
              ...(sponsored && { sponsor: feePayer }),
              ...(incremental
                ? { route, session: coordinator.sessionAddress, reconstruction: "unresolved" }
                : { route: "direct", format: route, reconstruction: "verified" }),
            },
          ]);
      }
      const restarted = await resumeProofExecution(config, coordinator.executionId);
      expect(
        await restarted.execute(async () => {
          throw Error("duplicate approval");
        }),
      ).toBe("completed");
      expect(initial - balance()).toBe(fee * BigInt(history.length));
      expect(history.length).toBe(coordinator.transactionCount);
    });
  }
});
