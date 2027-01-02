import { getSignatureFromTransaction, type TransactionSigner } from "@solana/kit";
import { planProofOperation, type ProofOperation, type ProofRpc } from "../proofs/execution.js";
import type { PreparedTransaction } from "../transactions/prepare.js";
import { signPreparedTransaction } from "../transactions/sign.js";
import { assertFence } from "./fencing.js";
import { historyPolicy } from "./history-policy.js";
import { ExecutionError } from "./errors.js";
import { checkFeeAge, createExecutionBudget, sampleExecutionFee, type PacketAllowance } from "./fees.js";
import { executionMessageDigest } from "./identity.js";
import type { ExecutionJournal, JournalFees, JournalHandle } from "./journal.js";
import { reconcileExecution, type HistoryRpc } from "./reconciliation.js";
import { currentAction, inspectNext, stop, verifyProofReceipt } from "./recovery.js";
import { submitExecutionWithRetry, type ExecutionRetryOptions } from "./retry.js";
import type { ExecutionId, ExecutionStep } from "./types.js";

export interface ProofCoordinatorOptions extends ProofOperation {
  readonly journal: ExecutionJournal;
  readonly rpc: ProofRpc & HistoryRpc;
  readonly submission: Omit<ExecutionRetryOptions, "checkClaim">;
}
export interface ProofReview {
  readonly executionId: ExecutionId;
  readonly index: number;
  readonly step: ExecutionStep;
  readonly transaction: PreparedTransaction;
  readonly fees: JournalFees;
  readonly market?: PacketAllowance["market"];
}
export type ApproveProofStep = (review: ProofReview) => Promise<readonly TransactionSigner[]>;
export type ProofExecutionStatus = "ready" | "pending" | "completed" | "cancelled" | "failed" | "disputed";

