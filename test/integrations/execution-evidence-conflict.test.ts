import { expect, it, vi } from "vitest";
import { historyExample } from "../execution-history.js";
import { key } from "../proof-f2.js";
import { reply } from "../execution-retry.js";
import { createExecutionEvidence } from "../../src/execution/evidence/adapter.js";
import type { RecordEvidence } from "../../src/execution/evidence/types.js";
import { createTransactionCoordinator } from "../../src/execution/transaction-coordinator.js";
import { decodeRow, encodeRow } from "../../src/execution/journal-codec.js";
import { readBinding, encodeBinding } from "../../src/execution/operation-store.js";

it("keeps disagreeing finalized providers disputed", async () => {
  const f = await historyExample();
  f.source.conflict = true;
  const { history, c } = await f.execute();
  expect(c.status).toBe("disputed");
  expect(await history.inspect()).toMatchObject({ status: "disputed" });
  expect(f.readEffects).not.toHaveBeenCalled();
});
it("does not count two providers in one trust group as independent", async () => {
  const f = await historyExample();
  f.source.sameGroup = true;
  const { c } = await f.execute();
  expect(c.status).toBe("pending");
  expect(f.readEffects).not.toHaveBeenCalled();
});
it.each(["beneficiary", "authority", "authorityGeneration", "operationId", "slot", "signature", "transactionIndex", "blockHash", "changes"] as const)(
  "rejects a conflicting %s even after a match",
  async (field) => {
    const f = await historyExample(1);
    f.readEffects.mockImplementation(async (q) => [
      f.effects(q),
      {
        ...f.effects(q),
        [field]: field === "changes" ? [{ ...f.policy.changes[0], after: 15n }] : field === "slot" || field === "authorityGeneration" ? 1n : key(8),
      },
    ]);
    expect((await f.execute()).c.status).toBe("disputed");
  },
);
it("rejects a different genesis before reading evidence", async () => {
  const f = await historyExample();
  f.readers.rpc = { ...f.readers.rpc, getGenesisHash: () => reply(key(31)) } as typeof f.readers.rpc;
  expect((await f.execute()).c.status).toBe("disputed");
  expect(f.verifyRecord).not.toHaveBeenCalled();
});

it.each([
  ["missing summary", "unresolved"],
  ["unknown cardinality", "unresolved"],
  ["missing record", "unresolved"],
  ["missing slot", "unresolved"],
  ["foreign scope", "disputed"],
  ["later scope", "disputed"],
  ["foreign manifest", "disputed"],
  ["conflict", "disputed"],
  ["wrong slot", "disputed"],
  ["bad identity", "disputed"],
  ["invalid signature", "disputed"],
  ["unsupported", "unresolved"],
  ["no execution evidence", "unresolved"],
  ["modified archive", "disputed"],
] as const)("checks %s against the pinned record and coverage", async (scenario, status) => {
  const f = await historyExample();
  const original = f.verifyRecord.getMockImplementation()!;
  f.verifyRecord.mockImplementation(async (record, signal): Promise<RecordEvidence> => {
    const { summary, position, verification: v } = (await original(record, signal))!;
    const base = { summary, position, verification: v };
    switch (scenario) {
      case "missing summary":
        return { ...base, summary: undefined };
      case "unknown cardinality":
        return { ...base, summary: { ...summary!, expectedRecords: null } };
      case "missing record":
        return { ...base, summary: { ...summary!, missingRecords: 1n } };
      case "missing slot":
        return { ...base, position: undefined };
      case "foreign manifest":
        return { ...base, position: { ...position!, manifestRef: "foreign" } };
      case "conflict":
        return { ...base, summary: { ...summary!, disputedRecords: 1n } };
      case "wrong slot":
        return { ...base, position: { ...position!, slot: 108n } };
      case "bad identity":
        return { ...base, verification: { ...v, identity: "mismatched" } };
      case "invalid signature":
        return { ...base, verification: { ...v, signature: "invalid" } };
      case "unsupported":
        return { ...base, verification: { ...v, structure: "unsupported" } };
      case "no execution evidence":
        return { ...base, verification: { ...v, execution: "unknown" } };
      case "modified archive":
        return { ...base, verification: { ...v, archiveIntegrity: "mismatched" } };
      case "foreign scope":
      case "later scope": {
        const scope = { ...v.policy.scope, ...(scenario === "foreign scope" ? { programId: key(73) } : { endSlotExclusive: 109n }) };
        return { ...base, verification: { ...v, policy: { ...v.policy, scope } } };
      }
    }
  });
  const { history, c } = await f.execute();
  expect(await history.inspect()).toMatchObject({ status });
  expect(c.status).toBe(status === "unresolved" ? "pending" : "disputed");
  expect(f.readEffects).not.toHaveBeenCalled();
});

