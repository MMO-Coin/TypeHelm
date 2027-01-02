import { getBase64Encoder, getTransactionDecoder, isBlockhash, type Base64EncodedWireTransaction } from "@solana/kit";
import { isU64 } from "../proofs/metadata.js";
import { blockHeight, bounded } from "../transactions/confirm.js";
import { verifiedPlan, type PreparedTransaction } from "../transactions/prepare.js";
import { snapshotWire } from "../transactions/submit.js";
import { signPreparedTransaction, type SignedTransaction } from "../transactions/sign.js";
import { ExecutionError } from "./errors.js";
import { executionMessageDigest } from "./identity.js";
import { assertFence } from "./fencing.js";
import { decodeRow } from "./journal-codec.js";
import { encodeBinding, readBinding } from "./operation-store.js";
import type { BusinessOperation } from "./operation.js";
import type { TransactionCoordinator, TransactionCoordinatorOptions } from "./transaction-coordinator.js";
import type { ApproveTransaction, TransactionReview } from "./transaction-review.js";
import type { AuthorizationReference, AuthorizationWindow, PermitAccess, PermitStore } from "./delivery/types.js";

function invalid(): never {
  throw new ExecutionError("INVALID_EXECUTION_INTENT", "Missing, expired or mismatched protected authorization");
}

export function checkWindow(window: AuthorizationWindow, now: bigint, issuing = false) {
  if (
    !isU64(now) ||
    !isU64(window.notBefore) ||
    !isU64(window.expiresAt) ||
    window.notBefore >= window.expiresAt ||
    now >= window.expiresAt ||
    (!issuing && now < window.notBefore)
  )
    invalid();
}

type Fields = Omit<AuthorizationReference, "reference">;
export async function authorizationDigest(context: string, ref: Fields) {
  const { operationId, executionId, channel, version, packetDigest, messageDigest, blockhash, lastValidBlockHeight, networkFeeLamports, notBefore, expiresAt } =
    ref;
  if (
    !isU64(lastValidBlockHeight) ||
    !isU64(networkFeeLamports) ||
    !isU64(notBefore) ||
    !isU64(expiresAt) ||
    expiresAt <= notBefore ||
    typeof blockhash !== "string" ||
    !isBlockhash(blockhash) ||
    ![packetDigest, messageDigest].every((d) => typeof d === "string" && /^[a-f0-9]{64}$/.test(d))
  )
    invalid();
  const tuple = [
    "typehelm:protected-authorization:v1",
    context,
    operationId,
    executionId,
    channel,
    version,
    packetDigest,
    messageDigest,
    blockhash,
    lastValidBlockHeight.toString(),
    networkFeeLamports.toString(),
    notBefore.toString(),
    expiresAt.toString(),
  ];
  return executionMessageDigest(new TextEncoder().encode(JSON.stringify(tuple)));
}

export type AuthorizePacket = (review: TransactionReview, window: AuthorizationWindow, operation: BusinessOperation) => ReturnType<ApproveTransaction>;

