import { isBlockhash, isSignerRole, isWritableRole, type Address, type Instruction } from "@solana/kit";
import { BUDGET } from "../batch-layout.js";
import type { LookupSnapshot } from "../lookup-tables.js";
import { assertTransactionCapabilities, walletSupport, type WalletRequirement } from "../transactions/capabilities.js";
import { TransactionCompatibilityError, type TransactionErrorCode } from "../transactions/errors.js";
import { planTransactionFees, type TransactionFeePlan } from "../transactions/fees.js";
import { getTransactionLimits } from "../transactions/limits.js";
import type { TransactionMessageRequest } from "../transactions/message.js";
import type { TransactionPreparationOptions } from "../transactions/prepare.js";
import { estimateTransactionSize, type ExactTransactionSize } from "../transactions/size.js";
import type { TransactionCapabilities, TransactionVersion } from "../transactions/types.js";
import {
  MARKET_DEPTH,
  OBSERVATION_DEPTH,
  checkpointInstruction,
  type CheckpointOperation,
  type CheckpointAccount,
  type CheckpointPublication,
} from "./checkpoint.js";
import { proofInstructions, type ProofClaim } from "./claims.js";
import { ProofError } from "./errors.js";
import { buildIncrementalProof, type IncrementalProofPlan, type IncrementalProofOptions } from "./incremental.js";
import { HybridChoices, type HybridProofOptions, type HybridProofPlan } from "./hybrid-selection.js";
import { F1_LIMITS } from "./limits.js";
import { isU64 } from "./metadata.js";
import { buildTemporaryProof, type TemporaryProofOptions, type TemporaryProofPlan, type TemporaryFailure } from "./temporary.js";
import type { ProofFormat } from "./types.js";

export type { HybridProofOptions, HybridProofPlan, HybridSelection, HybridCandidate, HybridRejection } from "./hybrid-selection.js";

interface Transport {
  readonly capabilities: TransactionCapabilities;
  readonly computeUnitLimit?: number;
  readonly loadedAccountsDataSizeLimit?: number;
  readonly heapBytes?: number;
  readonly baseFeeLamports?: bigint;
}
type V0 = Transport & { readonly lookupSnapshot?: LookupSnapshot; readonly microLamportsPerCU?: bigint; readonly priorityFeeLamports?: never };
type V1 = Transport & { readonly lookupSnapshot?: never; readonly microLamportsPerCU?: never; readonly priorityFeeLamports?: bigint };

export interface ProofExecutionRequest {
  readonly claim: ProofClaim;
  readonly feePayer: Address;
  readonly expectedGenesisHash: string;
  /** Local signer addresses and external signTransaction wallets in inspection order. */
  readonly localSigners: readonly Address[];
  readonly wallets?: readonly (WalletRequirement & { readonly address: Address })[];
  readonly v0?: V0;
  readonly v1?: V1;
  readonly version?: TransactionVersion | "auto";
  readonly format?: ProofFormat | "auto";
  /** prepare reserves P0 simulation resources. fixed sizes the exact supplied message settings. */
  readonly mode?: "prepare" | "fixed";
  readonly before?: readonly Instruction[];
  readonly after?: readonly Instruction[];
  readonly maxWireBytes?: number;
  readonly maxPriorityFeeLamports?: bigint;
  readonly maxTransactionFeeLamports?: bigint;
}

type Reason = TransactionErrorCode | "PROOF_FORMAT_UNSUPPORTED" | "CAPABILITIES_UNAVAILABLE";
interface Choice {
  readonly version: TransactionVersion;
  readonly format: ProofFormat;
  /** Canonical payload only, excluding the eight-byte discriminator. */
  readonly proofBytes?: number;
}
export type ProofCandidate = Choice &
  (
    | { readonly eligible: false; readonly reason: Reason; readonly size?: ExactTransactionSize }
    | { readonly eligible: true; readonly size: ExactTransactionSize; readonly fees: TransactionFeePlan }
  );
export type ProofSelection = Extract<ProofCandidate, { eligible: true }> & {
  readonly request: TransactionMessageRequest;
  readonly preparation: TransactionPreparationOptions | null;
  readonly validUntilSlot?: bigint;
};
export type ProofExecutionPlan = { readonly candidates: readonly ProofCandidate[] } & (
  { readonly status: "planned"; readonly selected: ProofSelection } | { readonly status: "blocked"; readonly selected: null }
);