async function start(options: ProofCoordinatorOptions, restart?: ExecutionId) {
  const { rpc, journal, submission } = options;
  const { abortSignal, delivery } = submission;
  if (delivery?.kind !== "rpc" && delivery?.kind !== "protected")
    throw new ExecutionError("INVALID_EXECUTION_INTENT", "Missing explicit proof delivery channel");
  abortSignal?.throwIfAborted();
  const wallets = options.request.wallets?.slice();
  const rpcEvidence = { ...submission.rpcEvidence, operations: { ...submission.rpcEvidence.operations } };
  const pinned = {
    ...submission,
    rpcEvidence,
    witnesses: submission.witnesses?.slice(),
    delivery: delivery.kind === "protected" ? { kind: "protected" as const, send: delivery.send.bind(delivery) } : { kind: "rpc" as const },
  };
  const plan = await planProofOperation(options, pinned.delivery.kind, historyPolicy(rpc, pinned.witnesses));
  const { executionId, intent, sessionAddress, version, digest } = plan;
  const budget = createExecutionBudget(plan);
  if (
    (restart !== undefined && restart !== executionId) ||
    rpcEvidence.rpc !== rpc ||
    rpcEvidence.genesisHash !== intent.genesisHash ||
    rpcEvidence.version !== version
  )
    throw new ExecutionError("EXECUTION_ID_MISMATCH", "Expected the original operation and qualified endpoint");
  const history = { expectedGenesisHash: intent.genesisHash, providers: [rpc, ...(pinned.witnesses ?? [])], abortSignal, timeoutMs: pinned.timeoutMs };
  let handle: JournalHandle;
  let status: ProofExecutionStatus = "ready";
  let review: ProofReview | undefined;
  let busy = false;

  async function exclusive<T>(work: () => Promise<T>) {
    if (busy) throw new ExecutionError("EXECUTION_ALREADY_ACTIVE", "An execution step is in progress");
    abortSignal?.throwIfAborted();
    busy = true;
    try {
      return await work();
    } finally {
      busy = false;
    }
  }

  async function settle() {
    const { entry } = handle;
    const action = currentAction(plan, entry);
    const { receipt, stepIndex, step } = entry.state;
    if (!receipt) stop("A receipt is required");
    const tx = await verifyProofReceipt(plan, rpc, action, receipt, abortSignal);
    budget.record(action, tx, entry.fees);
    if (receipt.outcome === "failed") return (status = "failed");
    const post = await plan.inspect(rpc, receipt.slot, abortSignal);
    if (step === "cancel") {
      if (post.state || post.claimed) stop("Cancellation effects are unresolved");
      status = "cancelled";
    } else if (step === "finish" || step === "direct" || step === "checkpoint") {
      if (post.state || !post.claimed) stop("A missing session alone cannot confirm a claim");
      status = "completed";
    } else {
      if (post.claimed || !post.state || post.index !== stepIndex + 1) stop("Session did not advance exactly one step");
      handle = await journal.nextProof(handle, intent, plan.steps[post.index].kind);
      status = "ready";
    }
    return status;
  }

  async function reconcile(): Promise<ProofExecutionStatus> {
    const { state } = handle.entry;
    if (state.status === "cancelled") return (status = "cancelled");
    if (["blocked", "expired"].includes(state.status)) return (status = "failed");
    if (!["submitting", "submitted", "unknown", "disputed", "reconciling", "confirmed", "finalized", "failed"].includes(state.status))
      stop("No submitted proof step to reconcile");
    status = "pending";
    const result = await reconcileExecution(handle, history);
    if (result.status === "confirmed" || result.status === "finalized" || result.status === "failed") return settle();
    return (status = result.status === "unknown" ? "pending" : result.status);
  }

  if (restart !== undefined) {
    const previous = await journal.recover(executionId, {
      genesisHash: intent.genesisHash,
      programAddress: intent.claim.programAddress,
      sessionAddress: sessionAddress ?? null,
    });
    if (!previous) stop("Missing proof journal");
    handle = previous;
    currentAction(plan, previous.entry);
    for (const [i, receipt] of previous.entry.proof!.completed.entries()) {
      const action = plan.steps[i];
      budget.record(action, await verifyProofReceipt(plan, rpc, action, receipt, abortSignal));
    }
    if (previous.action === "fresh-approval") {
      await inspectNext(plan, rpc, previous.entry, abortSignal, true);
      // Invalidate any stale wallet review before constructing a new message.
      handle = await journal.nextProof(previous, intent, previous.entry.state.step);
    } else await reconcile();
  } else {
    handle = await journal.begin(intent, { executionId, version, step: plan.steps[0].kind, stepIndex: 0, attempt: 0 }, sessionAddress, digest);
  }

  async function prepare(): Promise<ProofReview> {
    if (status !== "ready") stop("Proof is not ready for preparation");
    if (review) {
      if (review.market) checkFeeAge(review.market, (await inspectNext(plan, rpc, handle.entry, abortSignal)).slot);
      return review;
    }
    const action = currentAction(plan, handle.entry);
    const observed = await inspectNext(plan, rpc, handle.entry, abortSignal);
    const { state } = handle.entry;
    if (state.status === "created") await handle.append({ ...state, status: "planned" });
    if (handle.entry.state.status !== "planned") stop("Restart requires a fresh approval");
    const allowance = budget.allowance(action);
    const market = plan.adaptiveFees
      ? await sampleExecutionFee(rpc, intent.feePayer, action.step.request.instructions, observed.slot, plan.adaptiveFees, abortSignal)
      : undefined;
    const transaction = await plan.prepare(rpc, action, observed.slot, { ...allowance, market }, observed.state, abortSignal);
    const { verificationSlot, blockhash, lastValidBlockHeight } = transaction;
    checkFeeAge(market, verificationSlot);
    const fees = budget.quote(action, transaction);
    if (verificationSlot < observed.slot || (action.kind !== "cancel" && plan.expiry !== undefined && verificationSlot >= plan.expiry))
      stop("Stale or expired preparation");
    const messageDigest = await executionMessageDigest(transaction.messageBytes);
    await handle.append(
      { ...handle.entry.state, status: "prepared", preparation: { verificationSlot, blockhash, lastValidBlockHeight, messageDigest } },
      { fees },
    );
    await handle.append({ ...handle.entry.state, status: "awaiting-signatures" });
    return (review = Object.freeze({ executionId, step: action.kind, index: state.stepIndex, transaction, fees, market }));
  }

  async function submit(approved: ProofReview, signers: readonly TransactionSigner[]): Promise<ProofExecutionStatus> {
    if (status !== "ready" || !review || review !== approved) stop("Expected the original reviewed step");
    const { transaction } = review;
    checkFeeAge(approved.market, (await inspectNext(plan, rpc, handle.entry, abortSignal)).slot);
    assertFence(handle);
    const signed = await signPreparedTransaction(transaction, signers, { wallets, abortSignal });
    if (approved.market) checkFeeAge(approved.market, (await inspectNext(plan, rpc, handle.entry, abortSignal)).slot);
    const { state } = handle.entry;
    await handle.append({ ...state, status: "signed", signature: getSignatureFromTransaction(signed), messageDigest: state.preparation!.messageDigest });
    review = undefined;
    status = "pending";
    const result = await submitExecutionWithRetry(handle, transaction, signed, {
      ...pinned,
      checkClaim: async (signal) => {
        checkFeeAge(approved.market, (await inspectNext(plan, rpc, handle.entry, signal)).slot);
        return "unclaimed";
      },
    });
    if (result.status === "confirmed" || result.status === "finalized" || result.status === "failed") return settle();
    return (status = result.status === "unknown" ? "pending" : result.status);
  }

  async function cancel(approve?: ApproveProofStep): Promise<ProofExecutionStatus> {
    if (status === "cancelled") return status;
    if (status !== "ready") stop("Resolve submission before cancellation");
    const { state } = handle.entry;
    if (state.stepIndex === 0) {
      await handle.append({ ...state, status: "cancelled" });
      review = undefined;
      return (status = "cancelled");
    }
    if (!plan.cancel || !approve) stop("Session cancellation requires fresh approval");
    if (state.step !== "cancel") {
      handle = await journal.nextProof(handle, intent, "cancel");
      review = undefined;
    }
    const item = await prepare();
    assertFence(handle);
    return submit(item, await approve(item));
  }

  return Object.freeze({
    executionId,
    route: plan.route,
    format: plan.format,
    version,
    transactionCount: plan.steps.length,
    sessionAddress,
    get status() {
      return status;
    },
    get entry() {
      return handle.entry;
    },
    get budget() {
      return budget.snapshot(status === "ready" || status === "pending" || status === "disputed" ? handle.entry.fees : null, handle.entry.state.signature);
    },
    prepareNextExecutionStep: () => exclusive(prepare),
    submitExecutionStep: (item: ProofReview, signers: readonly TransactionSigner[]) => exclusive(() => submit(item, signers)),
    reconcileExecution: () => exclusive(reconcile),
    cancelProofExecution: (approve?: ApproveProofStep) => exclusive(() => cancel(approve)),
    execute: (approve: ApproveProofStep) =>
      exclusive(async () => {
        while (status === "ready") {
          const item = await prepare();
          assertFence(handle);
          await submit(item, await approve(item));
        }
        return status;
      }),
  });
}

export function createExecutionCoordinator(options: ProofCoordinatorOptions) {
  return start(options);
}
export async function resumeProofExecution(options: ProofCoordinatorOptions, id: ExecutionId) {
  if (typeof id !== "string" || !id) throw new ExecutionError("EXECUTION_ID_MISMATCH", "Expected the original execution ID");
  return start(options, id);
}
