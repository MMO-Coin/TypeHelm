import type { Address } from "@solana/kit";
import { ExecutionError } from "./errors.js";
import { inheritFence } from "./fencing.js";
import { assertExecutionIdentity } from "./identity.js";
import { decodeRow, encodeRow, snapshot } from "./journal-codec.js";
import { defaultRetention, expiredEntries, type JournalRetention } from "./retention.js";
import type { ExecutionAttempt, ExecutionEvent, ExecutionId, ExecutionIntent, ExecutionState, ExecutionReceipt, ExecutionStep } from "./types.js";

export interface JournalFees {
  readonly baseLamports: bigint;
  readonly priorityLamports: bigint;
  readonly tipLamports: bigint;
  readonly rentLamports: bigint;
  readonly refundLamports: bigint;
}
export interface JournalUpdate {
  readonly fees?: JournalFees;
  readonly confirmedCursor?: bigint;
}
export interface JournalEntry {
  readonly proof?: { readonly digest: string; readonly completed: readonly ExecutionReceipt[] };
  readonly genesisHash: string;
  readonly programAddress: Address;
  readonly sessionAddress: Address | null;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly fees: JournalFees | null;
  readonly confirmedCursor: bigint | null;
  readonly state: ExecutionState;
}

/** A durable driver must compare and replace in one transaction, resolving only
 * on commit. Null means absent. Drivers never receive the intent or wallet. */
export interface JournalStorage {
  read(id: ExecutionId): Promise<string | null>;
  all(): Promise<readonly (readonly [ExecutionId, string])[]>;
  compareAndSwap(id: ExecutionId, expected: string | null, next: string | null): Promise<boolean>;
  close(): void;
}

export interface JournalHandle {
  readonly entry: JournalEntry;
  /** Await awaiting-signatures before opening a wallet and submitting before sending. */
  append(event: ExecutionEvent, update?: JournalUpdate): Promise<JournalEntry>;
}
export type RestartAction = "fresh-approval" | "reconcile" | "disputed" | "verify-receipt" | "stopped";
type RecoveryScope = Pick<JournalEntry, "genesisHash" | "programAddress" | "sessionAddress">;

export interface ExecutionJournal {
  begin(intent: ExecutionIntent, attempt: ExecutionAttempt, sessionAddress?: Address, proofDigest?: string): Promise<JournalHandle>;
  /** Atomically replace an unsent proof step or move past a verified receipt. */
  nextProof(handle: JournalHandle, intent: ExecutionIntent, step: ExecutionStep): Promise<JournalHandle>;
  recover(id: ExecutionId, expected?: RecoveryScope): Promise<(JournalHandle & { readonly action: RestartAction }) | null>;
  list(): Promise<readonly JournalEntry[]>;
  prune(policy?: JournalRetention): Promise<number>;
  close(): void;
}

export function restartAction({ status }: Pick<ExecutionState, "status">): RestartAction {
  switch (status) {
    case "created":
    case "planned":
    case "prepared":
    case "awaiting-signatures":
    case "signed":
      return "fresh-approval";
    case "submitting":
    case "submitted":
    case "unknown":
    case "reconciling":
      return "reconcile";
    case "disputed":
      return "disputed";
    case "confirmed":
    case "finalized":
    case "failed":
      return "verify-receipt";
    case "cancelled":
    case "expired":
    case "blocked":
      return "stopped";
  }
}

export function unavailable(): never {
  throw new ExecutionError("JOURNAL_UNAVAILABLE", "Execution journal storage unavailable");
}

// Only the creating handle can enter a live delivery loop. Storage cannot
// recreate the approval or increase its limit.
const approvals = new WeakMap<JournalHandle, { readonly maxAttempts: number; readonly feePayer: Address; readonly claim: boolean }>();
export function liveApproval(handle: JournalHandle) {
  const approval = approvals.get(handle);
  if (!approval) throw new ExecutionError("RECOVERY_REQUIRED", "Recovered attempts are observation only");
  return approval;
}

