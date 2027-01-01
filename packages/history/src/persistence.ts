import { byteView } from "./canonical.js";
import { openCoverageEnvelope, stale } from "./checkpoint.js";
import type { Coverage } from "./coverage.js";
import { decodeImage, prepareImage, type CoverageCheckpoint, type Image } from "./coverageCheckpoint.js";
import { ready, stateOf } from "./coverageState.js";
import { resumeCoverageCursor, type CoverageCursorOptions } from "./cursor.js";
import { HistoryError } from "./errors.js";
import { assertWithinLimit } from "./limits.js";
import { CoveragePartitions } from "./partitions.js";
import type { HistoricalReadOptions } from "./rpc.js";
import { sameBytes } from "./signatures.js";

export type CoverageSlots = readonly [Uint8Array | null, Uint8Array | null];
export interface CoverageWrite {
  readonly partitionId: number;
  readonly maxBytes: number;
  readonly expected: CoverageSlots;
  readonly slot: 0 | 1;
  readonly bytes: Uint8Array;
}
type Awaitable<T> = T | Promise<T>;
/** An application store owns one layout namespace. Read both slots together.
 * Atomically compare both predecessors and publish only the selected slot. */
export interface CoverageStore {
  load(partitionId: number, maxBytes: number): Awaitable<CoverageSlots>;
  commit(change: CoverageWrite): Awaitable<"committed" | "duplicate" | "conflict">;
}
export interface CoverageUpdate {
  readonly checkpoint: CoverageCheckpoint;
  commit(options?: HistoricalReadOptions): Promise<CoverageCheckpoint>;
  abort(): void;
}

export function storeError(message: string): never {
  throw new HistoryError("INVALID_CHECKPOINT_STORE", message);
}

export function checkRequest(partitionId: number, maxBytes: number) {
  if (!Number.isInteger(partitionId) || partitionId < 0 || partitionId >= 10000 || !Number.isSafeInteger(maxBytes) || maxBytes < 1)
    storeError("Invalid coverage store request");
}

function copy(bytes: Uint8Array | null, limit: number) {
  if (bytes === null) return null;
  const source = byteView(bytes, "checkpoint");
  if (source.length > limit)
    throw new HistoryError("LIMIT_EXCEEDED", "Stored checkpoint exceeds byte limit", { field: "maxCheckpointBytes", allowed: limit, actual: source.length });
  return source.slice();
}
export function copySlots(slots: CoverageSlots, limit: number): CoverageSlots {
  if (!Array.isArray(slots) || slots.length !== 2) storeError("Expected two coverage slots");
  return [copy(slots[0], limit), copy(slots[1], limit)];
}

export function compareSlots(current: CoverageSlots, change: CoverageWrite) {
  const { expected, slot, bytes, maxBytes } = change;
  if ((slot !== 0 && slot !== 1) || !(bytes instanceof Uint8Array) || !bytes.length || bytes.length > maxBytes) storeError("Invalid checkpoint write");
  const other = slot === 0 ? 1 : 0;
  const prior = current[other],
    pinned = expected[other];
  if (prior === null || pinned === null ? prior !== pinned : !sameBytes(prior, pinned)) return "conflict";
  const a = current[slot],
    b = expected[slot];
  if (a && sameBytes(a, bytes)) return "duplicate";
  if (a === null || b === null ? a !== b : !sameBytes(a, b)) return "conflict";
  return "write";
}

/** Both checkpoint formats use the same two-slot compare-and-publish contract. */
export async function publishSlot(store: CoverageStore, change: CoverageWrite) {
  const result = await store.commit(change);
  if (result === "conflict") stale("Concurrent coverage publication");
  if (result !== "committed" && result !== "duplicate") storeError("Missing durable checkpoint acknowledgement");
}

function matches(head: CoverageCheckpoint | null, expected: CoverageCheckpoint | null) {
  return head === null ? expected === null : head.generation === expected?.generation && head.digest === expected.digest;
}

