import { canonicalFrame, frameIdentity } from "./canonical.js";
import { manifestDigest, sha256 } from "./digest.js";
import { HistoryError } from "./errors.js";
import {
  assertTreeScope,
  capacity,
  checkTreeId,
  Frontier,
  isDigest,
  leafHash,
  nodeHash,
  rootHash,
  treeContext,
  type MerkleRoot,
  type MerkleSnapshot,
} from "./frontier.js";
import { resolveVerificationLimits, type VerificationLimits } from "./limits.js";
import { acceptedManifest, lookupPosition, scopeOf, type ResolvedCoverage } from "./manifest.js";
import type { HistoricalReadOptions } from "./rpc.js";
import { checkOrder } from "./stream.js";
import type { CanonicalRecordId, HistoricalRecord, HistoricalScope } from "./types.js";
import { checkCoverageScope } from "./verify.js";

export interface MerkleOptions extends HistoricalReadOptions {
  readonly treeId: string;
  readonly scope: HistoricalScope;
  readonly coverage?: ResolvedCoverage;
  readonly limits?: Partial<VerificationLimits>;
}

export interface MerkleProof {
  readonly schemaVersion: 1;
  readonly leafIndex: bigint;
  readonly leafCount: bigint;
  /** Ordered from the leaf upwards. Promoted levels have no sibling. */
  readonly siblings: readonly string[];
}
type Input = HistoricalRecord | Uint8Array;
export interface MerkleLeaf {
  readonly frame: Uint8Array;
  readonly identity: CanonicalRecordId;
  readonly position: bigint | undefined;
  readonly digest: string;
}
type Source = Iterable<Input> | AsyncIterable<Input>;
export interface MerkleAccumulator {
  readonly leafCount: bigint;
  append(record: Input): Promise<void>;
  root(): Promise<MerkleRoot>;
}

function settings(options: MerkleOptions) {
  const { treeId, coverage, abortSignal } = options;
  checkTreeId(treeId);
  const scope = scopeOf(options.scope);
  if (coverage !== undefined) {
    acceptedManifest(coverage);
    checkCoverageScope(scope, coverage);
  }
  const limits = resolveVerificationLimits(options.limits);
  function check() {
    if (abortSignal?.aborted) throw new HistoryError("ABORTED", "History Merkle reconstruction cancelled");
  }
  function read(input: Input) {
    check();
    const frame = canonicalFrame(input, limits);
    const identity = frameIdentity(frame, limits);
    assertTreeScope(identity, scope);
    const claim = coverage && lookupPosition(coverage, identity);
    return { identity, frame, claim };
  }
  async function context() {
    check();
    const manifest = await manifestDigest(coverage, limits, check);
    return treeContext(treeId, scope, manifest);
  }
  return { treeId, limits, check, read, context };
}

export function createMerkleBuilder(options: MerkleOptions, target?: bigint, seed?: { snapshot: MerkleSnapshot; last: CanonicalRecordId }) {
  const { limits, check, read, context } = settings(options);
  const tree = new Frontier(seed?.snapshot, target);
  let previous = seed?.last;
  let busy = false;
  let binding: Awaited<ReturnType<typeof context>> | undefined;

  async function appendLeaf(record: Input): Promise<MerkleLeaf> {
    if (busy) throw new HistoryError("INVALID_RECORD", "Await the previous Merkle append first");
    busy = true;
    try {
      const { frame, identity, claim } = read(record);
      const position = (claim instanceof Promise ? await claim : claim)?.position;
      if (previous) checkOrder(previous, identity, limits);
      const digest = await sha256(frame);
      check();
      await tree.append(digest, position);
      previous = identity;
      return { frame, identity, position, digest };
    } finally {
      busy = false;
    }
  }

  async function appendFrame(record: Input) {
    return (await appendLeaf(record)).frame;
  }

  async function bindingOf() {
    binding ??= await context();
    return binding;
  }

  async function finish() {
    if (busy) throw new HistoryError("INVALID_RECORD", "Await the previous Merkle append first");
    busy = true;
    try {
      check();
      const result = await tree.finish(await bindingOf());
      check();
      return result;
    } finally {
      busy = false;
    }
  }
  const accumulator: MerkleAccumulator = Object.freeze({
    get leafCount() {
      return tree.leafCount;
    },
    async append(record: Input) {
      await appendFrame(record);
    },
    async root() {
      return (await finish()).snapshot.root;
    },
  });
  return { accumulator, finish, check, limits, appendFrame, appendLeaf, bindingOf };
}

