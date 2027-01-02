import { sha256 } from "@noble/hashes/sha2.js";
import { bytesEqual, getAddressEncoder, getBase64Encoder, getBase16Decoder, type Address, type GetMultipleAccountsApi, type Rpc } from "@solana/kit";
import { ExecutionError } from "../execution/errors.js";
import type { DynamicPriorityFeeOptions } from "../compute.js";
import type { FeeRpc, PacketAllowance } from "../execution/fees.js";
import { marketPrice } from "../transactions/fees.js";
import { deriveExecutionId, executionMessageDigest } from "../execution/identity.js";
import type { ExecutionIntent, ExecutionPolicy, ExecutionStep } from "../execution/types.js";
import { checkTransactionCluster } from "../transactions/capabilities.js";
import { prepareTransaction, type TransactionPreparationRpc } from "../transactions/prepare.js";
import { proofAccounts } from "./claims.js";
import { checkpointInstruction } from "./checkpoint.js";
import { ProofError } from "./errors.js";
import { matchVerificationCursor } from "./incremental.js";
import { isU64 } from "./metadata.js";
import { planHybridProofExecution, type HybridProofOptions, type ProofExecutionRequest } from "./planner.js";
import { planSponsoredOperation, type ProofSponsorship, type SponsoredProofState } from "./sponsorship.js";
import { matchUploadCursor, type TemporaryStep } from "./temporary.js";

export type ProofRpc = TransactionPreparationRpc & Rpc<GetMultipleAccountsApi> & FeeRpc;
export interface ProofOperation {
  readonly operationId: string;
  readonly authorityGeneration?: bigint;
  readonly policy: ExecutionPolicy;
  readonly request: ProofExecutionRequest;
  readonly routes?: HybridProofOptions;
  readonly sponsorship?: ProofSponsorship;
  /** Opt in per operation. Omit to retain the original fixed fee policy. */
  readonly adaptiveFees?: DynamicPriorityFeeOptions;
}
export type ProofAction = { kind: ExecutionStep; step: TemporaryStep };
function mismatch(message: string): never {
  throw new ProofError("CONTEXT_MISMATCH", message);
}
const text = new TextEncoder();
const tag = (name: string) => sha256(text.encode("account:" + name)).subarray(0, 8);
const hex = getBase16Decoder();

/** Keep the route separate from the economic ID. A restart cannot switch
 * packet boundaries, proof format, funder, or private delivery to public RPC. */
