import { describe, it, expect } from "vitest";
import { exportExecutionEvidence, importExecutionEvidence } from "../../src/execution/export.js";
import { liveApproval, type JournalHandle } from "../../src/execution/journal.js";
import { createMemoryJournal } from "../../src/execution/memory.js";
import { defaultRetention } from "../../src/execution/retention.js";
import { append, example, receipt, submitting } from "../execution-journal.js";

describe("redacted execution evidence", () => {
  it.each(["csv", "jsonl"] as const)("round trips %s as unverified coordinates without serializing private fields", async (format) => {
    const { intent, attempt } = await example("sensitive-operation");
    const journal = createMemoryJournal();
    const handle = await journal.begin(intent, attempt);
    await submitting(handle);
    await append(handle, { status: "submitted" });
    await append(handle, { status: "confirmed", receipt });
    const secret = { privateKey: "hidden-secret", signedWire: "raw-signed-wire", rpc: "https://user:password@private", sign: () => {} };
    const entry = { ...handle.entry, ...secret, state: { ...handle.entry.state, ...secret, receipt: { ...receipt, ...secret } } };
    const text = exportExecutionEvidence([entry], format);
    expect(text).not.toMatch(/secret|wire|password|private|sensitive-operation|messageDigest|blockhash/i);
    const imported = importExecutionEvidence(text, format);
    expect(imported.verified).toBe(false);
    expect(imported.hints).toMatchObject([{ signature: receipt.signature, slot: receipt.slot, reportedStatus: "confirmed", executionId: attempt.executionId }]);
    expect(() => liveApproval(imported.hints[0] as unknown as JournalHandle)).toThrow("observation only");
    expect(Object.isFrozen(imported.hints[0])).toBe(true);
    expect(() => importExecutionEvidence(text.replace(attempt.executionId, "=1+2"), format)).toThrow();
    expect(() => importExecutionEvidence(text.replace(String(receipt.slot), "18446744073709551616"), format)).toThrow();
    expect(() => exportExecutionEvidence([{ ...entry, programAddress: "=1+2" as never }], format)).toThrow();
  });
  it("retains unresolved rows under quota pressure and rejects additional import fields", async () => {
    expect(defaultRetention).toEqual({ successMs: 30 * 86400000, failureMs: 7 * 86400000, maxSettled: 1000 });
    const { attempt, intent } = await example();
    const journal = createMemoryJournal();
    const handle = await journal.begin(intent, attempt);
    await submitting(handle);
    await append(handle, { status: "unknown" });
    expect(await journal.prune({ ...defaultRetention, maxSettled: 0 })).toBe(0);
    const text = exportExecutionEvidence(await journal.list(), "jsonl");
    expect(importExecutionEvidence(text, "jsonl").hints[0]).toMatchObject({ reportedStatus: "unknown", slot: null });
    expect(() => importExecutionEvidence(JSON.stringify({ ...JSON.parse(text), signer: true }), "jsonl")).toThrow();
    expect(() => importExecutionEvidence("signature,verified\nabc,true", "csv")).toThrow();
  });
});