function incompatible(code: TransactionErrorCode, version: TransactionVersion, field: string): never {
  throw new TransactionCompatibilityError(code, field, { version, field });
}

function snapshot(input: ProofExecutionRequest) {
  const { wallets = [], ...rest } = input;
  // No signing function or key material belongs in an offline plan.
  const methods = wallets.map((w) => ({
    address: w.address,
    maxWireBytes: w.maxWireBytes,
    supported: ([0, 1] as const).map(
      (v) => w.operation === "signTransaction" && walletSupport(w, v, wallets.length + input.localSigners.length > 1) === "supported",
    ),
  }));
  const meta = ({ address, role, ...other }: NonNullable<Instruction["accounts"]>[number]) => {
    if ("lookupTableAddress" in other || "addressIndex" in other)
      throw new TransactionCompatibilityError("INVALID_LOOKUP_TABLE", "Use uncompressed instructions and an active v0 snapshot");
    return { address, role };
  };
  const copy = ({ programAddress, data, accounts }: Instruction) => {
    if (programAddress === BUDGET) throw new TransactionCompatibilityError("INVALID_RESOURCE_CONFIG", "Supply compute settings through the version policy");
    return { programAddress, data, accounts: accounts?.map(meta) };
  };
  const claim = { ...rest.claim, extraAccounts: rest.claim.extraAccounts?.map(meta) };
  return structuredClone({ ...rest, claim, wallets: methods, before: rest.before?.map(copy) ?? [], after: rest.after?.map(copy) ?? [] });
}

type Input = ReturnType<typeof snapshot>;

function qualify(input: Input, report: TransactionCapabilities, version: TransactionVersion, signers: Set<Address>) {
  if (report.version !== version || report.limits.version !== version) incompatible("UNSUPPORTED_TRANSACTION_VERSION", version, "capabilities");
  if (report.genesisHash !== input.expectedGenesisHash || !isBlockhash(input.expectedGenesisHash)) incompatible("CLUSTER_MISMATCH", version, "genesisHash");
  for (const op of ["simulate", "submit", "confirm"] as const) assertTransactionCapabilities(report, op);
  const supplied = [...input.localSigners, ...input.wallets.map((w) => w.address)];
  if (new Set(supplied).size !== supplied.length || supplied.some((a) => !signers.has(a))) incompatible("UNEXPECTED_SIGNER", version, "signers");
  if (supplied.length !== signers.size || report.wallets.length !== input.wallets.length) incompatible("MISSING_REQUIRED_SIGNER", version, "signers");
  if (input.wallets.length) assertTransactionCapabilities(report, "sign");
  if (input.wallets.some((w) => !w.supported[version])) incompatible("WALLET_VERSION_UNSUPPORTED", version, "wallets");
}

