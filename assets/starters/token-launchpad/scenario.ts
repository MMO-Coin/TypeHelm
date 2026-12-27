import type { Address } from "@solana/kit";
import type { TestProgram } from "typehelm/testing";
import { action, client, read } from "./engine.ts";

export async function scenario(t: TestProgram, user: Address) {
  const founder = await t.wallet();
  const issuer = founder.address;
  const mint = await t.mint({ authority: issuer, decimals: 0 });
  const sale = await t.pda("sale", mint);
  const destination = await t.tokenAccount({ mint, owner: user });
  t.ok(await t.send(founder, await client.launch({ issuer: founder, sale, mint }, { cap: 1000n, price: 10000n })));
  return {
    actions: {
      buy: action("Buy tokens", { Tokens: 10, "Maximum lamports": 100000 }, ([quantity, maxCost]) =>
        client.buy({ buyer: user, issuer, sale, mint, destination }, { quantity, maxCost }),
      ),
    },
    snapshot() {
      const s = read(t, sale, client.accounts.Sale)!;
      return { "Your tokens": t.tokenBalance(destination)!, Remaining: s.remaining, "Unit price": s.price, "Issuer balance": t.balance(issuer) };
    },
  };
}
