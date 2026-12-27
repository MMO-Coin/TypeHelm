import type { Address } from "@solana/kit";
import type { TestProgram } from "typehelm/testing";
import { action, client, read } from "./engine.ts";

export async function scenario(t: TestProgram, user: Address) {
  const game = await t.wallet();
  const profile = await t.pda("profile", game, user);
  t.ok(await t.send(game, await client.enroll({ game, profile }, { player: user })));
  for (const round of [1n, 2n, 3n]) t.ok(await t.send(game, await client.award({ game, profile }, { round })));
  return {
    actions: {
      redeem: action("Redeem XP", { "Badge count": 1 }, ([count]) => client.redeem({ player: user, profile }, { count })),
    },
    snapshot() {
      const p = read(t, profile, client.accounts.Profile)!;
      return { Badges: p.badges, XP: p.xp, Rounds: p.round, "XP per badge": 100n };
    },
  };
}
