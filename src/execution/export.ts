import { isAddress, isBlockhash, isSignature, type Address, type Signature } from "@solana/kit";
import { isU64 } from "../proofs/metadata.js";
import { ExecutionError } from "./errors.js";
import type { JournalEntry } from "./journal.js";
import type { ExecutionId, ExecutionStatus, ExecutionStep } from "./types.js";

export type EvidenceFormat = "csv" | "jsonl";
/** Public lookup coordinates only. Status describes what the exporter saw.
 * No journal instance, instructions, signing material or send authority. */
export interface ExecutionHint {
  readonly executionId: ExecutionId;
  readonly genesisHash: string;
  readonly programAddress: Address;
  readonly sessionAddress: Address | null;
  readonly version: 0 | 1;
  readonly stepIndex: number;
  readonly step: ExecutionStep | "prior";
  readonly reportedStatus: ExecutionStatus;
  readonly signature: Signature | null;
  readonly slot: bigint | null;
  readonly commitment: "confirmed" | "finalized" | null;
}
const fields = [
  "executionId",
  "genesisHash",
  "programAddress",
  "sessionAddress",
  "version",
  "stepIndex",
  "step",
  "reportedStatus",
  "signature",
  "slot",
  "commitment",
] as const;
const header = fields.join(",");
const steps = new Set(["prior", "direct", "checkpoint", "publish", "open", "write", "advance", "finish", "cancel"]);
const statuses = new Set([
  "created",
  "planned",
  "prepared",
  "awaiting-signatures",
  "signed",
  "submitting",
  "submitted",
  "confirmed",
  "finalized",
  "blocked",
  "unknown",
  "expired",
  "reconciling",
  "failed",
  "cancelled",
  "disputed",
]);
function invalid(): never {
  throw new ExecutionError("INVALID_EXECUTION_RECEIPT", "Invalid recovery evidence");
}

// A fixed alphabet also keeps spreadsheet formulas and multiline cells out of CSV.
function validate(row: ExecutionHint) {
  const { executionId, genesisHash, programAddress, sessionAddress, version, stepIndex, step, reportedStatus, signature, slot, commitment } = row;
  if (
    typeof executionId !== "string" ||
    !/^exec:v1:[0-9a-f]{64}$/.test(executionId) ||
    typeof genesisHash !== "string" ||
    !isBlockhash(genesisHash) ||
    typeof programAddress !== "string" ||
    !isAddress(programAddress) ||
    (sessionAddress !== null && (typeof sessionAddress !== "string" || !isAddress(sessionAddress))) ||
    (version !== 0 && version !== 1) ||
    !Number.isSafeInteger(stepIndex) ||
    stepIndex < 0 ||
    !steps.has(step) ||
    !statuses.has(reportedStatus) ||
    (signature !== null && (typeof signature !== "string" || !isSignature(signature))) ||
    (slot !== null && (!isU64(slot) || !signature)) ||
    (commitment !== null && commitment !== "confirmed" && commitment !== "finalized") ||
    (slot === null) !== (commitment === null)
  )
    invalid();
  return Object.freeze({ executionId, genesisHash, programAddress, sessionAddress, version, stepIndex, step, reportedStatus, signature, slot, commitment });
}

export function exportExecutionEvidence(entries: readonly JournalEntry[], format: EvidenceFormat) {
  if (format !== "csv" && format !== "jsonl") invalid();
  const lines = format === "csv" ? [header] : [];
  function append(hint: ExecutionHint) {
    const row = validate(hint);
    lines.push(format === "csv" ? fields.map((k) => row[k] ?? "").join(",") : JSON.stringify({ ...row, slot: row.slot?.toString() ?? null }));
  }
  for (const entry of entries) {
    const { state, proof, genesisHash, programAddress, sessionAddress } = entry;
    const scope = { executionId: state.executionId, genesisHash, programAddress, sessionAddress, version: state.version };
    for (const [stepIndex, receipt] of (proof?.completed ?? []).entries()) {
      append({
        ...scope,
        stepIndex,
        step: "prior",
        reportedStatus: receipt.commitment,
        signature: receipt.signature,
        slot: receipt.slot,
        commitment: receipt.commitment,
      });
    }
    append({
      ...scope,
      stepIndex: state.stepIndex,
      step: state.step,
      reportedStatus: state.status,
      signature: state.signature ?? null,
      slot: state.receipt?.slot ?? null,
      commitment: state.receipt?.commitment ?? null,
    });
  }
  return lines.length ? lines.join("\n") + "\n" : "";
}

/** Parse only the redacted format. Importing cannot create or update journal rows. */
export function importExecutionEvidence(input: string, format: EvidenceFormat) {
  if (typeof input !== "string" || input.length > 16 * 1024 * 1024 || (format !== "csv" && format !== "jsonl")) invalid();
  const lines = input.split(/\r?\n/);
  if (lines.at(-1) === "") lines.pop();
  if (format === "csv" && lines.shift() !== header) invalid();
  const hints = lines.map((line) => {
    if (!line || line.length > 1024) invalid();
    let value: Record<string, unknown>;
    if (format === "csv") {
      const cells = line.split(",");
      if (cells.length !== fields.length) invalid();
      const raw = Object.fromEntries(fields.map((k, i) => [k, cells[i]]));
      if (!/^[01]$/.test(raw.version) || !/^(0|[1-9][0-9]*)$/.test(raw.stepIndex)) invalid();
      value = {
        ...raw,
        version: Number(raw.version),
        stepIndex: Number(raw.stepIndex),
        sessionAddress: raw.sessionAddress || null,
        signature: raw.signature || null,
        slot: raw.slot || null,
        commitment: raw.commitment || null,
      };
    } else {
      try {
        value = JSON.parse(line);
      } catch {
        invalid();
      }
      if (!value || typeof value !== "object" || Object.keys(value).length !== fields.length || !fields.every((k) => Object.hasOwn(value, k))) invalid();
    }
    if (value.slot !== null) {
      if (typeof value.slot !== "string" || !/^(0|[1-9][0-9]{0,19})$/.test(value.slot)) invalid();
      value.slot = BigInt(value.slot);
    }
    return validate(value as unknown as ExecutionHint);
  });
  return Object.freeze({ verified: false as const, hints: Object.freeze(hints) });
}
