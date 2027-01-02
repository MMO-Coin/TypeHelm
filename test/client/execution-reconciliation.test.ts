import { describe, expect, it } from "vitest";
import { reconcileExecution, type HistoryRpc } from "../../src/execution/reconciliation.js";
import { append } from "../execution-journal.js";
import { hang, reply, setup, status } from "../execution-retry.js";
import { key } from "../proof-f2.js";

async function restart(version: 0 | 1 = 0) {
  const f = await setup(version);
  await append(f.handle, { status: "submitting" });
  const restored = (await f.journal.recover(f.executionId))!;
  const read = () => reconcileExecution(restored, f.history);
  return { ...f, read, restored };
}

describe("transaction reconciliation", () => {
  it.each([0, 1] as const)("verifies the original v%i receipt from history after restart", async (version) => {
    const { methods, signature, read, restored, land } = await restart(version);
    land();
    expect(await read()).toMatchObject({ status: "confirmed", receipt: { signature, version, slot: 109n, outcome: "succeeded" } });
    expect(methods.getSignatureStatuses).toHaveBeenCalledWith([signature], { searchTransactionHistory: true });
    expect(methods.getTransaction).toHaveBeenCalledWith(signature, { encoding: "base64", commitment: "confirmed", maxSupportedTransactionVersion: version });
    land("finalized");
    expect((await read()).status).toBe("finalized");
    expect(restored.entry.state.status).toBe("finalized");
    expect(methods.sendTransaction).not.toHaveBeenCalled();
    expect(methods.getBlockHeight).not.toHaveBeenCalled();
  });
  it("checks signed history even when signature status is missing and never infers success from missing metadata", async () => {
    const { methods, read, record } = await restart();
    methods.getTransaction.mockReturnValueOnce(reply({ ...record(), meta: null })).mockReturnValue(reply(record()));
    expect(await read()).toEqual({ status: "unknown", reason: "unavailable" });
    expect((await read()).status).toBe("confirmed");
  });
  it("keeps processed transactions pending and honors a finalized target", async () => {
    const { methods, restored, history, land, read } = await restart();
    methods.getSignatureStatuses.mockReturnValueOnce(status("processed"));
    expect(await read()).toEqual({ status: "unknown", reason: "pending" });
    land();
    expect(await reconcileExecution(restored, { ...history, commitment: "finalized" })).toEqual({ status: "unknown", reason: "pending" });
    land("finalized");
    expect((await read()).status).toBe("finalized");
  });
  it("separates a failed on-chain receipt from a transport failure", async () => {
    const { read, land, restored } = await restart();
    land("confirmed", "AccountNotFound");
    expect(await read()).toMatchObject({ status: "failed", receipt: { outcome: "failed" } });
    expect(restored.entry.state.status).toBe("failed");
  });
  it.each(["outcome", "slot"])("disputes conflicting %s evidence across providers", async (field) => {
    const { history, record, methods, land, restored } = await restart();
    land();
    const err = field === "outcome" ? "AccountNotFound" : null;
    const slot = field === "slot" ? 110n : 109n;
    const witness = {
      ...methods,
      getSignatureStatuses: () => status("confirmed", err, slot),
      getTransaction: () => reply(record(err, slot)),
    } as unknown as HistoryRpc;
    const result = await reconcileExecution(restored, { ...history, providers: [...history.providers, witness] });
    expect(result.status).toBe("disputed");
    expect(restored.entry.state.status).toBe("disputed");
    expect(methods.sendTransaction).not.toHaveBeenCalled();
  });
  it("rejects foreign clusters, inconsistent slots, outcomes and signed packets", async () => {
    const { history, restored, methods, record, read, land } = await restart();
    await expect(reconcileExecution(restored, { ...history, expectedGenesisHash: key(56) })).rejects.toMatchObject({ code: "EXECUTION_ID_MISMATCH" });
    methods.getGenesisHash.mockReturnValueOnce(reply(key(56)));
    expect((await read()).status).toBe("disputed");
    expect(methods.getSignatureStatuses).not.toHaveBeenCalled();
    land();
    const other = await setup();
    for (const bad of [record(null, 108n), record("AccountNotFound"), other.record(), { ...record(), version: 1 }]) {
      methods.getTransaction.mockReturnValueOnce(reply(bad));
      expect((await read()).status).toBe("disputed");
    }
  });
  it("bounds stalled providers and fails closed on stale status and unavailable history", async () => {
    const { methods, restored, history, read, land } = await restart();
    methods.getSignatureStatuses.mockReturnValueOnce(hang()).mockReturnValueOnce(status(null, null, 99n, 99n));
    expect(await reconcileExecution(restored, { ...history, timeoutMs: 15 })).toEqual({ status: "unknown", reason: "unavailable" });
    expect((await read()).status).toBe("unknown");
    land();
    methods.getTransaction.mockReturnValueOnce(reply(null));
    expect(await read()).toEqual({ status: "unknown", reason: "unavailable" });
    expect(restored.entry.state.status).toBe("unknown");
  });
});
