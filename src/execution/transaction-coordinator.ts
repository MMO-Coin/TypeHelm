import { matchesEconomicPlan } from "./effects/verification.js";
import { historyPolicy } from "./history-policy.js";
import { expired, prepareForReview, requireLifetime } from "./blockhash-policy.js";
import { checkReplacementFees, requireUnsent } from "./replacement.js";
import { rpcHealth } from "./rpc-health.js";
import type { LandingSettings } from "./rpc-policy.js";
import type { PreparedTransaction } from "../transactions/prepare.js";
import { lookupBinding } from "./lookup-binding.js";
import { getSignatureFromTransaction, type Address, type TransactionSigner } from "@solana/kit";
import { retryLimit } from "../swap-retry.js";
import { duration } from "../transactions/confirm.js";
import { instructionPolicy, exactLayout } from "../transactions/instruction-policy.js";
import { getTransactionLimits } from "../transactions/limits.js";
import { prepareTransaction, verifiedPlan, type TransactionPreparationOptions, type TransactionPreparationRpc } from "../transactions/prepare.js";
import type { ResourceEstimationRequest } from "../transactions/resources.js";
import { signPreparedTransaction, type TransactionSigningOptions } from "../transactions/sign.js";
import { createOperationJournal } from "./deduplication.js";
import { authorizationDigest, checkWindow, takeAuthorizedPacket } from "./authorization-reference.js";
import type { AuthorizationReference, PermitAccess } from "./delivery/types.js";
import { ExecutionError } from "./errors.js";
import { assertFence } from "./fencing.js";
import { deriveExecutionId, executionMessageDigest } from "./identity.js";
import type { JournalHandle } from "./journal.js";
import { deriveBusinessOperationId, snapshotOperation, type BusinessOperation } from "./operation.js";
import type { OperationStore } from "./operation-store.js";
import { reconcileWithPolicy, type HistoryRpc, type ReconciliationResult } from "./reconciliation.js";
import { submitWithPolicy, type ExecutionRetryOptions } from "./retry.js";
import { transactionBudget, type TransactionIntent } from "./transaction-budget.js";
import { settleTransaction, type Settlement, type VerifyTransactionEffects } from "./transaction-recovery.js";
import { recordReview, type ApproveTransaction, type TransactionReview } from "./transaction-review.js";
import type { ExecutionId, ExecutionPolicy } from "./types.js";

export interface TransactionCoordinatorOptions {
  readonly operation: BusinessOperation;
  readonly store: OperationStore;
  readonly authority: Address;
  readonly authorityGeneration?: bigint;
  readonly policy: ExecutionPolicy;
  /** Supply uncompressed instructions without signer callbacks. */
  readonly request: ResourceEstimationRequest & { readonly feePayer: Address };
  readonly rpc: TransactionPreparationRpc & HistoryRpc;
  readonly preparation?: Omit<TransactionPreparationOptions, "expectedGenesisHash" | "rpcEvidence" | "maxPriorityFeeLamports" | "abortSignal">;
  readonly submission: Omit<ExecutionRetryOptions, "checkClaim">;
  /** Stable service identifier, without credentials. Required for protected delivery. */
  readonly protectedChannel?: string;
  readonly wallets?: TransactionSigningOptions["wallets"];
  readonly rentLamports?: bigint;
  /** Verify recipient, amounts, rent and program-specific effects from trusted observations. */
  readonly verifyEffects: VerifyTransactionEffects;
}

export type TransactionExecutionStatus = "ready" | "awaiting-signatures" | "cancelled" | Settlement["status"];
function stop(message: string): never {
  throw new ExecutionError("RECOVERY_REQUIRED", message);
}
function invalid(message: string): never {
  throw new ExecutionError("INVALID_EXECUTION_INTENT", message);
}
function settlementCommitment(value: ResourceEstimationRequest["commitment"] = "confirmed") {
  if (value === "confirmed" || value === "finalized") return value;
  return invalid("A confirmed or finalized commitment is required");
}
function snapshot({ request, policy, preparation }: TransactionCoordinatorOptions) {
  try {
    return structuredClone({ request, policy, preparation });
  } catch {
    return invalid("Expected data-only transaction inputs without signer callbacks");
  }
}

