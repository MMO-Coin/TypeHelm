import { sha256 } from "@noble/hashes/sha2.js";
import { bytesEqual, isAddress, isSignerRole, isWritableRole, type Address, type Signature } from "@solana/kit";
import { readTransaction, type HistoricalTransaction, type TransactionReadOptions, type TransactionReadRpc } from "../transactions/read.js";
import { checkpointInstruction, OBSERVATION_DEPTH, type CheckpointAccount } from "./checkpoint.js";
import { proofAccounts, proofInstructions } from "./claims.js";
import { reconstructCompleteProof } from "./compact.js";
import { decodeCompactProof, decodeCompleteProof } from "./encoding.js";
import { ProofError } from "./errors.js";
import { checkMetadataLength } from "./limits.js";
import type { CompactProof, CompleteProof, MetadataProfile, ProofContext, ProofFormat } from "./types.js";

/** The caller authenticates these historical, instruction-time account snapshots.
 * A live account with the same address is not a substitute. */
export interface ProofArchive {
  readonly genesisHash: string;
  readonly signature: Signature;
  readonly instructionIndex: number;
  readonly context: ProofContext;
  readonly profile: MetadataProfile;
  readonly checkpoint?: CheckpointAccount;
}

export interface ProofHistoryOptions<Event = never> extends TransactionReadOptions {
  readonly programAddress: Address;
  readonly verifier: "f1" | "evidence";
  readonly archives?: readonly ProofArchive[];
  /** Pass the generated client for this deployment to decode log and CPI events. */
  readonly client?: { readonly address: Address; eventsOf(tx: HistoricalTransaction): readonly Event[] };
}

export interface HistoricalProofClaim {
  readonly instructionIndex: number;
  readonly authority: Address;
  readonly sponsor: Address | null;
  readonly record: Address;
  readonly evidence?: Address;
  readonly route: "direct" | "checkpoint" | "temporary" | "incremental";
  readonly checkpoint?: Address;
  readonly session?: Address;
  readonly funder?: Address;
  readonly format?: ProofFormat;
  readonly profile?: MetadataProfile;
  readonly compact?: CompactProof;
  readonly complete?: CompleteProof;
  /** A decoded F1 payload alone gives no independent evidence of membership. */
  readonly reconstruction: "decoded" | "verified" | "unresolved";
}

const names = ["claim", "claim_binary", "claim_compact", "claim_compact_binary", "claim_with_checkpoint", "finish_proof", "finish_verification"] as const;
const tags = names.map((name) => ({ name, tag: sha256(new TextEncoder().encode("global:" + name)).subarray(0, 8) }));

export function historicalClaimName(data: HistoricalTransaction["instructions"][number]["data"]) {
  return data && tags.find(({ tag }) => bytesEqual(tag, data.subarray(0, 8)))?.name;
}

function mismatch(message: string): never {
  throw new ProofError("CONTEXT_MISMATCH", message);
}