export async function planProofOperation(operation: ProofOperation, channel: "rpc" | "protected", historyPolicy?: string) {
  const { wallets, ...input } = operation.request;
  const { operationId, authorityGeneration, policy, request, routes, sponsorship, adaptiveFees } = structuredClone({
    operationId: operation.operationId,
    authorityGeneration: operation.authorityGeneration,
    policy: operation.policy,
    request: input,
    routes: operation.routes,
    sponsorship: operation.sponsorship,
    adaptiveFees: operation.adaptiveFees,
  });
  const { claim, feePayer, expectedGenesisHash: genesisHash, before, after } = request;
  const { programAddress, authority } = claim;
  if (request.mode === "fixed" || (sponsorship && routes) || (!sponsorship && authority !== feePayer))
    throw new ExecutionError("INVALID_EXECUTION_INTENT", "Use simulated steps and an independent policy for a separate sponsor");
  const options = sponsorship ?? routes ?? {};
  if (sponsorship && (!isU64(sponsorship.maxTotalFeeLamports) || !isU64(sponsorship.maxPriorityFeeLamports)))
    throw new ExecutionError("INVALID_EXECUTION_INTENT", "Missing independent sponsor fee limits");
  const capped = {
    ...options,
    maxTransactions: Math.min(options.maxTransactions ?? policy.maxTransactions, policy.maxTransactions),
    maxTotalFeeLamports:
      options.maxTotalFeeLamports !== undefined && options.maxTotalFeeLamports < policy.maxTotalFeeLamports
        ? options.maxTotalFeeLamports
        : policy.maxTotalFeeLamports,
  };
  const maxPriorityFeeLamports =
    request.maxPriorityFeeLamports !== undefined && request.maxPriorityFeeLamports < policy.maxPriorityFeeLamports
      ? request.maxPriorityFeeLamports
      : policy.maxPriorityFeeLamports;
  const planning = { ...request, wallets, maxPriorityFeeLamports };
  if (adaptiveFees !== undefined) {
    if (
      !adaptiveFees ||
      typeof adaptiveFees !== "object" ||
      Array.isArray(adaptiveFees) ||
      request.v0?.microLamportsPerCU !== undefined ||
      request.v1?.priorityFeeLamports !== undefined
    )
      throw new ExecutionError("INVALID_EXECUTION_INTENT", "Choose fixed or adaptive proof fees");
    // Reserve the price field before sizing the route and partitioning writes.
    if (request.v0) planning.v0 = { ...request.v0, microLamportsPerCU: 0n };
    if (request.v1) planning.v1 = { ...request.v1, priorityFeeLamports: 0n };
  }
  const sponsorPlan = sponsorship ? await planSponsoredOperation(planning, { ...sponsorship, ...capped }) : undefined;
  const result = sponsorPlan ?? (await planHybridProofExecution(planning, capped));
  if (!result.selected) throw new ExecutionError("INVALID_EXECUTION_INTENT", "No eligible proof route under the approved constraints");
  const sponsored = sponsorPlan?.status === "planned" ? sponsorPlan.prepareNext : undefined;
  const selected = result.selected;
  const { route, version } = selected;
  const session = route === "temporary" || route === "incremental" ? selected.plan : undefined;
  const sessionAddress = route === "temporary" ? selected.plan.buffer : route === "incremental" ? selected.plan.progress : undefined;
  const cache = route === "checkpoint" ? selected.plan.cache : undefined;
  const expiry = route === "temporary" || route === "incremental" ? selected.plan.expiresAtSlot : selected.plan.validUntilSlot;
  if ((route === "temporary" || route === "incremental") && (selected.plan.funder !== feePayer || options[route]!.maxRentLamports > policy.maxRentLamports))
    throw new ExecutionError("INVALID_EXECUTION_INTENT", "Unapproved session funding");
  const intent: ExecutionIntent = {
    kind: "claim",
    claim,
    operationId,
    authorityGeneration,
    genesisHash,
    feePayer,
    beneficiary: authority,
    policy,
    before,
    after,
    sessionNonce: session?.nonce,
    checkpoint: cache ? (options.checkpoint ?? undefined) : undefined,
  };
  const executionId = await deriveExecutionId(intent);
  const steps: ProofAction[] = [];
  if (route === "temporary" || route === "incremental") {
    steps.push({ kind: "open", step: selected.plan.open });
    for (const step of selected.plan.writes) steps.push({ kind: "write", step });
    if (route === "incremental") for (const step of selected.plan.advances) steps.push({ kind: "advance", step });
    steps.push({ kind: "finish", step: selected.plan.finish });
  } else steps.push({ kind: route, step: selected.plan });
  const cancel: ProofAction | undefined = session ? { kind: "cancel", step: session.cancel } : undefined;
  const packets = (cancel ? [...steps, cancel] : steps).map(({ kind, step }) => [
    kind,
    step.request.instructions.map((ix) => [ix.programAddress, ix.accounts?.map((m) => [m.address, m.role]), ix.data && hex.decode(ix.data)]),
  ]);
  const funding = route === "temporary" || route === "incremental" ? options[route] : undefined;
  const limits = {
    maxTotalFeeLamports:
      funding?.maxTotalFeeLamports !== undefined && funding.maxTotalFeeLamports < capped.maxTotalFeeLamports
        ? funding.maxTotalFeeLamports
        : capped.maxTotalFeeLamports,
    maxPriorityFeeLamports:
      sponsorship && sponsorship.maxPriorityFeeLamports < maxPriorityFeeLamports ? sponsorship.maxPriorityFeeLamports : maxPriorityFeeLamports,
    maxRentLamports: funding?.maxRentLamports ?? 0n,
    maxTipLamports: policy.maxTipLamports,
  };
  const binding: unknown[] = [executionId, channel, route, version, packets];
  if (historyPolicy) binding.push(historyPolicy);
  if (adaptiveFees) binding.push(["adaptive", adaptiveFees.lookbackSlots ?? 40, adaptiveFees.minSamples ?? 5, adaptiveFees.percentile ?? 50]);
  // The execution ID already binds the policy. Pin any stricter sponsor,
  // session or per-packet limits independently of the transient market price.
  if (
    limits.maxTotalFeeLamports < policy.maxTotalFeeLamports ||
    limits.maxPriorityFeeLamports < policy.maxPriorityFeeLamports ||
    request.maxTransactionFeeLamports !== undefined
  )
    binding.push(["caps", String(limits.maxTotalFeeLamports), String(limits.maxPriorityFeeLamports), String(request.maxTransactionFeeLamports)]);
  const digest = await executionMessageDigest(text.encode(JSON.stringify(binding)));
  const evidence = claim.verifier === "evidence" ? claim.context.records[0] : undefined;
  const { record } = await proofAccounts(programAddress, authority, evidence);
  const addresses = [record, ...(evidence ? [evidence.address] : []), ...(cache ? [cache] : []), ...(sessionAddress ? [sessionAddress] : [])];
  let minimum = steps[0].step.preparation?.minContextSlot ?? 0n;

  function sessionCursor(state: SponsoredProofState) {
    const next =
      selected.route === "temporary"
        ? matchUploadCursor(selected.plan, state)
        : selected.route === "incremental"
          ? matchVerificationCursor(selected.plan, state)
          : mismatch("Unexpected proof session");
    const index = steps.findIndex((s) => s.step.request === next.request);
    if (index <= 0) mismatch("Unrecognized proof cursor");
    return index;
  }

  async function inspect(rpc: ProofRpc, minSlot: bigint, signal?: AbortSignal) {
    await checkTransactionCluster(rpc, genesisHash, version, signal);
    const floor = minSlot > minimum ? minSlot : minimum;
    const { context, value } = await rpc
      .getMultipleAccounts(addresses, { encoding: "base64", commitment: "confirmed", minContextSlot: floor })
      .send({ abortSignal: signal });
    signal?.throwIfAborted();
    const slot = context.slot;
    if (!isU64(slot) || slot < floor || !Array.isArray(value) || value.length !== addresses.length) mismatch("Stale or incomplete proof accounts");
    function account(address: Address) {
      const info = value[addresses.indexOf(address)];
      if (
        !info ||
        info.owner !== programAddress ||
        info.executable !== false ||
        !Array.isArray(info.data) ||
        info.data[1] !== "base64" ||
        typeof info.data[0] !== "string" ||
        info.data[0].length > 10000
      )
        mismatch("Missing or foreign proof account");
      return { address, programAddress, slot, executable: false, data: Uint8Array.from(getBase64Encoder().encode(info.data[0])) };
    }
    const data = account(record).data;
    const tags = claim.verifier === "f1" ? claim.proof : evidence!;
    if (
      data.length !== 171 ||
      !bytesEqual(data.subarray(0, 8), tag("ClaimRecord")) ||
      !bytesEqual(data.subarray(8, 40), getAddressEncoder().encode(authority)) ||
      !bytesEqual(data.subarray(40, 72), tags.network) ||
      !bytesEqual(data.subarray(72, 104), tags.market) ||
      !bytesEqual(data.subarray(104, 136), tags.checkpoint) ||
      !bytesEqual(data.subarray(136, 168), claim.verifier === "f1" ? claim.root : evidence!.root) ||
      data[168] !== (evidence?.depth ?? claim.proof.siblings.length) ||
      data[169] !== 1 ||
      data[170] > 1
    )
      mismatch("Claim record differs from the approved proof");
    if (evidence) {
      const bytes = account(evidence.address).data;
      const view = new DataView(bytes.buffer);
      if (
        bytes.length !== 110 ||
        !bytesEqual(bytes.subarray(0, 8), tag("MarketEvidence")) ||
        view.getBigUint64(8, true) !== evidence.marketId ||
        view.getBigUint64(16, true) !== evidence.checkpointSequence ||
        view.getUint32(24, true) !== evidence.policyVersion ||
        !bytesEqual(bytes.subarray(28, 60), evidence.treeId) ||
        !bytesEqual(bytes.subarray(60, 92), evidence.root) ||
        bytes[92] !== (claim.profile === "binary-v1" ? 1 : 0) ||
        bytes[93] !== 1 ||
        view.getBigUint64(94, true) !== evidence.validFromSlot ||
        view.getBigUint64(102, true) !== evidence.validUntilSlot ||
        slot < evidence.validFromSlot
      )
        mismatch("Market evidence changed");
    }
    const claimed = data[170] === 1;
    if (cache && !claimed) await checkpointInstruction(claim, feePayer, { kind: "claim", account: account(cache) });
    const state = sessionAddress && value[addresses.indexOf(sessionAddress)] !== null ? account(sessionAddress) : undefined;
    const index = state ? sessionCursor(state) : 0;
    minimum = slot;
    return { slot, state, index, claimed };
  }

  async function prepare(rpc: ProofRpc, action: ProofAction, slot: bigint, allowance: PacketAllowance, state?: SponsoredProofState, abortSignal?: AbortSignal) {
    if (sponsored && action.kind !== "cancel") return sponsored(rpc, state, abortSignal, allowance, slot);
    const { request, preparation, fees } = action.step;
    if (!preparation || fees.transactionFeeLamports === null) throw new ExecutionError("INVALID_EXECUTION_INTENT", "Missing simulated proof allocation");
    const settings = {
      ...preparation,
      minContextSlot: slot,
      maxPriorityFeeLamports: allowance.priority,
      [marketPrice]: allowance.market?.microLamportsPerCU,
      abortSignal,
    };
    const plan = await prepareTransaction(rpc, { ...request, maxTransactionFeeLamports: allowance.total }, settings);
    if (plan.feePayer !== feePayer || !plan.signerAddresses.includes(authority)) mismatch("Wrong proof participants");
    return plan;
  }
  return {
    executionId,
    intent,
    route,
    format: selected.format,
    version,
    digest,
    steps,
    cancel,
    sessionAddress,
    sessionCursor,
    expiry,
    inspect,
    prepare,
    adaptiveFees,
    limits,
  };
}
export type ProofOperationPlan = Awaited<ReturnType<typeof planProofOperation>>;