function measure(input: Input, instructions: Instruction[], version: TransactionVersion, transport: V0 | V1, minContextSlot?: bigint) {
  const limits = getTransactionLimits(version, transport.capabilities.limits.maxWireBytes);
  const caps = [input.maxWireBytes, ...input.wallets.map((w) => w.maxWireBytes)].filter((n): n is number => n !== undefined);
  if (caps.some((n) => !Number.isSafeInteger(n) || n < 1)) incompatible("INVALID_TRANSACTION_LIMIT", version, "maxWireBytes");
  const maxWireBytes = Math.min(limits.maxWireBytes, ...caps);
  const prepare = input.mode !== "fixed";
  const computeUnitLimit = transport.computeUnitLimit ?? (prepare ? limits.maxComputeUnits : undefined);
  const loadedAccountsDataSizeLimit = transport.loadedAccountsDataSizeLimit ?? (version === 1 && prepare ? limits.maxLoadedAccountsDataBytes : undefined);
  const common = {
    instructions,
    feePayer: input.feePayer,
    maxWireBytes,
    heapBytes: transport.heapBytes,
    maxTransactionFeeLamports: input.maxTransactionFeeLamports,
  };
  let request: TransactionMessageRequest;
  if (version === 1) {
    if (transport.lookupSnapshot !== undefined) incompatible("INVALID_LOOKUP_TABLE", version, "lookupSnapshot");
    if (!computeUnitLimit || !loadedAccountsDataSizeLimit || transport.microLamportsPerCU !== undefined) incompatible("INVALID_RESOURCE_CONFIG", version, "v1");
    request = { ...common, version, computeUnitLimit, loadedAccountsDataSizeLimit, priorityFeeLamports: transport.priorityFeeLamports };
  } else {
    if (transport.priorityFeeLamports !== undefined || (transport.microLamportsPerCU !== undefined && !computeUnitLimit))
      incompatible("INVALID_RESOURCE_CONFIG", version, "v0");
    request = { ...common, version, computeUnitLimit, loadedAccountsDataSizeLimit, microLamportsPerCU: transport.microLamportsPerCU };
  }
  let size = estimateTransactionSize(request);
  const lookupSnapshot = transport.lookupSnapshot;
  if (request.version === 0 && lookupSnapshot) {
    if (!isU64(lookupSnapshot.slot)) incompatible("INVALID_LOOKUP_TABLE", version, "slot");
    const compressed = { ...request, lookupSnapshot, lookupTables: lookupSnapshot.tables.map((t) => t.address) };
    const measured = estimateTransactionSize(compressed);
    if (measured.wireBytes < size.wireBytes) {
      request = compressed;
      size = measured;
    }
  }
  const preparation = prepare
    ? {
        expectedGenesisHash: input.expectedGenesisHash,
        maxUnits: computeUnitLimit,
        maxLoadedAccountsDataBytes: loadedAccountsDataSizeLimit,
        maxPriorityFeeLamports: input.maxPriorityFeeLamports,
        minContextSlot,
      }
    : null;
  return { request, size, preparation };
}

function quoteFees(plan: Input, request: TransactionMessageRequest, baseFeeLamports?: bigint) {
  return planTransactionFees({
    ...(request.version === 1
      ? { version: 1 as const, priorityFeeLamports: request.priorityFeeLamports }
      : { version: 0 as const, microLamportsPerCU: request.microLamportsPerCU }),
    computeUnitLimit: request.computeUnitLimit ?? getTransactionLimits(request.version).maxComputeUnits,
    baseFeeLamports,
    maxPriorityFeeLamports: plan.maxPriorityFeeLamports,
    maxTransactionFeeLamports: plan.maxTransactionFeeLamports,
  });
}

type ProofContextResult = Awaited<ReturnType<typeof executionContext>>;

function directPlans(plan: Input, { proof, version, format, minContextSlot }: ProofContextResult) {
  const candidates: ProofCandidate[] = [];
  const choices: ProofSelection[] = [];
  for (const v of [0, 1] as const) {
    if (version !== "auto" && version !== v) continue;
    const transport = v === 0 ? plan.v0 : plan.v1;
    for (const f of ["F1", "F2"] as const) {
      if (format !== "auto" && format !== f) continue;
      const ix = proof.instructions[f];
      const choice = { version: v, format: f, proofBytes: ix?.data && ix.data.length - 8 };
      if (!ix || !transport?.capabilities) {
        candidates.push({ ...choice, eligible: false, reason: ix ? "CAPABILITIES_UNAVAILABLE" : "PROOF_FORMAT_UNSUPPORTED" });
        continue;
      }
      const instructions = [...plan.before, ix, ...plan.after];
      let size: ExactTransactionSize | undefined;
      try {
        const signers = batchSigners(plan, proof, v, instructions);
        const measured = measure(plan, instructions, v, transport, minContextSlot);
        size = measured.size;
        qualify(plan, transport.capabilities, v, signers);
        if (!size.fits) incompatible("TRANSACTION_TOO_LARGE", v, "wireBytes");
        const request = measured.request;
        const fees = quoteFees(plan, request, transport.baseFeeLamports);
        const eligible = { ...choice, eligible: true as const, size, fees };
        candidates.push(eligible);
        choices.push({ ...eligible, request, preparation: measured.preparation, validUntilSlot: proof.validUntilSlot });
      } catch (error) {
        if (!(error instanceof TransactionCompatibilityError)) throw error;
        candidates.push({ ...choice, eligible: false, reason: error.code, size });
      }
    }
  }

  return { candidates, choices };
}

