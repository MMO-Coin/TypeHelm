import { validatePlan } from "../effects/coverage.js";
import type { EconomicEvidencePolicy, EconomicEvidenceReaders } from "./types.js";
import { matchesLookupHistory } from "../lookup-recovery.js";
import { getBase58Encoder, getTransactionEncoder, isBlockhash } from "@solana/kit";
import { ProofError } from "../../proofs/errors.js";
import { historicalClaimName } from "../../proofs/history.js";
import { isU64 } from "../../proofs/metadata.js";
import type { SessionHistoryRecord } from "../../proofs/session-history.js";
import { bounded, duration } from "../../transactions/confirm.js";
import { TransactionCompatibilityError } from "../../transactions/errors.js";
import { instructionPolicy, exactLayout } from "../../transactions/instruction-policy.js";
import { getTransactionLimits } from "../../transactions/limits.js";
import { missingLookupEvidence, matchHistoricalPacket, readTransaction, type HistoricalTransaction } from "../../transactions/read.js";
import { ExecutionError } from "../errors.js";
import { deriveExecutionId, executionMessageDigest } from "../identity.js";
import { decodeRow } from "../journal-codec.js";
import { deriveBusinessOperationId, snapshotOperation } from "../operation.js";
import { readBinding } from "../operation-store.js";
import type { TransactionIntent } from "../transaction-budget.js";
import { matchesIntent, type VerifyTransactionEffects } from "../transaction-recovery.js";
import { assessRecord } from "./consensus.js";
import { checkChanges, checkEffects, checkProof } from "./effects.js";
import type { CoverageState, EvidenceBinding, EvidenceLevel, EvidencePolicy, EvidenceReaders, EvidenceReport } from "./types.js";

function conflict(error: unknown) {
  return (
    (error instanceof ProofError && error.code !== "CONTEXT_UNAVAILABLE") ||
    (error instanceof TransactionCompatibilityError && !missingLookupEvidence(error) && error.code !== "RPC_VERSION_UNSUPPORTED") ||
    (error instanceof ExecutionError && error.code === "JOURNAL_CORRUPTED") ||
    (error instanceof Object && "code" in error && error.code === "CONFLICTING_EVIDENCE")
  );
}

