import { describe, expect, it } from "vitest";
import { AccountRole, address } from "@solana/kit";
import { receiptFees } from "../../src/execution/fees.js";
import { JITO_TIP_ACCOUNTS } from "../../src/jito.js";
import type { HistoricalTransaction } from "../../src/transactions/read.js";
import { key } from "../proof-f2.js";

const payer = key(1),
  session = key(2);
const extra = { programAddress: key(5) };
const tip = {
  programAddress: address("11111111111111111111111111111111"),
  accounts: [
    { address: payer, role: AccountRole.WRITABLE_SIGNER },
    { address: JITO_TIP_ACCOUNTS[0], role: AccountRole.WRITABLE },
  ],
  data: Uint8Array.of(2, 0, 0, 0, 232, 3, 0, 0, 0, 0, 0, 0),
};

describe.each([0, 1] as const)("v%i proof session refunds", (version) => {
  function packet(postBalances: bigint[], other: typeof extra = extra) {
    return {
      version,
      feePayer: payer,
      accountKeys: [payer, session, JITO_TIP_ACCOUNTS[0]],
      instructions: [{ programAddress: key(4) }, other],
      meta: { err: null, fee: 5000n, preBalances: [10000n, 8000n, 0n], postBalances },
    } as unknown as HistoricalTransaction;
  }
  it.each(["finish", "cancel"] as const)("requires funder credit in a batched %s", (step) => {
    const fees = (balances: bigint[]) => receiptFees(packet(balances), step, session, true);
    expect(() => fees([5000n, 0n, 8000n])).toThrow("Unverified rent refund");
    expect(() => fees([12999n, 0n, 1n])).toThrow("Unverified rent refund");
    expect(() => fees([13000n, 1n, 0n])).toThrow("Missing session closure");
    expect(() => fees([13000n])).toThrow("Missing session balance");
    expect(fees([13000n, 0n, 0n]).refundLamports).toBe(8000n);
  });
  it("separates signed tips from the refund and rejects unexplained differences", () => {
    expect(receiptFees(packet([12000n, 0n, 1000n], tip), "finish", session, true)).toMatchObject({ refundLamports: 8000n, tipLamports: 1000n });
    expect(() => receiptFees(packet([12000n, 0n, 1000n]), "finish", session, true)).toThrow("Unverified rent refund");
  });
});
