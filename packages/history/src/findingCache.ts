import { assertWithinLimit, defaultPhysicalPageBytes, positiveLimits, type VerificationLimits } from "./limits.js";
import { HistoryError } from "./errors.js";
import { FindingDirectory, nodeBytes } from "./findingDirectory.js";
import { FindingPage, pageCapacity, pageShape } from "./findingPage.js";
import type { FindingStore } from "./findingStore.js";

export interface FindingLimits {
  readonly maxPhysicalPageBytes: number;
  readonly maxActivePages: number;
  readonly maxTemporaryBytes: number;
}

export function findingScratch(size: number) {
  return 2 * size + 20 * nodeBytes + 4096;
}

export function findingReservation(caps: FindingLimits) {
  return caps.maxPhysicalPageBytes * caps.maxActivePages + findingScratch(caps.maxPhysicalPageBytes);
}

export function findingLimits(host: VerificationLimits, input: Partial<FindingLimits> = {}) {
  const caps = positiveLimits(
    {
      maxPhysicalPageBytes: defaultPhysicalPageBytes,
      maxActivePages: Math.min(2, host.maxActiveSegments),
      maxTemporaryBytes: Math.floor(host.maxInFlightBytes / 4),
    },
    input,
    "finding",
  );
  const size = caps.maxPhysicalPageBytes;
  if (size < nodeBytes || size > 1024 * 1024) throw new HistoryError("INVALID_LIMIT", "Invalid physical page size", { field: "maxPhysicalPageBytes" });
  assertWithinLimit("maxActiveSegments", caps.maxActivePages, host);
  // One path (up to 16 nodes), detached I/O and hashing copies plus a decoded row.
  const scratch = findingScratch(size);
  if (scratch > caps.maxTemporaryBytes)
    throw new HistoryError("LIMIT_EXCEEDED", "Finding scratch exceeds limit", { field: "maxTemporaryBytes", actual: scratch, allowed: caps.maxTemporaryBytes });
  assertWithinLimit("maxInFlightBytes", BigInt(size) * BigInt(caps.maxActivePages) + BigInt(scratch) + 2n * BigInt(host.maxRecordBytes), host);
  return caps;
}

/** Operations are serialized by the owning tracker. Evict only after successful writeback. */
export class FindingCache {
  readonly #directory: FindingDirectory;
  readonly #pages = new Map<bigint, FindingPage>();
  readonly #capacity: bigint;
  readonly #replace: FindingDirectory["replace"];

  constructor(
    store: FindingStore,
    private readonly limits: FindingLimits,
    private readonly start: bigint,
    private readonly end: bigint,
    private readonly context: string,
    root: string | null = null,
  ) {
    this.#capacity = pageCapacity(limits.maxPhysicalPageBytes);
    this.#directory = new FindingDirectory(store, (end - start + this.#capacity - 1n) / this.#capacity, root);
    this.#replace = this.#directory.replace.bind(this.#directory);
  }

  async get(position: bigint) {
    if (typeof position !== "bigint" || position < this.start || position >= this.end)
      throw new HistoryError("INVALID_RECORD", "Position outside finding partition");
    const index = (position - this.start) / this.#capacity;
    const hit = this.#pages.get(index);
    if (hit) {
      this.#pages.delete(index);
      this.#pages.set(index, hit);
      return hit;
    }
    if (this.#pages.size === this.limits.maxActivePages) {
      const [key, victim] = this.#pages.entries().next().value!;
      await victim.flush(this.#replace);
      this.#pages.delete(key);
    }
    const shape = pageShape(this.start, this.end, this.#capacity, index);
    const page = new FindingPage(shape, this.context, await this.#directory.read(index, shape.size));
    this.#pages.set(index, page);
    return page;
  }

  async flush() {
    for (const page of this.#pages.values()) await page.flush(this.#replace);
    return this.#directory.root;
  }

  stats() {
    let dirtyPages = 0,
      residentBytes = 0;
    for (const page of this.#pages.values()) {
      if (page.dirty) dirtyPages++;
      residentBytes += page.byteLength;
    }
    return Object.freeze({ activePages: this.#pages.size, dirtyPages, residentBytes, positionsPerPage: this.#capacity });
  }
}
