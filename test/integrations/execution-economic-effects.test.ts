import { expect, it } from "vitest";
import { address, type Address } from "@solana/kit";
import {
  createEconomicVerifier,
  createTransactionCoordinator,
  resumeTransactionExecution,
  type EconomicPlan,
  type BalanceObservation,
} from "../../src/execution.js";
import { transactionExample } from "../transaction-execution.js";
import { historyExample } from "../execution-history.js";
import { key } from "../proof-f2.js";
import { refund as operation } from "../fixtures/production/operations.js";

const recipient = operation.beneficiary;
const native = (before: bigint, after: bigint, address = recipient) => ({
  address,
  before: { token: null, amount: before },
  after: { token: null, amount: after },
});
const plan: EconomicPlan = { operation, feeLamports: 5000n, balances: [{ address: recipient, token: null, before: 10n, delta: 4n }] };
for (const version of [0, 1] as const) {
  it("v" + version + " reconciles exact fee and rent after delayed evidence without resending", async () => {
    const f = await transactionExample(version);
    const payer = f.payer.address;
    const target = {
      ...plan,
      balances: [...plan.balances, { address: payer, token: null, before: 10000n, delta: -4n }],
      rent: [{ account: recipient, payer, lamports: 80n }],
    };
    let visible = false;
    const verifyEffects = createEconomicVerifier(target, async (tx) =>
      visible ? { operation, signature: tx.signature, slot: tx.slot, balances: [native(10n, 94n), native(10000n, 4916n, payer)] } : null,
    );
    const options = { ...f.options, verifyEffects };
    const c = await createTransactionCoordinator(options);
    await c.execute(f.approve);
    expect(c.status).toBe("pending");
    visible = true;
    expect((await resumeTransactionExecution(options, c.executionId)).status).toBe("completed");
    expect(f.methods.sendTransaction).toHaveBeenCalledOnce();
  });
  it("v" + version + " disputes conflicting account deltas even with complete finalized history", async () => {
    const f = await historyExample(version);
    f.readEffects.mockImplementation(async (q) =>
      [14n, 15n].map((after) => ({ ...f.effects(q), economic: { ...q, operation, balances: [native(10n, after)] } })),
    );
    const policy = { ...f.policy, economic: plan };
    const { c } = await f.execute(policy);
    expect(c.status).toBe("disputed");
  });
}
it("distinguishes missing coverage from mismatches and never adds duplicate observations", async () => {
  const f = await historyExample();
  let balances: BalanceObservation[] = [];
  f.readEffects.mockImplementation(async (q) => [0, 1].map(() => ({ ...f.effects(q), economic: { ...q, operation, balances } })));
  const policy = { ...f.policy, economic: plan };
  const { history, c } = await f.execute(policy);
  expect(c.status).toBe("pending");
  expect(await history.inspect()).toMatchObject({ coverage: "incomplete", status: "unresolved" });
  balances = [native(10n, 14n)];
  expect(await history.inspect()).toMatchObject({ level: "E5", status: "verified" });
  balances.push(balances[0]);
  expect(await history.inspect()).toMatchObject({ status: "disputed" });
});
it.each(["mint", "owner", "decimals", "program", "withheld", "amount", "valid"] as const)(
  "checks token identity, amounts and withheld fees (%s)",
  async (field) => {
    const f = await transactionExample();
    const token = { mint: key(8), owner: key(9), decimals: 6, program: address("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb") as Address };
    const after = { token: { ...token }, amount: 14n, withheld: 3n };
    if (field === "amount" || field === "withheld") after[field]++;
    else if (field === "decimals") after.token.decimals++;
    else if (field !== "valid") after.token[field] = key(44);
    const verifyEffects = createEconomicVerifier({ ...plan, balances: [{ ...plan.balances[0], token, withheldDelta: 1n }] }, async (tx) => ({
      operation,
      slot: tx.slot,
      signature: tx.signature,
      balances: [{ address: recipient, before: { token, amount: 10n, withheld: 2n }, after }],
    }));
    const c = await createTransactionCoordinator({ ...f.options, verifyEffects });
    await c.execute(f.approve);
    expect(c.status).toBe(field === "valid" ? "completed" : "disputed");
  },
);
it("rejects duplicate targets, out of scope operations and rent without both accounts", async () => {
  const read = async () => null;
  expect(() => createEconomicVerifier({ ...plan, balances: [...plan.balances, ...plan.balances] }, read)).toThrow();
  expect(() => createEconomicVerifier({ ...plan, rent: [{ account: recipient, payer: key(20), lamports: 1n }] }, read)).toThrow();
  const f = await transactionExample();
  const verifyEffects = createEconomicVerifier({ ...plan, operation: { ...operation, nonce: 1n } }, read);
  await expect(createTransactionCoordinator({ ...f.options, verifyEffects })).rejects.toThrow(/economic plan/i);
  expect(f.methods.sendTransaction).not.toHaveBeenCalled();
});
