import { getBase16Decoder, isAddress, isBlockhash, type Instruction, type ReadonlyUint8Array } from "@solana/kit";
import { isU64 } from "../proofs/metadata.js";
import { ExecutionError } from "./errors.js";
import type { ExecutionId, ExecutionIntent, ExecutionPolicy } from "./types.js";

const hex = getBase16Decoder();
const encoder = new TextEncoder();

function invalid(field: string): never {
  throw new ExecutionError("INVALID_EXECUTION_INTENT", "Invalid execution field: " + field);
}
function address(value: string) {
  if (typeof value !== "string" || !isAddress(value)) invalid("address");
  return value;
}
function unsigned(value: bigint) {
  if (!isU64(value)) invalid("u64");
  return value.toString();
}
function optional(value?: bigint) {
  return value === undefined ? null : unsigned(value);
}
function policyFields(policy: ExecutionPolicy) {
  if (
    !policy ||
    !Number.isSafeInteger(policy.version) ||
    policy.version < 0 ||
    !Number.isSafeInteger(policy.maxTransactions) ||
    policy.maxTransactions < 1 ||
    !Number.isSafeInteger(policy.maxAttempts) ||
    policy.maxAttempts < 1
  )
    invalid("policy");
  return [
    policy.version,
    unsigned(policy.maxPriorityFeeLamports),
    unsigned(policy.maxTotalFeeLamports),
    unsigned(policy.maxRentLamports),
    unsigned(policy.maxTipLamports),
    policy.maxTransactions,
    policy.maxAttempts,
  ];
}

function accountFields(accounts: Instruction["accounts"] = []) {
  if (!Array.isArray(accounts)) invalid("accounts");
  return Array.from(accounts, (meta) => {
    if (!meta || !Number.isInteger(meta.role) || meta.role < 0 || meta.role > 3 || "lookupTableAddress" in meta || "addressIndex" in meta)
      invalid("uncompressed account meta");
    return [address(meta.address), meta.role];
  });
}

function instructionFields(ix: Instruction) {
  if (!ix || (ix.data !== undefined && !(ix.data instanceof Uint8Array))) invalid("instruction");
  return [address(ix.programAddress), accountFields(ix.accounts), ix.data ? hex.decode(ix.data) : ""];
}
function batch(items: readonly Instruction[] = []) {
  if (!Array.isArray(items)) invalid("instructions");
  return Array.from(items, instructionFields);
}

async function digest(bytes: ReadonlyUint8Array) {
  return hex.decode(new Uint8Array(await crypto.subtle.digest("SHA-256", Uint8Array.from(bytes))));
}

/** For the prepared and signed event pair only. Recompute from each message. */
export function executionMessageDigest(bytes: ReadonlyUint8Array) {
  if (!(bytes instanceof Uint8Array) || bytes.length === 0) invalid("message bytes");
  return digest(bytes);
}

async function claimFields(intent: Extract<ExecutionIntent, { kind: "claim" }>) {
  const { claim, checkpoint } = intent;
  if (!claim?.proof || !Array.isArray(claim.proof.siblings)) invalid("claim");
  const program = address(claim.programAddress);
  const authority = address(claim.authority);
  // Validate the original witness before normalizing transport differences.
  const { OBSERVATION_DEPTH, MARKET_DEPTH, checkpointInstruction } = await import("../proofs/checkpoint.js");
  const evidence = claim.verifier === "evidence" ? claim.context?.records?.[0] : undefined;
  let proofBytes: ReadonlyUint8Array | undefined;
  if (checkpoint !== undefined) {
    await checkpointInstruction(claim, intent.feePayer, { kind: "claim", account: checkpoint });
  } else {
    const { proofInstructions } = await import("../proofs/claims.js");
    proofBytes = (await proofInstructions(claim)).instructions.F1!.data;
  }
  if (evidence && evidence.depth === OBSERVATION_DEPTH + MARKET_DEPTH) {
    // Full and cached paths both authenticate the lower witness against the
    // same scoped root. The read-only cache is a delivery choice.
    const { encodeCompleteProof } = await import("../proofs/encoding.js");
    proofBytes = encodeCompleteProof(
      {
        network: evidence.network,
        market: evidence.market,
        checkpoint: evidence.checkpoint,
        metadata: claim.proof.metadata,
        siblings: claim.proof.siblings.slice(0, OBSERVATION_DEPTH),
      },
      claim.profile,
    );
  }
  if (!proofBytes) invalid("proof");
  const scope = evidence
    ? [
        evidence.address,
        hex.decode(evidence.network),
        hex.decode(evidence.market),
        hex.decode(evidence.checkpoint),
        unsigned(evidence.marketId),
        unsigned(evidence.checkpointSequence),
        evidence.policyVersion,
        hex.decode(evidence.treeId),
        evidence.treeVersion,
        evidence.depth,
        hex.decode(evidence.root),
        unsigned(evidence.validFromSlot),
        unsigned(evidence.validUntilSlot),
      ]
    : null;
  return [
    program,
    authority,
    claim.verifier,
    claim.profile ?? "utf8",
    scope,
    optional(intent.sessionNonce),
    batch(intent.before),
    accountFields(claim.extraAccounts),
    await digest(proofBytes),
    batch(intent.after),
  ];
}

/** V1 uses fixed-position JSON tuples, decimal u64 strings and lowercase hex.
 * Never hash a mutable object or a transport message as the economic identity. */
export async function deriveExecutionId(input: ExecutionIntent): Promise<ExecutionId> {
  let intent: ExecutionIntent;
  try {
    // Take one data-only snapshot before any asynchronous validation or hashing.
    intent = structuredClone(input);
  } catch {
    invalid("expected data without signer callbacks");
  }
  if (
    !intent ||
    typeof intent.operationId !== "string" ||
    !intent.operationId.trim() ||
    typeof intent.genesisHash !== "string" ||
    !isBlockhash(intent.genesisHash)
  )
    invalid("operation or genesis");
  const common = [
    "typehelm:execution:v1",
    intent.operationId,
    intent.genesisHash,
    address(intent.beneficiary),
    address(intent.feePayer),
    optional(intent.authorityGeneration),
    policyFields(intent.policy),
    intent.kind,
  ];
  let fields;
  if (intent.kind === "transaction") {
    const instructions = batch(intent.instructions);
    if (!intent.instructions?.some((ix) => ix.programAddress === intent.programAddress)) invalid("primary program");
    fields = [address(intent.programAddress), address(intent.authority), instructions];
  } else if (intent.kind === "claim") {
    fields = await claimFields(intent);
  } else invalid("kind");
  return ("exec:v1:" + (await digest(encoder.encode(JSON.stringify([common, fields]))))) as ExecutionId;
}

export async function assertExecutionIdentity(expected: ExecutionId, intent: ExecutionIntent): Promise<void> {
  if ((await deriveExecutionId(intent)) !== expected) throw new ExecutionError("EXECUTION_ID_MISMATCH", "Execution intent changed");
}
