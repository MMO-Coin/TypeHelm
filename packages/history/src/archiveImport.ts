import { archiveSession, footerSize, header, mismatch, pin, scanArchivePart, type ArchiveBoundary, type ArchiveOptions, type ArchiveSeed } from "./archive.js";
import type { ArchivePart } from "./archiveCatalog.js";
import { catalogPart, catalogCount, type BundleCatalog } from "./catalogDirectory.js";
import { ArchiveReader } from "./archiveReader.js";
import { openBundle, type ArchiveBundleOptions, type ArchiveBundleSource } from "./bundle.js";
import { byteView } from "./canonical.js";
import { prefixLimit, storedFrame } from "./compression.js";
import { hex, manifestDigest } from "./digest.js";
import { HistoryError } from "./errors.js";
import { Frontier, isDigest, type MerkleRoot } from "./frontier.js";
import { encodeRecordIdentity } from "./identity.js";
import { decodeImportCheckpoint, sealImportCheckpoint, staleImport as stale, type ImportCheckpoint } from "./importCheckpoint.js";
import { assertWithinLimit, resolveVerificationLimits, type VerificationLimits } from "./limits.js";
import { scopeOf } from "./manifest.js";
import { immutableSeed } from "./resumeValidation.js";
import { createMerkleBuilder, computeMerkleRoot, type MerkleLeaf } from "./merkle.js";
import type { ArchiveImportResult, ImportControl, ReconstructionStore } from "./reconstructionStore.js";
import type { ReconstructionOptions, ReconstructionSource } from "./reconstructionTypes.js";
import { sameBytes } from "./signatures.js";
import { checkOrder } from "./stream.js";
import type { CanonicalRecordId } from "./types.js";

interface Run {
  source: ReconstructionSource;
  store: ReconstructionStore;
  options: ArchiveOptions;
  root: MerkleRoot;
  limits: VerificationLimits;
  manifestDigest: string | null;
  catalogDigest: string | null;
  catalog?: BundleCatalog;
  maxChunkBytes: number;
  workspace: number;
  batchBytes: number;
  control: ImportControl;
}

function controls({ expectedDigest, maxBatches, immutableWindow }: ImportControl) {
  if (expectedDigest != null && !isDigest(expectedDigest)) stale("expectedDigest");
  if (maxBatches !== undefined && (!Number.isSafeInteger(maxBatches) || maxBatches < 1)) throw new HistoryError("INVALID_LIMIT", "Invalid import batch count");
  if (immutableWindow !== undefined && (!immutableWindow || !isDigest(immutableWindow.checkpointDigest))) stale("immutableWindow");
  return Object.freeze({
    ...(immutableWindow ? { immutableWindow: Object.freeze({ ...immutableWindow }) } : {}),
    ...(expectedDigest !== undefined ? { expectedDigest } : {}),
    ...(maxBatches !== undefined ? { maxBatches } : {}),
  });
}

function buffers(limits: VerificationLimits, free: number) {
  // The decoder has its own frame buffers. Split the remaining budget between
  // a single pending batch and the reader's current chunk.
  if (free <= limits.maxRecordBytes) throw new HistoryError("LIMIT_EXCEEDED", "Insufficient archive import workspace", { field: "maxInFlightBytes" });
  const batchBytes = Math.min(limits.maxBatchBytes, Math.max(limits.maxRecordBytes, Math.floor(free / 2)));
  return { batchBytes, maxChunkBytes: Math.min(free - batchBytes, Math.floor(free / 4)), workspace: free + 2 * limits.maxRecordBytes };
}

async function stored(run: Run, index: bigint) {
  const input = await run.store.readFrame(index, run.limits.maxRecordBytes);
  if (!input) stale("frame");
  const frame = byteView(input, "frame");
  assertWithinLimit("maxRecordBytes", frame.length, run.limits);
  return frame;
}

function partOptions(run: Run, part?: ArchivePart): ArchiveOptions {
  if (!part) return run.options;
  return {
    ...run.options,
    compression: part.compression,
    maxArchiveBytes: part.byteLength,
    maxDecodedArchiveBytes: part.decodedByteLength,
    maxArchiveRecords: part.recordCount,
  };
}

