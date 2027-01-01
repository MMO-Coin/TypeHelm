import { byteView } from "./canonical.js";
import { stale } from "./checkpoint.js";
import { hex, sha256 } from "./digest.js";
import type { FindingStore } from "./findingStore.js";

// THFD1: level, 16-bit presence mask and sixteen SHA-256 links.
// A u64 page index needs at most 16 nodes on a copy-on-write path.
const magic = [84, 72, 70, 68, 1];
export const nodeBytes = 8 + 16 * 32;

export function putDigest(bytes: Uint8Array, offset: number, digest: string) {
  if (!/^[0-9a-f]{64}$/.test(digest)) stale("Invalid finding digest");
  for (let i = 0; i < 32; i++) bytes[offset + i] = Number.parseInt(digest.slice(i * 2, i * 2 + 2), 16);
}

export async function loadFindingBlob(store: FindingStore, digest: string, size: number) {
  const input = await store.read(digest, size);
  if (input == null) stale("Missing finding data");
  const view = byteView(input, "findingBytes");
  if (view.length !== size) stale("Incorrect finding data length");
  const bytes = view.slice();
  if ((await sha256(bytes)) !== digest) stale("Finding data integrity mismatch");
  return bytes;
}

async function save(store: FindingStore, bytes: Uint8Array) {
  const digest = await sha256(bytes);
  await store.write(digest, bytes.slice());
  return digest;
}

function child(node: Uint8Array, index: number) {
  const mask = new DataView(node.buffer).getUint16(6);
  return mask & (1 << index) ? hex(node.subarray(8 + index * 32, 40 + index * 32)) : null;
}

export class FindingDirectory {
  readonly #store: FindingStore;
  readonly #count: bigint;
  readonly #level: number;
  #root: string | null = null;

  constructor(store: FindingStore, pageCount: bigint, root: string | null = null) {
    if (pageCount < 0n || pageCount >= 1n << 64n) stale("Invalid finding page count");
    if (root !== null && (!pageCount || !/^[a-f0-9]{64}$/.test(root))) stale("Invalid finding root");
    this.#root = root;
    this.#store = store;
    this.#count = pageCount;
    this.#level = pageCount > 0n ? (pageCount - 1n).toString(16).length - 1 : 0;
  }

  get root() {
    return this.#root;
  }

  /** Visit allocated branches only. One path and one leaf suffice even for sparse u64 layouts. */
  async *walk(keep: (digest: string) => void | Promise<void>, size: (index: bigint) => number, previousRoot: string | null = null) {
    const store = this.#store,
      count = this.#count;
    async function* visit(
      digest: string,
      level: number,
      base: bigint,
      previous: string | null,
    ): AsyncGenerator<{ index: bigint; digest: string; bytes: Uint8Array }> {
      // Shared immutable subtrees were already authenticated at the previous commit.
      if (digest === previous) return;
      const node = await loadFindingBlob(store, digest, nodeBytes);
      const before = previous === null ? null : await loadFindingBlob(store, previous, nodeBytes);
      if (magic.some((v, i) => node[i] !== v) || node[5] !== level || !(node[6] || node[7])) stale("Invalid finding directory node");
      await keep(digest);
      for (let slot = 0; slot < 16; slot++) {
        const link = child(node, slot);
        const prior = before ? child(before, slot) : null;
        if (link === null) {
          if (prior) stale("A changed directory dropped committed findings");
          if (node.subarray(8 + 32 * slot, 40 + 32 * slot).some(Boolean)) stale("Noncanonical empty finding link");
          continue;
        }
        const index = base + (BigInt(slot) << BigInt(4 * level));
        if (index >= count) stale("Finding outside partition");
        if (link === prior) continue;
        if (level) yield* visit(link, level - 1, index, prior);
        else {
          const bytes = await loadFindingBlob(store, link, size(index));
          await keep(link);
          yield { index, digest: link, bytes };
        }
      }
    }
    if (this.#root) yield* visit(this.#root, this.#level, 0n, previousRoot);
    else if (previousRoot) stale("Missing previously committed finding root");
  }

  async #path(index: bigint, path?: Uint8Array[]) {
    if (typeof index !== "bigint" || index < 0n || index >= this.#count) stale("Finding page outside partition");
    let link = this.#root;
    for (let level = this.#level; level >= 0; level--) {
      let node: Uint8Array;
      if (link === null) {
        if (!path) return null;
        node = new Uint8Array(nodeBytes);
        node.set(magic);
        node[5] = level;
      } else {
        node = await loadFindingBlob(this.#store, link, nodeBytes);
        if (magic.some((v, i) => node[i] !== v) || node[5] !== level) stale("Invalid finding directory node");
      }
      path?.push(node);
      link = child(node, Number((index >> BigInt(level * 4)) & 15n));
    }
    return link;
  }

  async read(index: bigint, size: number) {
    const digest = await this.#path(index);
    return digest === null ? null : { digest, bytes: await loadFindingBlob(this.#store, digest, size) };
  }

  /** Publish in memory only after all immutable writes succeed. */
  async replace(index: bigint, previous: string | null, bytes: Uint8Array) {
    const root = this.#root;
    const path: Uint8Array[] = [];
    if ((await this.#path(index, path)) !== previous) stale("Finding page was superseded");
    const digest = await save(this.#store, bytes);
    let link = digest;
    for (let level = 0; level <= this.#level; level++) {
      const node = path.pop()!;
      const slot = Number((index >> BigInt(level * 4)) & 15n);
      const view = new DataView(node.buffer);
      view.setUint16(6, view.getUint16(6) | (1 << slot));
      putDigest(node, 8 + slot * 32, link);
      link = await save(this.#store, node);
    }
    if (root !== this.#root) stale("Finding directory changed during write");
    this.#root = link;
    return digest;
  }
}
