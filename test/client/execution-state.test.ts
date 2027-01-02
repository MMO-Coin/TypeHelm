import { blockhash, getBase58Decoder, signature } from "@solana/kit";
import { describe, expect, it } from "vitest";
import { createExecutionMachine } from "../../src/execution/state.js";
import type { ExecutionAttempt, ExecutionEvent, ExecutionId, ExecutionReceipt } from "../../src/execution/types.js";
import { key } from "../proof-f2.js";

const attempt = { executionId: ("exec:v1:" + "a".repeat(64)) as ExecutionId, version: 0, step: "direct", stepIndex: 0, attempt: 0 } as const;
const preparation = { messageDigest: "aa".repeat(32), blockhash: blockhash(key(8)), lastValidBlockHeight: 500n, verificationSlot: 140n };
const sig = signature(getBase58Decoder().decode(new Uint8Array(64).fill(7)));
const signed = { status: "signed", signature: sig, messageDigest: preparation.messageDigest } as const;
const invalid = expect.objectContaining({ code: "INVALID_EXECUTION_STATE" });
const conflict = expect.objectContaining({ code: "INVALID_EXECUTION_RECEIPT" });

type Observation<T = ExecutionEvent> = T extends ExecutionEvent ? Omit<T, keyof ExecutionAttempt | "revision"> : never;
function start(input: ExecutionAttempt = attempt) {
  const machine = createExecutionMachine(input);
  const observe = (event: Observation) => machine.transition({ ...input, revision: machine.state.revision, ...event });
  const receipt: ExecutionReceipt = { version: input.version, signature: sig, slot: 155n, commitment: "confirmed", outcome: "succeeded" };
  function prepare() {
    observe({ status: "planned" });
    observe({ status: "prepared", preparation });
    observe({ status: "awaiting-signatures" });
  }
  function submit() {
    prepare();
    observe(signed);
    observe({ status: "submitting" });
    observe({ status: "submitted" });
  }
  return { machine, observe, receipt, prepare, submit };
}

