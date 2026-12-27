import type { Address } from "@solana/kit";
import type { TestProgram } from "typehelm/testing";
import { action, client, read } from "./engine.ts";
import { AuthorityType, getSetAuthorityInstruction } from "@solana-program/token";

export async function scenario(t: TestProgram, user: Address) {
  const owner = await t.wallet();
  const seller = owner.address;
  const mint = await t.mint({ authority: seller, decimals: 0, supply: 1n });
  const source = await t.tokenAccount({ mint, owner: seller, amount: 1n });
  const destination = await t.tokenAccount({ mint, owner: user });
  const listing = await t.pda("listing", seller, mint);
  const vault = await t.tokenAccount({ mint, owner: listing });
  t.ok(await t.send(owner, getSetAuthorityInstruction({ owned: mint, owner, authorityType: AuthorityType.MintTokens, newAuthority: null })));
  t.ok(await t.send(owner, await client.list({ seller: owner, listing, mint, source, vault }, { price: 5000000n })));
  return {
    actions: {
      purchase: action("Buy collectible", { "Agreed lamports": 5000000 }, ([price]) =>
        client.purchase({ buyer: user, seller, listing, vault, destination }, { price }),
      ),
    },
    snapshot() {
      const item = read(t, listing, client.accounts.Listing);
      return { Status: item ? "Listed" : "Sold", Price: item?.price ?? 0n, "In escrow": t.tokenBalance(vault) ?? 0n, Collected: t.tokenBalance(destination)! };
    },
  };
}