/** One independent publication sequence per manifest partition. */
export class CoveragePersistence {
  readonly #tracker: Coverage;
  readonly #options: CoverageCursorOptions;
  readonly #store: CoverageStore;
  readonly #maxBytes: number;
  constructor(tracker: Coverage, options: CoverageCursorOptions, store: CoverageStore) {
    this.#tracker = tracker;
    this.#maxBytes = stateOf(tracker).limits.maxCheckpointBytes;
    this.#options = Object.freeze({ ...options, ...(options.extensions ? { extensions: Object.freeze({ ...options.extensions }) } : {}) });
    new CoveragePartitions(tracker.expected, this.#options.partitionCount).partition(this.#options.partitionId);
    this.#store = store;
  }

  async #read() {
    const slots = copySlots(await this.#store.load(this.#options.partitionId, this.#maxBytes), this.#maxBytes);
    const limits = stateOf(this.#tracker).limits;
    const valid: Image[] = [];
    for (const i of [0, 1] as const) {
      const bytes = slots[i];
      if (bytes === null) continue;
      const envelope = await openCoverageEnvelope(bytes, limits);
      if (!envelope) continue;
      const image = await decodeImage(this.#tracker, this.#options, envelope);
      if (Number((image.head.generation - 1n) % 2n) !== i) stale("Checkpoint in wrong slot");
      valid.push(image);
    }
    if (!valid.length && slots.some((slot) => slot !== null)) stale("No valid coverage checkpoint remains");
    valid.sort((a, b) => (a.head.generation < b.head.generation ? -1 : 1));
    if (valid.length === 2) {
      const previous = valid[0]!.head,
        latest = valid[1]!.head;
      if (latest.generation !== previous.generation + 1n || latest.previousDigest !== previous.digest) stale("Broken coverage checkpoint lineage");
    }
    return { slots, image: valid.at(-1) ?? null };
  }

  async load(): Promise<CoverageCheckpoint | null> {
    return (await this.#read()).image?.head ?? null;
  }

  async compareGeneration(expected: CoverageCheckpoint | null) {
    return matches(await this.load(), expected);
  }

  /** Prepare without publishing. A generation change before publication is a conflict. */
  async begin(expected: CoverageCheckpoint | null): Promise<CoverageUpdate> {
    const { slots, image } = await this.#read();
    if (!matches(image?.head ?? null, expected)) stale("Stale coverage checkpoint generation");
    const { head, bytes } = await prepareImage(this.#tracker, this.#options, image);
    let pending: { slots: CoverageSlots; bytes: Uint8Array | null } | undefined = { slots, bytes };
    function close() {
      if (!pending) stale("Coverage update already closed");
      const work = pending;
      pending = undefined;
      return work;
    }
    return Object.freeze({
      checkpoint: head,
      abort: () => {
        close();
      },
      commit: async ({ abortSignal }: HistoricalReadOptions = {}) => {
        const { slots, bytes } = close();
        await resumeCoverageCursor(this.#tracker, this.#options, head.cursor);
        // Once the store starts publishing, its acknowledgement is authoritative.
        if (abortSignal?.aborted) throw new HistoryError("ABORTED", "Coverage publication cancelled");
        if (!bytes) {
          if (!(await this.compareGeneration(head))) stale("Stored generation changed during replay");
          return head;
        }
        const slot = Number((head.generation - 1n) % 2n) as 0 | 1;
        await publishSlot(this.#store, { partitionId: this.#options.partitionId, maxBytes: this.#maxBytes, expected: slots, slot, bytes });
        return head;
      },
    });
  }

  /** Authenticate the checkpoint before installing its findings in a fresh partition. */
  async recover(accept: (head: CoverageCheckpoint) => boolean): Promise<CoverageCheckpoint | null> {
    const { image } = await this.#read();
    if (!image) return null;
    const { head, entries } = image;
    if (typeof accept !== "function" || accept(head) !== true) throw new HistoryError("MISSING_EVIDENCE", "Host did not authenticate the checkpoint");
    const state = stateOf(this.#tracker);
    const { partitionStart, partitionEndExclusive } = head.cursor;
    for (const p of state.entries.keys()) if (p >= partitionStart && p < partitionEndExclusive) stale("Recovery requires an untouched partition");
    assertWithinLimit("maxIntervals", state.entries.size + entries.size, state.limits);
    // No awaits or host calls after this point. Never overwrite another partition.
    for (const [p, entry] of entries) {
      state.entries.set(p, entry);
      if (entry.verified) state.verified++;
      if (entry.disputed) state.disputed++;
      if (ready(entry)) state.ready++;
    }
    return head;
  }
}