/** Publish a redacted pin only after the host has durably saved the exact signed packet. */
export async function issueAuthorization(
  coordinator: TransactionCoordinator,
  options: TransactionCoordinatorOptions,
  window: AuthorizationWindow,
  approve: AuthorizePacket,
  custody: Pick<PermitStore, "save">,
  now: () => bigint,
): Promise<AuthorizationReference> {
  const {
    store,
    wallets,
    submission: { abortSignal, timeoutMs = 10000 },
  } = options;
  const { operationId, executionId } = coordinator;
  const { notBefore, expiresAt } = window;
  const validity = Object.freeze({ notBefore, expiresAt });
  checkWindow(validity, now(), true);
  const review = await coordinator.prepareExecution();
  const { transaction, protectedChannel: channel } = review;
  const { version, blockhash, lastValidBlockHeight, transactionFeeLamports } = transaction;
  const saved = await readBinding(store, operationId);
  if (
    review.delivery !== "protected" ||
    !channel ||
    transactionFeeLamports === null ||
    !saved?.binding.transactionContext ||
    saved.binding.executionId !== executionId ||
    !saved.binding.row
  )
    invalid();
  const { state } = (await decodeRow(executionId, saved.binding.row)).entry;
  if (
    state.status !== "awaiting-signatures" ||
    state.attempt !== coordinator.entry.state.attempt ||
    state.revision !== coordinator.entry.state.revision ||
    state.preparation?.messageDigest !== coordinator.entry.state.preparation?.messageDigest
  )
    invalid();
  assertFence(store);
  checkWindow(validity, now(), true);
  const signers = await approve(review, validity, options.operation);
  assertFence(store);
  checkWindow(validity, now(), true);
  const signed = await signPreparedTransaction(transaction, signers, { wallets, abortSignal });
  const { wire } = await snapshotWire(transaction, signed);
  const fields = {
    operationId,
    executionId,
    channel,
    version,
    blockhash,
    lastValidBlockHeight,
    networkFeeLamports: transactionFeeLamports,
    ...validity,
    packetDigest: await executionMessageDigest(getBase64Encoder().encode(wire)),
    messageDigest: await executionMessageDigest(transaction.messageBytes),
  };
  const reference = await authorizationDigest(saved.binding.transactionContext, fields);
  const authorization = Object.freeze({ ...fields, reference });
  const next = await encodeBinding({ ...saved.binding, transactionContext: reference });
  if ((await readBinding(store, operationId))?.raw !== saved.raw)
    throw new ExecutionError("EXECUTION_ALREADY_ACTIVE", "Approval was superseded before saving the permit");
  assertFence(store);
  checkWindow(validity, now(), true);
  await bounded(timeoutMs, abortSignal, (signal) => custody.save(authorization, wire, signal));
  abortSignal?.throwIfAborted();
  assertFence(store);
  checkWindow(validity, now(), true);
  if (!(await store.compareAndSwap(operationId, saved.raw, next)))
    throw new ExecutionError("EXECUTION_ALREADY_ACTIVE", "Authorization was superseded before registration");
  return authorization;
}

/** Re-simulate first. Neither journal discovery nor the digest alone provides send authority. */
export async function takeAuthorizedPacket(
  plan: PreparedTransaction,
  ref: AuthorizationReference,
  access: PermitAccess,
  timeout: number,
  abortSignal: AbortSignal | undefined,
  checkOwnership: () => void,
): Promise<SignedTransaction> {
  const { rpc } = verifiedPlan(plan);
  if (
    plan.version !== ref.version ||
    plan.blockhash !== ref.blockhash ||
    plan.lastValidBlockHeight !== ref.lastValidBlockHeight ||
    plan.transactionFeeLamports !== ref.networkFeeLamports ||
    (await executionMessageDigest(plan.messageBytes)) !== ref.messageDigest
  )
    invalid();
  checkWindow(ref, access.now());
  if ((await bounded(timeout, abortSignal, (signal) => blockHeight(plan, rpc, signal))) > ref.lastValidBlockHeight) invalid();
  checkOwnership();
  checkWindow(ref, access.now());
  const wire = await bounded(timeout, abortSignal, (signal) => access.store.take(ref, signal));
  if (typeof wire !== "string" || wire.length !== 4 * Math.ceil(plan.size.wireBytes / 3)) invalid();
  const bytes = getBase64Encoder().encode(wire as Base64EncodedWireTransaction);
  if ((await executionMessageDigest(bytes)) !== ref.packetDigest) invalid();
  const signed = {
    ...getTransactionDecoder().decode(bytes),
    lifetimeConstraint: { blockhash: ref.blockhash, lastValidBlockHeight: ref.lastValidBlockHeight },
  } as SignedTransaction;
  if ((await snapshotWire(plan, signed)).wire !== wire) invalid();
  abortSignal?.throwIfAborted();
  checkOwnership();
  checkWindow(ref, access.now());
  return signed;
}
