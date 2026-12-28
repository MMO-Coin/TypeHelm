import type { TestProgram } from "typehelm/testing";

// A single offer with disposable token accounts. Reset the ledger to start over.
export async function scenario(t: TestProgram) {
  const signer = await t.wallet();
  const maker = signer.address;
  const taker = await t.wallet();
  const mintA = await t.mint({ authority: maker, supply: 1000n });
  const mintB = await t.mint({ authority: taker.address, supply: 500n });
  const makerTokenA = await t.tokenAccount({ mint: mintA, owner: maker, amount: 1000n });
  const makerTokenB = await t.tokenAccount({ mint: mintB, owner: maker });
  const takerTokenA = await t.tokenAccount({ mint: mintA, owner: taker.address });
  const takerTokenB = await t.tokenAccount({ mint: mintB, owner: taker.address, amount: 500n });
  const seed = 1n;
  const offer = await t.pda("offer", maker, seed);
  const vault = await t.tokenAccount({ mint: mintA, owner: offer });
  const accounts = { maker: signer, offer, makerTokenA, vault };
  return {
    actions: {
      make: {
        label: "Create offer",
        fields: { "Offer A": 400, "Request B": 300 },
        instruction: async ([amountA, wantB]: bigint[]) => t.ix("make", { seed, amountA, wantB, mintB }, accounts),
      },
      take: {
        label: "Accept offer",
        fields: {},
        instruction: async () => t.ix("take", {}, { taker, maker, offer, takerTokenA, takerTokenB, makerTokenB, vault }),
      },
      refund: { label: "Refund offer", fields: {}, instruction: async () => t.ix("refund", {}, accounts) },
    },
    snapshot() {
      return {
        "Maker A": t.tokenBalance(makerTokenA),
        "Maker B": t.tokenBalance(makerTokenB),
        "Taker A": t.tokenBalance(takerTokenA),
        "Taker B": t.tokenBalance(takerTokenB),
      };
    },
  };
}
