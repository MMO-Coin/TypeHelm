import type { Address, ReadonlyUint8Array } from "@solana/kit";
import type { PacketAllowance } from "../execution/fees.js";
import { marketPrice } from "../transactions/fees.js";
import { TransactionCompatibilityError } from "../transactions/errors.js";
import { prepareTransaction, type PreparedTransaction, type TransactionPreparationRpc } from "../transactions/prepare.js";
import { ProofError } from "./errors.js";
import { nextVerificationStep } from "./incremental.js";
import { isU64 } from "./metadata.js";
import { planHybridProofExecution, type HybridProofOptions, type ProofExecutionRequest } from "./planner.js";
import { nextProofUploadStep, type TemporaryStep } from "./temporary.js";

/** Sponsor-side pins, supplied independently of the claimant's request. */
export interface ProofSponsorship extends HybridProofOptions {
  readonly sponsor: Address;
  readonly authority: Address;
  readonly programAddress: Address;
  readonly expectedGenesisHash: string;
  readonly maxPriorityFeeLamports: bigint;
  readonly maxTotalFeeLamports: bigint;
}

export interface SponsoredProofState {
  readonly address: Address;
  readonly programAddress: Address;
  readonly data: ReadonlyUint8Array;
  readonly slot: bigint;
}

function invalid(message: string): never {
  throw new ProofError("CONTEXT_MISMATCH", message);
}

/** Prepare one approved action at a time. Signing, submission and reconciliation
 * use the original P0 APIs and the same PreparedTransaction object. */
export async function planSponsoredProofExecution(input: ProofExecutionRequest, policy: ProofSponsorship) {
  const result = await planSponsoredOperation(input, policy);
  if (result.status === "blocked") return result;
  return {
    ...result,
    prepareNext: (rpc: TransactionPreparationRpc, state?: SponsoredProofState, abortSignal?: AbortSignal) => result.prepareNext(rpc, state, abortSignal),
  };
}

/** A coordinator can allocate a fresh market bid within the sponsor's pins.
 * Standalone sponsorship retains its original fixed packet allocations. */
