import { HistoryError } from "./errors.js";
import { equalTransactionId } from "./identity.js";
import { assertWithinLimit, type VerificationLimits } from "./limits.js";
import { issuerOf, type HistoricalRpcReader, type HistoricalSlot, type HistoricalRpc } from "./rpc.js";
import { executionOf, inconsistentExecution } from "./rpcBlock.js";
import { providerResponses, type HistoricalProviderSet } from "./providers.js";
import { sameBytes } from "./signatures.js";
import type { EvidenceConflict, ProviderFinding, HistoricalRecord, VerificationEvidence, VerificationResult } from "./types.js";

export interface HistoricalEvidence {
  readonly providerSet?: HistoricalProviderSet;
  /** Only observations issued by these exact readers count. Assign the same group to related endpoints. */
  readonly trustedReaders?: ReadonlyMap<HistoricalRpcReader, string>;
  readonly observations?: readonly HistoricalSlot[];
}

export function checkObservationLimit(limit: number) {
  if (!Number.isSafeInteger(limit) || limit < 1)
    throw new HistoryError("INVALID_LIMIT", "Invalid per-record observation limit", { field: "maxObservationsPerRecord" });
}

interface Vote {
  source: string;
  group: string;
  transport: HistoricalRpc;
  execution: VerificationResult["execution"];
}

function independent(votes: Vote[], needExecution: boolean) {
  for (const [i, a] of votes.entries()) {
    if (needExecution && a.execution === "unknown") continue;
    for (let j = i + 1; j < votes.length; j++) {
      const b = votes[j]!;
      if (needExecution && b.execution === "unknown") continue;
      if (a.source !== b.source && a.group !== b.group && a.transport !== b.transport) return true;
    }
  }
  return false;
}

type Findings = Pick<VerificationResult, "inclusion" | "execution" | "sourceAgreement" | "evidence" | "sourceReport">;

