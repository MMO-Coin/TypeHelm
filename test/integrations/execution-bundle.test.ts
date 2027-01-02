import { expect, it, vi } from "vitest";
import { executeProtectedBundle as execute, acquireExecutionReservation } from "../../src/execution/node.js";
import { reply } from "../execution-retry.js";
import { decodeTransaction, signPreparedTransaction, submitAndConfirmTransaction } from "../../src/transactions.js";
import { JITO_TIP_ACCOUNTS } from "../../src/jito.js";
import { bundleExample, receipt, transfer } from "../execution-bundle.js";
import { key } from "../proof-f2.js";

it.each([
  [1, 0],
  [2, 0],
  [2, 1],
  [5, 0],
] as const)("jointly reviews %i ordered v%i packets and charges a single static tip", async (count, version) => {
  const f = await bundleExample(count, version);
  const result = await execute(f.options, f.approve);
  expect(result.status).toBe("completed");
  expect(result.budget.totalLamports).toBe(BigInt(count * 5000 + 1000));
  expect(f.simulateBundle).toHaveBeenCalledOnce();
  expect(f.approve).toHaveBeenCalledOnce();
  expect(f.send).toHaveBeenCalledOnce();
  expect(f.verifyEffects).toHaveBeenCalledOnce();
  expect(f.methods.sendTransaction).not.toHaveBeenCalled();
  const [query, wires] = f.send.mock.calls[0];
  expect(query.signatures).toEqual(result.signatures);
  wires.forEach((wire, i) => {
    const tx = decodeTransaction(wire);
    expect(tx.instructions.slice(0, 2).map((ix) => Array.from(ix.data!))).toEqual([
      [1, i],
      [2, i],
    ]);
    expect(tx.messageBytes).toEqual(f.approve.mock.calls[0][0].members[i].transaction.messageBytes);
  });
});
it("fails joint simulation before approval, even if every individual simulation succeeded", async () => {
  const f = await bundleExample();
  f.simulateBundle.mockResolvedValue("mismatch");
  await expect(execute(f.options, f.approve)).rejects.toThrow(/simulation/);
  expect(f.approve).not.toHaveBeenCalled();
  expect(f.send).not.toHaveBeenCalled();
});
it("refuses duplicate packets across different operations", async () => {
  const f = await bundleExample(3);
  f.groups[1].request.instructions = f.groups[0].request.instructions;
  await expect(execute(f.options, f.approve)).rejects.toThrow(/Duplicate bundle/);
  expect(f.approve).not.toHaveBeenCalled();
});
it.each(["changed", "unknown", "multiple", "earlier", "missing"] as const)("rejects %s tip recipient or position", async (issue) => {
  const f = await bundleExample();
  const last = f.groups[1].request.instructions;
  if (issue === "changed") last.at(-1)!.accounts[1].address = JITO_TIP_ACCOUNTS[1];
  if (issue === "unknown") f.tip.recipient = key(7);
  if (issue === "multiple") last.push(transfer(f.payer.address, f.tip.recipient, 1000n));
  if (issue === "earlier") f.groups[0].request.instructions.push(last.pop()!);
  if (issue === "missing") last.pop();
  await expect(execute(f.options, f.approve)).rejects.toThrow();
  expect(f.approve).not.toHaveBeenCalled();
  expect(f.send).not.toHaveBeenCalled();
});
it.each(["network", "rent", "tip", "count", "overflow"] as const)("checks aggregate %s limits before approval", async (issue) => {
  const f = await bundleExample();
  const policy = { ...f.options.policy };
  if (issue === "network") policy.maxTotalFeeLamports--;
  if (issue === "tip") policy.maxTipLamports--;
  if (issue === "count") policy.maxTransactions = 1;
  if (issue === "rent" || issue === "overflow") {
    policy.maxTotalFeeLamports = policy.maxRentLamports = 2n ** 64n - 1n;
    const rentLamports = issue === "rent" ? 10n : 2n ** 63n;
    if (issue === "rent") policy.maxRentLamports = 15n;
    for (const g of f.groups) Object.assign(g, { rentLamports });
  }
  await expect(execute({ ...f.options, policy }, f.approve)).rejects.toThrow();
  expect(f.approve).not.toHaveBeenCalled();
  expect(f.send).not.toHaveBeenCalled();
});
it("checks every plan again after approval and before signing", async () => {
  const f = await bundleExample();
  await expect(
    execute(f.options, async (review) => {
      (review.members[1].transaction.messageBytes as unknown as Uint8Array)[0] ^= 1;
      return f.approve(review);
    }),
  ).rejects.toMatchObject({ code: "MESSAGE_CHANGED" });
  expect(f.send).not.toHaveBeenCalled();
});
it("stops an expired member without sending the other packet", async () => {
  const f = await bundleExample();
  await expect(
    execute(f.options, async (review) => {
      f.control.height = 701n;
      return f.approve(review);
    }),
  ).rejects.toMatchObject({ code: "BLOCKHASH_EXPIRED" });
  expect(f.send).not.toHaveBeenCalled();
  expect(f.methods.sendTransaction).not.toHaveBeenCalled();
});
it("requires an atomic provider and a complete approval", async () => {
  const f = await bundleExample();
  await expect(execute({ ...f.options, relay: { ...f.options.relay, atomic: false as never } }, f.approve)).rejects.toThrow(/atomic/);
  await expect(execute(f.options, async () => [[f.payer]])).rejects.toThrow(/every bundle member/);
  expect(f.send).not.toHaveBeenCalled();
});
it("reserves every operation before review and fences competing admissions", async () => {
  const f = await bundleExample();
  const other = await f.file.open();
  const approve = vi.fn(async (review) => {
    expect(await acquireExecutionReservation(other, f.groups[1].operation, [], "peer")).toBeNull();
    await expect(execute({ ...f.options, leases: other, workerId: "peer" }, f.approve)).rejects.toMatchObject({ code: "EXECUTION_ALREADY_ACTIVE" });
    return f.approve(review);
  });
  f.send.mockImplementationOnce(async (q, p) => {
    f.land(q, p);
    return receipt(q, "duplicate");
  });
  expect((await execute(f.options, approve)).status).toBe("completed");
  expect(f.send).toHaveBeenCalledOnce();
});
it("caps the sum of v1 priority bids even when the network total fits", async () => {
  const f = await bundleExample(2, 1);
  for (const g of f.groups) Object.assign(g.request, { priorityFeeLamports: 300n });
  let call = 0;
  f.methods.simulateTransaction.mockImplementation(() =>
    reply({ context: { slot: 101n }, value: { err: null, fee: ++call % 2 ? 5000n : 5300n, unitsConsumed: 50000n, loadedAccountsDataSize: 64000 } }),
  );
  const policy = { ...f.options.policy, maxTotalFeeLamports: 11600n, maxPriorityFeeLamports: 500n };
  await expect(execute({ ...f.options, policy }, f.approve)).rejects.toThrow(/Bundle exceeds maxPriorityFeeLamports/);
  expect(f.approve).not.toHaveBeenCalled();
  expect(f.send).not.toHaveBeenCalled();
});
it("blocks individual public submission of a reviewed member", async () => {
  const f = await bundleExample();
  await expect(
    execute(f.options, async (review) => {
      const plan = review.members[0].transaction;
      const signed = await signPreparedTransaction(plan, [f.payer]);
      await expect(submitAndConfirmTransaction(plan, signed, { rpcEvidence: f.groups[0].rpcEvidence })).rejects.toMatchObject({ code: "SUBMISSION_REJECTED" });
      throw new Error("Cancelled review");
    }),
  ).rejects.toThrow("Cancelled review");
  expect(f.methods.sendTransaction).not.toHaveBeenCalled();
  expect(f.send).not.toHaveBeenCalled();
});