async function temporaryForVersion(
  plan: Input,
  { proof, minContextSlot }: ProofContextResult,
  v: TransactionVersion,
  transport: V0 | V1,
  upload: TemporaryProofOptions,
) {
  if (plan.claim.verifier !== "evidence" || !proof.contextRecord) throw new ProofError("INVALID_PROOF_FORMAT", "Proof sessions require an evidence verifier");
  const result = await buildTemporaryProof(
    upload,
    proof.instructions.F1!,
    plan.feePayer,
    minContextSlot!,
    proof.contextRecord,
    plan.claim.profile,
    sessionQuote(plan, upload, v, transport, minContextSlot),
  );
  if (typeof result === "string") return result;
  if ([...plan.before, ...plan.after].some((ix) => ix.programAddress === result.buffer || ix.accounts?.some((meta) => meta.address === result.buffer)))
    incompatible("INVALID_RESOURCE_CONFIG", v, "proof buffer");

  return result;
}

async function incrementalForVersion(
  plan: Input,
  { proof, minContextSlot }: ProofContextResult,
  v: TransactionVersion,
  transport: V0 | V1,
  policy: IncrementalProofOptions,
) {
  if (plan.claim.verifier !== "evidence" || !proof.contextRecord) throw new ProofError("INVALID_PROOF_FORMAT", "Proof sessions require an evidence verifier");
  const full = proof.instructions.F1!;
  qualify(plan, transport.capabilities, v, batchSigners(plan, proof, v, [...plan.before, full, ...plan.after]));
  const result = await buildIncrementalProof(
    policy,
    full,
    proof.leaf,
    plan.feePayer,
    minContextSlot!,
    proof.contextRecord,
    plan.claim.profile,
    sessionQuote(plan, policy, v, transport, minContextSlot),
  );
  if (typeof result === "string") return result;
  if ([...plan.before, ...plan.after].some((ix) => ix.programAddress === result.progress || ix.accounts?.some((m) => m.address === result.progress)))
    incompatible("INVALID_RESOURCE_CONFIG", v, "verification PDA");

  return result;
}

function checkpointForVersion(
  plan: Input,
  kind: CheckpointOperation["kind"],
  proof: Awaited<ReturnType<typeof checkpointInstruction>>,
  instructions: Instruction[],
  v: TransactionVersion,
  transport: V0 | V1,
  minContextSlot: bigint,
) {
  const signers = batchSigners(plan, proof, v, instructions);
  if (
    signers.has(proof.cache) ||
    (kind === "claim" && instructions.some((ix) => ix.accounts?.some((m) => m.address === proof.cache && isWritableRole(m.role))))
  )
    incompatible("INVALID_RESOURCE_CONFIG", v, "checkpoint privileges");
  qualify(plan, transport.capabilities, v, signers);
  const measured = measure(plan, instructions, v, transport, minContextSlot);
  if (!measured.size.fits) incompatible("TRANSACTION_TOO_LARGE", v, "wireBytes");
  const fees = quoteFees(plan, measured.request, transport.baseFeeLamports);

  return {
    operation: kind,
    version: v,
    cache: proof.cache,
    rentLamports: proof.rentLamports,
    validUntilSlot: proof.validUntilSlot,
    ...measured,
    fees,
  };
}

export type ProofExecutionWithFallback =
  | (ProofExecutionPlan & { readonly temporaryFailures?: readonly TemporaryFailure[] })
  | { readonly status: "temporary"; readonly selected: null; readonly candidates: readonly ProofCandidate[]; readonly temporary: TemporaryProofPlan };

/** Offline only. Prefer direct execution, then the fewest transactions on a qualified transport.
 * Only the optional second argument allows a rent-bearing upload. Keep the claim batch atomic. */