// THAR v1 is deterministic. Compare the saved frames' exact wire encoding
// against the source, including its header, before trusting a seek offset.
// This pass never expands an untrusted compressed prefix.
async function validatePrefix(run: Run, saved: ImportCheckpoint, options: ArchiveOptions, accept: (leaf: MerkleLeaf) => Promise<void>) {
  const { source, limits } = run;
  if (!source.seekable) stale("source");
  const { bindingOf, budget, ratio, codec, check, appendLeaf, finish } = archiveSession(options);
  const compressed = saved.compression === "prefix-rle";
  if (codec !== undefined && codec !== Number(compressed)) mismatch("codec");
  const binding = await bindingOf();
  const start = header(binding.bytes, Number(compressed));
  budget(saved.nextByteOffset + BigInt(footerSize), saved.partRecordCount, saved.decodedBytes + BigInt(footerSize));
  const input = await source.openPart(saved.archivePart, 0n, options.abortSignal ? { abortSignal: options.abortSignal } : {});
  if (input == null) throw new HistoryError("MISSING_EVIDENCE", "Missing archive prefix");
  const reader = new ArchiveReader(input, { ...limits, maxInFlightBytes: run.maxChunkBytes }, check, (n) => budget(n, saved.partRecordCount));
  let previous: Uint8Array = new Uint8Array();
  let decoded = BigInt(start.length);
  let last: CanonicalRecordId | undefined;
  try {
    if (!sameBytes(await reader.read(start.length), start)) mismatch("header");
    for (let i = saved.nextRecordOrdinal - saved.partRecordCount; i < saved.nextRecordOrdinal; i++) {
      check();
      const leaf = await appendLeaf(await stored(run, i));
      const { length, payload } = storedFrame(leaf.frame, previous, compressed, ratio);
      if (!sameBytes(await reader.read(length.length), length) || !sameBytes(await reader.read(payload.length), payload)) mismatch("savedPrefix");
      if (compressed) previous = leaf.frame.slice(0, prefixLimit);
      decoded += 4n + BigInt(leaf.frame.length);
      last = leaf.identity;
      await accept(leaf);
    }
    if (
      !last ||
      reader.position !== saved.nextByteOffset ||
      decoded !== saved.decodedBytes ||
      hex(previous) !== saved.previousFramePrefix ||
      (await finish()).snapshot.root.hash !== saved.merkleFrontier.root.hash
    )
      stale("savedPrefix");
    return { offset: reader.position, decoded, compression: saved.compression, prefix: previous, last, snapshot: saved.merkleFrontier } satisfies ArchiveSeed;
  } finally {
    await reader.close();
  }
}

