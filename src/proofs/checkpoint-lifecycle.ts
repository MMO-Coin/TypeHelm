import {
  bytesEqual,
  getBase64Encoder,
  type Address,
  type GetGenesisHashApi,
  type GetMultipleAccountsApi,
  type Instruction,
  type Rpc,
  type Signature,
} from "@solana/kit";
import { reconcileRentRefund } from "../execution/fees.js";
import { checkTransactionCluster } from "../transactions/capabilities.js";
import { prepareTransaction, verifiedPlan, type TransactionPreparationRpc } from "../transactions/prepare.js";
import { readTransaction, type TransactionReadRpc } from "../transactions/read.js";
import type { TransactionVersion } from "../transactions/types.js";
import { closeCheckpointInstruction, getCheckpointAddress, inspectCheckpoint, type CheckpointPublication } from "./checkpoint.js";
import { ProofError } from "./errors.js";
import { isU64 } from "./metadata.js";
import { planCheckpointPublication, planHybridProofExecution, type ProofExecutionRequest } from "./planner.js";

export type RentRpc = Rpc<GetGenesisHashApi & GetMultipleAccountsApi>;
export type CleanupRpc = RentRpc & TransactionPreparationRpc & TransactionReadRpc;
export interface CleanupApproval {
  readonly caller: Address;
  readonly version: TransactionVersion;
  readonly maxTransactionFeeLamports: bigint;
}

function mismatch(message: string): never {
  throw new ProofError("CONTEXT_MISMATCH", message);
}

/** A null bank entry is a miss. Network errors and foreign accounts are not. */
export async function readRentAccount(
  rpc: RentRpc,
  genesisHash: string,
  version: TransactionVersion,
  programAddress: Address,
  address: Address,
  minContextSlot: bigint,
  abortSignal?: AbortSignal,
) {
  abortSignal?.throwIfAborted();
  if (!isU64(minContextSlot)) mismatch("Invalid account slot");
  await checkTransactionCluster(rpc, genesisHash, version, abortSignal);
  const { context, value } = await rpc.getMultipleAccounts([address], { commitment: "confirmed", encoding: "base64", minContextSlot }).send({ abortSignal });
  abortSignal?.throwIfAborted();
  const slot = context?.slot;
  if (!isU64(slot) || slot < minContextSlot || !Array.isArray(value) || value.length !== 1) mismatch("Stale or incomplete rent account response");
  const info = value[0];
  if (info === null) return { slot, account: null };
  if (
    !info ||
    info.owner !== programAddress ||
    info.executable !== false ||
    !isU64(info.lamports) ||
    info.lamports === 0n ||
    !Array.isArray(info.data) ||
    info.data.length !== 2 ||
    info.data[1] !== "base64" ||
    typeof info.data[0] !== "string" ||
    info.data[0].length > 10000
  )
    mismatch("Invalid rent account");
  const data = Uint8Array.from(getBase64Encoder().encode(info.data[0]));
  return { slot, account: { address, programAddress, slot, executable: false, lamports: info.lamports, data } };
}

/** An independently approved cleanup has exactly one instruction. Nothing
 * here signs or submits. Reconcile only the exact message shown for review. */
