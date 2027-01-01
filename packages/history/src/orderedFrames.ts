import { pageContext, checkpointEntries } from "./checkpointDirectory.js";
import { findingScratch } from "./findingCache.js";
import { pageHeads } from "./pageCommit.js";
import { mismatch } from "./archive.js";
import { byteView } from "./canonical.js";
import { stale } from "./checkpoint.js";
import { createCoverage } from "./coverage.js";
import { ready, stateOf, type Entry } from "./coverageState.js";
import { createCoverageCursor } from "./cursor.js";
import { fieldBytes } from "./digest.js";
import { HistoryError } from "./errors.js";
import { isDigest } from "./frontier.js";
import { decodeImportCheckpoint } from "./importCheckpoint.js";
import { assertWithinLimit } from "./limits.js";
import type { ResolvedCoverage } from "./manifest.js";
import { checkRead, collectHeads, matches, readHead, type PartitionOptions } from "./partitionHeads.js";
import { CoveragePersistence, storeError } from "./persistence.js";
import { validateVerificationPolicy } from "./policy.js";
import type { validateReconstructionOptions } from "./reconstructionOptions.js";
import type { ReconstructionStore } from "./reconstructionStore.js";
import { invalidReconstruction as invalid } from "./reconstructionTypes.js";
import type { HistoricalReadOptions } from "./rpc.js";
import { sameBytes } from "./signatures.js";

type Pins = Awaited<ReturnType<typeof validateReconstructionOptions>>;
type Archive = Pick<ReconstructionStore, "load" | "readFrame">;
export type PartitionFrameReader = (
  partitionId: number,
  position: bigint,
  maxBytes: number,
  read: HistoricalReadOptions,
) => Uint8Array | null | Promise<Uint8Array | null>;
type Certified = {
  readonly coverage: ResolvedCoverage;
  readonly partitions: PartitionOptions;
  /** Retain this separately when committing coordinator progress. */
  readonly progressDigest: string;
};
export type PartitionSummarySource = Certified & { readonly archive?: Archive };
export type GlobalMerkleSource =
  | (Certified & { readonly readPartitionFrame: PartitionFrameReader; readonly archive?: never })
  | (Certified & { readonly archive: Archive; readonly readPartitionFrame?: never })
  | {
      readonly archive: Archive;
      readonly coverage?: ResolvedCoverage;
      readonly partitions?: never;
      readonly progressDigest?: never;
      readonly readPartitionFrame?: never;
    };

export interface OrderedFrame {
  readonly bytes: Uint8Array;
  readonly position?: bigint;
  readonly digest?: string;
  readonly entry?: Readonly<Entry>;
}

/** Receipt inspection and comparison tally blocked findings. The standard reconstruction
 * and proof paths require every replayed frame to be ready. */
export interface ReceiptFindings {
  ready: bigint;
  disputed: bigint;
}

function missing(message: string): never {
  throw new HistoryError("MISSING_EVIDENCE", message);
}

// Snapshot configuration before opening a host store or awaiting the tree binding.
export function frameSource(source: GlobalMerkleSource) {
  const { coverage, archive, readPartitionFrame, progressDigest, partitions } = source;
  if (
    archive
      ? readPartitionFrame !== undefined || typeof archive.load !== "function" || typeof archive.readFrame !== "function"
      : typeof readPartitionFrame !== "function"
  )
    invalid("frameSource");
  if (!partitions) {
    if (!archive || progressDigest !== undefined || partitions !== undefined) invalid("partitions");
    return { coverage, archive, progressDigest: null, settings: undefined, readPartitionFrame: undefined };
  }
  return { ...partitionSource({ coverage, partitions, progressDigest }), archive, readPartitionFrame };
}

export function partitionSource({ coverage, partitions, progressDigest, archive }: PartitionSummarySource) {
  if (!isDigest(progressDigest) || !coverage || !partitions) missing("Expected authenticated partition progress");
  if (archive !== undefined && (typeof archive?.load !== "function" || typeof archive.readFrame !== "function")) invalid("archive");
  const { store, extensions, trustedReaders, policy } = partitions;
  if (typeof store?.load !== "function") invalid("partitionStore");
  const settings: PartitionOptions = {
    ...partitions,
    ...(policy === undefined ? {} : { policy: validateVerificationPolicy(policy) }),
    ...(extensions === undefined ? {} : { extensions: Object.freeze({ ...extensions }) }),
    ...(trustedReaders === undefined ? {} : { trustedReaders: new Map(trustedReaders) }),
  };
  return { coverage, archive, readPartitionFrame: undefined, progressDigest, settings };
}

