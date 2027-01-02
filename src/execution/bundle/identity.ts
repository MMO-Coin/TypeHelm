import { instructionPolicy } from "../../transactions/instruction-policy.js";
import { ExecutionError } from "../errors.js";
import { deriveExecutionId, executionMessageDigest } from "../identity.js";
import { lookupBinding } from "../lookup-binding.js";
import { bindBusinessOperation } from "../operation-binding.js";
import type { TransactionIntent } from "../transaction-budget.js";
import type { ProtectedBundleOptions } from "./types.js";

export function invalid(reason: string): never {
  throw new ExecutionError("INVALID_EXECUTION_INTENT", reason);
}
export function digest(fields: unknown) {
  return executionMessageDigest(new TextEncoder().encode(JSON.stringify(fields, (_, v) => (typeof v === "bigint" ? v.toString() : v))));
}

export async function identify(options: ProtectedBundleOptions) {
  const { groups, policy, relay, tip } = options;
  if (!groups.length || groups.length > 5 || groups.length > policy.maxTransactions)
    invalid("Expected one to five approved bundle members within the transaction limit");
  const members = await Promise.all(
    groups.map(async (group) => {
      const { request, authority, authorityGeneration, preparation, rentLamports = 0n, rpcEvidence: evidence } = group;
      const { version = 0, feePayer, instructions, commitment = "confirmed" } = request;
      const operation = await bindBusinessOperation(group.operation);
      const { operationId, programAddress, genesisHash, beneficiary } = operation;
      if (
        (version !== 0 && version !== 1) ||
        typeof feePayer !== "string" ||
        (commitment !== "confirmed" && commitment !== "finalized") ||
        evidence.rpc !== options.rpc ||
        evidence.genesisHash !== genesisHash ||
        evidence.version !== version ||
        evidence.operations.confirm !== true ||
        evidence.operations.read !== true ||
        evidence.operations.simulate === false
      )
        invalid("Unqualified bundle member");
      const constraints = instructionPolicy(request);
      if (constraints?.protectedChannel && constraints.protectedChannel !== relay.channel) invalid("Wrong bundle relay");
      const intent: TransactionIntent = {
        kind: "transaction",
        operationId,
        authority,
        authorityGeneration,
        genesisHash,
        programAddress,
        beneficiary,
        feePayer,
        instructions,
        policy,
      };
      const executionId = await deriveExecutionId(intent);
      const context = [
        executionId,
        version,
        commitment,
        request.maxWireBytes,
        request.heapBytes,
        request.microLamportsPerCU,
        request.priorityFeeLamports,
        request.maxTransactionFeeLamports,
        request.lookupTables,
        lookupBinding(request),
        constraints?.layout,
        preparation?.maxUnits,
        preparation?.marginBps,
        preparation?.maxLoadedAccountsDataBytes,
        preparation?.minContextSlot,
        preparation?.lifetime?.blockhash,
        preparation?.lifetime?.lastValidBlockHeight,
        rentLamports,
      ];
      return { group, operation, intent, executionId, context, version };
    }),
  );
  const primary = members[0].operation;
  const unique = new Map([[primary.operationId, primary]]);
  for (const operation of [...members.slice(1).map((m) => m.operation), ...(await Promise.all((options.related ?? []).map((o) => bindBusinessOperation(o))))]) {
    const prior = unique.get(operation.operationId);
    if (operation.genesisHash !== primary.genesisHash || (prior && prior.beneficiary !== operation.beneficiary)) invalid("Conflicting bundle operation");
    unique.set(operation.operationId, operation);
  }
  const operations = Object.freeze([...unique.keys()]);
  const intentId = await digest([
    "typehelm:bundle:v1",
    relay.channel,
    members.map((m) => m.context),
    [...unique.values()].map((o) => [o.operationId, o.beneficiary]),
    tip?.recipient,
    tip?.lamports,
  ]);
  return { members, primary, operations, related: [...unique.values()].slice(1), intentId };
}
export type BundleIntent = Awaited<ReturnType<typeof identify>>;
