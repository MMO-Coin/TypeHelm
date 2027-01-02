import { verifyActiveLookups } from "../execution/lookup-binding.js";
import {
  SOLANA_ERROR__JSON_RPC__SERVER_ERROR_SEND_TRANSACTION_PREFLIGHT_FAILURE,
  SOLANA_ERROR__JSON_RPC__SERVER_ERROR_TRANSACTION_SIGNATURE_VERIFICATION_FAILURE,
  SOLANA_ERROR__JSON_RPC__SERVER_ERROR_UNSUPPORTED_TRANSACTION_VERSION,
  bytesEqual,
  getBase64Decoder,
  getPublicKeyFromAddress,
  getSignatureFromTransaction,
  getTransactionDecoder,
  getTransactionEncoder,
  isSignatureBytes,
  isSolanaError,
  verifySignature,
  type Base64EncodedWireTransaction,
} from "@solana/kit";
import { assertTransactionCapabilities, inspectTransactionCapabilities, type RpcCapabilityEvidence } from "./capabilities.js";
import { blockHeight, bounded, confirmationPolicy, duration, waitForConfirmation, type Submission, type TransactionConfirmationOptions } from "./confirm.js";
import { TransactionCompatibilityError } from "./errors.js";
import { assertTransactionLimits } from "./limits.js";
import { verifiedPlan, type PreparedTransaction } from "./prepare.js";
import type { SignedTransaction } from "./sign.js";
import type { TransactionReceipt } from "./types.js";

export interface TransactionSubmissionOptions extends TransactionConfirmationOptions {
  /** Qualification of both submit and confirm for the exact endpoint, genesis and version. */
  readonly rpcEvidence: RpcCapabilityEvidence;
  /** Includes pre-send checks. A lost reply starts reconciliation, never a second send. */
  readonly sendTimeoutMs?: number;
}

const submissions = new WeakMap<PreparedTransaction, Submission>();

function ensureUnused(plan: PreparedTransaction) {
  const previous = submissions.get(plan);
  if (previous)
    throw new TransactionCompatibilityError("ALREADY_SUBMITTED", "Submission already attempted for this plan", {
      version: plan.version,
      signature: previous.signature,
    });
}

/** Shared by the one-shot sender and the opt-in execution retry loop. */
export function reserveSubmission(plan: PreparedTransaction, submission: Submission) {
  ensureUnused(plan);
  submissions.set(plan, submission);
}

export async function checkSubmissionRoute(plan: PreparedTransaction, rpcEvidence: RpcCapabilityEvidence, abortSignal: AbortSignal, publicRpc = true) {
  const { rpc, protectedChannel, route } = verifiedPlan(plan);
  if (publicRpc && protectedChannel) throw new TransactionCompatibilityError("SUBMISSION_REJECTED", "Protected transaction requires its approved channel");
  const { version } = plan;
  const capabilities = await inspectTransactionCapabilities(rpc, {
    version,
    expectedGenesisHash: plan.genesisHash,
    rpcEvidence,
    maxWireBytes: plan.size.maxWireBytes,
    abortSignal,
  });
  if (publicRpc) assertTransactionCapabilities(capabilities, "submit");
  assertTransactionCapabilities(capabilities, "confirm");
  assertTransactionLimits(plan.size, version, capabilities.limits.maxWireBytes);
  if (publicRpc && !rpc.sendTransaction) throw new TransactionCompatibilityError("RPC_VERSION_UNSUPPORTED", "Submission RPC unavailable", { version });
  const height = await blockHeight(plan, rpc, abortSignal);
  if (height > plan.lastValidBlockHeight)
    throw new TransactionCompatibilityError("BLOCKHASH_EXPIRED", "Blockhash expired before submission", {
      version,
      actual: height,
      allowed: plan.lastValidBlockHeight,
    });
  if (route) await verifyActiveLookups(rpc, route, plan.commitment, abortSignal);
  abortSignal.throwIfAborted();
  verifiedPlan(plan);
}