export function planProofExecution(input: ProofExecutionRequest): Promise<ProofExecutionPlan>;
export function planProofExecution(input: ProofExecutionRequest, temporary: TemporaryProofOptions): Promise<ProofExecutionWithFallback>;
export async function planProofExecution(input: ProofExecutionRequest, temporary?: TemporaryProofOptions): Promise<ProofExecutionWithFallback> {
  const plan = snapshot(input);
  const upload = temporary && { ...temporary };
  const context = await executionContext(plan);
  const { proof, format } = context;
  const { candidates, choices } = directPlans(plan, context);
  const selected = choices[0];
  if (selected) return { status: "planned", selected, candidates };
  const blocked = { status: "blocked" as const, selected: null, candidates };
  if (!upload || format === "F2" || plan.claim.verifier !== "evidence" || !proof.contextRecord) return blocked;
  const temporaryFailures: TemporaryFailure[] = [];
  let best: TemporaryProofPlan | undefined;
  for (const candidate of candidates) {
    // Size is checked after signer, resource, cluster and transport qualification.
    if (candidate.eligible || candidate.format !== "F1" || candidate.reason !== "TRANSACTION_TOO_LARGE" || !candidate.size || candidate.size.fits) continue;
    const v = candidate.version;
    const transport = (v === 0 ? plan.v0 : plan.v1)!;
    try {
      const result = await temporaryForVersion(plan, context, v, transport, upload);
      if (typeof result === "string") {
        temporaryFailures.push({ version: v, reason: result });
        continue;
      }
      if (!best || result.transactionCount < best.transactionCount) best = result;
    } catch (error) {
      if (!(error instanceof TransactionCompatibilityError)) throw error;
      temporaryFailures.push({ version: v, reason: error.code });
    }
  }
  if (best) return { status: "temporary", selected: null, candidates, temporary: best };
  return temporaryFailures.length ? { ...blocked, temporaryFailures } : blocked;
}
function executionPolicy(plan: Input) {
  const { version = "auto", format = "auto", mode = "prepare" } = plan;
  if (version !== "auto" && version !== 0 && version !== 1)
    throw new TransactionCompatibilityError("UNSUPPORTED_TRANSACTION_VERSION", "Unsupported proof transaction version");
  if ((format !== "auto" && format !== "F1" && format !== "F2") || (mode !== "fixed" && mode !== "prepare"))
    throw new ProofError("INVALID_PROOF_FORMAT", "Unknown proof policy");
  return { version, format };
}
async function executionContext(plan: Input, { version, format } = executionPolicy(plan)) {
  const proof = await proofInstructions(plan.claim);
  return { proof, version, format, minContextSlot: minimumSlot(plan, proof.validUntilSlot) };
}
function minimumSlot(plan: Input, validUntilSlot?: bigint) {
  // A newer observation on this cluster also bounds the alternatives that use no table.
  let minContextSlot = plan.claim.verifier === "evidence" ? plan.claim.context.slot : undefined;
  const tableSlot = plan.v0?.lookupSnapshot?.slot;
  if (plan.version !== 1 && plan.v0?.capabilities?.genesisHash === plan.expectedGenesisHash && isU64(tableSlot) && tableSlot > (minContextSlot ?? 0n)) {
    if (validUntilSlot !== undefined && tableSlot >= validUntilSlot) throw new ProofError("CONTEXT_MISMATCH", "Evidence expired by the lookup snapshot slot");
    minContextSlot = tableSlot;
  }

  return minContextSlot;
}
function batchSigners(plan: Input, proof: { record: Address; evidence?: Address }, v: TransactionVersion, instructions: Instruction[]) {
  const signers = new Set([plan.feePayer]);
  for (const instruction of instructions)
    for (const account of instruction.accounts ?? []) {
      if (isSignerRole(account.role)) {
        if (account.address === proof.record) incompatible("INVALID_RESOURCE_CONFIG", v, "claim signer");
        signers.add(account.address);
      }
      if (account.address === proof.evidence && (isSignerRole(account.role) || isWritableRole(account.role)))
        incompatible("INVALID_RESOURCE_CONFIG", v, "evidence privileges");
    }
  if (plan.feePayer === proof.evidence || plan.feePayer === proof.record) incompatible("INVALID_RESOURCE_CONFIG", v, "PDA payer");

  return signers;
}
function sessionQuote(plan: Input, upload: TemporaryProofOptions, v: TransactionVersion, transport: V0 | V1, minContextSlot?: bigint) {
  const sameBase =
    !plan.before.length &&
    !plan.after.length &&
    !plan.claim.extraAccounts?.some((m) => isSignerRole(m.role) && m.address !== plan.claim.authority && m.address !== plan.feePayer);

  return (ix: Instruction, finish: boolean) => {
    const instructions = finish ? [...plan.before, ix, ...plan.after] : [ix];
    const measured = measure(plan, instructions, v, transport, minContextSlot);
    const base = finish ? transport.baseFeeLamports : (upload.stagingBaseFeeLamports ?? (sameBase ? transport.baseFeeLamports : undefined));
    return { ...measured, fees: quoteFees(plan, measured.request, base) };
  };
}

