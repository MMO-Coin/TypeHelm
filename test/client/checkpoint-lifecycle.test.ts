import { AccountRole, getAddressEncoder } from "@solana/kit";
import { createHash } from "node:crypto";
import { describe, it, expect, vi } from "vitest";
import { CHECKPOINT_SPACE } from "../../src/proofs/checkpoint.js";
import { compareCheckpointCosts, createCheckpointLifecycle, type CleanupRpc } from "../../src/proofs/checkpoint-lifecycle.js";
import { planCheckpointPublication } from "../../src/proofs/planner.js";
import { checkpointPair, observationOnly } from "../proof-checkpoint.js";
import { reply } from "../execution-retry.js";
import { genesis } from "../proof-planning.js";
import { key } from "../proof-f2.js";

const funding = { programAddress: key(100), rentLamports: 2000000n, maxRentLamports: 2000000n };
async function setup() {
  const [first, second] = await checkpointPair();
  const publication = (await planCheckpointPublication(first, funding)).selected!;
  const bytes = Buffer.alloc(CHECKPOINT_SPACE);
  createHash("sha256").update("account:SharedCheckpoint").digest().copy(bytes, 0, 0, 8);
  bytes.set(publication.request.instructions[0].data!.subarray(8, 72), 8);
  bytes.set(getAddressEncoder().encode(first.feePayer), 72);
  bytes.writeBigUInt64LE(150n, 104);
  bytes.writeBigUInt64LE(200n, 112);
  const bank = { slot: 155n, present: true, owner: funding.programAddress, executable: false, lamports: funding.rentLamports };
  const getMultipleAccounts = vi.fn(() =>
    reply({ context: { slot: bank.slot }, value: [bank.present ? { ...bank, data: [bytes.toString("base64"), "base64"] } : null] }),
  );
  const rpc = { getGenesisHash: () => reply(genesis), getMultipleAccounts } as unknown as CleanupRpc;
  const lifecycle = await createCheckpointLifecycle(rpc, second);
  return { first, second, publication, bank, bytes, lifecycle, rpc, getMultipleAccounts };
}

