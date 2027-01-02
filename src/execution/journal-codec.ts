import { getBase16Decoder, isAddress, isBlockhash, isSignature } from "@solana/kit";
import { isU64 } from "../proofs/metadata.js";
import { ExecutionError } from "./errors.js";
import { createExecutionMachine } from "./state.js";
import type { ExecutionAttempt, ExecutionEvent, ExecutionState } from "./types.js";
import type { JournalEntry, JournalUpdate } from "./journal.js";

export type JournalRow = Omit<JournalEntry, "state"> & {
  readonly schema: 1;
  readonly instance: string;
  readonly attempt: ExecutionAttempt;
  readonly events: readonly ExecutionEvent[];
};

function corrupted(): never {
  throw new ExecutionError("JOURNAL_CORRUPTED", "Invalid execution journal record");
}

function check(valid: boolean) {
  if (!valid) throw new ExecutionError("INVALID_EXECUTION_STATE", "Invalid journal metadata");
}

function coordinates({ executionId, version, step, stepIndex, attempt }: ExecutionAttempt) {
  return { executionId, version, step, stepIndex, attempt };
}

// Persist only fields validated and copied by the state machine. A caller may
// have passed an entire wallet result or RPC response as an observation.
function observation(state: ExecutionState, event: ExecutionEvent): ExecutionEvent {
  const base = { ...coordinates(state), revision: state.revision - 1 };
  const status = event.status;
  switch (status) {
    case "prepared":
      return { ...base, status, preparation: state.preparation! };
    case "signed":
      return { ...base, status, signature: state.signature!, messageDigest: state.preparation!.messageDigest };
    case "expired":
      return { ...base, status, blockHeight: event.blockHeight };
    case "confirmed":
    case "finalized":
    case "failed":
      return { ...base, status, receipt: state.receipt! };
    default:
      return { ...base, status };
  }
}

function metadata(input: Omit<JournalEntry, "state">) {
  const { genesisHash, programAddress, sessionAddress, createdAt, updatedAt, fees, confirmedCursor } = input;
  check(typeof genesisHash === "string" && isBlockhash(genesisHash) && typeof programAddress === "string" && isAddress(programAddress));
  check(sessionAddress === null || (typeof sessionAddress === "string" && isAddress(sessionAddress)));
  check(Number.isSafeInteger(createdAt) && createdAt >= 0 && Number.isSafeInteger(updatedAt) && updatedAt >= createdAt);
  check(confirmedCursor === null || (sessionAddress !== null && isU64(confirmedCursor)));
  let summary = null;
  if (fees !== null) {
    const { baseLamports, priorityLamports, tipLamports, rentLamports, refundLamports } = fees;
    check([baseLamports, priorityLamports, tipLamports, rentLamports, refundLamports].every(isU64));
    summary = Object.freeze({ baseLamports, priorityLamports, tipLamports, rentLamports, refundLamports });
  }
  return { genesisHash, programAddress, sessionAddress, createdAt, updatedAt, fees: summary, confirmedCursor };
}

export function snapshot(input: JournalRow, append?: { event: ExecutionEvent; update: JournalUpdate; now: number }) {
  check(typeof input.instance === "string" && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(input.instance));
  const machine = createExecutionMachine(input.attempt);
  const attempt = coordinates(machine.state);
  const events: ExecutionEvent[] = [];
  function apply(event: ExecutionEvent) {
    const state = machine.transition(event);
    events.push(observation(state, event));
  }
  for (const event of input.events) apply(event);
  let meta = metadata(input);
  if (append) {
    const { event, update, now } = append;
    apply(event);
    if (update.confirmedCursor !== undefined) {
      check(event.status === "confirmed" || event.status === "finalized");
      check(meta.confirmedCursor === null || meta.confirmedCursor === update.confirmedCursor);
    }
    if (update.fees !== undefined) check(["prepared", "confirmed", "finalized", "failed"].includes(event.status));
    meta = metadata({
      ...meta,
      updatedAt: Math.max(now, meta.updatedAt),
      fees: update.fees ?? meta.fees,
      confirmedCursor: update.confirmedCursor ?? meta.confirmedCursor,
    });
  }
  if (meta.confirmedCursor !== null) check(machine.state.receipt?.outcome === "succeeded");
  if (meta.fees !== null) check(!!machine.state.preparation);
  let proof: JournalEntry["proof"];
  if (input.proof !== undefined) {
    const { digest, completed } = input.proof;
    check(typeof digest === "string" && /^[a-f0-9]{64}$/.test(digest) && Array.isArray(completed) && completed.length === attempt.stepIndex);
    let floor = 0n;
    const signatures = new Set<string>();
    const receipts = completed.map(({ signature, slot, version, outcome, commitment }) => {
      check(
        typeof signature === "string" &&
          isSignature(signature) &&
          !signatures.has(signature) &&
          version === attempt.version &&
          isU64(slot) &&
          slot >= floor &&
          outcome === "succeeded" &&
          (commitment === "confirmed" || commitment === "finalized"),
      );
      signatures.add(signature);
      floor = slot;
      return Object.freeze({ signature, slot, version, outcome, commitment });
    });
    check(!machine.state.signature || !signatures.has(machine.state.signature));
    check(!machine.state.preparation || machine.state.preparation.verificationSlot >= floor);
    proof = Object.freeze({ digest, completed: Object.freeze(receipts) });
  }
  const row: JournalRow = { schema: 1, instance: input.instance, ...meta, proof, attempt, events };
  return { row, entry: Object.freeze({ ...meta, ...(proof ? { proof } : {}), state: machine.state }) };
}

const decimalFields = new Set([
  "lastValidBlockHeight",
  "verificationSlot",
  "blockHeight",
  "slot",
  "confirmedCursor",
  "baseLamports",
  "priorityLamports",
  "tipLamports",
  "rentLamports",
  "refundLamports",
]);
const serialize = (row: JournalRow) => JSON.stringify(row, (_, v) => (typeof v === "bigint" ? v.toString() : v));
const maxLength = 1024 * 1024;

// A checksum detects damaged storage. It cannot authenticate an imported receipt.
export async function encodeRow(row: JournalRow) {
  const body = serialize(row);
  if (body.length > maxLength) throw new ExecutionError("JOURNAL_UNAVAILABLE", "Execution journal record exceeds size limit");
  const checksum = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(body));
  return getBase16Decoder().decode(new Uint8Array(checksum)) + ":" + body;
}

export async function decodeRow(id: unknown, raw: unknown) {
  try {
    if (typeof raw !== "string" || raw.length > maxLength + 65) corrupted();
    const input = JSON.parse(raw.slice(65), (key, value) => {
      if (decimalFields.has(key) && value !== null) {
        if (typeof value !== "string" || !/^(0|[1-9][0-9]{0,19})$/.test(value)) corrupted();
        return BigInt(value);
      }
      return value;
    });
    if (input?.schema !== 1 || input.attempt?.executionId !== id || !Array.isArray(input.events)) corrupted();
    const result = snapshot(input);
    if ((await encodeRow(result.row)) !== raw) corrupted();
    return result;
  } catch {
    corrupted();
  }
}