export function createExecutionJournal(storage: JournalStorage, clock = Date.now): ExecutionJournal {
  let closed = false;
  const heads = new WeakMap<JournalHandle, () => string>();
  async function use<T>(operation: () => Promise<T>) {
    if (closed) unavailable();
    try {
      return await operation();
    } catch (error) {
      if (error instanceof ExecutionError) throw error;
      unavailable();
    }
  }
  async function commit(id: ExecutionId, expected: string | null, next: string) {
    if (!(await use(() => storage.compareAndSwap(id, expected, next))))
      throw new ExecutionError("EXECUTION_ALREADY_ACTIVE", "Execution exists or its journal revision has changed");
  }

  // Only the successful creator owns a live attempt. Reopening never restores
  // a transaction plan, authorizes another send or trusts a recorded outcome.
  function handle(current: ReturnType<typeof snapshot>, raw: string, recovered: boolean) {
    const result = Object.freeze({
      get entry() {
        return current.entry;
      },
      get action() {
        return restartAction(current.entry.state);
      },
      async append(event: ExecutionEvent, update: JournalUpdate = {}) {
        const expected = raw;
        const id = current.entry.state.executionId;
        const observation = { ...event };
        if (
          recovered &&
          !["blocked", "expired", "cancelled", "unknown", "disputed", "reconciling", "confirmed", "finalized", "failed"].includes(observation.status)
        )
          throw new ExecutionError("RECOVERY_REQUIRED", "Restart requires fresh approval or external transaction evidence");
        const next = snapshot(current.row, { event: observation, update, now: clock() });
        const encoded = await encodeRow(next.row);
        await commit(id, expected, encoded);
        current = next;
        raw = encoded;
        return current.entry;
      },
    });
    inheritFence(result, storage);
    heads.set(result, () => raw);
    return result;
  }

  async function records() {
    const rows = await use(() => storage.all());
    return Promise.all(rows.map(async ([id, raw]) => ({ raw, entry: (await decodeRow(id, raw)).entry })));
  }
  return {
    async begin(intent, attempt, sessionAddress, proofDigest) {
      const now = clock();
      const initial = snapshot({
        schema: 1,
        ...(proofDigest === undefined ? {} : { proof: { digest: proofDigest, completed: [] } }),
        // Distinguish a new row from a stale writer even after pruning and
        // recreating the same ID within one clock tick.
        instance: crypto.randomUUID(),
        attempt,
        events: [],
        genesisHash: intent.genesisHash,
        programAddress: intent.kind === "transaction" ? intent.programAddress : intent.claim.programAddress,
        sessionAddress: sessionAddress ?? null,
        createdAt: now,
        updatedAt: now,
        fees: null,
        confirmedCursor: null,
      });
      const id = initial.entry.state.executionId;
      const approval = Object.freeze({ maxAttempts: intent.policy.maxAttempts, feePayer: intent.feePayer, claim: intent.kind === "claim" });
      await assertExecutionIdentity(id, intent);
      const raw = await encodeRow(initial.row);
      await commit(id, null, raw);
      const created = handle(initial, raw, false);
      approvals.set(created, approval);
      return created;
    },
    async nextProof(previous, intent, step) {
      const expected = heads.get(previous)?.();
      const { proof, state, sessionAddress, genesisHash, programAddress, createdAt, updatedAt } = previous.entry;
      if (!expected || !proof || intent.kind !== "claim") throw new ExecutionError("EXECUTION_ID_MISMATCH", "Expected an existing proof operation");
      const advance = state.status === "confirmed" || state.status === "finalized";
      if (
        advance
          ? !["open", "write", "advance"].includes(state.step)
          : !["created", "planned", "prepared", "awaiting-signatures", "signed"].includes(state.status)
      )
        throw new ExecutionError("RECOVERY_REQUIRED", "Resolve the current proof transaction first");
      if ((advance && !["write", "advance", "finish", "cancel"].includes(step)) || (!advance && step !== state.step && (step !== "cancel" || !state.stepIndex)))
        throw new ExecutionError("INVALID_EXECUTION_STATE", "Invalid proof continuation");
      const { executionId, version } = state;
      const completed = advance ? [...proof.completed, state.receipt!] : proof.completed;
      const approval = Object.freeze({ maxAttempts: intent.policy.maxAttempts, feePayer: intent.feePayer, claim: true });
      await assertExecutionIdentity(executionId, intent);
      const initial = snapshot({
        schema: 1,
        instance: crypto.randomUUID(),
        genesisHash,
        programAddress,
        sessionAddress,
        createdAt,
        updatedAt: Math.max(updatedAt, clock()),
        fees: null,
        confirmedCursor: null,
        events: [],
        proof: { digest: proof.digest, completed },
        attempt: { executionId, version, step, stepIndex: completed.length, attempt: advance ? 0 : state.attempt + 1 },
      });
      const encoded = await encodeRow(initial.row);
      await commit(executionId, expected, encoded);
      const created = handle(initial, encoded, false);
      approvals.set(created, approval);
      return created;
    },
    async recover(id, expected) {
      const scope = expected && { ...expected };
      const raw = await use(() => storage.read(id));
      if (raw === null) return null;
      const current = await decodeRow(id, raw);
      const { genesisHash, programAddress, sessionAddress } = current.entry;
      if (scope && (scope.genesisHash !== genesisHash || scope.programAddress !== programAddress || scope.sessionAddress !== sessionAddress))
        throw new ExecutionError("EXECUTION_ID_MISMATCH", "Recovery scope differs from the expected cluster, program or session");
      return handle(current, raw, true);
    },
    async list() {
      return (await records()).map(({ entry }) => entry);
    },
    async prune(policy = defaultRetention) {
      const rows = await records();
      const raw = new Map(rows.map((row) => [row.entry, row.raw]));
      let count = 0;
      for (const entry of expiredEntries(
        rows.map((row) => row.entry),
        clock(),
        policy,
      )) {
        if (await use(() => storage.compareAndSwap(entry.state.executionId, raw.get(entry)!, null))) count++;
      }
      return count;
    },
    close() {
      if (!closed) {
        closed = true;
        storage.close();
      }
    },
  };
}
