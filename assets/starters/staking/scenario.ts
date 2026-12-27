import type { Address } from "@solana/kit";
import type { TestProgram } from "typehelm/testing";
import { action, client, read } from "./engine.ts";

export async function scenario(t: TestProgram, user: Address) {
  const sponsor = await t.wallet();
  const position = await t.pda("stake", sponsor, user);
  t.ok(await t.send(sponsor, await client.fund({ sponsor, position }, { staker: user, principal: 1000000n, reward: 50000n })));
  return {
    actions: {
      stake: action("Stake lamports", { Deposit: 1000000 }, ([amount]) => client.stake({ staker: user, position }, { amount })),
      redeem: action("Redeem position", {}, () => client.redeem({ staker: user, sponsor: sponsor.address, position })),
    },
    snapshot() {
      const p = read(t, position, client.accounts.Position);
      return {
        Status: !p ? "Redeemed" : p.unlock === 0n ? "Offered" : p.unlock > t.svm.getClock().slot ? "Locked" : "Ready",
        Principal: p?.principal ?? 0n,
        Reward: p?.reward ?? 0n,
        "Unlock slot": p?.unlock ?? 0n,
      };
    },
  };
}