export type OrderedSource = ReturnType<typeof frameSource | typeof partitionSource>;
export async function orderedFrames(source: OrderedSource, pins: Pins, read: HistoricalReadOptions) {
  const { archive, coverage, progressDigest, settings, readPartitionFrame } = source;
  const { expectedRoot: root, verificationLimits: limits } = pins;
  const cap = limits.maxCheckpointBytes;
  async function publication() {
    checkRead(read);
    if (!archive) return null;
    const saved = await archive.load(cap);
    if (saved?.published !== true) missing("A published archive is required");
    const cp = await decodeImportCheckpoint(saved.bytes, limits);
    if (
      cp.contextHash !== root.contextHash ||
      cp.rootHash !== root.hash ||
      cp.catalogDigest !== pins.catalogDigest ||
      cp.manifestDigest !== pins.manifestDigest ||
      cp.nextRecordOrdinal !== root.leafCount ||
      cp.globalFrontier.root.hash !== root.hash ||
      cp.globalFrontier.root.treeId !== root.treeId
    )
      mismatch("publication");
    return cp.digest;
  }
  const archiveDigest = await publication();
  if (!archive && pins.catalogDigest !== null) missing("A catalog pin requires a published bundle");
  function checked(bytes: Uint8Array | null) {
    checkRead(read);
    if (bytes === null) missing("Missing original historical frame");
    return byteView(bytes, "frame");
  }
  async function* archived(_findings?: ReceiptFindings, from = 0n): AsyncGenerator<OrderedFrame> {
    for (let ordinal = from; ordinal < root.leafCount; ordinal++) {
      checkRead(read);
      yield { bytes: checked(await archive!.readFrame(ordinal, limits.maxRecordBytes)) };
    }
  }
  async function partitions() {
    if (!coverage || !settings || !progressDigest) return;
    if (coverage.status !== "known") missing("Partition reconstruction requires a known manifest total");
    const options: PartitionOptions = {
      ...settings,
      policy: pins.policy,
      store: {
        async load(id, maximum) {
          const bound = Math.min(cap, maximum);
          const slots = await settings.store.load(id, bound);
          // CoveragePersistence owns the defensive copies. Apply any tighter
          // replay cap before it copies slots under the original P1 limits.
          if (!Array.isArray(slots) || slots.length !== 2) storeError("Expected two coverage slots");
          for (const slot of slots) if (slot !== null) assertWithinLimit("maxCheckpointBytes", byteView(slot, "checkpoint").length, limits);
          return slots;
        },
        commit() {
          return invalid("readOnly");
        },
      },
    };
    const tracker = createCoverage(coverage, options);
    if (settings.policy && !sameBytes(fieldBytes([settings.policy]), fieldBytes([tracker.policy]))) invalid("policy");
    const context = await createCoverageCursor(tracker, { ...options, partitionId: 0 });
    const count = context.partitionCount;
    const nonempty = Number(coverage.expectedRecords < BigInt(count) ? coverage.expectedRecords : BigInt(count));
    async function inspect() {
      const snapshot = await collectHeads(nonempty, context, read, (id) => readHead(tracker, options, id));
      if (snapshot.digest !== progressDigest) stale("Partition progress no longer matches the trusted snapshot");
      return snapshot;
    }
    const snapshot = await inspect();
    async function* entriesInOrder() {
      for (const ref of snapshot.heads) {
        checkRead(read);
        const partitionId = ref.partitionId;
        const part = createCoverage(tracker.expected, options);
        if (options.paged) {
          const context = await pageContext(part, { ...options, paged: options.paged, partitionId });
          assertWithinLimit("maxInFlightBytes", findingScratch(context.caps.maxPhysicalPageBytes) + limits.maxRecordBytes, limits);
          const { head } = await pageHeads(context);
          if (!head || !matches(head, ref)) stale("Missing paged partition checkpoint");
          for await (const [position, entry] of checkpointEntries(context, head, read)) {
            checkRead(read);
            yield { partitionId, position, entry };
          }
          continue;
        }
        const persistence = new CoveragePersistence(part, { ...options, partitionId }, options.store);
        if (!(await persistence.recover((head) => matches(head, ref)))) stale("Missing partition checkpoint");
        // P1 decodes findings in strictly increasing absolute position order.
        const { entries } = stateOf(part);
        assertWithinLimit("maxIntervals", entries.size, limits);
        for (const [position, entry] of entries) {
          checkRead(read);
          yield { partitionId, position, entry };
        }
      }
    }
    async function* frames(findings?: ReceiptFindings, from = 0n): AsyncGenerator<OrderedFrame> {
      if (from) invalid("partitionResume");
      let ordinal = 0n;
      for await (const { partitionId, position, entry } of entriesInOrder()) {
        if (findings) {
          if (entry.disputed) findings.disputed++;
          if (ready(entry)) findings.ready++;
        } else {
          if (entry.disputed) throw new HistoryError("CONFLICTING_EVIDENCE", "Disputed partition frame");
          if (!ready(entry)) missing("Partition frame has not passed verification");
        }
        if (ordinal >= root.leafCount) mismatch("leafCount");
        const bytes = archive
          ? await archive.readFrame(ordinal, limits.maxRecordBytes)
          : await readPartitionFrame!(partitionId, position, limits.maxRecordBytes, read);
        yield { bytes: checked(bytes), position, digest: entry.digest, entry };
        ordinal++;
      }
    }
    return { frames, inspect, entriesInOrder };
  }
  const certified = await partitions();
  async function confirm() {
    checkRead(read);
    if (archive && (await archive.readFrame(root.leafCount, limits.maxRecordBytes)) !== null) mismatch("trailingFrame");
    if ((await publication()) !== archiveDigest) stale("Archive publication changed during replay");
    if (certified) await certified.inspect();
    checkRead(read);
  }
  return { frames: certified?.frames ?? archived, entries: certified?.entriesInOrder, confirm, archiveDigest, progressDigest };
}