describe("confirmed checkpoint lifecycle", () => {
  it("discovers a shared read-only hit at a pinned confirmed slot", async () => {
    const { first, publication, lifecycle, getMultipleAccounts } = await setup();
    expect(await lifecycle.refresh()).toMatchObject({
      status: "hit",
      address: publication.cache,
      funder: first.feePayer,
      slotsRemaining: 45n,
      lockedRentLamports: funding.rentLamports,
    });
    expect(getMultipleAccounts).toHaveBeenCalledWith([publication.cache], { encoding: "base64", commitment: "confirmed", minContextSlot: 150n });
    const selected = (await lifecycle.planClaim()).selected!;
    expect(selected.route).toBe("checkpoint");
    if (selected.route !== "checkpoint") throw new Error("Expected cache");
    expect(selected.plan.request.instructions[0].accounts![3]).toEqual({ address: publication.cache, role: AccountRole.READONLY });
    expect(selected.plan.preparation?.minContextSlot).toBe(155n);
    await expect(lifecycle.planPublication(funding)).resolves.toMatchObject({ status: "hit" });
  });
  it("falls back only to direct execution on miss, never spends rent for a short witness", async () => {
    const { lifecycle, rpc, bank, second } = await setup();
    bank.present = false;
    expect((await lifecycle.planClaim()).selected).toMatchObject({ route: "direct", plan: { preparation: { minContextSlot: 155n } } });
    const short = await createCheckpointLifecycle(rpc, observationOnly(second));
    expect((await short.planClaim()).selected).toBeNull();
    await expect(short.planPublication(funding)).rejects.toThrow("full path");
    await expect(lifecycle.planPublication({ ...funding, maxRentLamports: 1n })).rejects.toMatchObject({ code: "FEE_CAP_EXCEEDED" });
    expect(await lifecycle.planPublication(funding)).toMatchObject({
      status: "planned",
      selected: { operation: "publish", preparation: { minContextSlot: 155n } },
    });
    expect(await lifecycle.reconcilePublication(155n)).toMatchObject({ status: "unresolved" });
    bank.present = true;
    expect(await lifecycle.reconcilePublication(155n)).toMatchObject({ status: "hit" });
  });
  it.each(["owner", "executable", "lamports", "stale", "subtree", "creation", "expiry", "discriminator"])(
    "rejects %s changes rather than treating them as a miss",
    async (field) => {
      const { lifecycle, bank, bytes } = await setup();
      await lifecycle.refresh();
      if (field === "owner") bank.owner = key(9);
      if (field === "executable") bank.executable = true;
      if (field === "lamports") bank.lamports = 0n;
      if (field === "stale") bank.slot--;
      if (field === "subtree") bytes[40] ^= 1;
      if (field === "creation") bytes.writeBigUInt64LE(156n, 104);
      if (field === "expiry") bytes.writeBigUInt64LE(201n, 112);
      if (field === "discriminator") bytes[0] ^= 1;
      await expect(lifecycle.reconcilePublication(155n)).rejects.toMatchObject({ code: "CONTEXT_MISMATCH" });
      await expect(lifecycle.planPublication(funding)).rejects.toMatchObject({ code: "CONTEXT_MISMATCH" });
    },
  );
  it("rejects disappearing live accounts and changes to the original refund recipient", async () => {
    const { lifecycle, bank, bytes } = await setup();
    expect((await lifecycle.refresh()).status).toBe("hit");
    bank.present = false;
    await expect(lifecycle.planPublication(funding)).rejects.toThrow("Conflicting checkpoint");
    bank.present = true;
    bank.slot = 200n;
    bytes[72] ^= 1;
    await expect(lifecycle.planCleanup({ version: 0, caller: key(3), maxTransactionFeeLamports: 5000n })).rejects.toThrow("Conflicting checkpoint");
  });
  it("rejects cross-market substitution and the wrong cluster", async () => {
    const { second, rpc } = await setup();
    const short = observationOnly(second);
    const ctx = short.claim.context;
    const marketId = ctx.expected.marketId + 1n;
    const foreign = {
      ...short,
      claim: { ...short.claim, context: { ...ctx, expected: { ...ctx.expected, marketId }, records: [{ ...ctx.records[0], marketId }] } },
    };
    const other = await createCheckpointLifecycle(rpc, foreign);
    await expect(other.refresh()).rejects.toMatchObject({ code: "CONTEXT_MISMATCH" });
    const wrong = await createCheckpointLifecycle(rpc, { ...second, expectedGenesisHash: key(7) });
    await expect(wrong.refresh()).rejects.toMatchObject({ code: "CLUSTER_MISMATCH" });
  });
  it("monitors the exclusive expiry boundary and never republishes an expired scope", async () => {
    const { bank, lifecycle } = await setup();
    bank.slot = 199n;
    expect(await lifecycle.refresh()).toMatchObject({ status: "hit", slotsRemaining: 1n });
    bank.slot++;
    expect(await lifecycle.refresh()).toMatchObject({ status: "expired", slotsRemaining: 0n });
    await expect(lifecycle.planClaim()).rejects.toThrow("Expired");
    bank.present = false;
    await expect(lifecycle.planPublication(funding)).rejects.toThrow("Expired");
  });
  it("compares reuse, compute, wire and fees without netting locked rent", () => {
    const packet = { wireBytes: 500, computeUnits: 30000, feeLamports: 5000n };
    const options = {
      direct: { ...packet, wireBytes: 935, computeUnits: 50000 },
      cached: packet,
      publication: { ...packet, wireBytes: 800 },
      cleanup: { ...packet, wireBytes: 200 },
      expectedUses: 3,
      rentLamports: funding.rentLamports,
    };
    const costs = compareCheckpointCosts(options);
    expect(costs.wireBytes).toEqual({ withoutCache: 2805n, withCache: 2500n, savings: 305n, firstSavingUse: 3n });
    expect(costs.computeUnits).toMatchObject({ savings: 0n, firstSavingUse: 4n });
    expect(costs.networkFeeLamports).toMatchObject({ savings: -10000n, firstSavingUse: null });
    expect(costs.lockedRentLamports).toBe(funding.rentLamports);
    expect(compareCheckpointCosts({ ...options, cleanup: { ...packet, computeUnits: null, feeLamports: null } })).toMatchObject({
      networkFeeLamports: null,
      computeUnits: null,
    });
    expect(() => compareCheckpointCosts({ ...options, expectedUses: 0 })).toThrow();
  });
});