/** Source-only, read-only adapter. Neither an imported status nor a previous report is an input. */
export async function createExecutionEvidence(input: EvidenceBinding, policy: EvidencePolicy, source: EvidenceReaders) {
  const operation = snapshotOperation(input.operation);
  const { genesisHash, programAddress, beneficiary } = operation;
  const { store, authority, authorityGeneration } = input;
  const request = structuredClone(input.request);
  const exact = exactLayout(instructionPolicy(request));
  const { feePayer, instructions, version: requested, maxWireBytes } = request;
  const { version } = getTransactionLimits(requested, maxWireBytes);
  const budget = structuredClone(input.policy);
  const snapshot: EvidencePolicy & Partial<EconomicEvidencePolicy> = structuredClone(policy);
  const { changes, economic, manifestRef, proof, minimum = "E5", timeoutMs = 10000 } = snapshot;
  duration(timeoutMs);
  checkChanges(changes);
  if (economic) validatePlan(economic, operation);
  if (typeof manifestRef !== "string" || !manifestRef.trim() || (minimum !== "E4" && minimum !== "E5")) throw new TypeError("Invalid history policy");
  const readers = { rpc: source.rpc, verifyRecord: source.verifyRecord.bind(source), readEffects: source.readEffects.bind(source) };
  const operationId = await deriveBusinessOperationId(operation);
  const intent: TransactionIntent = {
    kind: "transaction",
    operationId,
    programAddress,
    genesisHash,
    authority,
    authorityGeneration,
    beneficiary,
    feePayer,
    instructions,
    policy: budget,
  };
  const executionId = await deriveExecutionId(intent);

  async function inspect(abortSignal?: AbortSignal, current?: HistoricalTransaction): Promise<EvidenceReport> {
    let level: EvidenceLevel = "E0";
    let coverage: CoverageState = "unknown";
    const report = (status: EvidenceReport["status"]): EvidenceReport => Object.freeze({ operationId, level, coverage, status });
    try {
      return await bounded(timeoutMs, abortSignal, async (signal) => {
        const saved = await readBinding(store, operationId);
        if (!saved) return report("unresolved");
        const { binding } = saved;
        if (binding.executionId !== executionId || binding.beneficiary !== beneficiary) return report("disputed");
        if (!binding.row) return report("unresolved");
        const { entry } = await decodeRow(executionId, binding.row);
        level = "E1";
        const { signature, receipt, preparation } = entry.state;
        if (
          entry.genesisHash !== genesisHash ||
          entry.programAddress !== programAddress ||
          entry.state.version !== version ||
          entry.state.status === "disputed"
        )
          return report("disputed");
        if (!signature || !preparation) return report("unresolved");
        const tx = await readTransaction(readers.rpc, signature, {
          expectedGenesisHash: genesisHash,
          commitment: "finalized",
          maxSupportedTransactionVersion: version,
          abortSignal: signal,
        });
        if (!tx) return report("unresolved");
        level = "E2";
        if (
          tx.version === "legacy" ||
          !isU64(tx.slot) ||
          !matchesLookupHistory(tx, request.lookupSnapshot) ||
          !matchesIntent(tx, intent, exact) ||
          (await executionMessageDigest(tx.messageBytes)) !== preparation.messageDigest ||
          (receipt && (receipt.slot !== tx.slot || receipt.signature !== signature)) ||
          (current &&
            (current.signature !== signature ||
              current.slot !== tx.slot ||
              current.version !== tx.version ||
              current.err !== null ||
              !matchesLookupHistory(current, request.lookupSnapshot) ||
              !matchesIntent(current, intent, exact) ||
              (await executionMessageDigest(current.messageBytes)) !== preparation.messageDigest))
        )
          return report("disputed");
        const outcome = matchHistoricalPacket(tx, { ...preparation, version, programAddress });
        if (!outcome) return report("unresolved");
        if ((receipt && receipt.outcome !== outcome) || (current && outcome !== "succeeded")) return report("disputed");
        if (tx.meta?.fee == null || !entry.fees) return report("unresolved");
        if (tx.meta.fee !== entry.fees.baseLamports + entry.fees.priorityLamports) return report("disputed");
        if (outcome === "succeeded") {
          const claims = tx.instructions.flatMap((ix, i) => (ix.programAddress === programAddress && historicalClaimName(ix.data) ? [i] : []));
          if (operation.action === "proof-claim" && (!economic || !proof)) return report("unresolved");
          if (claims.length && !proof) return report("unresolved");
          if (proof && (claims.length !== 1 || claims[0] !== proof.instructionIndex)) return report("disputed");
        }
        const { rpc } = readers;
        if (!rpc.getBlock) return report("unresolved");
        const block = await rpc
          .getBlock(tx.slot, { commitment: "finalized", transactionDetails: "signatures", rewards: false, maxSupportedTransactionVersion: 1 })
          .send({ abortSignal: signal });
        if (!block || !Array.isArray(block.signatures)) return report("unresolved");
        const transactionIndex = block.signatures.indexOf(signature);
        const blockHash = block.blockhash;
        if (transactionIndex < 0 || block.signatures.lastIndexOf(signature) !== transactionIndex || typeof blockHash !== "string" || !isBlockhash(blockHash))
          return report("disputed");
        const query = Object.freeze({ operationId, signature, slot: tx.slot, blockHash, transactionIndex });
        const record: SessionHistoryRecord = {
          schemaVersion: 1,
          identity: {
            identityVersion: 1,
            genesisHash,
            programId: programAddress,
            slot: tx.slot,
            blockHash,
            transactionIndex,
            instructionPath: proof ? [proof.instructionIndex] : [],
            transactionId: { transactionVersion: tx.version, scheme: "ed25519", bytes: Uint8Array.from(getBase58Encoder().encode(signature)) },
          },
          transactionBytes: Uint8Array.from(getTransactionEncoder().encode(tx)),
        };
        const evidence = await readers.verifyRecord(structuredClone(record), signal);
        if (!evidence) return report("unresolved");
        const agreement = assessRecord(record, evidence, manifestRef, outcome);
        coverage = agreement.coverage;
        if (agreement.status === "disputed" || agreement.status === "unresolved") return report(agreement.status);
        level = "E3";
        if (agreement.status === "failed") return report("failed");
        if (coverage !== "complete") return report("unresolved");
        if (proof) {
          const reconstruction = await checkProof(tx, intent, query, proof, readers, manifestRef, signal, operation);
          if (reconstruction !== "verified") {
            if (reconstruction === "unresolved") coverage = "incomplete";
            return report(reconstruction);
          }
        }
        signal.throwIfAborted();
        const result = checkEffects(tx, intent, query, changes, await readers.readEffects(query, signal), economic);
        if (result !== "verified") {
          if (economic) coverage = result === "disputed" ? "disputed" : "incomplete";
          return report(result);
        }
        if ((await readBinding(store, operationId))?.raw !== saved.raw) return report("unresolved");
        level = agreement.status === "independent" ? "E5" : "E4";
        return report(level === "E5" || (minimum === "E4" && operation.action !== "proof-claim") ? "verified" : "unresolved");
      });
    } catch (error) {
      abortSignal?.throwIfAborted();
      return report(conflict(error) ? "disputed" : "unresolved");
    }
  }

  const verifyEffects: VerifyTransactionEffects = async (tx, signal) => {
    const { status } = await inspect(signal, tx);
    return status === "verified" ? "verified" : status === "unresolved" ? "unknown" : "mismatch";
  };
  return Object.freeze({ inspect: (signal?: AbortSignal) => inspect(signal), verifyEffects });
}

export async function createEconomicEvidence(input: EvidenceBinding, policy: EconomicEvidencePolicy, source: EconomicEvidenceReaders) {
  const pinned = structuredClone(policy);
  if (!pinned.economic) throw TypeError("Missing economic settlement plan");
  return createExecutionEvidence(input, pinned, source);
}