export async function prepareRentCleanup(
  rpc: CleanupRpc,
  expectedGenesisHash: string,
  approval: CleanupApproval,
  slot: bigint,
  instruction: Instruction,
  abortSignal?: AbortSignal,
) {
  const { caller, version, maxTransactionFeeLamports } = approval;
  if (!isU64(maxTransactionFeeLamports) || instruction.accounts?.length !== 3 || instruction.accounts[0].address !== caller)
    mismatch("Invalid cleanup approval");
  const account = instruction.accounts[1].address;
  const funder = instruction.accounts[2].address;
  if (account === caller || account === funder) mismatch("Invalid cleanup accounts");
  const transaction = await prepareTransaction(
    rpc,
    { feePayer: caller, version, instructions: [instruction], maxTransactionFeeLamports },
    { expectedGenesisHash, minContextSlot: slot, maxPriorityFeeLamports: 0n, abortSignal },
  );
  async function reconcile(signature: Signature, signal?: AbortSignal) {
    const tx = await readTransaction(rpc, signature, {
      expectedGenesisHash,
      maxSupportedTransactionVersion: version,
      commitment: "confirmed",
      abortSignal: signal,
    });
    if (!tx) return { status: "pending" as const };
    if (tx.slot < transaction.verificationSlot || tx.version !== version || !bytesEqual(tx.messageBytes, verifiedPlan(transaction).transaction.messageBytes))
      mismatch("Unexpected cleanup transaction");
    if (!tx.meta) return { status: "pending" as const };
    if (tx.meta.fee !== transaction.transactionFeeLamports) mismatch("Unexpected cleanup fee");
    if (tx.err !== null) return { status: "failed" as const, networkFeeLamports: tx.meta.fee };
    return { status: "refunded" as const, slot: tx.slot, ...reconcileRentRefund(tx, account, funder) };
  }
  return Object.freeze({ transaction, account, funder, reconcile });
}

interface PacketCost {
  readonly wireBytes: number;
  readonly computeUnits: number | null;
  readonly feeLamports: bigint | null;
}

/** Use measured costs for the chosen version. A missing measurement stays
 * unknown. Positive savings mean publishing costs less over the stated uses. */
export function compareCheckpointCosts(input: {
  readonly expectedUses: number;
  readonly direct: PacketCost;
  readonly cached: PacketCost;
  readonly publication: PacketCost;
  readonly cleanup: PacketCost;
  readonly rentLamports: bigint;
}) {
  const { direct, cached, publication, cleanup, expectedUses, rentLamports } = input;
  if (!Number.isSafeInteger(expectedUses) || expectedUses < 1 || !isU64(rentLamports) || !rentLamports) mismatch("Invalid reuse or rent estimate");
  for (const cost of [direct, cached, publication, cleanup]) {
    if (
      !Number.isSafeInteger(cost.wireBytes) ||
      cost.wireBytes <= 0 ||
      (cost.computeUnits !== null && (!Number.isSafeInteger(cost.computeUnits) || cost.computeUnits <= 0)) ||
      (cost.feeLamports !== null && !isU64(cost.feeLamports))
    )
      mismatch("Invalid checkpoint measurement");
  }
  function compare(field: keyof PacketCost) {
    const d = direct[field],
      c = cached[field],
      p = publication[field],
      x = cleanup[field];
    if (d === null || c === null || p === null || x === null) return null;
    const once = BigInt(p) + BigInt(x),
      perUse = BigInt(d) - BigInt(c);
    const withoutCache = BigInt(d) * BigInt(expectedUses);
    const withCache = once + BigInt(c) * BigInt(expectedUses);
    return { withoutCache, withCache, savings: withoutCache - withCache, firstSavingUse: perUse > 0n ? once / perUse + 1n : null };
  }
  return {
    expectedUses,
    lockedRentLamports: rentLamports,
    wireBytes: compare("wireBytes"),
    computeUnits: compare("computeUnits"),
    networkFeeLamports: compare("feeLamports"),
  };
}

/** Keep the original authenticated proof context. Refresh the PDA at a
 * monotonically increasing confirmed slot before each lifecycle decision. */
