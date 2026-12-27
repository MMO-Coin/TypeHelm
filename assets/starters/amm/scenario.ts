import type { Address } from "@solana/kit";
import type { TestProgram } from "typehelm/testing";
import { action, client, read } from "./engine.ts";

export async function scenario(t: TestProgram, user: Address) {
  const maker = await t.wallet();
  const mint = await t.mint({ authority: maker.address, decimals: 0, supply: 101000n });
  const source = await t.tokenAccount({ mint, owner: maker.address, amount: 100000n });
  const pool = await t.pda("pool", maker, mint);
  const wallet = await t.tokenAccount({ mint, owner: user, amount: 1000n });
  const vault = await t.tokenAccount({ mint, owner: pool });
  t.ok(await t.send(maker, await client.seed({ maker, pool, source, vault }, { liquidity: 100000000n, tokens: 100000n })));
  const accounts = { trader: user, pool, vault, wallet };
  return {
    actions: {
      buy: action("Buy tokens", { "Lamports in": 1000000, "Minimum tokens": 980 }, ([amount, minimum]) =>
        client.swap(accounts, { amount, minimum, buy: true }),
      ),
      sell: action("Sell tokens", { "Tokens in": 100, "Minimum lamports": 90000 }, ([amount, minimum]) =>
        client.swap(accounts, { amount, minimum, buy: false }),
      ),
    },
    snapshot() {
      const p = read(t, pool, client.accounts.Pool)!;
      return { "Your tokens": t.tokenBalance(wallet)!, "Pool tokens": t.tokenBalance(vault)!, "Pool lamports": p.reserve, Fee: "30 bps" };
    },
  };
}
