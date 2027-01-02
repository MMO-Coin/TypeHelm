import { blockhash, getBase58Decoder, signature } from "@solana/kit";
import { deriveExecutionId } from "../src/execution/identity.js";
import type { JournalHandle, JournalUpdate } from "../src/execution/journal.js";
import type { ExecutionAttempt, ExecutionEvent, ExecutionIntent } from "../src/execution/types.js";
import { key } from "./proof-f2.js";

export async function example(operationId = "trade:7", version: 0 | 1 = 0) {
  const intent: ExecutionIntent = {
    kind: "transaction",
    programAddress: key(100),
    authority: key(1),
    instructions: [{ programAddress: key(100), data: Uint8Array.of(5, 8) }],
    operationId,
    genesisHash: key(99),
    beneficiary: key(3),
    feePayer: key(2),
    policy: {
      version: 1,
      maxPriorityFeeLamports: 500n,
      maxTotalFeeLamports: 90000n,
      maxRentLamports: 90000n,
      maxTipLamports: 0n,
      maxTransactions: 8,
      maxAttempts: 3,
    },
  };
  const executionId = await deriveExecutionId(intent);
  const attempt = { executionId, version, step: "write", stepIndex: 2, attempt: 1 } as const;
  return { intent, attempt, executionId };
}
export const fees = { baseLamports: 5000n, priorityLamports: 200n, rentLamports: 123n, refundLamports: 0n, tipLamports: 0n };
export const preparation = {
  messageDigest: "af".repeat(32),
  blockhash: blockhash(key(7)),
  lastValidBlockHeight: (1n << 64n) - 1n,
  verificationSlot: 9007199254740993n,
};
export const sig = signature(getBase58Decoder().decode(new Uint8Array(64).fill(7)));
export const receipt = { version: 0, signature: sig, slot: preparation.verificationSlot + 1n, commitment: "confirmed", outcome: "succeeded" } as const;
export const signed = { status: "signed", signature: sig, messageDigest: preparation.messageDigest } as const;

type Observation<T = ExecutionEvent> = T extends ExecutionEvent ? Omit<T, keyof ExecutionAttempt | "revision"> : never;
export function append(handle: JournalHandle, observation: Observation, update?: JournalUpdate) {
  return handle.append({ ...handle.entry.state, ...observation }, update);
}
export async function prepare(handle: JournalHandle) {
  await append(handle, { status: "planned" });
  await append(handle, { status: "prepared", preparation }, { fees });
}
export async function submitting(handle: JournalHandle) {
  await prepare(handle);
  await append(handle, { status: "awaiting-signatures" });
  await append(handle, signed);
  await append(handle, { status: "submitting" });
}
