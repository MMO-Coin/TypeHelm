import { createHash } from "node:crypto";
import { isSignature } from "@solana/kit";
import { isU64 } from "../../proofs/metadata.js";
import { bindBusinessOperation } from "../operation-binding.js";
import { classify } from "./classify.js";
import type { ExecutionMigration, LegacyExecution, MigrationEntry } from "./types.js";

export const digest = (value: string) => createHash("sha256").update(value).digest("hex");
export const validDigest = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const inspected = new WeakSet<ExecutionMigration>();
export function requirePlan(plan: ExecutionMigration) {
  if (!inspected.has(plan)) throw Error("Expected an inspected migration");
}
export function seal(sourceDigest: string, entries: MigrationEntry[]): ExecutionMigration {
  const plan = Object.freeze({ schema: 1 as const, sourceDigest, entries: Object.freeze(entries.map((e) => Object.freeze(e))) });
  inspected.add(plan);
  return plan;
}

async function inspect(row: LegacyExecution, index: number): Promise<MigrationEntry> {
  let ref = digest("invalid:" + index);
  try {
    const { key, status, operation, signature, receiptDigest, feeLamports } = row;
    if (typeof key !== "string" || !key.length || key.length > 512) throw Error();
    ref = digest("legacy:" + key);
    const decision = classify(status);
    if (
      typeof status !== "string" ||
      decision === "quarantined" ||
      (signature !== undefined && (typeof signature !== "string" || !isSignature(signature))) ||
      (receiptDigest !== undefined && !validDigest(receiptDigest)) ||
      (feeLamports !== undefined && !isU64(feeLamports)) ||
      (["confirmed", "finalized", "failed"].includes(status) && !signature) ||
      (["created", "prepared"].includes(status) && signature)
    )
      throw Error();
    if (operation === undefined) return { ref, status, decision: "quarantined", signature, receiptDigest, feeLamports: feeLamports?.toString() };
    const { operationId, beneficiary } = await bindBusinessOperation(operation);
    return { ref, status, decision, operationId, beneficiary, signature, receiptDigest, feeLamports: feeLamports?.toString() };
  } catch {
    return { ref, status: "corrupt", decision: "quarantined" };
  }
}

/** No store, RPC, signers or writes. The caller pins a consistent source snapshot. */
export async function inspectExecutionMigration(sourceDigest: string, rows: readonly LegacyExecution[]) {
  if (!validDigest(sourceDigest) || !Array.isArray(rows) || rows.length > 10000) throw Error("Invalid migration snapshot");
  const entries = await Promise.all(Array.from(rows, inspect));
  const keys = new Set<string>(),
    duplicates = new Set<string>();
  const owners = new Map<string, string>(),
    conflicts = new Set<string>();
  const signatures = new Map<string, string>();
  for (const { ref, operationId, beneficiary, signature } of entries) {
    if (keys.has(ref)) duplicates.add(ref);
    keys.add(ref);
    if (!operationId || !beneficiary) continue;
    if (owners.has(operationId) && owners.get(operationId) !== beneficiary) conflicts.add(operationId);
    owners.set(operationId, beneficiary);
    if (signature) {
      const prior = signatures.get(signature);
      if (prior && prior !== operationId) {
        conflicts.add(prior);
        conflicts.add(operationId);
      }
      signatures.set(signature, operationId);
    }
  }
  return seal(
    sourceDigest,
    entries.map((e) =>
      duplicates.has(e.ref) ? { ...e, decision: "quarantined" } : e.operationId && conflicts.has(e.operationId) ? { ...e, decision: "disputed" } : e,
    ),
  );
}
