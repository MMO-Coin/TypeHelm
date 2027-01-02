import { describe, it, expect, vi } from "vitest";
import type { Base64EncodedWireTransaction } from "@solana/kit";
import {
  authorizeProtectedTransaction as authorize,
  executeAuthorizedTransaction as redeem,
  reconcileProtectedTransaction as reconcile,
  executeProtectedTransaction,
} from "../../src/execution/delivery/protected.js";
import { createOperationJournal } from "../../src/execution/deduplication.js";
import { exportExecutionEvidence } from "../../src/execution/export.js";
import { readBinding } from "../../src/execution/operation-store.js";
import { acquireExecutionOwnership } from "../../src/execution/ownership.js";
import { leaseFile } from "../execution-lease.js";
import { key } from "../proof-f2.js";
import { protectedExample } from "../protected-execution.js";

describe("application-owned pre-signed authorizations", () => {
  it("reconciles after a lost acknowledgement and expiry without reopening custody", async () => {
    const f = await protectedExample(1);
    const ref = await f.issue();
    f.control.hide = true;
    f.send.mockImplementation(async (_, wire) => {
      await f.land(wire).send();
      throw new TypeError("lost acknowledgement");
    });
    f.lookup.mockResolvedValue(null);
    expect(await redeem(f.options, f.relay, ref, f.access)).toMatchObject({ status: "pending", relay: "missing" });
    f.control.hide = false;
    f.clock.now = ref.expiresAt;
    f.control.height = ref.lastValidBlockHeight + 1n;
    f.lookup.mockRejectedValue(Error("unavailable"));
    expect(await reconcile(f.options, f.relay, ref)).toMatchObject({ status: "completed", relay: "unavailable" });
    expect(f.send).toHaveBeenCalledOnce();
    expect(f.custody.take).toHaveBeenCalledOnce();
    expect(f.methods.sendTransaction).not.toHaveBeenCalled();
  });

  it("rejects an expired issuance without reserving the operation", async () => {
    const f = await protectedExample();
    f.clock.now = f.window.expiresAt;
    await expect(f.issue()).rejects.toMatchObject({ code: "INVALID_EXECUTION_INTENT" });
    const journal = await createOperationJournal(f.store, f.options.operation);
    expect(await journal.lookup()).toBeNull();
    expect(f.approve).not.toHaveBeenCalled();
    expect(f.custody.save).not.toHaveBeenCalled();
  });

  it("keeps an orphaned application record unusable after a failed registration", async () => {
    const f = await protectedExample();
    const store = {
      ...f.store,
      async compareAndSwap(...args: Parameters<typeof f.store.compareAndSwap>) {
        if (f.custody.save.mock.calls.length) return false;
        return f.store.compareAndSwap(...args);
      },
    };
    await expect(authorize({ ...f.options, store }, f.relay, f.window, f.approve, f.custody, f.now)).rejects.toMatchObject({
      code: "EXECUTION_ALREADY_ACTIVE",
    });
    f.clock.now = 100n;
    const [ref] = f.custody.save.mock.calls[0];
    await expect(redeem(f.options, f.relay, ref, f.access)).rejects.toMatchObject({ code: "OPERATION_MISMATCH" });
    expect(f.custody.take).not.toHaveBeenCalled();
    expect(f.send).not.toHaveBeenCalled();
  });

  it("rejects an explicitly substituted lifetime even if the original wire is available", async () => {
    const f = await protectedExample();
    const ref = await f.issue();
    const lifetime = { blockhash: ref.blockhash, lastValidBlockHeight: ref.lastValidBlockHeight + 1n };
    await expect(redeem({ ...f.options, preparation: { lifetime } }, f.relay, ref, f.access)).rejects.toMatchObject({ code: "INVALID_EXECUTION_INTENT" });
    expect(f.custody.take).not.toHaveBeenCalled();
    expect(f.send).not.toHaveBeenCalled();
  });
  for (const version of [0, 1] as const) {
    it(`v${version} persists only a redacted pin and delivers the exact packet once`, async () => {
      const f = await protectedExample(version);
      const ref = await f.issue();
      const [saved, wire] = f.custody.save.mock.calls[0];
      expect(saved).toEqual(ref);
      expect(f.approve).toHaveBeenCalledWith(
        expect.objectContaining({ delivery: "protected", protectedChannel: f.relay.channel }),
        f.window,
        f.options.operation,
      );
      expect(f.send).not.toHaveBeenCalled();
      expect(f.methods.sendTransaction).not.toHaveBeenCalled();
      const binding = await readBinding(f.store, ref.operationId);
      expect(binding?.binding.transactionContext).toBe(ref.reference);
      expect(binding?.raw).not.toContain(wire);
      expect(binding?.raw).not.toContain(ref.packetDigest);
      await expect(reconcile(f.options, f.relay, ref)).rejects.toMatchObject({ code: "RECOVERY_REQUIRED" });
      await expect(executeProtectedTransaction(f.options, f.relay, f.approve, ref.executionId)).rejects.toMatchObject({ code: "OPERATION_MISMATCH" });
      const result = await redeem(f.options, f.relay, { ...ref }, f.access);
      expect(result).toMatchObject({ status: "completed", relay: { status: "accepted" } });
      expect(f.send.mock.calls[0][1]).toBe(wire);
      expect(f.methods.getLatestBlockhash).toHaveBeenCalledOnce();
      expect(f.methods.simulateTransaction).toHaveBeenCalledTimes(4);
      f.clock.now = 200n;
      expect((await reconcile(f.options, f.relay, ref)).status).toBe("completed");
      expect((await redeem(f.options, f.relay, ref, f.access)).status).toBe("completed");
      expect(f.custody.take).toHaveBeenCalledOnce();
      expect(f.approve).toHaveBeenCalledOnce();
      expect(f.send).toHaveBeenCalledOnce();
      expect(f.methods.sendTransaction).not.toHaveBeenCalled();
      const journal = await createOperationJournal(f.store, f.options.operation);
      const rows = await journal.list();
      expect(rows).toHaveLength(1);
      for (const data of [
        await f.store.read(ref.operationId),
        exportExecutionEvidence(rows, "jsonl"),
        exportExecutionEvidence(rows, "csv"),
        JSON.stringify(result),
      ]) {
        expect(data).not.toContain(wire);
        expect(data).not.toMatch(/privateKey|signedTransaction|messageBytes|secretKey/);
      }
    });

    it(`v${version} rejects changed bytes returned by custody`, async () => {
      const f = await protectedExample(version);
      const ref = await f.issue();
      const bytes = Buffer.from(f.custody.save.mock.calls[0][1], "base64");
      bytes[bytes.length - 1] ^= 1;
      f.custody.take.mockResolvedValue(bytes.toString("base64") as Base64EncodedWireTransaction);
      await expect(redeem(f.options, f.relay, ref, f.access)).rejects.toMatchObject({ code: "INVALID_EXECUTION_INTENT" });
      expect(f.send).not.toHaveBeenCalled();
      expect(f.methods.sendTransaction).not.toHaveBeenCalled();
    });
  }

  it.each([
    "nonce",
    "market",
    "order",
    "beneficiary",
    "authority",
    "instruction",
    "channel",
    "expiry",
    "notBefore",
    "digest",
    "fee",
    "reference",
    "version",
    "context",
  ] as const)("rejects changed %s before accessing custody", async (field) => {
    const f = await protectedExample();
    const ref = { ...(await f.issue()) };
    const operation = { ...f.options.operation };
    const options = { ...f.options, operation };
    const relay = { ...f.relay };
    if (field === "nonce") operation.nonce += 1n;
    if (field === "market") operation.scope = key(91);
    if (field === "order") operation.subject = key(92);
    if (field === "beneficiary") operation.beneficiary = key(93);
    if (field === "authority") options.authority = key(94);
    if (field === "instruction") f.instructions[0].data[1] ^= 1;
    if (field === "channel") relay.channel = "replacement";
    if (field === "expiry") ref.expiresAt += 1n;
    if (field === "notBefore") ref.notBefore = 0n;
    if (field === "digest") ref.packetDigest = "f".repeat(64);
    if (field === "fee") ref.networkFeeLamports += 1n;
    if (field === "reference") ref.reference = "0".repeat(64);
    if (field === "version") ref.version = 1;
    if (field === "context") options.preparation = { marginBps: 500 };
    await expect(redeem(options, relay, ref, f.access)).rejects.toThrow();
    expect(f.custody.take).not.toHaveBeenCalled();
    expect(f.send).not.toHaveBeenCalled();
    expect(f.methods.sendTransaction).not.toHaveBeenCalled();
  });

  it.each([99n, 105n, 106n])("rejects outside the authorized window at %s", async (time) => {
    const f = await protectedExample();
    const ref = await f.issue();
    const before = await f.store.read(ref.operationId);
    f.clock.now = time;
    await expect(redeem(f.options, f.relay, ref, f.access)).rejects.toMatchObject({ code: "INVALID_EXECUTION_INTENT" });
    expect(await f.store.read(ref.operationId)).toBe(before);
    expect(f.custody.take).not.toHaveBeenCalled();
    expect(f.send).not.toHaveBeenCalled();
  });

  it("checks block height before consuming a permit", async () => {
    const f = await protectedExample();
    const ref = await f.issue();
    f.control.height = ref.lastValidBlockHeight + 1n;
    await expect(redeem(f.options, f.relay, ref, f.access)).rejects.toThrow();
    expect(f.custody.take).not.toHaveBeenCalled();
    expect(f.send).not.toHaveBeenCalled();
  });

  it("rejects changed simulation output before releasing the packet", async () => {
    const f = await protectedExample(1);
    const ref = await f.issue();
    const simulate = f.methods.simulateTransaction.getMockImplementation()!;
    f.methods.simulateTransaction.mockImplementation(() => ({
      send: async () => {
        const response = (await simulate().send()) as { context: { slot: bigint }; value: Record<string, unknown> };
        return { ...response, value: { ...response.value, fee: 5100n } };
      },
    }));
    await expect(redeem(f.options, f.relay, ref, f.access)).rejects.toThrow();
    expect(f.custody.take).not.toHaveBeenCalled();
    expect(f.send).not.toHaveBeenCalled();
  });

  it("fails closed for a revoked permit or expiry during custody", async () => {
    const f = await protectedExample();
    const ref = await f.issue();
    f.custody.take.mockResolvedValueOnce(null).mockImplementationOnce(async () => {
      f.clock.now = ref.expiresAt;
      return f.custody.save.mock.calls[0][1];
    });
    for (let i = 0; i < 2; i++) await expect(redeem(f.options, f.relay, ref, f.access)).rejects.toThrow();
    expect(f.send).not.toHaveBeenCalled();
    expect(f.methods.sendTransaction).not.toHaveBeenCalled();
  });

  it("checks expiry again immediately after the durable submitting marker", async () => {
    const f = await protectedExample();
    const ref = await f.issue();
    const store = {
      ...f.store,
      async compareAndSwap(...args: Parameters<typeof f.store.compareAndSwap>) {
        const result = await f.store.compareAndSwap(...args);
        if (result && args[2].includes("submitting")) f.clock.now = ref.expiresAt;
        return result;
      },
    };
    f.lookup.mockResolvedValue(null);
    const observed = await redeem({ ...f.options, store }, f.relay, ref, f.access);
    expect(observed.status).toBe("pending");
    expect(f.send).not.toHaveBeenCalled();
    expect(f.methods.sendTransaction).not.toHaveBeenCalled();
  });

  it("does not register a permit after custody storage failure", async () => {
    const f = await protectedExample();
    f.custody.save.mockRejectedValue(new Error("store unavailable"));
    await expect(f.issue()).rejects.toThrow("store unavailable");
    const [ref] = f.custody.save.mock.calls[0];
    f.clock.now = 100n;
    await expect(redeem(f.options, f.relay, ref, f.access)).rejects.toMatchObject({ code: "OPERATION_MISMATCH" });
    expect(f.custody.take).not.toHaveBeenCalled();
    expect(f.send).not.toHaveBeenCalled();
  });

  it("stops a stale SQLite owner while custody is in flight", async () => {
    const f = await protectedExample(1);
    const { open } = leaseFile();
    const owner = (await acquireExecutionOwnership(await open(true), f.options.operation, "issuer"))!;
    const options = { ...f.options, store: owner.store };
    const ref = await authorize(options, f.relay, f.window, f.approve, f.custody, f.now);
    f.clock.now = ref.notBefore;
    const take = vi.fn(async () => {
      owner.release();
      return f.custody.save.mock.calls[0][1];
    });
    await expect(redeem(options, f.relay, ref, { store: { take }, now: f.now })).rejects.toMatchObject({ code: "RECOVERY_REQUIRED" });
    expect(take).toHaveBeenCalledOnce();
    expect(f.send).not.toHaveBeenCalled();
  });
});