export async function planSponsoredOperation(input: ProofExecutionRequest, policy: ProofSponsorship) {
  const { sponsor, authority, programAddress, expectedGenesisHash, maxPriorityFeeLamports, ...options } = policy;
  if (input.feePayer !== sponsor || input.claim.authority !== authority || sponsor === authority)
    throw new TransactionCompatibilityError("UNEXPECTED_SIGNER", "Expected the approved sponsor and a separate claim authority");
  if (programAddress !== input.claim.programAddress) invalid("Unexpected sponsored verifier");
  if (expectedGenesisHash !== input.expectedGenesisHash) throw new TransactionCompatibilityError("CLUSTER_MISMATCH", "Unexpected sponsored cluster");
  // The fee payer signs the whole message. Do not extend that privilege to
  // caller-supplied instructions or remaining accounts.
  if (
    (input.mode !== undefined && input.mode !== "prepare") ||
    input.before?.length ||
    input.after?.length ||
    input.claim.extraAccounts?.some((m) => m.address === sponsor)
  )
    throw new TransactionCompatibilityError("INVALID_RESOURCE_CONFIG", "Sponsorship requires an isolated, simulated claim");
  const cap = input.maxPriorityFeeLamports;
  if (!isU64(maxPriorityFeeLamports) || !isU64(options.maxTotalFeeLamports) || (cap !== undefined && !isU64(cap)))
    throw new TransactionCompatibilityError("INVALID_FEE_QUOTE", "Expected finite sponsor fee limits");
  const result = await planHybridProofExecution(
    {
      ...input,
      mode: "prepare",
      maxPriorityFeeLamports: cap !== undefined && cap < maxPriorityFeeLamports ? cap : maxPriorityFeeLamports,
    },
    options,
  );
  if (result.status === "blocked") return result;

  // Never prepare from the caller-visible copy, including its mutable instruction bytes.
  const selected = structuredClone(result.selected);
  const session = selected.route === "temporary" || selected.route === "incremental";
  const expiry = session ? selected.plan.expiresAtSlot : selected.plan.validUntilSlot;
  const steps: TemporaryStep[] = session
    ? [selected.plan.open, ...selected.plan.writes, ...(selected.route === "incremental" ? selected.plan.advances : []), selected.plan.finish]
    : [selected.plan];
  let endpoint: TransactionPreparationRpc | undefined;
  let prepared: Promise<PreparedTransaction> | undefined;
  let position = 0;
  let latestSlot = 0n;

  function next(state?: SponsoredProofState): TemporaryStep {
    if (!session) {
      if (state) invalid("A single transaction has no session state");
      return selected.plan;
    }
    if (!state) {
      if (position > 0) invalid("Cannot reopen a resumed proof");
      return selected.plan.open;
    }
    if (state.slot < latestSlot) invalid("Stale proof session");
    const step =
      selected.route === "temporary"
        ? nextProofUploadStep(selected.plan, state, state.slot)
        : nextVerificationStep(selected.plan, state, state.slot, latestSlot);
    // Several writes can land in the same slot. Compare the authenticated
    // cursor as well as the slot before discarding the prior prepared step.
    const index = steps.findIndex((s) => s.request === step.request);
    if (index < position) invalid("Proof session moved backwards");
    if (index > position) prepared = undefined;
    position = index;
    latestSlot = state.slot;
    return step;
  }

  async function prepareNext(
    rpc: TransactionPreparationRpc,
    state?: SponsoredProofState,
    abortSignal?: AbortSignal,
    allowance?: PacketAllowance,
    slot?: bigint,
  ): Promise<PreparedTransaction> {
    abortSignal?.throwIfAborted();
    if (endpoint && endpoint !== rpc) throw new TransactionCompatibilityError("RPC_VERSION_UNSUPPORTED", "Use the original sponsorship endpoint");
    const step = next(state);
    endpoint = rpc;
    const { request, fees, preparation } = step;
    if (prepared) {
      const original = prepared;
      const previous = await original;
      abortSignal?.throwIfAborted();
      if (prepared !== original || previous.verificationSlot < latestSlot) invalid("Reconcile the earlier preparation before replanning");
      return previous;
    }
    // Enforce each quoted allocation again at simulation time. A higher fee
    // on one packet must not silently consume another packet's allowance.
    const allocated = fees.transactionFeeLamports;
    if (!preparation || allocated === null) throw new TransactionCompatibilityError("FEE_UNAVAILABLE", "Missing sponsored step quote");
    if (
      allowance &&
      (allowance.total > options.maxTotalFeeLamports ||
        allowance.priority > maxPriorityFeeLamports ||
        (request.maxTransactionFeeLamports !== undefined && allowance.total > request.maxTransactionFeeLamports) ||
        (preparation.maxPriorityFeeLamports !== undefined && allowance.priority > preparation.maxPriorityFeeLamports))
    )
      throw new TransactionCompatibilityError("FEE_CAP_EXCEEDED", "Packet exceeds sponsor limits");
    const settings = {
      ...preparation,
      minContextSlot: slot ?? state?.slot ?? preparation.minContextSlot,
      maxPriorityFeeLamports: allowance?.priority ?? preparation.maxPriorityFeeLamports,
      [marketPrice]: allowance?.market?.microLamportsPerCU,
      abortSignal,
    };
    const pending = prepareTransaction(rpc, { ...request, maxTransactionFeeLamports: allowance?.total ?? allocated }, settings).then((plan) => {
      if (plan.feePayer !== sponsor || !plan.signerAddresses.includes(authority))
        throw new TransactionCompatibilityError("MISSING_REQUIRED_SIGNER", "Sponsored claim requires both participants");
      if (expiry !== undefined && plan.verificationSlot >= expiry) invalid("Proof expired during preparation");
      return plan;
    });
    prepared = pending;
    try {
      const plan = await pending;
      if (prepared !== pending || plan.verificationSlot < latestSlot) invalid("Proof state changed during preparation");
      return plan;
    } catch (error) {
      if (prepared === pending) prepared = undefined;
      throw error;
    }
  }
  return { ...result, sponsor, authority, prepareNext };
}