type IncrementalFailure = TemporaryFailure | { version: TransactionVersion; reason: "CAPABILITIES_UNAVAILABLE" };
export type IncrementalExecutionPlan =
  | { readonly status: "incremental"; readonly selected: IncrementalProofPlan }
  | {
      readonly status: "blocked";
      readonly selected: null;
      readonly failures: readonly IncrementalFailure[];
    };

/** Explicit bounded-work route. Never turn a direct request into a rent-bearing session implicitly. */
export async function planIncrementalProofExecution(input: ProofExecutionRequest, options: IncrementalProofOptions): Promise<IncrementalExecutionPlan> {
  const plan = snapshot(input);
  const policy = { ...options };
  const context = await executionContext(plan);
  const { proof, version, format } = context;
  if (plan.claim.verifier !== "evidence" || !proof.contextRecord || format !== "auto")
    throw new ProofError("INVALID_PROOF_FORMAT", "Incremental verification needs an evidence verifier without a pinned direct format");
  const failures: IncrementalFailure[] = [];
  let best: IncrementalProofPlan | undefined;
  for (const v of [0, 1] as const) {
    if (version !== "auto" && version !== v) continue;
    const transport = v === 0 ? plan.v0 : plan.v1;
    if (!transport?.capabilities) {
      failures.push({ version: v, reason: "CAPABILITIES_UNAVAILABLE" });
      continue;
    }
    try {
      const result = await incrementalForVersion(plan, context, v, transport, policy);
      if (typeof result === "string") {
        failures.push({ version: v, reason: result });
        continue;
      }
      if (!best || result.transactionCount < best.transactionCount) best = result;
    } catch (error) {
      if (!(error instanceof TransactionCompatibilityError)) throw error;
      failures.push({ version: v, reason: error.code });
    }
  }
  return best ? { status: "incremental", selected: best } : { status: "blocked", selected: null, failures };
}

type CheckpointFailure = { readonly version: TransactionVersion; readonly reason: TransactionErrorCode | "CAPABILITIES_UNAVAILABLE" };
export type CheckpointExecutionPlan =
  | { readonly status: "blocked"; readonly selected: null; readonly failures: readonly CheckpointFailure[] }
  | {
      readonly status: "planned";
      readonly selected: {
        readonly operation: CheckpointOperation["kind"];
        readonly cache: Address;
        readonly rentLamports: bigint;
        readonly validUntilSlot: bigint;
        readonly version: TransactionVersion;
        readonly request: TransactionMessageRequest;
        readonly size: ExactTransactionSize;
        readonly fees: TransactionFeePlan;
        readonly preparation: TransactionPreparationOptions | null;
      };
    };

async function planCheckpoint(input: ProofExecutionRequest, operation: CheckpointOperation): Promise<CheckpointExecutionPlan> {
  const plan = snapshot(input);
  const { version, format } = executionPolicy(plan);
  if (format !== "auto") throw new ProofError("INVALID_PROOF_FORMAT", "A pinned direct format excludes checkpoint instructions");
  if (operation.kind === "publish" && (plan.before.length || plan.after.length))
    throw new TransactionCompatibilityError("INVALID_RESOURCE_CONFIG", "Publish the checkpoint separately from the claim batch");
  const proof = await checkpointInstruction(plan.claim, plan.feePayer, structuredClone(operation));
  const slot = minimumSlot(plan, proof.validUntilSlot) ?? 0n;
  const minContextSlot = slot > proof.minContextSlot ? slot : proof.minContextSlot;
  const instructions = [...plan.before, proof.instruction, ...plan.after];
  const failures: CheckpointFailure[] = [];
  for (const v of [0, 1] as const) {
    if (version !== "auto" && version !== v) continue;
    const transport = v === 0 ? plan.v0 : plan.v1;
    if (!transport?.capabilities) {
      failures.push({ version: v, reason: "CAPABILITIES_UNAVAILABLE" });
      continue;
    }
    try {
      return { status: "planned", selected: checkpointForVersion(plan, operation.kind, proof, instructions, v, transport, minContextSlot) };
    } catch (error) {
      if (!(error instanceof TransactionCompatibilityError)) throw error;
      failures.push({ version: v, reason: error.code });
    }
  }
  return { status: "blocked", selected: null, failures };
}

