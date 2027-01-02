import { bytesEqual, isSignerRole, isWritableRole } from "@solana/kit";
import { BUDGET } from "../batch-layout.js";
import { planProofOperation, type ProofOperation, type ProofAction, type ProofOperationPlan, type ProofRpc } from "../proofs/execution.js";
import { prepareRentCleanup, readRentAccount, type CleanupApproval, type CleanupRpc } from "../proofs/checkpoint-lifecycle.js";
import { cancelProofInstruction } from "../proofs/temporary.js";
import { cancelVerificationInstruction } from "../proofs/incremental.js";
import { isU64 } from "../proofs/metadata.js";
import { readTransaction } from "../transactions/read.js";
import { ExecutionError } from "./errors.js";
import type { JournalEntry } from "./journal.js";
import type { HistoryRpc } from "./reconciliation.js";
import type { ExecutionReceipt } from "./types.js";

export function stop(message: string): never {
  throw new ExecutionError("RECOVERY_REQUIRED", message);
}

export function currentAction(plan: ProofOperationPlan, entry: JournalEntry): ProofAction {
  const { state, proof } = entry;
  const action = state.step === "cancel" ? plan.cancel : plan.steps[state.stepIndex];
  if (
    !proof ||
    proof.digest !== plan.digest ||
    state.executionId !== plan.executionId ||
    state.version !== plan.version ||
    proof.completed.length !== state.stepIndex ||
    !action ||
    action.kind !== state.step ||
    (state.step === "cancel" && (state.stepIndex === 0 || state.stepIndex >= plan.steps.length))
  )
    throw new ExecutionError("EXECUTION_ATTEMPT_MISMATCH", "Proof route or packet boundaries changed");
  return action;
}

/** A persisted signature is a hint. Match its signed action to the rebuilt plan,
 * including the session and refund accounts, before relying on its effects. */
export async function verifyProofReceipt(plan: ProofOperationPlan, rpc: HistoryRpc, action: ProofAction, receipt: ExecutionReceipt, abortSignal?: AbortSignal) {
  const tx = await readTransaction(rpc, receipt.signature, {
    expectedGenesisHash: plan.intent.genesisHash,
    maxSupportedTransactionVersion: plan.version,
    commitment: receipt.commitment,
    abortSignal,
  });
  if (
    !tx ||
    !tx.meta ||
    (tx.err === null) !== (receipt.outcome === "succeeded") ||
    tx.version !== plan.version ||
    tx.slot !== receipt.slot ||
    tx.feePayer !== plan.intent.feePayer ||
    !tx.signerAddresses.includes(plan.intent.claim.authority)
  )
    stop("Missing or conflicting proof receipt");
  const actual = tx.instructions.filter((ix) => ix.programAddress !== BUDGET);
  const expected = action.step.request.instructions;
  if (
    actual.length !== expected.length ||
    expected.some((ix, i) => {
      const observed = actual[i];
      const accounts = observed.accounts ?? [];
      return (
        ix.programAddress !== observed.programAddress ||
        !bytesEqual(ix.data ?? new Uint8Array(), observed.data ?? new Uint8Array()) ||
        accounts.length !== (ix.accounts?.length ?? 0) ||
        ix.accounts?.some(
          (account, j) =>
            account.address !== accounts[j].address ||
            (isSignerRole(account.role) && !isSignerRole(accounts[j].role)) ||
            (isWritableRole(account.role) && !isWritableRole(accounts[j].role)),
        )
      );
    })
  )
    stop("Signed proof instructions differ from the selected route");
  return tx;
}

export async function inspectNext(plan: ProofOperationPlan, rpc: ProofRpc, entry: JournalEntry, signal?: AbortSignal, restoring = false) {
  const { state, proof } = entry;
  currentAction(plan, entry);
  const slot = state.preparation?.verificationSlot ?? proof!.completed.at(-1)?.slot ?? 0n;
  const observed = await plan.inspect(rpc, slot, signal);
  if (observed.claimed || observed.index !== state.stepIndex) stop("Claim consumed, session missing or cursor differs from the journal");
  if (!restoring && state.step !== "cancel" && plan.expiry !== undefined && observed.slot >= plan.expiry) stop("Proof expired");
  return observed;
}

/** Recover a stalled upload or verification even if the original evidence
 * has expired. A PDA cursor alone cannot authorize a new send or an open.
 * Continuing the claim still requires resumeProofExecution and its journal. */
export async function recoverProofSession(rpc: CleanupRpc, operation: ProofOperation, channel: "rpc" | "protected") {
  const plan = await planProofOperation(operation, channel);
  const { executionId, sessionAddress, route, expiry, intent } = plan;
  if (!sessionAddress || expiry === undefined || (route !== "temporary" && route !== "incremental")) stop("Expected a session route");
  const address = sessionAddress;
  const expiresAtSlot = expiry;
  const { claim, feePayer: funder, genesisHash } = intent;
  const { programAddress, authority } = claim;
  let minimum = plan.steps[0].step.preparation?.minContextSlot ?? 0n;
  let lastIndex = 0;
  let disappeared = false;
  async function refresh(minSlot = minimum, signal?: AbortSignal) {
    if (!isU64(minSlot)) stop("Invalid recovery slot");
    const { slot, account } = await readRentAccount(rpc, genesisHash, plan.version, programAddress, address, minSlot > minimum ? minSlot : minimum, signal);
    if (slot < minimum) stop("Stale session read");
    if (!account) {
      if (lastIndex) disappeared = true;
      minimum = slot;
      return { status: "missing" as const, slot };
    }
    const index = plan.sessionCursor(account);
    if (disappeared || index < lastIndex) stop("Session reappeared or moved backwards");
    minimum = slot;
    lastIndex = index;
    const common = { slot, index, lockedRentLamports: account.lamports, funder };
    if (slot >= expiresAtSlot) return { ...common, status: "expired" as const, slotsRemaining: 0n };
    return { ...common, status: "active" as const, slotsRemaining: expiresAtSlot - slot, nextStep: plan.steps[index].kind };
  }
  async function planCleanup(approval: CleanupApproval, signal?: AbortSignal) {
    const copy = { ...approval };
    const state = await refresh(minimum, signal);
    if (state.status === "missing") stop("Cannot infer a refund from a missing session");
    if (state.status === "active" && copy.caller !== authority) stop("Only the authority can cancel a live session");
    const instruction =
      route === "temporary"
        ? cancelProofInstruction({ programAddress, buffer: address, funder }, copy.caller)
        : cancelVerificationInstruction({ programAddress, progress: address, funder }, copy.caller);
    return prepareRentCleanup(rpc, genesisHash, copy, state.slot, instruction, signal);
  }
  return Object.freeze({ executionId, route, address, expiresAtSlot, refresh, planCleanup });
}