async function ingest(run: Run): Promise<ArchiveImportResult> {
  const { store, limits, options, source, root, catalog, catalogDigest, control } = run;
  const { check, bindingOf } = archiveSession(options);
  check();
  const binding = await bindingOf();
  if (binding.contextHash !== root.contextHash || binding.treeId !== root.treeId) mismatch("context");
  const loaded = await store.load(limits.maxCheckpointBytes);
  const saved = loaded ? await decodeImportCheckpoint(loaded.bytes, limits) : null;
  if (control.expectedDigest !== undefined && control.expectedDigest !== (saved?.digest ?? null)) stale("expectedDigest");
  const count = catalog ? catalogCount(catalog) : 1;
  if (saved) {
    const part = catalog && saved.archivePart < count ? await catalogPart(catalog, saved.archivePart) : undefined;
    if (
      saved.catalogDigest !== catalogDigest ||
      saved.manifestDigest !== run.manifestDigest ||
      saved.rootHash !== root.hash ||
      saved.contextHash !== root.contextHash ||
      saved.globalFrontier.root.treeId !== root.treeId ||
      saved.archivePart >= count ||
      saved.partDigest !== (part?.digest ?? root.hash) ||
      (!saved.partRecordCount && root.leafCount !== 0n) ||
      saved.partRecordCount > (part?.recordCount ?? root.leafCount) ||
      saved.nextRecordOrdinal !== (part?.firstOrdinal ?? 0n) + saved.partRecordCount ||
      (part && saved.compression !== part.compression) ||
      (loaded?.published && saved.nextRecordOrdinal !== root.leafCount)
    )
      stale("binding");
  }
  const trusted = control.immutableWindow ? await immutableSeed(control.immutableWindow, store, saved, source.seekable, limits, check) : undefined;
  if (trusted && options.compression !== undefined && trusted.compression !== options.compression) stale("compression");
  let head = saved;
  let global = new Frontier(trusted ? saved!.globalFrontier : undefined);
  let last: CanonicalRecordId | undefined = trusted?.last;
  let committedBatches = 0;
  const pause = Symbol("pause");
  const accept = async (leaf: MerkleLeaf) => {
    if (last) checkOrder(last, leaf.identity, limits);
    await global.append(leaf.digest, leaf.position);
    last = leaf.identity;
  };
  const lastKey = () => (last ? hex(encodeRecordIdentity(last, limits)) : null);
  async function confirm(cp: ImportCheckpoint) {
    if (
      cp.lastIdentity !== lastKey() ||
      global.leafCount !== cp.nextRecordOrdinal ||
      (await global.finish(binding)).snapshot.root.hash !== cp.globalFrontier.root.hash
    )
      stale("globalFrontier");
    global = new Frontier(cp.globalFrontier);
  }

  async function processPart(index: number) {
    check();
    const part = catalog ? await catalogPart(catalog, index) : undefined;
    check();
    const expected = part ? { ...root, leafCount: part.recordCount, hash: part.digest } : root;
    const settings = partOptions(run, part);
    const current = saved?.archivePart === index ? saved : null;
    const first = current && trusted ? global.leafCount - current.partRecordCount : global.leafCount;
    const frames: Uint8Array[] = [];
    let pending = 0;
    let end: ArchiveBoundary | undefined;
    async function commit(boundary: ArchiveBoundary) {
      check();
      const globalFrontier = (await global.finish(binding)).snapshot;
      if (global.leafCount === root.leafCount && globalFrontier.root.hash !== root.hash) mismatch("globalRoot");
      const { checkpoint, bytes } = await sealImportCheckpoint(
        {
          schemaVersion: 1,
          contextHash: root.contextHash,
          rootHash: root.hash,
          manifestDigest: run.manifestDigest,
          catalogDigest,
          partDigest: expected.hash,
          archivePart: index,
          compression: boundary.compression,
          nextByteOffset: boundary.offset,
          decodedBytes: boundary.decoded,
          partRecordCount: global.leafCount - first,
          nextRecordOrdinal: global.leafCount,
          lastIdentity: lastKey(),
          previousFramePrefix: hex(boundary.prefix),
          merkleFrontier: await boundary.snapshot(),
          globalFrontier,
          generation: (head?.generation ?? 0n) + 1n,
          previousDigest: head?.digest ?? null,
        },
        limits,
      );
      check();
      assertWithinLimit("maxInFlightBytes", pending + bytes.length + run.maxChunkBytes, { ...limits, maxInFlightBytes: run.workspace });
      const result = await store.commit({ frames: Object.freeze(frames.slice()), checkpoint, bytes });
      if (result !== "committed" && result !== "duplicate") stale("commit");
      head = checkpoint;
      frames.length = 0;
      pending = 0;
      if (result === "committed") committedBatches++;
      check();
      if (committedBatches === control.maxBatches) throw pause;
    }
    function position(leaf: MerkleLeaf, local: bigint) {
      if (
        part &&
        ((local === 0n && leaf.position !== part.firstPosition) ||
          (local + 1n === part.recordCount && leaf.position !== (part.endPositionExclusive ?? 0n) - 1n))
      )
        mismatch("part.position");
    }
    let seed: ArchiveSeed | undefined;
    if (current && trusted) seed = trusted;
    else if (current && source.seekable && current.partRecordCount) {
      seed = await validatePrefix(run, current, settings, async (leaf) => {
        position(leaf, global.leafCount - first);
        await accept(leaf);
      });
      await confirm(current);
    }
    check();
    const read = settings.abortSignal ? { abortSignal: settings.abortSignal } : {};
    const input = source.seekable ? await source.openPart(index, seed?.offset ?? 0n, read) : await source.openPart(index, read);
    if (input == null) throw new HistoryError("MISSING_EVIDENCE", "Missing archive part");
    const result = await scanArchivePart(
      input,
      expected,
      settings,
      async (leaf, local, _limits, boundary) => {
        position(leaf, local);
        const ordinal = global.leafCount;
        await accept(leaf);
        if (saved && ordinal < saved.nextRecordOrdinal) {
          if (!sameBytes(leaf.frame, await stored(run, ordinal))) stale("replay");
          if (current && global.leafCount === saved.nextRecordOrdinal) {
            if (
              boundary.offset !== saved.nextByteOffset ||
              boundary.decoded !== saved.decodedBytes ||
              boundary.compression !== saved.compression ||
              hex(boundary.prefix) !== saved.previousFramePrefix ||
              (await boundary.snapshot()).root.hash !== saved.merkleFrontier.root.hash
            )
              stale("replay");
            await confirm(saved);
          }
          return;
        }
        frames.push(leaf.frame);
        pending += leaf.frame.length;
        end = boundary;
        // Hold the last batch until the footer and exact end of the part pass.
        if (local + 1n < expected.leafCount && (frames.length >= limits.maxBatchRecords || pending + limits.maxRecordBytes > run.batchBytes))
          await commit(boundary);
      },
      run.maxChunkBytes,
      seed,
    );
    if (part && (part.byteLength !== result.archive.byteLength || part.decodedByteLength !== result.decodedByteLength)) mismatch("part.length");
    if (frames.length && end) await commit(end);
    if (!expected.leafCount) {
      const offset = result.archive.byteLength - BigInt(footerSize);
      if (current) {
        if (current.nextByteOffset !== offset || current.decodedBytes !== offset || current.compression !== result.compression) stale("empty");
        await confirm(current);
      } else await commit({ offset, decoded: offset, prefix: new Uint8Array(), compression: result.compression, snapshot: result.snapshot });
    }
  }
  try {
    for (let index = trusted ? saved!.archivePart : 0; index < count; index++) await processPart(index);
  } catch (error) {
    if (error === pause && head) return Object.freeze({ status: "paused", checkpoint: head, committedBatches });
    throw error;
  }
  if (!head || global.leafCount !== root.leafCount || (await global.finish(binding)).snapshot.root.hash !== root.hash) mismatch("globalRoot");
  // Check what the store actually persisted before making any record visible.
  async function* durable() {
    for (let i = 0n; i < root.leafCount; i++) {
      check();
      yield await stored(run, i);
    }
  }
  if (trusted) {
    const resumed = createMerkleBuilder(options, undefined, { snapshot: saved!.globalFrontier, last: trusted.last });
    for (let i = saved!.nextRecordOrdinal; i < root.leafCount; i++) {
      check();
      await resumed.appendLeaf(await stored(run, i));
    }
    if ((await resumed.finish()).snapshot.root.hash !== root.hash) stale("stagedRoot");
  } else if ((await computeMerkleRoot(durable(), options)).hash !== root.hash) stale("stagedRoot");
  check();
  // The root covers only the expected prefix. Reject a longer staged run
  // before a store can expose its trailing frame alongside that prefix.
  if ((await store.readFrame(root.leafCount, limits.maxRecordBytes)) !== null) stale("trailingFrame");
  check();
  if (!loaded?.published) {
    const published = await store.publish(head, root);
    if (published !== "committed" && published !== "duplicate") stale("publish");
  }
  return Object.freeze({ status: "published", archiveIntegrity: "matched", root, checkpoint: head, committedBatches });
}