/** Publish once with a complete path. No claim is consumed by this transaction. */
export function planCheckpointPublication(input: ProofExecutionRequest, options: CheckpointPublication) {
  return planCheckpoint(input, { kind: "publish", options });
}

/** Consume a confirmed checkpoint with the nine observation siblings or a checked full proof. */
export function planCheckpointClaim(input: ProofExecutionRequest, account: CheckpointAccount | null) {
  return planCheckpoint(input, { kind: "claim", account });
}

/** Compare eligible routes offline. Session funding is opt-in and comes after all single-packet routes. */
export async function planHybridProofExecution(input: ProofExecutionRequest, options: HybridProofOptions = {}): Promise<HybridProofPlan> {
  const policy = structuredClone(options);
  const plan = snapshot(input);
  const { version, format } = executionPolicy(plan);
  const { maxSiblingsPerInstruction: workLimit, maxTransactions, maxTotalFeeLamports: feeLimit } = policy;
  if (workLimit !== undefined && (!Number.isSafeInteger(workLimit) || workLimit < 1 || workLimit > F1_LIMITS.maxDepth))
    throw new TransactionCompatibilityError("INVALID_TRANSACTION_LIMIT", "Expected 1 to 64 siblings per instruction");
  if (maxTransactions !== undefined && (!Number.isSafeInteger(maxTransactions) || maxTransactions < 1))
    throw new TransactionCompatibilityError("INVALID_TRANSACTION_LIMIT", "Expected a positive transaction count");
  if (feeLimit !== undefined) {
    if (!isU64(feeLimit)) throw new TransactionCompatibilityError("INVALID_FEE_QUOTE", "Invalid total fee limit");
    const cap = plan.maxTransactionFeeLamports;
    if (cap === undefined || (isU64(cap) && feeLimit < cap)) plan.maxTransactionFeeLamports = feeLimit;
  }
  const choices = new HybridChoices(policy);
  const versions = ([0, 1] as const).filter((v) => version === "auto" || version === v);
  const claim = plan.claim;
  const depth = claim.proof.siblings.length;
  const evidence = claim.verifier === "evidence";
  const short = evidence && depth === OBSERVATION_DEPTH && claim.context?.records?.[0]?.depth === OBSERVATION_DEPTH + MARKET_DEPTH;
  const useCache = evidence && format === "auto";
  const cached =
    useCache && policy.checkpoint != null ? await checkpointInstruction(claim, plan.feePayer, { kind: "claim", account: policy.checkpoint }) : undefined;
  // A nine-sibling observation under a depth-23 root cannot be reinterpreted as a complete proof.
  if (short && !cached) {
    for (const v of versions) choices.reject({ route: "checkpoint", version: v }, useCache ? "CHECKPOINT_UNAVAILABLE" : "FULL_PATH_REQUIRED");
    return choices.result();
  }
  const context = short ? undefined : await executionContext(plan, { version, format });
  // Extra accounts and surrounding instructions persist on fallback. A supplied
  // checkpoint must stay read-only even when a different route wins.
  if (
    cached &&
    (plan.feePayer === cached.cache ||
      [...plan.before, cached.instruction, ...plan.after].some((ix) =>
        ix.accounts?.some((m) => m.address === cached.cache && (isWritableRole(m.role) || isSignerRole(m.role))),
      ))
  ) {
    for (const v of versions) choices.reject({ route: "checkpoint", version: v }, "INVALID_RESOURCE_CONFIG");
    return choices.result();
  }
  const baseSlot = context ? context.minContextSlot : minimumSlot(plan, cached?.validUntilSlot);
  const minSlot = cached && cached.minContextSlot > (baseSlot ?? 0n) ? cached.minContextSlot : baseSlot;
  if (context) context.minContextSlot = minSlot;
  const direct = context ? directPlans(plan, context) : undefined;
  for (const candidate of direct?.candidates ?? []) {
    if (!candidate.eligible)
      choices.reject({ route: "direct", version: candidate.version, format: candidate.format }, candidate.reason, candidate.size?.wireBytes);
  }
  for (const candidate of direct?.choices ?? []) choices.add({ route: "direct", plan: candidate }, depth);
  if (useCache && (cached || policy.checkpoint === null)) {
    for (const v of versions) {
      const id = { route: "checkpoint", version: v } as const;
      const transport = v === 0 ? plan.v0 : plan.v1;
      if (!cached) {
        choices.reject(id, "CHECKPOINT_UNAVAILABLE");
        continue;
      }
      if (!transport?.capabilities) {
        choices.reject(id, "CAPABILITIES_UNAVAILABLE");
        continue;
      }
      try {
        const instructions = [...plan.before, cached.instruction, ...plan.after];
        const hit = checkpointForVersion(plan, "claim", cached, instructions, v, transport, minSlot!);
        choices.add({ route: "checkpoint", plan: hit }, OBSERVATION_DEPTH);
      } catch (error) {
        if (!(error instanceof TransactionCompatibilityError)) throw error;
        choices.reject(id, error.code);
      }
    }
  }
  const single = choices.result();
  if (single.selected || !context || !direct || !evidence || format !== "auto") return single;

  await addHybridSessions(choices, plan, context, direct.candidates, policy);
  return choices.result();
}