export async function decodeClaim(
  tx: HistoricalTransaction,
  index: number,
  verifier: "f1" | "evidence",
  archive?: ProofArchive,
): Promise<HistoricalProofClaim | undefined> {
  const { programAddress, data, accounts = [] } = tx.instructions[index];
  const name = historicalClaimName(data);
  if (!name || !data || (verifier === "f1" && name !== "claim")) return;
  const [signer, record, market, reference, funder] = accounts;
  if (
    !signer ||
    !isSignerRole(signer.role) ||
    !tx.signerAddresses.includes(signer.address) ||
    !record ||
    !isWritableRole(record.role) ||
    isSignerRole(record.role)
  )
    mismatch("Invalid historical claim participants");
  const authority = signer.address;
  const evidence = verifier === "evidence" ? market?.address : undefined;
  if (verifier === "evidence" && (!market || isWritableRole(market.role) || isSignerRole(market.role))) mismatch("Invalid historical evidence account");
  const expected = await proofAccounts(programAddress, authority, evidence ? { address: evidence, owner: programAddress } : undefined);
  if (expected.record !== record.address) mismatch("Unexpected historical claim PDA");
  const identity = { instructionIndex: index, authority, sponsor: tx.feePayer === authority ? null : tx.feePayer, record: record.address, evidence };
  const payload = data.subarray(8);
  if (name === "finish_proof" || name === "finish_verification") {
    if (archive) mismatch("A session finish cannot be reconstructed from a market snapshot alone");
    if (payload.length || !reference || !isWritableRole(reference.role) || isSignerRole(reference.role) || !funder || !isWritableRole(funder.role))
      mismatch("Invalid historical session finish");
    // The original proof bytes live in earlier transactions and the account closes on success.
    return {
      ...identity,
      route: name === "finish_proof" ? "temporary" : "incremental",
      session: reference.address,
      funder: funder.address,
      reconstruction: "unresolved",
    };
  }
  if (
    archive &&
    (!evidence ||
      archive.context.slot !== tx.slot ||
      archive.context.expected.programAddress !== programAddress ||
      archive.context.expected.recordAddress !== evidence)
  )
    mismatch("Archive is not bound to this instruction and slot");
  if (name === "claim_with_checkpoint") {
    if (!reference || isWritableRole(reference.role) || isSignerRole(reference.role) || payload.length < 8) mismatch("Invalid historical checkpoint claim");
    const view = new DataView(payload.buffer, payload.byteOffset, payload.length);
    const length = view.getUint32(0, true);
    checkMetadataLength(length);
    if (payload.length !== 8 + length + 32 * OBSERVATION_DEPTH || view.getUint32(4 + length, true) !== OBSERVATION_DEPTH)
      mismatch("Invalid checkpoint path framing");
    const hit = { ...identity, route: "checkpoint" as const, checkpoint: reference.address };
    if (!archive?.checkpoint) return { ...hit, reconstruction: "unresolved" };
    const { context, profile, checkpoint } = archive;
    if (checkpoint.slot !== tx.slot || checkpoint.address !== reference.address) mismatch("Unexpected historical checkpoint");
    const snapshot = context.records[0];
    if (!snapshot) mismatch("Missing historical record");
    const proof = {
      network: snapshot.network,
      market: snapshot.market,
      checkpoint: snapshot.checkpoint,
      metadata: payload.slice(4, 4 + length),
      siblings: Array.from({ length: OBSERVATION_DEPTH }, (_, i) => payload.slice(8 + length + 32 * i, 8 + length + 32 * (i + 1))),
    };
    await checkpointInstruction({ programAddress, authority, claimed: false, verifier: "evidence", context, proof, profile }, tx.feePayer, {
      kind: "claim",
      account: checkpoint,
    });
    return { ...hit, profile, reconstruction: "verified" };
  }
  const profile: MetadataProfile = name.endsWith("_binary") ? "binary-v1" : "utf8";
  if (archive?.checkpoint) mismatch("Unexpected checkpoint for a direct proof");
  if (archive && archive.profile !== profile) mismatch("Unexpected historical metadata profile");
  const compact = name.startsWith("claim_compact") ? decodeCompactProof(payload, profile) : undefined;
  const direct = { ...identity, route: "direct", profile, format: compact ? "F2" : "F1", compact } as const;
  if (compact && !archive) return { ...direct, reconstruction: "unresolved" };
  const complete = compact ? reconstructCompleteProof(compact, archive!.context, profile) : decodeCompleteProof(payload, profile);
  if (!archive) return { ...direct, complete, reconstruction: "decoded" };
  await proofInstructions({ programAddress, authority, claimed: false, verifier: "evidence", context: archive.context, proof: complete, profile });
  return { ...direct, complete, reconstruction: "verified" };
}

/** Read signed top-level claim attempts. RPC execution status and transaction-wide
 * events are distinct from proof reconstruction. Never infer a claim from logs. */
export async function readProofTransaction<Event = never>(rpc: TransactionReadRpc, signature: Signature, options: ProofHistoryOptions<Event>) {
  const { programAddress, verifier, client, archives = [], ...readOptions } = options;
  if (!isAddress(programAddress) || (verifier !== "f1" && verifier !== "evidence")) mismatch("Unknown historical verifier");
  if (client && client.address !== programAddress) mismatch("Event client belongs to a different program");
  const snapshots = new Map<number, ProofArchive>();
  for (const archive of structuredClone(archives)) {
    if (archive.genesisHash !== readOptions.expectedGenesisHash || archive.signature !== signature || snapshots.has(archive.instructionIndex))
      mismatch("Unbound or ambiguous historical snapshot");
    snapshots.set(archive.instructionIndex, archive);
  }
  const tx = await readTransaction(rpc, signature, readOptions);
  if (!tx) return null;
  const attempts: HistoricalProofClaim[] = [];
  for (const [index, ix] of tx.instructions.entries()) {
    if (ix.programAddress !== programAddress) continue;
    const claim = await decodeClaim(tx, index, verifier, snapshots.get(index));
    if (claim) {
      attempts.push(claim);
      snapshots.delete(index);
    }
  }
  if (snapshots.size) mismatch("No matching proof instruction for the archive");
  const status: "succeeded" | "unknown" | "failed" = tx.err === null ? "succeeded" : tx.err === undefined ? "unknown" : "failed";
  const events = status === "succeeded" && client ? client.eventsOf(tx) : [];
  return {
    signature,
    version: tx.version,
    slot: tx.slot,
    programAddress,
    feePayer: tx.feePayer,
    status,
    err: tx.err,
    attempts,
    claims: status === "succeeded" ? attempts : [],
    events,
  };
}
