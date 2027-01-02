import { describe, it, expect, vi } from "vitest";
import { executeProtectedTransaction as execute, reconcileProtectedTransaction as reconcile } from "../../src/execution/delivery/protected.js";
import { resumeTransactionExecution } from "../../src/execution/transaction-coordinator.js";
import { createOperationJournal } from "../../src/execution/deduplication.js";
import { acquireExecutionOwnership } from "../../src/execution/ownership.js";
import { leaseFile } from "../execution-lease.js";
import { protectedExample } from "../protected-execution.js";

describe("protected handoff", () => {
  for (const version of [0, 1] as const) {
    it(`v${version} sends once even after a lost acknowledgement and delayed history`, async () => {
      const f = await protectedExample(version);
      f.control.hide = true;
      f.send.mockImplementation(async (_, wire) => {
        await f.land(wire).send();
        throw new TypeError("acknowledgement lost");
      });
      const result = await execute(f.options, f.relay, f.approve);
      expect(result.status).toBe("pending");
      expect(result.relay).toMatchObject({ status: "accepted", signature: result.signature });
      expect(f.approve).toHaveBeenCalledWith(expect.objectContaining({ delivery: "protected", protectedChannel: f.relay.channel }));
      expect(f.send).toHaveBeenCalledOnce();
      expect(f.lookup).toHaveBeenCalledOnce();
      expect(f.lookup.mock.calls[0][0]).toEqual(f.send.mock.calls[0][0]);
      await expect(execute(f.options, f.relay, f.approve)).rejects.toMatchObject({ code: "OPERATION_RECONCILIATION_REQUIRED" });
      f.control.hide = false;
      f.control.height = 1000n;
      const recovered = await reconcile(f.options, f.relay, result.executionId);
      expect(recovered).toMatchObject({ status: "completed", signature: result.signature });
      expect(f.lookup).toHaveBeenCalledTimes(2);
      expect(f.approve).toHaveBeenCalledOnce();
      expect(f.send).toHaveBeenCalledOnce();
      expect(f.methods.sendTransaction).not.toHaveBeenCalled();
    });
    it(`v${version} recovers from a crash after acceptance across SQLite owners`, async () => {
      const f = await protectedExample(version);
      const { open } = leaseFile();
      const leases = await open(true);
      const owner = (await acquireExecutionOwnership(leases, f.options.operation, "relay-A"))!;
      f.send.mockImplementation(async (query, wire) => {
        await f.land(wire).send();
        owner.release();
        return f.receipt(query);
      });
      await expect(execute({ ...f.options, store: owner.store }, f.relay, f.approve)).rejects.toThrow();
      const next = (await acquireExecutionOwnership(await open(), f.options.operation, "relay-B"))!;
      try {
        expect(next.existing?.status).toBe("submitting");
        const recovered = await reconcile({ ...f.options, store: next.store }, f.relay, next.existing!.executionId);
        expect(recovered.status).toBe("completed");
        expect(f.lookup).toHaveBeenCalledOnce();
        expect(f.send).toHaveBeenCalledOnce();
        expect(f.methods.sendTransaction).not.toHaveBeenCalled();
      } finally {
        next.release();
      }
    });
  }

  it("times out without acknowledgement or relay status and never falls back", async () => {
    const f = await protectedExample();
    f.send.mockImplementation(() => new Promise(() => {}));
    f.lookup.mockImplementation(() => new Promise(() => {}));
    const options = { ...f.options, submission: { ...f.options.submission, timeoutMs: 150 } };
    const result = await execute(options, f.relay, f.approve);
    expect(result).toMatchObject({ status: "pending", relay: "unavailable" });
    expect(f.send.mock.calls[0][2].aborted).toBe(true);
    expect(f.lookup.mock.calls[0][1].aborted).toBe(true);
    f.lookup.mockResolvedValue(null);
    expect(await reconcile(options, f.relay, result.executionId)).toMatchObject({ status: "pending", relay: "missing" });
    expect(f.send).toHaveBeenCalledOnce();
    expect(f.methods.sendTransaction).not.toHaveBeenCalled();
    expect(f.verifyEffects).not.toHaveBeenCalled();
  });

  it("settles independent chain evidence with both relay responses lost", async () => {
    const f = await protectedExample(1);
    f.send.mockImplementation(async (_, wire) => {
      await f.land(wire).send();
      throw new Error("offline");
    });
    f.lookup.mockRejectedValue(Error("relay unavailable"));
    const result = await execute(f.options, f.relay, f.approve);
    expect(result).toMatchObject({ status: "completed", relay: "unavailable" });
    expect(f.verifyEffects).toHaveBeenCalledOnce();
    expect(f.methods.sendTransaction).not.toHaveBeenCalled();
  });

  it.each(["channel", "signature", "operationId", "executionId", "receiptId", "status"] as const)("disputes unrelated relay %s", async (field) => {
    const f = await protectedExample();
    f.lookup.mockImplementation(async (q) => ({ ...f.receipt(q), [field]: field === "status" ? "rejected" : "unrelated" }));
    const result = await execute(f.options, f.relay, f.approve);
    expect(result).toMatchObject({ status: "disputed", relay: "disputed" });
    expect(f.methods.sendTransaction).not.toHaveBeenCalled();
    expect(f.send).toHaveBeenCalledOnce();
  });

  it("rejects channel replacement or public resumption before provider calls", async () => {
    const f = await protectedExample();
    const original = await execute(f.options, f.relay, f.approve);
    const lookup = vi.fn();
    await expect(reconcile(f.options, { ...f.relay, channel: "other", lookup }, original.executionId)).rejects.toMatchObject({ code: "OPERATION_MISMATCH" });
    await expect(resumeTransactionExecution(f.options, original.executionId)).rejects.toMatchObject({ code: "OPERATION_MISMATCH" });
    expect(lookup).not.toHaveBeenCalled();
    expect(f.methods.sendTransaction).not.toHaveBeenCalled();
  });

  it("keeps observation read-only when a wallet declined", async () => {
    const f = await protectedExample();
    await expect(
      execute(f.options, f.relay, async () => {
        throw Error("declined");
      }),
    ).rejects.toThrow("declined");
    const journal = await createOperationJournal(f.store, f.options.operation);
    const before = await f.store.read(journal.operationId);
    const id = (await journal.lookup())!.executionId;
    await expect(reconcile(f.options, f.relay, id)).rejects.toMatchObject({ code: "RECOVERY_REQUIRED" });
    expect(await f.store.read(journal.operationId)).toBe(before);
    expect(f.send).not.toHaveBeenCalled();
    expect((await execute(f.options, f.relay, f.approve, id)).status).toBe("completed");
  });
});
