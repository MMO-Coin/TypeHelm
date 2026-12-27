import type { Address } from "@solana/kit";
import type { TestProgram } from "typehelm/testing";
import { action, client, read } from "./engine.ts";

export async function scenario(t: TestProgram, user: Address) {
  const seller = await t.wallet();
  const merchant = seller.address;
  const invoice = await t.pda("invoice", seller, 42n);
  t.ok(await t.send(seller, await client.issue({ merchant: seller, invoice }, { customer: user, reference: 42n, due: 2500000n })));
  return {
    actions: {
      pay: action("Pay invoice", { Lamports: 2500000 }, ([amount]) => client.pay({ customer: user, merchant, invoice }, { amount })),
    },
    snapshot() {
      const r = read(t, invoice, client.accounts.Invoice)!;
      return { Status: r.paid ? "Paid" : "Due", Invoice: "#42", Total: r.due, "Merchant balance": t.balance(merchant) };
    },
  };
}
