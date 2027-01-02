import { describe, expect, it, vi } from "vitest";
import { keeperFixture } from "../keeper.js";
import { proofExecutionHarness } from "../proof-execution.js";
import { genesis } from "../proof-planning.js";

describe("keeper proof execution in LiteSVM", () => {
  const { setup, deployment } = proofExecutionHarness();
  it.each([
    [0, "F1"],
    [1, "F2"],
    [1, "incremental"],
  ] as const)("settles v%i %s one approved packet per poll", async (version, route) => {
    const { config, approve, authority, claimed, balance, fee } = await setup(version, route, route !== "F1");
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
    const { store, keeper, register, open } = await keeperFixture();
    const review = vi.fn(approve);
    const job = { operation, kind: "proof" as const, options: config, eligible: async () => true, approve: review, readLimit: 512 };
    await register(job);
    const send = config.rpc.sendTransaction!.bind(config.rpc);
    const packets: string[] = [];
    Reflect.set(config.rpc, "sendTransaction", (...args: Parameters<typeof send>) => ({
      send: async () => {
        packets.push(args[0]);
        return send(...args).send();
      },
    }));
    const before = balance();
    let k = keeper();
    await k.enqueue(job);
    const budget = { reads: 512, sends: 1 };
    for (let step = 0; step < 32; step++) {
      const count = packets.length;
      const events = await k.poll(budget);
      expect(packets.length - count).toBe(1);
      if (events[0].outcome === "completed") break;
      expect(events[0].outcome).toBe("ready");
      if (step === 0) {
        await k.shutdown();
        store.close();
        k = keeper({ store: await open(), workerId: "resume" });
      }
    }
    expect(claimed()).toBe(true);
    expect(new Set(packets).size).toBe(packets.length);
    expect(review).toHaveBeenCalledTimes(packets.length);
    expect(before - balance()).toBe(fee * BigInt(packets.length));
    expect(await k.poll(budget)).toEqual([]);
  });
});