export async function snapshotWire(plan: PreparedTransaction, signed: SignedTransaction) {
  const { transaction } = verifiedPlan(plan);
  const { version, signerAddresses } = plan;
  const keys = Object.keys(signed.signatures);
  if (
    !bytesEqual(signed.messageBytes, transaction.messageBytes) ||
    signed.lifetimeConstraint?.blockhash !== plan.blockhash ||
    signed.lifetimeConstraint.lastValidBlockHeight !== plan.lastValidBlockHeight ||
    keys.length !== signerAddresses.length ||
    keys.some((key, i) => key !== signerAddresses[i])
  )
    throw new TransactionCompatibilityError("MESSAGE_CHANGED", "Signed message, signer order or lifetime differs from preparation", { version });
  for (const key of signerAddresses) {
    const signature = signed.signatures[key];
    if (!(signature instanceof Uint8Array) || !isSignatureBytes(signature))
      throw new TransactionCompatibilityError("INVALID_SIGNATURE", "Missing or malformed signature for " + key, { version });
  }
  // Freeze the wire representation before the first await. Verify exactly the bytes to be relayed.
  const bytes = getTransactionEncoder().encode(signed);
  const copy = getTransactionDecoder().decode(bytes);
  if (bytes.length !== plan.size.wireBytes || !bytesEqual(copy.messageBytes, transaction.messageBytes))
    throw new TransactionCompatibilityError("MESSAGE_CHANGED", "Signed wire differs from the prepared transaction", { version });
  for (const key of signerAddresses) {
    const signature = copy.signatures[key];
    if (!signature || !(await verifySignature(await getPublicKeyFromAddress(key), signature, copy.messageBytes)))
      throw new TransactionCompatibilityError("INVALID_SIGNATURE", "Invalid transaction signature for " + key, { version });
  }
  return { wire: getBase64Decoder().decode(bytes) as Base64EncodedWireTransaction, signature: getSignatureFromTransaction(copy) };
}

/** Send the signed bytes once with preflight and wait for the prepared commitment.
 * After an uncertain response use confirmSubmittedTransaction on the same plan. */
export async function submitAndConfirmTransaction(
  plan: PreparedTransaction,
  signed: SignedTransaction,
  options: TransactionSubmissionOptions,
): Promise<TransactionReceipt> {
  const policy = confirmationPolicy(plan, options);
  const sendTimeoutMs = duration(options.sendTimeoutMs === undefined ? 10000 : options.sendTimeoutMs);
  policy.abortSignal?.throwIfAborted();
  ensureUnused(plan);
  const { rpc } = verifiedPlan(plan);
  const { version, commitment, verificationSlot: minContextSlot } = plan;
  const evidence = options.rpcEvidence;
  const rpcEvidence = evidence && { ...evidence, operations: { ...evidence.operations } };
  const { wire, signature } = await snapshotWire(plan, signed);
  const submission: Submission = { rpc, signature, minSlot: minContextSlot, observed: false };
  let sendError: unknown;
  try {
    const returned = await bounded(sendTimeoutMs, policy.abortSignal, async (abortSignal) => {
      await checkSubmissionRoute(plan, rpcEvidence, abortSignal);
      abortSignal.throwIfAborted();
      verifiedPlan(plan);
      // Reserve synchronously to prevent concurrent callers from sending the same plan twice.
      reserveSubmission(plan, submission);
      return rpc.sendTransaction!(wire, {
        encoding: "base64",
        skipPreflight: false,
        preflightCommitment: commitment,
        minContextSlot,
        maxRetries: 0n,
      }).send({ abortSignal });
    });
    if (returned !== signature) sendError = new Error("RPC returned a different transaction signature");
  } catch (error) {
    if (submissions.get(plan) !== submission) throw error;
    if (isSolanaError(error, SOLANA_ERROR__JSON_RPC__SERVER_ERROR_UNSUPPORTED_TRANSACTION_VERSION))
      throw new TransactionCompatibilityError("RPC_VERSION_UNSUPPORTED", "RPC rejected the transaction version", { version, signature }, { cause: error });
    if (
      isSolanaError(error, SOLANA_ERROR__JSON_RPC__SERVER_ERROR_SEND_TRANSACTION_PREFLIGHT_FAILURE) ||
      isSolanaError(error, SOLANA_ERROR__JSON_RPC__SERVER_ERROR_TRANSACTION_SIGNATURE_VERIFICATION_FAILURE)
    )
      throw new TransactionCompatibilityError("SUBMISSION_REJECTED", "RPC rejected the signed transaction", { version, signature }, { cause: error });
    sendError = error;
  }
  // A timeout, transport failure or mismatched reply cannot establish non-delivery.
  return waitForConfirmation(plan, submission, policy, sendError);
}

/** Read-only reconciliation, including after a timeout or cancellation during submission. */
export async function confirmSubmittedTransaction(plan: PreparedTransaction, options: TransactionConfirmationOptions = {}): Promise<TransactionReceipt> {
  const submission = submissions.get(plan);
  if (!submission) throw new TransactionCompatibilityError("CONFIRMATION_UNKNOWN", "No submission recorded for this plan", { version: plan.version });
  return waitForConfirmation(plan, submission, confirmationPolicy(plan, options));
}
