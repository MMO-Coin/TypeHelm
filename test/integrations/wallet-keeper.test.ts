import { expect, it } from "vitest";
import { acquireExecutionReservation, executeReservedWalletTransaction } from "../../src/execution/node.js";
import { walletFixture } from "../wallet.js";
import { keeperFixture, paymentJob, budget } from "../keeper.js";
import { key } from "../proof-f2.js";
for (const version of [0, 1] as const) {
  it("v" + version + " wallet disconnect releases ownership but never transfers signing authority", async () => {
    const f = await keeperFixture();
    const k = f.keeper();
    const j = await paymentJob(version);
    const ui = walletFixture(j.payer);
    const id = await f.register(j.work);
    await k.enqueue(j.work);
    const owner = (await acquireExecutionReservation(f.store.leases, j.work.operation, [], "wallet"))!;
    try {
      expect(await k.poll(budget)).toEqual([]);
      ui.signTransaction.mockImplementationOnce(async () => {
        ui.invalidate();
        return [];
      });
      await expect(executeReservedWalletTransaction(owner, j.options, ui.ui)).rejects.toMatchObject({ code: "WALLET_CHANGED" });
      expect(j.methods.sendTransaction).not.toHaveBeenCalled();
      expect(ui.listeners.size).toBe(0);
    } finally {
      owner.release();
    }
    expect(await k.poll({ reads: 64, sends: 0 })).toEqual([]);
    expect(await k.poll(budget)).toEqual([{ id, outcome: "completed" }]);
    expect(j.approve).toHaveBeenCalledOnce();
    expect(j.methods.sendTransaction).toHaveBeenCalledOnce();
    await k.shutdown();
  });
  it("v" + version + " keeper recovers a wallet submission with zero send budget and no signer", async () => {
    const f = await keeperFixture();
    const j = await paymentJob(version);
    const ui = walletFixture(j.payer);
    const id = await f.register(j.work);
    const owner = (await acquireExecutionReservation(f.store.leases, j.work.operation, [], "wallet"))!;
    const submission = { ...j.options.submission, maxAttempts: 1 };
    Object.assign(j.options, { submission });
    j.control.hide = true;
    try {
      expect((await executeReservedWalletTransaction(owner, j.options, ui.ui)).status).toBe("pending");
    } finally {
      owner.release();
    }
    const peer = await f.open();
    const k = f.keeper({ store: peer });
    j.control.hide = false;
    await k.enqueue(j.work);
    expect(await k.poll({ reads: 64, sends: 0 })).toEqual([{ id, outcome: "completed" }]);
    expect(j.approve).not.toHaveBeenCalled();
    expect(j.work.eligible).not.toHaveBeenCalled();
    expect(j.methods.sendTransaction).toHaveBeenCalledOnce();
    const restart = (await acquireExecutionReservation(peer.leases, j.work.operation, [], "reader"))!;
    try {
      expect((await executeReservedWalletTransaction(restart, j.options)).status).toBe("completed");
    } finally {
      restart.release();
    }
    await k.shutdown();
  });
}
it("refuses another beneficiary or an absent wallet on an unsent reservation", async () => {
  const f = await keeperFixture();
  const j = await paymentJob();
  const owner = (await acquireExecutionReservation(f.store.leases, j.work.operation, [], "wallet"))!;
  try {
    await expect(executeReservedWalletTransaction(owner, j.options)).rejects.toMatchObject({ code: "RECOVERY_REQUIRED" });
    await expect(
      executeReservedWalletTransaction(owner, { ...j.options, operation: { ...j.work.operation, beneficiary: key(77) } }, walletFixture(j.payer).ui),
    ).rejects.toMatchObject({ code: "OPERATION_MISMATCH" });
    expect(j.methods.sendTransaction).not.toHaveBeenCalled();
  } finally {
    owner.release();
  }
});