export async function importHistoricalArchive(
  source: ReconstructionSource,
  expected: MerkleRoot,
  options: ArchiveOptions,
  store: ReconstructionStore,
  control: ImportControl = {},
) {
  const root = pin(expected);
  const limits = resolveVerificationLimits(options.limits);
  const snapshot = { ...options, scope: scopeOf(options.scope), limits };
  const { check, budget } = archiveSession(snapshot);
  check();
  budget(0n, root.leafCount);
  return ingest({
    source,
    root,
    store,
    control: controls(control),
    options: snapshot,
    limits,
    catalogDigest: null,
    ...buffers(limits, limits.maxInFlightBytes - 2 * limits.maxRecordBytes),
    manifestDigest: await manifestDigest(snapshot.coverage, limits, check),
  });
}

export async function importArchiveBundle(
  source: ArchiveBundleSource,
  options: ReconstructionOptions,
  store: ReconstructionStore,
  control: ImportControl & ArchiveBundleOptions & { readonly catalogDirectory?: boolean } = {},
) {
  const settings = controls(control);
  const { session, index, catalog, catalogDigest } = await openBundle(source, options, control, true, control.catalogDirectory);
  const limits = session.verificationLimits;
  const root = catalog.expectedRoot;
  return ingest({
    source,
    root,
    store,
    control: settings,
    limits,
    catalog,
    catalogDigest,
    manifestDigest: catalog.manifestDigest,
    ...buffers(limits, index.maxChunkBytes + limits.maxRecordBytes),
    options: {
      treeId: root.treeId,
      scope: catalog.scope,
      coverage: index.coverage,
      limits,
      ...session.host.cancellation,
      maxExpansionRatio: session.host.ratio,
    },
  });
}
