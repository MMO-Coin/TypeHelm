import { isBlockhash, isSignature } from "@solana/kit";
import { isU64 } from "../proofs/metadata.js";
import { ExecutionError } from "./errors.js";
import type { ExecutionAttempt, ExecutionEvent, ExecutionPreparation, ExecutionReceipt, ExecutionState, ExecutionStatus, ExecutionStep } from "./types.js";

const steps: readonly ExecutionStep[] = ["direct", "publish", "checkpoint", "open", "write", "advance", "finish", "cancel"];
const transitions: Record<ExecutionStatus, readonly ExecutionStatus[]> = {
  created: ["planned", "blocked", "cancelled"],
  planned: ["prepared", "blocked", "cancelled"],
  prepared: ["awaiting-signatures", "blocked", "expired", "cancelled"],
  "awaiting-signatures": ["signed", "blocked", "expired", "cancelled"],
  signed: ["submitting", "expired", "cancelled"],
  // After this boundary a packet may already have landed. Neither a timeout
  // nor blockhash expiry is permission to start a second attempt.
  submitting: ["submitted", "unknown", "disputed", "reconciling"],
  submitted: ["confirmed", "finalized", "failed", "unknown", "disputed", "reconciling"],
  unknown: ["reconciling", "disputed"],
  reconciling: ["confirmed", "finalized", "failed", "unknown", "disputed"],
  disputed: ["reconciling"],
  confirmed: ["finalized", "disputed"],
  finalized: [],
  blocked: [],
  expired: [],
  cancelled: [],
  failed: [],
};

function invalid(message: string): never {
  throw new ExecutionError("INVALID_EXECUTION_STATE", message);
}

function preparation(value: ExecutionPreparation) {
  if (!value) invalid("Missing preparation");
  const { messageDigest, blockhash, lastValidBlockHeight, verificationSlot } = value;
  if (
    typeof messageDigest !== "string" ||
    !/^[0-9a-f]{64}$/.test(messageDigest) ||
    typeof blockhash !== "string" ||
    !isBlockhash(blockhash) ||
    !isU64(lastValidBlockHeight) ||
    !isU64(verificationSlot)
  )
    invalid("Invalid preparation");
  return Object.freeze({ messageDigest, blockhash, lastValidBlockHeight, verificationSlot });
}

function receipt(state: ExecutionState, status: "confirmed" | "finalized" | "failed", value: ExecutionReceipt) {
  if (!value) throw new ExecutionError("INVALID_EXECUTION_RECEIPT", "Missing receipt");
  const { version, signature, slot, commitment, outcome } = value;
  if (
    version !== state.version ||
    signature !== state.signature ||
    !isU64(slot) ||
    slot < state.preparation!.verificationSlot ||
    (commitment !== "confirmed" && commitment !== "finalized") ||
    (status === "failed" ? outcome !== "failed" : outcome !== "succeeded" || commitment !== status) ||
    (state.receipt && (state.receipt.slot !== slot || state.receipt.outcome !== outcome))
  )
    throw new ExecutionError("INVALID_EXECUTION_RECEIPT", "Receipt conflicts with the signed attempt");
  return Object.freeze({ version, signature, slot, commitment, outcome });
}

/** One process-local attempt. The caller supplies verified observations from P0.
 * Keep only immutable scalar snapshots. No signing, submission or persistence. */
export function createExecutionMachine(input: ExecutionAttempt) {
  if (!input) invalid("Missing attempt");
  const { executionId, version, step, stepIndex, attempt } = input;
  if (
    typeof executionId !== "string" ||
    !/^exec:v1:[0-9a-f]{64}$/.test(executionId) ||
    (version !== 0 && version !== 1) ||
    !steps.includes(step) ||
    !Number.isSafeInteger(stepIndex) ||
    stepIndex < 0 ||
    !Number.isSafeInteger(attempt) ||
    attempt < 0
  )
    invalid("Invalid attempt");
  let state: ExecutionState = Object.freeze({ executionId, version, step, stepIndex, attempt, status: "created", revision: 0 });

  function transition(event: ExecutionEvent): ExecutionState {
    if (!event) invalid("Missing event");
    if (event.executionId !== executionId) throw new ExecutionError("EXECUTION_ID_MISMATCH", "Event belongs to a different execution");
    if (event.version !== version || event.step !== step || event.stepIndex !== stepIndex || event.attempt !== attempt)
      throw new ExecutionError("EXECUTION_ATTEMPT_MISMATCH", "Event belongs to a different step or attempt");
    const { status } = event;
    if (event.revision !== state.revision || !transitions[state.status].includes(status)) invalid("Stale event or invalid transition from " + state.status);

    const next = { ...state, status, revision: state.revision + 1 };
    switch (status) {
      case "prepared":
        next.preparation = preparation(event.preparation);
        break;
      case "signed": {
        const { signature, messageDigest } = event;
        if (typeof signature !== "string" || !isSignature(signature) || messageDigest !== state.preparation!.messageDigest)
          invalid("Signature does not identify the prepared message");
        next.signature = signature;
        break;
      }
      case "expired":
        if (!isU64(event.blockHeight) || event.blockHeight <= state.preparation!.lastValidBlockHeight) invalid("Blockhash lifetime has not elapsed");
        break;
      case "confirmed":
      case "finalized":
      case "failed":
        next.receipt = receipt(state, status, event.receipt);
        break;
    }
    state = Object.freeze(next);
    return state;
  }
  return Object.freeze({
    get state() {
      return state;
    },
    transition,
  });
}