describe("execution attempt state", () => {
  it.each([0, 1] as const)("keeps v%i pinned through confirmation and finality", (version) => {
    const { machine, observe, receipt, submit } = start({ ...attempt, version });
    const initial = machine.state;
    submit();
    const confirmed = observe({ status: "confirmed", receipt });
    expect(confirmed).toMatchObject({ status: "confirmed", revision: 7, version, receipt, preparation, signature: sig });
    expect(() => observe({ status: "finalized", receipt: { ...receipt, slot: 156n, commitment: "finalized" } })).toThrow(conflict);
    expect(machine.state).toBe(confirmed);
    const final = observe({ status: "finalized", receipt: { ...receipt, commitment: "finalized" } });
    expect(final).toMatchObject({ status: "finalized", revision: 8, receipt: { commitment: "finalized" } });
    expect(() => observe({ status: "disputed" })).toThrow(invalid);
    expect(initial).toEqual({ ...attempt, version, status: "created", revision: 0 });
    expect(confirmed.receipt?.commitment).toBe("confirmed");
  });

  it("rejects malformed attempt coordinates and events from other attempts", () => {
    for (const patch of [{ executionId: "bad" }, { attempt: -1 }, { stepIndex: 0.5 }, { attempt: 2 ** 53 }, { version: 2 }, { step: "unknown" }])
      expect(() => createExecutionMachine({ ...attempt, ...patch } as ExecutionAttempt)).toThrow(invalid);
    const { machine } = start();
    const event = { ...attempt, revision: 0, status: "planned" } as const;
    expect(() => machine.transition({ ...event, executionId: ("exec:v1:" + "b".repeat(64)) as ExecutionId })).toThrow(
      expect.objectContaining({ code: "EXECUTION_ID_MISMATCH" }),
    );
    for (const patch of [{ attempt: 1 }, { version: 1 }, { step: "write" }, { stepIndex: 1 }] as const)
      expect(() => machine.transition({ ...event, ...patch })).toThrow(expect.objectContaining({ code: "EXECUTION_ATTEMPT_MISMATCH" }));
    expect(machine.state.revision).toBe(0);
    machine.transition(event);
    expect(() => machine.transition(event)).toThrow(invalid);
  });

  it("requires valid preparation and the same digest when signing", () => {
    const { machine, observe } = start();
    expect(() => observe(signed)).toThrow(invalid);
    observe({ status: "planned" });
    for (const patch of [{ messageDigest: "aa" }, { blockhash: "bad" }, { verificationSlot: -1n }, { lastValidBlockHeight: 1n << 64n }])
      expect(() => observe({ status: "prepared", preparation: { ...preparation, ...patch } as typeof preparation })).toThrow(invalid);
    observe({ status: "prepared", preparation });
    expect(() => observe(signed)).toThrow(invalid);
    observe({ status: "awaiting-signatures" });
    expect(() => observe({ ...signed, messageDigest: "bb".repeat(32) })).toThrow(invalid);
    expect(() => observe({ ...signed, signature: "bad" as typeof sig })).toThrow(invalid);
    expect(() => observe({ status: "submitting" })).toThrow(invalid);
    expect(machine.state.revision).toBe(3);
  });

  it("only expires an unsent attempt past its inclusive last valid height", () => {
    const { observe, prepare } = start();
    prepare();
    observe(signed);
    for (const blockHeight of [499n, 500n, 1n << 64n]) expect(() => observe({ status: "expired", blockHeight })).toThrow(invalid);
    observe({ status: "expired", blockHeight: 501n });
    expect(() => observe({ status: "submitting" })).toThrow(invalid);
    expect(() => observe({ status: "planned" })).toThrow(invalid);
  });

  it("never treats ambiguity, expiry or stale reconciliation as permission to resend", () => {
    const { machine, observe, receipt, prepare } = start();
    prepare();
    observe(signed);
    observe({ status: "submitting" });
    for (const status of ["unknown", "reconciling", "disputed", "reconciling", "unknown"] as const) {
      expect(() => observe({ status: "cancelled" })).toThrow(invalid);
      expect(() => observe({ status: "submitting" })).toThrow(invalid);
      expect(() => observe({ status: "expired", blockHeight: 501n })).toThrow(invalid);
      observe({ status });
    }
    expect(() => machine.transition({ ...attempt, revision: 6, status: "reconciling" })).toThrow(invalid);
    expect(() => observe({ status: "confirmed", receipt })).toThrow(invalid);
    observe({ status: "reconciling" });
    observe({ status: "confirmed", receipt });
    observe({ status: "disputed" });
    observe({ status: "reconciling" });
    expect(() => observe({ status: "failed", receipt: { ...receipt, outcome: "failed" } })).toThrow(conflict);
    observe({ status: "finalized", receipt: { ...receipt, commitment: "finalized" } });
  });

  it("checks receipt signature, version, slot, outcome and commitment before advancing", () => {
    const { machine, submit, observe, receipt } = start({ ...attempt, step: "write", stepIndex: 2, attempt: 1 });
    submit();
    const submitted = machine.state;
    for (const patch of [
      { version: 1 },
      { signature: signature("1".repeat(64)) },
      { slot: 139n },
      { slot: 1n << 64n },
      { outcome: "failed" },
      { commitment: "finalized" },
      { commitment: "processed" },
    ])
      expect(() => observe({ status: "confirmed", receipt: { ...receipt, ...patch } as ExecutionReceipt })).toThrow(conflict);
    expect(() => observe({ status: "failed", receipt })).toThrow(conflict);
    expect(machine.state).toBe(submitted);
    observe({ status: "failed", receipt: { ...receipt, outcome: "failed" } });
    expect(() => observe({ status: "confirmed", receipt })).toThrow(invalid);
    expect(() => observe({ status: "planned" })).toThrow(invalid);
  });

  it.each(["blocked", "cancelled"] as const)("keeps %s attempts terminal", (status) => {
    const { observe, prepare } = start();
    prepare();
    observe({ status });
    expect(() => observe(signed)).toThrow(invalid);
    expect(() => observe({ status: "planned" })).toThrow(invalid);
  });

  it("retains immutable scalar snapshots only", () => {
    const extra = { signedBytes: Uint8Array.of(1), credentials: "discard" };
    const { machine, observe, receipt } = start({ ...attempt, ...extra });
    const original = { ...preparation, ...extra };
    const result = { ...receipt, ...extra, commitment: "finalized" as const };
    observe({ status: "planned" });
    observe({ status: "prepared", preparation: original });
    original.messageDigest = "bb".repeat(32);
    observe({ status: "awaiting-signatures" });
    observe({ ...signed, ...extra });
    observe({ status: "submitting" });
    observe({ status: "submitted" });
    observe({ status: "finalized", receipt: result });
    result.slot = 0n;
    expect(machine.state).toEqual({
      ...attempt,
      revision: 7,
      status: "finalized",
      preparation,
      signature: sig,
      receipt: { ...receipt, commitment: "finalized" },
    });
    for (const item of [machine, machine.state, machine.state.preparation, machine.state.receipt]) expect(Object.isFrozen(item)).toBe(true);
  });
});
