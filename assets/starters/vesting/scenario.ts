import type { Address } from "@solana/kit";
import type { TestProgram } from "typehelm/testing";
import { action, client, read } from "./engine.ts";

export async function scenario(t: TestProgram, user: Address) {
  const funder = await t.wallet();
  const schedule = await t.pda("grant", funder, user);
  t.ok(await t.send(funder, await client.grant({ funder, schedule }, { beneficiary: user, amount: 1000003n, duration: 20n })));
  return {
    actions: {
      claim: action("Claim vested SOL", {}, () => client.claim({ beneficiary: user, schedule })),
    },
    snapshot() {
      const g = read(t, schedule, client.accounts.Grant)!;
      const elapsed = t.svm.getClock().slot - g.start;
      const vested = (g.total * (elapsed < g.duration ? elapsed : g.duration)) / g.duration;
      return { Claimable: vested - g.claimed, Claimed: g.claimed, Allocation: g.total, "Final slot": g.start + g.duration };
    },
  };
}