/** Evaluate finalized transaction inclusion and transaction-level execution separately. */
export function inspectEvidence(
  record: HistoricalRecord,
  input: HistoricalEvidence,
  needExecution: boolean,
  limits: VerificationLimits,
  observationLimit?: number,
): Findings {
  const { observations = [], trustedReaders, providerSet } = input;
  if (!Array.isArray(observations)) throw new HistoryError("INVALID_RECORD", "Expected an array of observations");
  if (providerSet && trustedReaders) throw new HistoryError("INVALID_POLICY", "Choose one provider trust configuration");
  const length = providerSet?.size ?? observations.length;
  if (observationLimit === undefined && !providerSet) assertWithinLimit("maxBatchRecords", length, limits);
  if (observationLimit !== undefined && length > observationLimit)
    throw new HistoryError("LIMIT_EXCEEDED", "Too many observations for a record", {
      field: "maxObservationsPerRecord",
      actual: length,
      allowed: observationLimit,
    });
  const { identity: id } = record;
  const responses = providerSet ? providerResponses(providerSet, id.slot, id.genesisHash, observations) : undefined;
  const providers: ProviderFinding[] = [];
  const conflicts = new Set<EvidenceConflict>();
  const matchingGroups = new Set<string>();
  let transactionsHash: string | undefined;
  const votes: Vote[] = [];
  const references: VerificationEvidence[] = [];
  const seen = new Set<HistoricalSlot>();
  let inclusionConflict = false,
    executionConflict = false;
  let execution: VerificationResult["execution"] = "unknown";
  let parent: bigint | null | undefined;
  let previous: string | null = null;
  for (let i = 0; i < length; i++) {
    const response = responses?.[i];
    let item: HistoricalSlot;
    if (response) {
      const { member, observation } = response;
      const source = { sourceId: member.sourceId, group: member.group };
      if (!observation) {
        providers.push(Object.freeze({ ...source, status: "unreachable" }));
        continue;
      }
      if (observation.status === "unavailable" || observation.status === "unknown") {
        providers.push(Object.freeze({ ...source, status: observation.status, reason: observation.reason }));
        continue;
      }
      item = observation;
    } else {
      const property = Object.getOwnPropertyDescriptor(observations, i);
      if (!property || !("value" in property)) throw new HistoryError("INVALID_RECORD", "Expected a dense observation array");
      item = property.value;
    }
    const origin = issuerOf(item);
    if (!origin || seen.has(item)) continue;
    const group = response?.member.group ?? trustedReaders?.get(origin.reader);
    if (group === undefined) continue;
    if (typeof group !== "string" || !/^[!-~]{1,256}$/.test(group)) throw new HistoryError("INVALID_POLICY", "Invalid source group");
    seen.add(item);
    const observation: HistoricalSlot = item;
    if (observation.genesisHash !== id.genesisHash) throw new HistoryError("NETWORK_MISMATCH", "Evidence came from another network");
    if (observation.slot !== id.slot || observation.finalizedSlot < id.slot) continue;
    if (observation.status !== "available" && observation.status !== "skipped") continue;
    const sourceId = observation.sourceId;
    const reference =
      observation.status === "skipped"
        ? "skip:" + id.slot + ":" + observation.childSlot + ":" + observation.childBlockHash
        : "block:" + id.slot + ":" + observation.block.blockHash + ":" + id.transactionIndex;
    references.push(Object.freeze({ schemaVersion: 1, kind: "rpc", sourceId, reference }));
    if (observation.status === "skipped") {
      if (response) {
        const { childSlot, childBlockHash, parentSlot, previousBlockhash } = observation;
        providers.push(Object.freeze({ sourceId, group, status: "skipped", childSlot, childBlockHash, parentSlot, previousBlockhash }));
        conflicts.add("skipped-slot");
      }
      inclusionConflict = true;
      continue;
    }

    const block = observation.block;
    const transaction = Object.hasOwn(block.transactions, id.transactionIndex) ? block.transactions[id.transactionIndex] : undefined;
    const correctBlock = block.slot === id.slot && block.blockHash === id.blockHash;
    const correctIndex = transaction?.transactionIndex === id.transactionIndex;
    if (!response && (!correctBlock || !correctIndex)) {
      inclusionConflict = true;
      continue;
    }
    const correctId = !!transaction && equalTransactionId(transaction.transactionId, id.transactionId, limits);
    const correctBytes = !!transaction && sameBytes(record.transactionBytes, transaction.transactionBytes);
    const matchesRecord = correctBlock && correctIndex && correctId && correctBytes;
    if (!correctBlock) conflicts.add("block-hash");
    if (!correctIndex) conflicts.add("missing-transaction");
    if (transaction && !correctId) conflicts.add("transaction-id");
    if (transaction && !correctBytes) conflicts.add("transaction-bytes");
    if (parent !== undefined && parent !== block.parentSlot) conflicts.add("parent-slot");
    if (previous && block.previousBlockhash && previous !== block.previousBlockhash) conflicts.add("previous-blockhash");
    if (response) {
      const hash = response.transactionsHash!;
      const inconsistent = !!transaction && inconsistentExecution(transaction);
      if (transactionsHash !== undefined && transactionsHash !== hash) conflicts.add("transaction-list");
      transactionsHash = hash;
      providers.push(
        Object.freeze({
          sourceId,
          group,
          status: "available",
          blockHash: block.blockHash,
          parentSlot: block.parentSlot,
          previousBlockhash: block.previousBlockhash,
          transactionsHash: hash,
          matchesRecord,
          execution: transaction ? executionOf(transaction) : "unknown",
          executionConflict: inconsistent,
        }),
      );
      executionConflict ||= inconsistent;
    }
    parent = block.parentSlot;
    previous ??= block.previousBlockhash;
    if (!matchesRecord || !transaction) continue;
    const result = executionOf(transaction);
    if (result !== "unknown") {
      if (execution !== "unknown" && execution !== result) executionConflict = true;
      execution = result;
    }
    votes.push({ source: sourceId, group, transport: origin.transport, execution: result });
    if (!needExecution || result !== "unknown") matchingGroups.add(group);
  }

  inclusionConflict ||= conflicts.size > 0;
  if (executionConflict) conflicts.add("execution");
  const disputed = inclusionConflict || executionConflict;
  const agreed = providerSet ? matchingGroups.size >= providerSet.minIndependentSources : independent(votes, needExecution);
  return {
    inclusion: inclusionConflict ? "disputed" : votes.length ? "verified" : "unverified",
    execution: disputed ? "unknown" : execution,
    sourceAgreement: disputed ? "disputed" : agreed ? "agreed" : "insufficient",
    ...(providerSet
      ? {
          sourceReport: Object.freeze({
            minIndependentSources: providerSet.minIndependentSources,
            matchingGroups: Object.freeze([...matchingGroups].sort()),
            conflicts: Object.freeze([...conflicts].sort()),
            providers: Object.freeze(providers),
          }),
        }
      : {}),
    evidence: Object.freeze(references),
  };
}