async function addHybridSessions(
  choices: HybridChoices,
  plan: Input,
  context: ProofContextResult,
  candidates: readonly ProofCandidate[],
  policy: HybridProofOptions,
) {
  const { maxSiblingsPerInstruction: workLimit, maxTransactions } = policy;
  const depth = plan.claim.proof.siblings.length;
  const overWork = workLimit !== undefined && depth > workLimit;
  for (const full of candidates) {
    if (full.format !== "F1") continue;
    const v = full.version;
    const transport = v === 0 ? plan.v0 : plan.v1;
    // A session can only solve a packet overflow or a bound on the Merkle work.
    // Preserve all signer, account, transport and fee failures from the direct checks.
    const oversized = !full.eligible && full.reason === "TRANSACTION_TOO_LARGE" && full.size?.fits === false;
    if (!transport?.capabilities || (!oversized && !(full.eligible && overWork))) continue;
    for (const route of ["temporary", "incremental"] as const) {
      const allowance = policy[route];
      if (!allowance) continue;
      const id = { route, version: v };
      if (route === "temporary" && overWork) {
        choices.reject(id, "SIBLING_LIMIT_EXCEEDED");
        continue;
      }
      if (maxTransactions !== undefined && maxTransactions < (route === "temporary" ? 3 : 4)) {
        choices.reject(id, "TRANSACTION_COUNT_EXCEEDED");
        continue;
      }
      try {
        if (route === "temporary") {
          const session = await temporaryForVersion(plan, context, v, transport, allowance);
          if (typeof session === "string") choices.reject(id, session);
          else choices.add({ route, plan: session }, depth);
        } else {
          const incremental = policy.incremental!;
          const width = incremental.maxSiblingsPerStep;
          if (!Number.isInteger(width) || width < 1 || width > 16) incompatible("INVALID_TRANSACTION_LIMIT", v, "maxSiblingsPerStep");
          const session = await incrementalForVersion(plan, context, v, transport, { ...incremental, maxSiblingsPerStep: Math.min(workLimit ?? width, width) });
          if (typeof session === "string") choices.reject(id, session);
          else choices.add({ route, plan: session }, depth);
        }
      } catch (error) {
        if (!(error instanceof TransactionCompatibilityError)) throw error;
        choices.reject(id, error.code);
      }
    }
  }
}