export async function createCheckpointLifecycle(rpc: CleanupRpc, request: ProofExecutionRequest) {
  const { wallets, ...rest } = request;
  const input = { ...structuredClone(rest), wallets: wallets?.slice() };
  const { claim, expectedGenesisHash } = input;
  if (claim.verifier !== "evidence") mismatch("Checkpoint discovery requires evidence");
  const address = await getCheckpointAddress(claim);
  const version = input.version === 1 ? 1 : 0;
  const validUntilSlot = claim.context.records[0].validUntilSlot;
  let minimum = claim.context.slot;
  const lookupSlot = input.v0?.lookupSnapshot?.slot;
  if (input.version !== 1 && input.v0?.capabilities.genesisHash === expectedGenesisHash && isU64(lookupSlot) && lookupSlot > minimum) minimum = lookupSlot;
  let publication: { funder: Address; createdAtSlot: bigint } | undefined;

  async function refresh(minSlot = minimum, abortSignal?: AbortSignal) {
    if (!isU64(minSlot)) mismatch("Invalid refresh slot");
    const { slot, account } = await readRentAccount(
      rpc,
      expectedGenesisHash,
      version,
      claim.programAddress,
      address,
      minSlot > minimum ? minSlot : minimum,
      abortSignal,
    );
    const observed = account && (await inspectCheckpoint(claim, account));
    abortSignal?.throwIfAborted();
    if (slot < minimum) mismatch("Stale checkpoint response");
    // The verifier cannot replace a live publication or change its recipient.
    if (publication && (observed ? observed.funder !== publication.funder || observed.createdAtSlot !== publication.createdAtSlot : slot < validUntilSlot))
      mismatch("Conflicting checkpoint publication");
    if (observed) publication = { funder: observed.funder, createdAtSlot: observed.createdAtSlot };
    minimum = slot;
    const common = { address, slot, validUntilSlot, slotsRemaining: slot < validUntilSlot ? validUntilSlot - slot : 0n };
    if (!observed || !account) return { ...common, status: "miss" as const };
    const details = { ...common, account, funder: observed.funder, lockedRentLamports: account.lamports, createdAtSlot: observed.createdAtSlot };
    if (slot >= validUntilSlot) return { ...details, status: "expired" as const };
    return { ...details, status: "hit" as const };
  }
  async function planClaim(signal?: AbortSignal) {
    const state = await refresh(minimum, signal);
    if (!state.slotsRemaining) mismatch("Expired checkpoint scope");
    // A miss only allows direct fallback. No publication or new session.
    const result = await planHybridProofExecution(input, { checkpoint: state.status === "hit" ? state.account : null });
    if (result.selected?.route === "direct" && result.selected.plan.preparation) {
      const { plan } = result.selected;
      return {
        ...result,
        selected: { ...result.selected, plan: { ...plan, preparation: { ...result.selected.plan.preparation, minContextSlot: state.slot } } },
      };
    }
    return result;
  }
  async function planPublication(approval: CheckpointPublication, signal?: AbortSignal) {
    const options = { ...approval };
    const state = await refresh(minimum, signal);
    if (!state.slotsRemaining) mismatch("Expired checkpoint scope");
    if (state.status !== "miss") return state;
    const result = await planCheckpointPublication(input, options);
    if (!result.selected) return result;
    const { preparation } = result.selected;
    return { ...result, selected: { ...result.selected, preparation: preparation && { ...preparation, minContextSlot: state.slot } } };
  }
  async function reconcilePublication(minSlot: bigint, signal?: AbortSignal) {
    // A competing publisher may have won. Only fresh confirmed account
    // evidence can authorize reuse, regardless of the attempted send's error.
    const state = await refresh(minSlot, signal);
    return state.status === "miss" ? { ...state, status: "unresolved" as const } : state;
  }
  async function planCleanup(approval: CleanupApproval, signal?: AbortSignal) {
    const copy = { ...approval };
    const state = await refresh(minimum, signal);
    if (state.status !== "expired") mismatch("Expected an expired checkpoint");
    const instruction = await closeCheckpointInstruction(claim.programAddress, state.account, copy.caller);
    return prepareRentCleanup(rpc, expectedGenesisHash, copy, state.slot, instruction, signal);
  }
  return Object.freeze({ address, validUntilSlot, refresh, planClaim, planPublication, reconcilePublication, planCleanup });
}