/** A prefix root can be read repeatedly without consuming the frontier. */
export function createMerkleAccumulator(options: MerkleOptions): MerkleAccumulator {
  return createMerkleBuilder(options).accumulator;
}

async function reconstruct(source: Source, options: MerkleOptions, target?: bigint) {
  const { accumulator, check, finish } = createMerkleBuilder(options, target);
  check();
  for await (const record of source) {
    await accumulator.append(record);
    check();
  }
  if (target !== undefined && target >= accumulator.leafCount) throw new HistoryError("MISSING_EVIDENCE", "Leaf index outside the history tree");
  return finish();
}

export async function computeMerkleRoot(source: Source, options: MerkleOptions): Promise<MerkleRoot> {
  return (await reconstruct(source, options)).snapshot.root;
}

/** Build a proof in one pass by tracking only the target's siblings. */
export async function createMerkleProof(source: Source, leafIndex: bigint, options: MerkleOptions): Promise<MerkleProof> {
  if (typeof leafIndex !== "bigint" || leafIndex < 0n || leafIndex >= capacity) throw new HistoryError("INVALID_RECORD", "Invalid leaf index");
  const { snapshot, siblings } = await reconstruct(source, options, leafIndex);
  return Object.freeze({ schemaVersion: 1, leafIndex, leafCount: snapshot.root.leafCount, siblings });
}

function field(input: unknown, key: string | number): unknown {
  if (!input || typeof input !== "object") return undefined;
  const entry = Object.getOwnPropertyDescriptor(input, key);
  return entry && "value" in entry ? entry.value : undefined;
}

/** Verify against an independently pinned root. The proof never selects the tree or hash algorithm. */
export async function verifyMerkleProof(record: Input, proof: unknown, expected: MerkleRoot, options: MerkleOptions): Promise<boolean> {
  const { treeId, check, read, context } = settings(options);
  check();
  const index = field(proof, "leafIndex"),
    count = field(proof, "leafCount"),
    path = field(proof, "siblings");
  const expectedHash = field(expected, "hash"),
    binding = field(expected, "contextHash");
  if (
    field(proof, "schemaVersion") !== 1 ||
    field(expected, "schemaVersion") !== 1 ||
    field(expected, "algorithm") !== "sha256" ||
    field(expected, "treeId") !== treeId ||
    !isDigest(binding) ||
    !isDigest(expectedHash) ||
    typeof count !== "bigint" ||
    count < 1n ||
    count > capacity ||
    count !== field(expected, "leafCount") ||
    typeof index !== "bigint" ||
    index < 0n ||
    index >= count ||
    !Array.isArray(path)
  )
    return false;
  // Derive every step from the pinned size and claimed index. No path
  // length, direction flag or promotion supplied by the prover drives work.
  const steps: { sibling: string; onLeft: boolean }[] = [];
  for (let width = count, at = index; width > 1n; width = (width + 1n) >> 1n, at >>= 1n) {
    if ((at ^ 1n) >= width) continue;
    const sibling = field(path, steps.length);
    if (!isDigest(sibling)) return false;
    steps.push({ sibling, onLeft: (at & 1n) === 1n });
  }
  if (field(path, "length") !== steps.length) return false;
  let entry: ReturnType<typeof read>;
  let position: bigint | undefined;
  try {
    entry = read(record);
    position = (entry.claim instanceof Promise ? await entry.claim : entry.claim)?.position;
  } catch (error) {
    if (error instanceof HistoryError && (error.code === "NETWORK_MISMATCH" || error.code === "CONFLICTING_EVIDENCE")) return false;
    throw error;
  }
  if ((await context()).contextHash !== binding) return false;
  let node = await leafHash(index, position, await sha256(entry.frame));
  for (const { sibling, onLeft } of steps) {
    check();
    node = onLeft ? await nodeHash(sibling, node) : await nodeHash(node, sibling);
  }
  const matched = (await rootHash(binding, count, node)) === expectedHash;
  check();
  return matched;
}