async function start(
  input: TransactionCoordinatorOptions,
  restart?: ExecutionId,
  recovery?: { ref?: AuthorizationReference; access?: PermitAccess },
  landing?: LandingSettings,
) {
  const permit = recovery?.ref ? { ref: recovery.ref, access: recovery.access } : undefined;
  const { rpc, store, verifyEffects, authority, authorityGeneration, protectedChannel, rentLamports = 0n } = input;
  const operation = snapshotOperation(input.operation);
  if (!matchesEconomicPlan(verifyEffects, operation)) invalid("Economic plan belongs to a different operation");
  const { genesisHash, beneficiary, programAddress } = operation;
  const { request, policy, preparation } = snapshot(input);
  const { version } = getTransactionLimits(request.version, request.maxWireBytes);
  const { feePayer, instructions } = request;
  const commitment = settlementCommitment(request.commitment);
  if (typeof verifyEffects !== "function" || typeof feePayer !== "string") invalid("Missing effect verifier or payer");
  const { delivery, rpcEvidence, abortSignal, witnesses, maxAttempts, delayMs, timeoutMs } = input.submission;
  const health = landing ? rpcHealth(rpc, landing) : undefined;
  const retry = { maxAttempts: retryLimit(maxAttempts), delayMs, timeoutMs };
  abortSignal?.throwIfAborted();
  const evidence = { ...rpcEvidence, operations: { ...rpcEvidence.operations } };
  const protectedRoute = delivery?.kind === "protected";
  if (
    evidence.rpc !== rpc ||
    evidence.genesisHash !== genesisHash ||
    evidence.version !== version ||
    evidence.operations.read !== true ||
    evidence.operations.confirm !== true ||
    evidence.operations.simulate === false ||
    (protectedRoute
      ? typeof delivery.send !== "function" || typeof protectedChannel !== "string" || !protectedChannel.trim()
      : delivery?.kind !== "rpc" || evidence.operations.submit !== true)
  )
    invalid("Expected a qualified endpoint and explicit delivery channel");
  const mapping = lookupBinding(request);
  const constraints = instructionPolicy(request);
  if (constraints?.protectedChannel && (!protectedRoute || constraints.protectedChannel !== protectedChannel))
    invalid("Instruction policy requires the approved protected channel");
  const forward = protectedRoute ? delivery.send.bind(delivery) : undefined;
  const pinned: ExecutionRetryOptions = {
    ...retry,
    abortSignal,
    rpcEvidence: evidence,
    witnesses: witnesses?.slice(),
    delivery: forward
      ? {
          kind: "protected",
          send(wire, signal) {
            if (permit) {
              if (!permit.access) stop("Missing authorization access");
              checkWindow(permit.ref, permit.access.now());
            }
            return forward(wire, signal);
          },
        }
      : { kind: "rpc" },
  };
  const history = historyPolicy(rpc, pinned.witnesses, landing?.observers);
  const wallets = input.wallets?.map((w) => ({ ...w }));
  duration(retry.timeoutMs ?? 10000);
  if (retry.delayMs !== undefined && duration(retry.delayMs) > 10000) invalid("Retry delay exceeds limit");
  const operationId = await deriveBusinessOperationId(operation);
  const intent: TransactionIntent = {
    kind: "transaction",
    operationId,
    genesisHash,
    programAddress,
    authority,
    authorityGeneration,
    beneficiary,
    feePayer,
    instructions,
    policy,
  };
  const executionId = await deriveExecutionId(intent);
  if (restart !== undefined && restart !== executionId) throw new ExecutionError("EXECUTION_ID_MISMATCH", "Expected original transaction intent");
  const budget = transactionBudget(intent, version, rentLamports, request.maxTransactionFeeLamports);
  // Preserve the economic key and exec:v1 algorithm. Pin transport and fee
  // settings separately so a restart cannot silently downgrade an approval.
  const context = [
    "typehelm:transaction:v1",
    version,
    commitment,
    pinned.delivery.kind,
    protectedRoute ? protectedChannel : null,
    budget.maxTransactionFeeLamports.toString(),
    rentLamports.toString(),
    request.microLamportsPerCU?.toString() ?? null,
    request.priorityFeeLamports?.toString() ?? null,
    request.lookupTables ?? [],
    request.maxWireBytes ?? null,
    request.heapBytes ?? null,
    preparation?.maxUnits ?? null,
    preparation?.maxLoadedAccountsDataBytes ?? null,
    preparation?.marginBps ?? 1000,
    retry.maxAttempts,
    preparation?.minContextSlot?.toString() ?? null,
  ];
  if (constraints && (constraints.kind !== "standard" || constraints.requirePriorityFee || constraints.protectedChannel)) context.push(constraints.layout);
  if (mapping) context.push(mapping);
  if (landing)
    context.push(
      "landing:v1",
      landing.minRemainingBlocks.toString(),
      landing.witnesses.length,
      landing.observers.length,
      preparation?.lifetime?.blockhash ?? null,
      preparation?.lifetime?.lastValidBlockHeight.toString() ?? null,
    );
  if (history) context.push(history);
  let transactionContext = await executionMessageDigest(new TextEncoder().encode(JSON.stringify(context)));
  if (permit) {
    const { ref } = permit;
    if (
      !restart ||
      !protectedRoute ||
      protectedChannel !== ref.channel ||
      ref.operationId !== operationId ||
      ref.executionId !== executionId ||
      version !== ref.version ||
      (preparation?.lifetime !== undefined &&
        (preparation.lifetime.blockhash !== ref.blockhash || preparation.lifetime.lastValidBlockHeight !== ref.lastValidBlockHeight)) ||
      retry.maxAttempts !== 1 ||
      (await authorizationDigest(transactionContext, ref)) !== ref.reference
    )
      invalid("Authorization does not match the protected execution");
    transactionContext = ref.reference;
  }
  let journal = await createOperationJournal(store, operation, { transactionContext, resumeUnsent: restart });
  const begin = (attempt: number) => journal.begin(intent, { executionId, version, step: "direct", stepIndex: 0, attempt });
  let handle: JournalHandle;
  let status: TransactionExecutionStatus = "ready";
  let review: TransactionReview | undefined;
  let paid: Settlement["paid"];
  let busy = false;
  let priorFees: Settlement["paid"];
  let stale: PreparedTransaction | undefined;
  async function exclusive<T>(fn: () => Promise<T>) {
    if (busy) throw new ExecutionError("EXECUTION_ALREADY_ACTIVE", "Transaction execution is busy");
    busy = true;
    try {
      return await fn();
    } finally {
      busy = false;
    }
  }
  async function settle(result: ReconciliationResult) {
    const outcome = await settleTransaction(
      result,
      handle.entry,
      intent,
      health?.source ?? rpc,
      verifyEffects,
      retry.timeoutMs,
      abortSignal,
      exactLayout(constraints),
      request.lookupSnapshot,
    );
    paid = outcome.paid;
    status = outcome.status;
    return status;
  }
  async function reconcile() {
    if (!["submitting", "submitted", "unknown", "reconciling", "disputed", "confirmed", "finalized", "failed"].includes(handle.entry.state.status))
      stop("No submitted transaction");
    return settle(
      await reconcileWithPolicy(
        handle,
        {
          expectedGenesisHash: genesisHash,
          providers: [rpc, ...(pinned.witnesses ?? [])],
          commitment,
          timeoutMs: retry.timeoutMs,
          abortSignal,
        },
        health,
      ),
    );
  }
  if (restart === undefined) handle = await begin(0);
  else {
    const previous = await journal.recover(restart, { genesisHash, programAddress, sessionAddress: null });
    if (!previous || previous.entry.state.version !== version) stop("Missing original transaction");
    handle = previous;
    if (previous.action === "fresh-approval") {
      if (recovery && !recovery.access) stop("Observation cannot replace an unsent attempt");
      if (permit?.access) checkWindow(permit.ref, permit.access.now());
      if (landing) priorFees = previous.entry.fees ?? undefined;
      handle = await begin(landing ? requireUnsent(handle) : previous.entry.state.attempt + 1);
    } else if (previous.action === "stopped") status = previous.entry.state.status === "cancelled" ? "cancelled" : "failed";
    else {
      status = "pending";
      await reconcile();
    }
  }

  async function refreshReview(previous: PreparedTransaction) {
    assertFence(handle);
    const attempt = requireUnsent(handle);
    stale = previous;
    priorFees = handle.entry.fees ?? undefined;
    // The old revision must still own the unsent operation. Opening a
    // competing journal cannot give this worker permission to deliver.
    journal = await createOperationJournal(store, operation, { transactionContext, resumeUnsent: executionId });
    handle = await begin(attempt);
    review = undefined;
    status = "ready";
  }
  async function prepare() {
    assertFence(handle);
    abortSignal?.throwIfAborted();
    if (review) {
      verifiedPlan(review.transaction);
      if (!landing || preparation?.lifetime) return review;
      try {
        await requireLifetime(review.transaction, rpc, landing.minRemainingBlocks, retry.timeoutMs ?? 10000, abortSignal);
        return review;
      } catch (error) {
        if (!expired(error)) throw error;
        await refreshReview(review.transaction);
      }
    }
    if (status !== "ready") stop("Transaction is not ready");
    if (handle.entry.state.status === "created") await handle.append({ ...handle.entry.state, status: "planned" });
    if (handle.entry.state.status !== "planned") stop("Resume to request fresh approval");
    const priced = { ...request, maxTransactionFeeLamports: budget.maxTransactionFeeLamports };
    const settings = {
      ...preparation,
      ...(permit && { lifetime: { blockhash: permit.ref.blockhash, lastValidBlockHeight: permit.ref.lastValidBlockHeight } }),
      expectedGenesisHash: genesisHash,
      rpcEvidence: evidence,
      maxPriorityFeeLamports: policy.maxPriorityFeeLamports,
      abortSignal,
    };
    const transaction = landing
      ? await prepareForReview(rpc, priced, settings, landing, retry.timeoutMs ?? 10000, stale)
      : await prepareTransaction(rpc, priced, settings);
    const quote = budget.quote(transaction);
    if (landing) checkReplacementFees(priorFees, quote);
    if (constraints?.protectedChannel || (landing && protectedRoute)) {
      const saved = verifiedPlan(transaction);
      saved.protectedChannel = protectedChannel;
      saved.delivery = pinned.delivery;
    }
    review = await recordReview(handle, intent, operationId, pinned.delivery.kind, transaction, quote, protectedRoute ? protectedChannel : undefined);
    status = "awaiting-signatures";
    return review;
  }
  function inspect() {
    if (!review || status !== "awaiting-signatures") stop("Prepare the transaction before review");
    verifiedPlan(review.transaction);
    return review;
  }
  async function submit(approved: TransactionReview, signers: readonly TransactionSigner[]) {
    if (inspect() !== approved) stop("Expected the original review");
    const { transaction } = approved;
    const { state } = handle.entry;
    const active = await journal.recover(executionId);
    if (
      !active ||
      active.entry.state.attempt !== state.attempt ||
      active.entry.state.revision !== state.revision ||
      active.entry.state.preparation?.messageDigest !== state.preparation?.messageDigest
    )
      stop("Approval was superseded");
    assertFence(handle);
    let signed;
    try {
      signed = permit
        ? await takeAuthorizedPacket(
            transaction,
            permit.ref,
            permit.access ?? stop("Missing authorization access"),
            retry.timeoutMs ?? 10000,
            abortSignal,
            () => assertFence(handle),
          )
        : await signPreparedTransaction(transaction, signers, { wallets, abortSignal });
    } catch (error) {
      if (landing && !preparation?.lifetime && expired(error)) await refreshReview(transaction);
      throw error;
    }
    assertFence(handle);
    await handle.append({ ...state, status: "signed", signature: getSignatureFromTransaction(signed), messageDigest: state.preparation!.messageDigest });
    review = undefined;
    status = "pending";
    try {
      return settle(await submitWithPolicy(handle, transaction, signed, pinned, health));
    } catch (error) {
      if (landing && !preparation?.lifetime && expired(error) && handle.entry.state.status === "signed") await refreshReview(transaction);
      throw error;
    }
  }
  async function cancel() {
    if (status === "cancelled") return status;
    if (status !== "ready" && status !== "awaiting-signatures") stop("Cannot cancel after signing or possible delivery");
    await handle.append({ ...handle.entry.state, status: "cancelled" });
    review = undefined;
    status = "cancelled";
    return status;
  }
  return Object.freeze({
    operationId,
    executionId,
    version,
    get entry() {
      return handle.entry;
    },
    get status() {
      return status;
    },
    get budget() {
      return Object.freeze({
        quote: handle.entry.fees,
        networkFeeLamports: paid ? paid.baseLamports + paid.priorityLamports : null,
        tipLamports: paid?.tipLamports ?? null,
      });
    },
    getExecutionStatus: () => status,
    prepareExecution: () => exclusive(prepare),
    reviewExecution: inspect,
    submitExecution: (approved: TransactionReview, signers: readonly TransactionSigner[]) => exclusive(() => submit(approved, signers)),
    cancelTransactionExecution: () => exclusive(cancel),
    reconcileExecution: () => exclusive(reconcile),
    execute: (approve: ApproveTransaction) =>
      exclusive(async () => {
        if (status === "pending" || status === "disputed") return reconcile();
        if (status !== "ready" && status !== "awaiting-signatures") return status;
        const item = await prepare();
        assertFence(handle);
        const signers = await approve(item);
        try {
          return await submit(item, signers);
        } catch (error) {
          if (!landing || !expired(error) || review !== undefined || handle.entry.state.status !== "created") throw error;
          const fresh = await prepare();
          assertFence(handle);
          return submit(fresh, await approve(fresh));
        }
      }),
  });
}

export function startLanding(options: TransactionCoordinatorOptions, policy: LandingSettings, id?: ExecutionId) {
  return start(options, id, undefined, policy);
}
export function createTransactionCoordinator(options: TransactionCoordinatorOptions) {
  return start(options);
}
export function resumeTransactionExecution(options: TransactionCoordinatorOptions, id: ExecutionId) {
  if (!id) throw new ExecutionError("EXECUTION_ID_MISMATCH", "Missing original execution ID");
  return start(options, id);
}
/** Internal protected adapter entry. A reference without access can only reconcile a possible send. */
export function resumeProtectedTransaction(options: TransactionCoordinatorOptions, original: ExecutionId | AuthorizationReference, access?: PermitAccess) {
  if (options.submission.delivery.kind !== "protected") invalid("Missing protected route");
  if (typeof original === "string" && original && !access) return start(options, original, {});
  if (typeof original === "string" || !original?.executionId) invalid("Missing protected execution");
  const ref = Object.freeze({ ...original });
  return start(options, ref.executionId, { ref, access });
}
export type TransactionCoordinator = Awaited<ReturnType<typeof createTransactionCoordinator>>;