it("reports missing and contradictory block evidence separately", async () => {
  const f = await historyExample();
  f.block.mockImplementationOnce(() => reply(null));
  const { c, history } = await f.execute();
  expect(c.status).toBe("pending");
  f.block.mockImplementationOnce(() => reply({ blockhash: key(73), signatures: [] }));
  expect(await history.inspect()).toMatchObject({ status: "disputed", level: "E2" });
  f.block.mockImplementationOnce(() => reply({ blockhash: key(71), signatures: [...f.signatures(), ...f.signatures()] }));
  expect(await history.inspect()).toMatchObject({ status: "disputed" });
  expect(f.readEffects).not.toHaveBeenCalled();
});
it("rejects substituted packets, charges and instruction order", async () => {
  const f = await historyExample();
  const first = f.instructions[0];
  const instructions = [first, { ...first, data: Uint8Array.of(88) }];
  const binding = { ...f.options, request: { ...f.options.request, instructions } };
  const c = await createTransactionCoordinator(binding);
  await c.execute(f.approve);
  const history = await createExecutionEvidence(binding, f.policy, f.readers);
  expect(await history.inspect()).toMatchObject({ status: "verified" });
  const other = await historyExample();
  await other.execute();
  f.methods.getTransaction.mockImplementationOnce(() => other.methods.getTransaction());
  expect(await history.inspect()).toMatchObject({ status: "disputed" });
  f.control.fee++;
  expect(await history.inspect()).toMatchObject({ status: "disputed" });
  f.control.fee--;
  const reversed = await createExecutionEvidence(
    { ...binding, request: { ...binding.request, instructions: [...instructions].reverse() } },
    f.policy,
    f.readers,
  );
  expect(await reversed.inspect()).toMatchObject({ status: "disputed" });
});
it("checks the message digest independently of a consistent journal checksum", async () => {
  const f = await historyExample();
  const { c, history } = await f.execute();
  const { binding, raw } = (await readBinding(f.store, c.operationId))!;
  const { row } = await decodeRow(c.executionId, binding.row);
  const messageDigest = "f".repeat(64);
  const events = row.events.map((e) =>
    e.status === "prepared" ? { ...e, preparation: { ...e.preparation, messageDigest } } : e.status === "signed" ? { ...e, messageDigest } : e,
  );
  const changed = await encodeRow({ ...row, events });
  await decodeRow(c.executionId, changed);
  expect(await f.store.compareAndSwap(c.operationId, raw, await encodeBinding({ ...binding, row: changed }))).toBe(true);
  expect(await history.inspect()).toMatchObject({ level: "E2", status: "disputed" });
  expect(f.readEffects).toHaveBeenCalledOnce();
});
it("keeps missing effects, storage changes and timeouts unresolved and honors cancellation", async () => {
  const f = await historyExample();
  f.readEffects.mockResolvedValueOnce([]);
  const { history, c } = await f.execute();
  expect(c.status).toBe("pending");
  const raw = await f.store.read(c.operationId);
  vi.spyOn(f.store, "read").mockResolvedValueOnce(raw).mockResolvedValueOnce(null);
  expect(await history.inspect()).toMatchObject({ status: "unresolved" });
  f.verifyRecord.mockImplementationOnce(() => new Promise(() => {}));
  const limited = await f.create({ ...f.policy, timeoutMs: 50 });
  expect(await limited.inspect()).toMatchObject({ status: "unresolved" });
  await expect(history.inspect(AbortSignal.abort(new Error("stop")))).rejects.toThrow("stop");
  expect(f.methods.sendTransaction).toHaveBeenCalledOnce();
});
