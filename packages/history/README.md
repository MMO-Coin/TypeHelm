# @typehelm/history

For larger imports, see [storage and trusted resume](../../docs/historical-storage.md), [scale measurements](../../docs/historical-scale.md) and the [P3 audit](P3-AUDIT.md).

This private ESM package reads finalized blocks, verifies historical transactions against a host policy and maps records to positions in a coverage manifest. It has no runtime dependencies. Importing it opens no files or network connections.

Start with the [integration guide](../../docs/historical-verification.md). Run `pnpm history:examples` at the repository root to check three signed records, a manifest, a Merkle proof and a compressed archive. The [observer CLI](../observer/README.md) handles SQLite persistence and replay. See the [P0 verification audit](./P0-AUDIT.md) for test coverage and remaining limits.

## Read finalized blocks

Pass a Solana Kit RPC client or an adapter with the same three read methods. Choose the expected genesis hash independently of the provider. Use a short, stable source ID without credentials.

```ts
import { createHistoricalRpcReader, type HistoricalRpc, type HistoricalSlot } from "@typehelm/history";

export async function scan(rpc: HistoricalRpc, expectedGenesisHash: string, save: (slot: HistoricalSlot) => Promise<void>) {
  const reader = createHistoricalRpcReader(rpc, { sourceId: "archive-a", expectedGenesisHash });
  for await (const slot of reader.readRange(100n, 120n)) {
    await save(slot);
  }
}
```

Each scan checks `getGenesisHash`, reads the finalized tip once with `getSlot` and requests full base64 transactions with `getBlock`. The default transaction version ceiling is 1. Set `maxSupportedTransactionVersion: 0` for legacy and v0 only. Unsupported versions stop the scan. Pass `{ abortSignal: controller.signal }` as the last argument to either read method to cancel.

`readRange(start, end)` yields one observation per slot in ascending order, excluding `end`. It makes one request at a time and stays inside the requested window.

| Status | What the reader observed |
| --- | --- |
| `available` | The provider returned a block. Even a block with no transactions needs separate evidence before a manifest can claim verified empty coverage. |
| `unknown` | The slot is above the pinned finalized tip. The reader made no block request for it. |
| `unavailable` | The provider returned null or reported pruned, missing, ambiguous or pending history. The observation includes a reason. |
| `skipped` | A later finalized block identified a parent before the gap and supplied its hash. The observation includes the parent and child link for review. |

RPC errors `-32007` and `-32009` can also indicate missing history. The reader buffers gaps until it sees a child block or reaches the smaller of `maxBatchRecords` and `maxIntervals`. At that limit or at the end of the window, unresolved slots remain unavailable. A single `readSlot(slot)` has no later block to check. Include the next produced block in a range to investigate a possible skip. A missing parent hash also leaves the gap unresolved. Conflicting links, malformed blocks and unexpected transport errors stop the scan.

Each transaction retains its original block index, wire bytes, versioned first signature and provider metadata. A failed transaction keeps its error. Missing metadata stays `null`. Treat the bytes and metadata as read-only. The host applies its program filter and checks evidence before trusting records or a manifest. The reader does not verify signatures, inclusion or execution.

The reader caps transactions per block at `maxIntervals`, decoded bytes per transaction at `maxRecordBytes` and total decoded transaction bytes per block at `maxInFlightBytes`. Bound the HTTP response size and timeout in the host transport, which receives the JSON and metadata before the reader can inspect them.

## Identify a record

Use the transaction's original position in the block, even if your reader filters out earlier transactions. An empty instruction path identifies the whole transaction. A path such as `[3, 0]` identifies the first child of the fourth instruction. An event also needs its zero-based ordinal within that instruction.

```ts
import { createRecordIdentity, createTransactionId, encodeRecordIdentity, type RecordIdentityInput } from "@typehelm/history";

export function firstEvent(location: Omit<RecordIdentityInput, "transactionId" | "instructionPath" | "eventOrdinal">, signature: Uint8Array) {
  const transactionId = createTransactionId({ transactionVersion: 0, scheme: "ed25519", bytes: signature });
  const id = createRecordIdentity({ ...location, transactionId, instructionPath: [3, 0], eventOrdinal: 0 });
  return encodeRecordIdentity(id);
}
```

The factories copy the path and identifier bytes. Reading `transactionId.bytes` returns a fresh copy. Observer names, compression settings and local storage positions never enter the key.

For imported objects, call `validateRecordIdentity` or `validateTransactionId` before use. Both throw `HistoryError` on malformed input. New records default to identity version 1. Imported records require an explicit version, and unsupported identity versions raise `UNSUPPORTED_SCHEMA`.

Transaction versions are independent of identity versions. Use `"legacy"` or an unsigned 32-bit number. A scheme starts with a lowercase ASCII letter and contains up to 64 lowercase letters, digits and single dot or hyphen separators. Readers can preserve opaque identifiers for future transaction versions. The reader still needs to check the scheme, signature and supporting evidence before claiming verification.

## Order and encode identities

Use `records.sort(compareRecordIdentity)` on an array of identities. Version 1 compares genesis hash, program ID, slot, block hash, transaction index, transaction ID, instruction path and event ordinal, in that order. Hashes and program IDs are Base58 strings that decode to exactly 32 bytes. Text uses ASCII order. Slots use unsigned 64-bit `bigint` values. Indexes and event ordinals use unsigned 32-bit numbers.

`compareTransactionId` sorts legacy before numbered versions, then compares scheme and unsigned bytes. Paths and bytes use lexicographic order with shorter prefixes first. A missing event ordinal precedes event zero. The corresponding `equalRecordIdentity` and `equalTransactionId` functions return true exactly when the comparator returns zero. Sorting conflicting blocks cannot establish which block is canonical.

`encodeRecordIdentity` returns a binary key for equality and storage. Use the comparator for sorting. The key starts with ASCII `THID` and version byte `01`. All multi-byte integers use little-endian order. Each text field starts with its byte length as a u8.

| Field in wire order | Encoding |
| --- | --- |
| Genesis hash, program ID | Two ASCII fields |
| Slot, block hash, transaction index | u64, ASCII field, u32 |
| Transaction version | 0 for legacy, or 1 followed by u32 |
| Scheme, identifier | ASCII field, u16 length, raw bytes |
| Instruction path | u8 count, up to 64 u32 indexes |
| Event | 0 if absent, or 1 followed by u32 |

The raw identifier must fit both the host limit and the 65,535-byte format limit. The complete key must fit the record budget. If you override the defaults, pass the same limits to creation, validation, comparison and encoding.

## Store and restore a historical record

Use `encodeHistoricalRecord` to store the original transaction and optional execution metadata with the identity. Use `decodeHistoricalRecord` to read one complete frame. For a standalone identity key, use `decodeRecordIdentity`.

```ts
import { decodeHistoricalRecord, encodeHistoricalRecord, type CanonicalRecordId } from "@typehelm/history";

export function roundTrip(identity: CanonicalRecordId, transactionBytes: Uint8Array) {
  const frame = encodeHistoricalRecord({ schemaVersion: 1, identity, transactionBytes });
  return decodeHistoricalRecord(frame);
}
```

### THRC version 1

Each length is an unsigned little-endian byte count. The record schema, identity schema and transaction version evolve independently.

| Field in wire order | Encoding |
| --- | --- |
| Record header | ASCII `THRC` followed by version byte `01` |
| Identity | u32 length and the complete `THID` key, including its header |
| Transaction | u32 length and the original nonempty bytes |
| Execution metadata | `00` if absent, or `01` followed by a u32 length and the original bytes |

Omit `executionMetadataBytes` when metadata is unavailable. An empty `Uint8Array` encodes a present field of length zero. Changing the metadata changes the record bytes while preserving the identity key. The codec copies both payloads verbatim, so different JSON spellings remain different evidence. Local annotations and object property order do not affect the encoding.

The complete frame must fit `maxRecordBytes` and the u32 size limit. The nested transaction identifier must fit `maxIdentifierBytes`. The decoder rejects truncated fields, invalid tags, and trailing bytes. It reports unfamiliar schema versions as `UNSUPPORTED_SCHEMA`. Decoded payloads have their own storage. Keep input buffers stable during a call.

Decoding checks structure only. A well-formed record can contain altered payloads. Check evidence against a trusted reference before relying on it. The [golden vectors](test/fixtures/canonical-record-v1.json) use synthetic payloads to test the binary format.

## Establish expected coverage

Use a manifest to describe what a finalized slot window should contain. The [version 1 schema](schemas/v1/manifest.json) defines the JSON fields. Write slots and counts as unsigned decimal strings without leading zeros. Use lowercase hex for THID keys. In memory, `validateManifest` also accepts `bigint` values and canonical identity objects. It checks the scope, slot boundaries, block links, counts and identity order and returns a frozen snapshot.

Each range includes its start slot and excludes its end slot. Ranges must cover the entire window in order, with no gaps or overlaps.

| Range | Evidence and position rules |
| --- | --- |
| `unknown`, `unavailable` | Omit blocks and evidence references. Set the manifest total to `null`. Only positions before the first unresolved slot can be determined. |
| `skipped` | Cite evidence that the slots produced no blocks. Omit the block list. |
| `verified-empty` | Cite evidence and list every block with a count of zero. The selected filter matched no records. |
| `missing` | Cite evidence and give each block a positive expected count. Reserve those positions even when the records are absent. |
| `available` | Cite evidence and give each block a positive expected count. Record verification is a separate step. |

Without an explicit trust decision, `resolveExpectedCoverage` returns unknown coverage and no positions. The host must independently check the network, program, filter, ordering, predecessor and evidence. A manifest reference alone cannot establish trust. This example assumes the host has already authenticated the full `pinned` snapshot for the requested window.

```ts
import {
  compareManifests, resolveExpectedCoverage, validateManifest, validateRecordPosition,
  type CanonicalRecordId, type CoverageManifest, type RecordPosition,
} from "@typehelm/history";

export function checkPosition(raw: unknown, pinned: CoverageManifest, id: CanonicalRecordId, claim: RecordPosition) {
  const manifest = validateManifest(raw);
  const coverage = resolveExpectedCoverage(manifest, candidate => compareManifests(candidate, pinned) === "identical");
  validateRecordPosition(coverage, id, claim);
}
```

`compareManifests` reports `conflict` if the same reference names two different snapshots and `different` for distinct references. Pass snapshots returned by `validateManifest` directly to comparison and resolution.

`deriveRecordPosition(coverage, id)` returns a manifest reference and a zero-based `bigint` position. To look up an individual record, supply the block's complete `identities` list in strictly increasing canonical order. A count alone reserves space for the block. For example, three missing records followed by a skipped slot and an empty block put the next record at position `3n`. An unknown slot in that gap would make the position unresolved and raise `MISSING_EVIDENCE`.

A known total can include missing records. `missingRecords` counts only explicit gaps in an accepted manifest. The host's `maxIntervals` setting caps each of the range, block and inline identity totals separately. The encoded keys together must fit `maxInFlightBytes`.

### Page a large identity index

Use `@typehelm/history/reconstruction` when the ordered identity lists are too large to keep in memory. The host stores the [index](schemas/v1/manifest-index.json) separately from the [pages and directory objects](schemas/v1/manifest-page.json). Keep the exact index SHA-256 in a trusted location after checking the scope, predecessor and evidence for the window. A hash supplied by the same untrusted store as the index cannot establish trust.

The writer accepts an existing validated manifest. For a count-only block, `identities(block)` can return a complete ordered iterable or async iterable. Return `undefined` to leave the block's positions reserved. The writer uses any inline lists already present.

```ts
import type { CanonicalRecordId, CoverageManifest } from "@typehelm/history";
import {
  openPagedManifest, resolveRecordIdentity, resolveRecordPosition, writePagedManifest,
  type ManifestPageReader, type ManifestPageWriter, type ManifestPageWriteOptions,
} from "@typehelm/history/reconstruction";

// The producer stores each object under its SHA-256 and publishes the index last.
export async function publish(
  manifest: CoverageManifest,
  putObject: ManifestPageWriter,
  readBlockIdentities: NonNullable<ManifestPageWriteOptions["identities"]>,
  publishIndex: (bytes: Uint8Array) => Promise<void>,
) {
  const output = await writePagedManifest(manifest, putObject, { pageSize: 128, identities: readBlockIdentities });
  await publishIndex(output.index);
  return output.indexSha256;
}

// The reader obtains trustedIndexSha256 independently for this window.
export async function openLookup(indexBytes: Uint8Array, trustedIndexSha256: string, readObject: ManifestPageReader) {
  const opened = await openPagedManifest(indexBytes, trustedIndexSha256, readObject, {
    limits: { maxActiveManifestPages: 2 },
  });
  return async (id: CanonicalRecordId) => {
    const claim = await resolveRecordPosition(opened.coverage, id);
    return { claim, identity: await resolveRecordIdentity(opened.coverage, claim) };
  };
}
```

`putObject(digest, bytes)` stores immutable bytes. `readObject(digest, maxBytes)` should enforce the size limit before allocating a buffer and return `null` for a missing object. Opening checks the pin, reads every page once, checks order across page boundaries and recomputes the checkpoint fingerprint. Changing page size changes the storage layout while preserving the fingerprint and Merkle root. Keep the store available for later reads. The cache counts pending loads and checks every page again after eviction.

The range and block table stays in memory. Choose smaller slot windows if that table exceeds `maxCatalogBytes` or `maxIntervals`. Each page fits `maxManifestPageBytes` and contains at most `maxIntervals` identities from one block. An unknown or unavailable slot ends the prefix with known positions.

Use the async lookups above for either layout. The synchronous `deriveRecordPosition` and `validateRecordPosition` functions need inline identities. Pass `opened.coverage` directly to verification, recovery and Merkle operations.

## Verify a historical record

Choose the scope and policy in the host application. `createVerificationPolicy(scope)` requires a valid signature from every signer, finalized inclusion, successful execution and agreement between two independent sources. Use `validateVerificationPolicy` to load a saved host policy. It requires all four flags and rejects unknown fields.

```ts
import {
  createVerificationPolicy, verifyHistoricalRecord,
  type HistoricalRecord, type HistoricalRpcReader, type HistoricalScope,
} from "@typehelm/history";

export async function checkRecord(record: HistoricalRecord, scope: HistoricalScope,
  first: HistoricalRpcReader, second: HistoricalRpcReader) {
  const policy = createVerificationPolicy(scope);
  const trustedReaders = new Map([[first, "operator-a"], [second, "operator-b"]]);
  const observations = await Promise.all([first.readSlot(record.identity.slot), second.readSlot(record.identity.slot)]);
  return verifyHistoricalRecord(record, policy, { trustedReaders, observations });
}
```

Only the two `readSlot` calls use the network. The verifier runs offline. Pass observations directly from the readers that produced them. Copies, imported source labels and readers outside the host's map carry no weight. Use the same group for endpoints that share an operator or upstream data. The verifier requires distinct groups, source IDs and RPC client objects. The host must establish actual independence.

| Result | What it checks |
| --- | --- |
| `structure` | The transaction fits a supported wire layout, including its header, accounts, instruction indexes and signature boundaries. This check does not replay a bank. |
| `signature` | Web Crypto verifies every Ed25519 signature against the original message bytes for legacy, v0 or v1. Use `verifyTransactionSignatures(bytes)` for this check alone. |
| `identity` | The network, program and slot fit the requested scope. The first signature, transaction version and signed top-level program invocation match the claim. |
| `inclusion` | A trusted finalized block contains the exact transaction bytes and identifier at the claimed slot, block hash and original index. A conflicting block or skipped slot disputes inclusion. |
| `execution` | A matching transaction's RPC metadata reports success or failure. Missing metadata leaves the outcome unknown. Opaque archive bytes cannot establish execution. |
| `sourceAgreement` | Independent sources agree on inclusion and, when required, execution. Conflicting execution reports leave execution unknown and block the dependency. |

The signed message does not identify an inner call or event. For those records, pass `position: { coverage, claim }` from an independently authenticated manifest with the same scope. Without that binding, identity stays unknown. An indexed position alone cannot establish transaction inclusion, execution, archive integrity or complete coverage.

The host can relax individual requirements, for example with `createVerificationPolicy(scope, { requireIndependentEvidence: false })` for a single trusted reader. Missing optional evidence can then be acceptable. Invalid signatures, failed execution, disputed evidence and unsupported formats still block the dependency. A `ready` result applies only to the selected policy. It grants no payment authority.

### Compare finalized evidence from several providers

Use a provider set when you want a finding for every reader, including those that cannot supply a block. Register one to eight readers with unique source IDs and RPC client objects on the same network. Assign related endpoints to the same group. Only the host can determine whether two operators use independent data.

```ts
import {
  createHistoricalProviderSet, createVerificationPolicy, verifyHistoricalRecord,
  type HistoricalRecord, type HistoricalRpcReader, type HistoricalScope,
} from "@typehelm/history";

export async function compareSources(record: HistoricalRecord, scope: HistoricalScope,
  readers: ReadonlyMap<HistoricalRpcReader, string>) {
  const providerSet = createHistoricalProviderSet(readers, { minIndependentSources: 3 });
  const observations = await providerSet.readSlot(record.identity.slot, {
    endSlotExclusive: scope.endSlotExclusive,
  });
  return verifyHistoricalRecord(record, createVerificationPolicy(scope), { providerSet, observations });
}
```

The minimum defaults to two groups and can range from two to eight. Each group counts once. Under the default policy, a group needs a matching transaction and a known execution outcome. Two providers can agree that a transaction failed. The dependency stays blocked.

The reader checks every provider, even after reaching the minimum. A single conflicting finalized observation makes the result `disputed` and blocks the dependency. The comparison covers the block hash, known parent links, ordered transaction bytes across the block, the claimed transaction at its original index and its execution outcome. A null block alone proves nothing. Supplying `endSlotExclusive` permits a lookup of the next slot within that window to check for a finalized child that proves a skip.

`sourceReport.providers` lists findings in source ID order. `matchingGroups` lists groups with matching record bytes and the required evidence. Always check `sourceAgreement` for disputes. Missing history, lag and outages contribute no votes. An adapter can throw `HistoryError("PROVIDER_UNAVAILABLE", ...)` for a temporary outage. If every provider is unreachable the read fails. Wrong networks, malformed blocks and unexpected errors stop the read even if other providers agree.

Reuse the original observations array for records in the same slot. The verifier rejects sliced or copied arrays. Pass the same `providerSet` in the stream options and omit `trustedReaders`. Checkpoints bind the threshold, reader IDs, groups and individual findings. Include a fingerprint of the endpoint configuration in `sourceRef`. The set limits concurrent reads with `maxConcurrency` and checks the combined retained transaction bytes against `maxInFlightBytes`. Bound raw responses in the transport as well.

## Track coverage in memory

Import the [coverage state model](../../docs/historical-coverage.md) from `@typehelm/history/coverage`. Give it a resolved manifest that your host has accepted. Use the tracker's own index and policy for verification.

```ts
import { verifyHistoricalRecord, type HistoricalProviderSet, type HistoricalRecord, type ResolvedCoverage } from "@typehelm/history";
import { createCoverage, markRetrieved, applyVerificationResult, getCoverageSummary } from "@typehelm/history/coverage";

export async function checkOne(expected: ResolvedCoverage, record: HistoricalRecord, providerSet: HistoricalProviderSet) {
  const tracker = createCoverage(expected, { providerSet });
  const claim = await markRetrieved(tracker, record);
  const observations = await providerSet.readSlot(record.identity.slot);
  const result = await verifyHistoricalRecord(record, tracker.policy, {
    position: { coverage: tracker.expected, claim },
    observations,
  });
  const status = applyVerificationResult(tracker, claim, result);
  return { status, summary: getCoverageSummary(tracker) };
}
```

Keep one tracker for the whole window. The [signed stream example](../observer/examples/providers.ts) retrieves each record once, applies original results and checks that a single dispute prevents completion. Run it with `pnpm history:examples`.

### Find records to fetch

`getMissingIntervals` takes a snapshot of the positions that still need retrieval. For example, if an archive covers positions 100 through 299, intersect that range with your backlog before reading the archive.

```ts
import { getMissingIntervals, MissingIntervals, type Coverage } from "@typehelm/history/coverage";

export function planReads(tracker: Coverage) {
  const archive = new MissingIntervals();
  archive.addRange(100n, 300n);
  const missing = getMissingIntervals(tracker);
  return {
    fromArchive: missing.intersection(archive).iterate(),
    fromOtherSources: missing.difference(archive).iterate(),
  };
}
```

Both iterators yield batches of half-open ranges. Check `isCoverageComplete(tracker)` separately. A disputed record can already be present. See [missing intervals](../../docs/historical-coverage.md#find-missing-intervals) for limits and the JSON format.

### Read one segment as a bitmap

Use `getMissingBitmap` to inspect individual gaps in a known window. The snapshot covers up to 65,536 positions. The iterator below converts local offsets back to global manifest positions without losing precision.

```ts
import { bitmapCapacity, getMissingBitmap, type Coverage } from "@typehelm/history/coverage";

export function* missingPositions(tracker: Coverage, segmentIndex: bigint) {
  const missing = getMissingBitmap(tracker, segmentIndex);
  const start = segmentIndex * BigInt(bitmapCapacity);
  for (const offset of missing.iterate()) yield start + BigInt(offset);
}
```

Call `markRetrieved` with the actual record when it arrives. Editing a snapshot only changes your local copy. See [packed bitmaps](../../docs/historical-coverage.md#read-a-packed-bitmap) for bit order, partial segments and byte imports.

### Split the retrieval backlog across workers

Create one layout per accepted manifest and use the same partition count on every worker. The example updates one segment after retrieval. For a batch, group the returned claims by partition and segment so you can edit one bitmap and commit once per group.

```ts
import { CoveragePartitions, markRetrieved, type Coverage, type SegmentStore } from "@typehelm/history/coverage";
import type { HistoricalRecord } from "@typehelm/history";

export function trackRetrievals(tracker: Coverage, store: SegmentStore) {
  const layout = new CoveragePartitions(tracker.expected, 10, { store });
  return async (record: HistoricalRecord) => {
    const claim = await markRetrieved(tracker, record);
    const { partitionId, segmentIndex, offset } = layout.locate(claim);
    const segment = await layout.read(partitionId, segmentIndex);
    const missing = segment.toBitmap();
    missing.remove(offset);
    const next = layout.update(segment, missing, "bitmap");
    await layout.commit(next);
    return claim;
  };
}
```

Keep the record bytes in your own durable store before committing a smaller backlog. Run the verifier separately. See [partitioning and cache limits](../../docs/historical-coverage.md#partition-the-retrieval-backlog) for storage requirements and the [signed example](../observer/examples/providers.ts) for an in-memory run.

### Resume verification at the first gap

Use `@typehelm/history/recovery` after applying verification results to a tracker. Keep the same partition count as your retrieval layout. Pass a stable reference for the evidence snapshot.

```ts
import type { Coverage } from "@typehelm/history/coverage";
import { createCoverageCursor, resumeCoverageCursor, type CoverageCursor } from "@typehelm/history/recovery";

export async function nextChecks(tracker: Coverage, partitionId: number, evidenceRef: string, saved?: CoverageCursor) {
  const options = { partitionCount: 10, partitionId, batchSize: 32, evidenceRef };
  const cursor = saved === undefined
    ? await createCoverageCursor(tracker, options)
    : await resumeCoverageCursor(tracker, options, saved);
  return { cursor, positions: cursor.batch?.pendingPositions ?? [] };
}
```

After processing the positions, create a fresh cursor. On restart, restore an authenticated partition checkpoint or replay the original records and evidence. See [coverage cursors](../../docs/historical-coverage.md#resume-verification-at-the-first-gap) for generation checks and late disputes. The stream checkpoint below uses input ordinals and has its own replay rules.

### Save and restore one partition

Use one dedicated directory per accepted manifest, layout, policy and evidence snapshot. The Node adapter supports a single writer. Keep the record bytes and source evidence in your own storage.

```ts
import { createFilesystemCoverageStore } from "@typehelm/history/node";
import { CoveragePersistence, type CoverageCursorOptions } from "@typehelm/history/recovery";
import type { Coverage } from "@typehelm/history/coverage";

export async function openPartition(tracker: Coverage, options: CoverageCursorOptions,
  directory: string, expectedDigest: string | null) {
  const db = new CoveragePersistence(tracker, options, createFilesystemCoverageStore(directory));
  const head = await db.recover(candidate => candidate.digest === expectedDigest);
  if (!head && expectedDigest !== null) throw new Error("Expected a committed partition");
  return { db, head };
}
```

Pass a fresh tracker and a digest from an independent trusted source. Use `null` for a new partition. After applying a batch to the tracker, call `const update = await db.begin(head)`. Use `await update.commit()` as the next head, or call `update.abort()` to discard the staged write. Retain the returned digest independently. If publication fails after a rename, check the stored head before retrying.

For temporary state, pass `createMemoryCoverageStore()` from `@typehelm/history/recovery` instead. See the [persistence contract](../../docs/historical-coverage.md#save-and-restore-partition-coverage) for application stores, limits and crash behavior.

## Recover one partition

Use a recovery session to read unresolved positions, verify them and save a checkpoint. The session owns a private tracker for one partition. Pass a manifest with a known total and an authenticated identity index for each record you plan to retrieve.

```ts
import type { ResolvedCoverage } from "@typehelm/history";
import {
  createRecoverySession, resumeRecovery, type RecoveryOptions, type RecoveryReader,
} from "@typehelm/history/recovery";

export async function recoverOneBatch(expected: ResolvedCoverage, options: RecoveryOptions,
  read: RecoveryReader, trustedDigest: string | null, abortSignal: AbortSignal) {
  const session = trustedDigest === null
    ? await createRecoverySession(expected, options)
    : await resumeRecovery(expected, options, head => head.digest === trustedDigest);
  try {
    const batch = await session.processBatch(read, { abortSignal });
    const checkpoint = await session.commitProgress({ abortSignal });
    return { batch, checkpoint, summary: session.getRecoverySummary() };
  } finally {
    session.close();
  }
}
```

Keep the returned digest in a trusted place for the next call. The reader receives an absolute manifest position and the cancellation options. Return the indexed record or frame with its observations, or `null` if you cannot retrieve it. A provider set requires the original observations array for that slot. If the first gap stays blocked, inspect `session.listMissingRanges()` and submit a bounded array to `processBatch` to work on another gap.

Check each item's `status` for disputes and `summary.remainingRecords` for unfinished work. See [recovery sessions](../../docs/historical-coverage.md#coordinate-partition-recovery) for replay rules, cancellation and storage failures.

## Coordinate several partitions

Use `@typehelm/history/reconstruction` with an accepted manifest and a known total. Choose up to 10,000 logical partitions. Your application decides which partition to process next.

```ts
import type { ResolvedCoverage } from "@typehelm/history";
import type { RecoveryReader } from "@typehelm/history/recovery";
import {
  createReconstructionCoordinator, resumeReconstruction, type CoordinatorOptions,
} from "@typehelm/history/reconstruction";

export async function recoverNext(expected: ResolvedCoverage, options: CoordinatorOptions,
  read: RecoveryReader, trustedDigest: string | null) {
  const run = trustedDigest === null
    ? await createReconstructionCoordinator(expected, options)
    : await resumeReconstruction(expected, options, trustedDigest);
  try {
    const [id] = run.listIncompletePartitions();
    if (id !== undefined) await run.processPartition(id, read);
    return await run.commitReconstructionProgress();
  } finally {
    run.close();
  }
}
```

Each `processPartition` call verifies one batch, saves changed findings in the P1 store and releases the session. A position reader gets absolute manifest positions. You can also pass an array of records to fill a later gap or recheck a completed partition. A late dispute reopens that partition. Empty partitions need no reads or checkpoints.

`getGlobalCoverage()` reports locally acknowledged progress. `missingRecords` counts records still to retrieve. `remainingRecords` includes retrieved records that have yet to pass verification. Completion here describes coverage under your policy. Check the global archive root separately.

Wait for active workers to finish before calling `commitReconstructionProgress()`. It checks each nonempty partition against storage and returns an ordered list of checkpoint references and a digest. Keep the digest in trusted storage. A restart checks it before restoring any findings. If a process stops between partition commits and saving the digest, you can instead supply a callback to authenticate the entire snapshot against independently retained references. Check the context, generations, digests and which IDs are present. Use a fresh store for a new run.

The manifest's verification limits bound active work. Each worker reserves the larger of `maxBatchBytes` and three times `maxCheckpointBytes` for the batch or the two prior checkpoint slots and one proposed write. Concurrent calls must fit `maxActivePartitions`, `maxConcurrency` and the shared `maxInFlightBytes`. A busy partition rejects another call. Wait for a worker to finish before retrying.

## Stream a history window

Use one stream per application partition and checkpoint. Feed `verifyHistoricalStream` a synchronous or asynchronous iterable in strictly increasing `compareRecordIdentity` order. Each item can be a historical record, a complete THRC frame or an object containing `record` and optional `observations` and `position`. The host supplies the policy, trusted readers and optional resolved coverage separately.

```ts
import {
  verifyHistoricalStream, type HistoricalStreamInput, type HistoricalStreamOptions,
  type VerificationBatch, type VerificationPolicy,
} from "@typehelm/history";

export async function scanWindow(source: AsyncIterable<HistoricalStreamInput>, policy: VerificationPolicy,
  options: HistoricalStreamOptions, save: (batch: VerificationBatch) => Promise<void>) {
  for await (const batch of verifyHistoricalStream(source, policy, options)) {
    await save(batch);
  }
}
```

The stream fills each batch until the next record would exceed `maxBatchBytes` or the batch reaches `maxBatchRecords`. The byte count includes the THRC header, identity, transaction and any metadata, even for object input. A count or exact byte boundary stops the reader immediately. A partial byte boundary needs at most one record of lookahead. Changing concurrency or completion order leaves batch boundaries unchanged.

Each result contains the canonical identity and the same verification findings as a single check. A blocked record keeps its place. When you supply `coverage`, the verifier derives each position from the accepted manifest and checks any supplied claim. A sparse input can yield positions `65535n` and `65544n` in consecutive results. Without the index, positions stay absent. `batchIndex`, `startIndex` and `endIndexExclusive` count batches or inputs in this scan only. They cannot prove completeness or replace manifest positions.

The verifier holds one batch of results and checks up to `maxConcurrency` records together. Before pulling another record, it reserves room for a maximum-sized frame under `maxInFlightBytes`. It releases completed transaction payloads and keeps evidence references in the results. The stream option `maxObservationsPerRecord` defaults to 100 independently of batch size, so a single-record batch can still compare multiple readers.

Duplicate or descending identities, inconsistent block links within a slot, invalid frames and resource violations stop the scan. A malformed transaction inside a well-formed record produces a blocked result. On errors or cancellation, the verifier discards the unfinished batch. Already delivered batches remain with the caller. Breaking out of the loop closes the source. Pass the same abort signal to the producer to interrupt pending reads. The verifier checks cancellation between reads and waits for active signature checks to settle.

Limits apply to one scan. The host bounds the number of concurrent scans, producer buffers, parsed RPC responses and any saved results. This stream opens no segment stores or checkpoints. It does not finalize application dependencies.

## Read records split across chunks

Use `@typehelm/history/recovery` when a file or transport splits THRC v1 records across reads. Supply consecutive outputs of `encodeHistoricalRecord` in canonical order. A chunk may contain several records or only part of a field. For a THAR file, use the [archive reader](#write-and-verify-a-history-archive).

```ts
import type { VerificationBatch, VerificationPolicy } from "@typehelm/history";
import {
  streamingProfiles, verifyHistoricalChunks, type HistoricalChunks, type ChunkVerificationOptions,
} from "@typehelm/history/recovery";

export async function scanChunks(source: HistoricalChunks, policy: VerificationPolicy,
  options: ChunkVerificationOptions, save: (batch: VerificationBatch) => Promise<void>) {
  const limits = options.limits ?? streamingProfiles[256];
  for await (const batch of verifyHistoricalChunks(source, policy, { ...options, limits })) {
    await save(batch);
  }
}
```

While `save` runs, the verifier makes no further reads. A truncated frame rejects the unfinished batch. Supply the same `AbortSignal` to the source and verifier so both can stop a pending read. The verifier requests iterator cleanup and waits for active signature checks. A signal with only an `aborted` flag takes effect between reads.

For one slot, pass the original array from `providerSet.readSlot` as `options.observations` and supply the matching provider set or tracker. The scan uses that snapshot for every record. For evidence that changes by record, iterate `readHistoricalRecords(source, options)` and attach observations to each item before calling `verifyHistoricalStream`. Decoding alone grants no verification status.

See [streaming limits](../../docs/historical-coverage.md#budget-a-chunked-read) for the five host profiles and how to size chunks.

## Resume after a crash

Use `verifyCheckpointedStream` when the host can seek to an input ordinal and save a batch and its cursor in the same transaction. Give each independent partition its own stable ID. Use a stable `sourceRef` for the ordered input and the host's filter and trust configuration. Keep committed input and observations reproducible. A new suffix can follow a sealed batch.

The host supplies a `CheckpointStore`. The optional SQLite adapter takes a synchronous connection to a dedicated file database. This example uses Node's SQLite API. The package imports no database driver.

```ts
import { DatabaseSync } from "node:sqlite";
import {
  createSqliteCheckpointStore, verifyCheckpointedStream,
  type HistoricalStreamSource, type VerificationPolicy, type HistoricalStreamOptions, type VerificationCursor,
} from "@typehelm/history";

export async function verifyWindow(
  readFrom: (offset: bigint) => HistoricalStreamSource,
  policy: VerificationPolicy,
  options: HistoricalStreamOptions,
) {
  const db = new DatabaseSync("history.sqlite");
  try {
    db.exec("PRAGMA journal_mode=WAL");
    db.exec("PRAGMA synchronous=FULL");
    db.exec("CREATE TABLE IF NOT EXISTS reports (operation TEXT PRIMARY KEY, body TEXT NOT NULL)");
    const insert = db.prepare("INSERT INTO reports VALUES (?, ?)");
    const store = createSqliteCheckpointStore(db, (batch, cursor) => {
      const body = JSON.stringify(batch, (_, v) => {
        if (typeof v === "bigint") return v.toString();
        if (v instanceof Uint8Array) return Buffer.from(v).toString("hex");
        return v;
      });
      insert.run(cursor.operationId, body);
    });
    const open = (cursor: VerificationCursor | null) =>
      readFrom(cursor?.replayFrom ?? 0n);
    const scan = verifyCheckpointedStream(open, policy, {
      ...options, partitionId: "partition-7", sourceRef: "archive-42", store,
    });
    for await (const { cursor } of scan) console.log(cursor.nextIndex);
  } finally {
    db.close();
  }
}
```

On restart, read from **`replayFrom` inclusive**. The verifier checks the last committed batch again, including its canonical transaction and metadata bytes, verification findings and evidence references. An exact replay produces no write or notification. A changed or truncated replay raises `STALE_CHECKPOINT`. A duplicate or descending identity in the subsequent input still raises `CONFLICTING_EVIDENCE`. A previously short final batch stays sealed.

`nextIndex` counts committed input records, including blocked ones. It says nothing about which dependencies can finalize. Keep unresolved work in the host's recovery queue. For sparse history, use `lastPosition` and each result's manifest position where available. Never derive a manifest position from an input ordinal.

The version 1 checkpoint stores the partition, source reference, policy and manifest fingerprint, batch boundaries, last canonical identity, optional manifest position, batch digest and previous operation ID. Changing the policy, manifest content, trusted reader labels or groups, or batch size settings invalidates a resume. Worker concurrency can change. `decodeVerificationCheckpoint` checks the format, SHA-256 checksum and configured limits. The checksum detects corruption. It cannot authenticate storage or detect a valid older snapshot by itself. Supply an independently saved `expectedOperationId` to detect rollback, or `null` to require a fresh partition.

### Storage contract

`load` returns the latest checkpoint bytes or `null`. Enforce the supplied byte cap before loading a blob. `commit` compares the current bytes with the expected predecessor and atomically saves the results and new checkpoint. Return `committed` after durable commit, `duplicate` for an identical current head, or `conflict` for a stale writer. After a lost acknowledgement, reopen the same partition. Only new commits produce notifications, so store all required outcomes inside the transaction.

The SQLite adapter accepts WAL with FULL or EXTRA synchronization, or DELETE with EXTRA. It runs the host's synchronous writer on the same connection inside a write transaction. Keep network calls, external effects and transaction control out of that callback. A crash before commit leaves the prior head intact. After commit the results survive even if the caller never receives the notification.

## Reconstruct a history Merkle tree

Use the same tree ID, finalized scope and accepted coverage snapshot on each observer. Supply records or complete THRC frames in strict canonical order. Pick a stable tree ID with 1 to 256 printable ASCII characters and no spaces.

```ts
import {
  computeMerkleRoot, createMerkleAccumulator, createMerkleProof, verifyMerkleProof,
  type HistoricalRecord, type MerkleOptions, type MerkleRoot,
} from "@typehelm/history";

export async function checkArchive(
  open: () => AsyncIterable<HistoricalRecord>,
  options: MerkleOptions,
  pinnedRoot: MerkleRoot,
  index: bigint,
  record: HistoricalRecord,
) {
  const rebuilt = await computeMerkleRoot(open(), options);
  if (rebuilt.hash !== pinnedRoot.hash) return false;
  const proof = await createMerkleProof(open(), index, options);
  return verifyMerkleProof(record, proof, pinnedRoot, options);
}

export async function* prefixes(records: AsyncIterable<HistoricalRecord>, options: MerkleOptions) {
  const tree = createMerkleAccumulator(options);
  for await (const record of records) {
    await tree.append(record);
    yield await tree.root();
  }
}
```

Read a prefix root as often as needed. Await each operation before starting the next. The accumulator retains the last identity and one hash per set bit in the leaf count. Proof generation tracks one target in a single pass and retains at most 64 sibling hashes. To prove another leaf later, reopen the same input snapshot. The frontier alone cannot recover old paths.

The zero-based leaf index counts the records supplied to the tree. A sparse manifest position can be much larger. With coverage enabled, each leaf includes its exact manifest position and the root binds the entire accepted manifest. Gaps contribute no synthetic leaves. An empty root commits to zero inputs and says nothing about whether a slot range was empty.

Pin the root independently of the proof. A matching proof establishes membership of the exact frame at `proof.leafIndex`. If you require a particular index, compare it to the requested index too. Malformed paths and root mismatches return `false`. Invalid frames, unresolved evidence, cancellation and resource limits can raise `HistoryError`. Check transaction validity, coverage and settlement eligibility separately. Blocked records also count toward the archive root.

### THMR version 1

`H` hashes the compact ASCII JSON array with Web Crypto SHA-256 and returns lowercase hexadecimal. Encode bigint values as decimal strings, version numbers as JSON numbers and absent values as `null`. The frame digest covers every byte, including the metadata presence flag.

```text
context = H(["THMR/1/context", treeId, genesisHash, programId, commitment,
             startSlot, endSlotExclusive, filterVersion, orderingVersion, manifestDigest])
leaf    = H(["THMR/1/leaf", leafIndex, manifestPosition, sha256Hex(THRC)])
parent  = H(["THMR/1/node", left, right])
root    = H(["THMR/1/root", context, leafCount, top])
```

The optional manifest digest uses the checkpoint fingerprint (`THCP/manifest/1`). Pair adjacent nodes from left to right. Promote an unpaired node unchanged. For one leaf, the leaf is the top. For zero leaves, the top is `null`. Proofs list siblings from the leaf upward, skipping promoted levels. The verifier derives their side and the required path length from the index and count. This ordered format is separate from the SDK's sorted-pair Keccak proofs.

### Resume a tree

Set `merkleTreeId` on `verifyCheckpointedStream` when starting a fresh partition. Each commit saves `cursor.merkle.root` and `cursor.merkle.frontier` with the batch in a `THCP2.` envelope. The decoder checks the frontier shape against `nextIndex` and recomputes the root. Restart checks the tree ID and context before opening the source. Replaying the last batch checks the saved bytes without appending its leaves again.

Omit `merkleTreeId` to keep the original `THCP1.` format and operation IDs. Switching modes or changing the tree ID requires rebuilding from the beginning in a fresh partition. Independent runs can use different batch sizes and still produce the same root. Keep the original batch settings when resuming a partition.

## Write and verify a history archive

Use `encodeHistoricalArchive` to stream records or complete THRC frames in canonical order. It writes an uncompressed THAR v1 archive by default. Save the chunks in order and publish the file only after the iterator finishes successfully. Given the same codec, tree ID, scope, accepted manifest and ordered frames, independent writers produce identical bytes. Batch sizes, chunk boundaries and checkpoint IDs have no effect on the archive.

Keep the expected Merkle root separately. For example, use the root of a trusted checkpoint that covers exactly the archived prefix. If the tree uses a manifest, supply the same independently accepted snapshot to the reader. The archive carries its digest. The host supplies the manifest and decides whether to trust it.

```ts
import {
  decodeHistoricalArchive, encodeHistoricalArchive, verifyHistoricalArchive,
  type ArchiveOptions, type ArchiveSource, type MerkleRoot,
} from "@typehelm/history";

export async function verifyCopy(source: ArchiveSource, pinned: MerkleRoot, options: ArchiveOptions) {
  const checked = await verifyHistoricalArchive(source, pinned, options);
  return { bytes: checked.byteLength, records: checked.root.leafCount };
}

export async function* rebuildSmallArchive(source: ArchiveSource, pinned: MerkleRoot, options: ArchiveOptions) {
  const archive = await decodeHistoricalArchive(source, pinned, options);
  yield* encodeHistoricalArchive(archive.records, options);
}
```

Each call consumes its source once. Supply a byte array or a sync or async iterable of byte chunks. `verifyHistoricalArchive` checks the entire stream without retaining the records. `decodeHistoricalArchive` returns the records after verification and requires the archive to fit both `maxBatchBytes` and `maxBatchRecords`.

For larger imports, call `reconstructHistoricalArchive(source, pinned, options, sink)`. The reader awaits each `sink.stage(record, index)` before continuing. Store these provisional records privately. The index starts at zero and counts archive records, including any blocked ones. Once the computed root, count, footer and end of input all match, the reader calls `sink.commit(summary)`. On failure it calls `sink.rollback()`. If rollback also fails, an `AggregateError` carries both errors. Use a transaction or temporary file with atomic publication. The host handles recovery if the process exits before rollback.

The reader checks each chunk against `maxInFlightBytes` and each declared frame length against `maxRecordBytes` before copying or allocating. For large files, choose a bounded chunk size. You can cap total work with `maxArchiveBytes` and `maxArchiveRecords`. Both take nonnegative bigint values and default to the maximum unsigned 64-bit value. The byte count includes the header, length prefixes and footer.

### THAR version 1

All integer fields use little-endian encoding. The context is the exact compact ASCII array hashed for the THMR v1 context. A reader regenerates those bytes from its local options and compares them directly.

| Field | Encoding |
| --- | --- |
| Magic | Four ASCII bytes `THAR` |
| Archive version, codec, record version, tree version | Four bytes `01 00 01 01` for raw or `01 01 01 01` for prefix compression |
| Context | u16 byte length followed by the THMR context bytes |
| Records | Nonzero u32 decoded frame length followed by the raw THRC v1 frame or the compressed fields below |
| End marker | Zero u32 |
| Count | u64 number of frames |
| Root | 32 raw bytes of the ordered THMR v1 SHA-256 root, then EOF |

The reader rejects unknown versions and codecs, invalid frames, reordered or duplicate records, truncation and trailing bytes. A mismatched commitment raises `ARCHIVE_INTEGRITY_MISMATCH`. A successful result reports `archiveIntegrity: "matched"` for this archive. It leaves transaction verification results unchanged. A matching root alone cannot establish historical completeness, signature validity or payment eligibility.

### Compress an archive

Pass `compression: "prefix-rle"` to `encodeHistoricalArchive` for codec 1. Use `"none"` for codec 0. Readers accept either codec when the option is absent. Set it explicitly on the reader to require that format. Both codecs commit to the original THRC bytes, so changing compression preserves record identities, Merkle proofs and checkpoint roots.

Codec 1 writes two more little-endian u32 values after each decoded frame length. The first counts bytes copied from the preceding decoded frame. The second gives the stored suffix length. The suffix immediately follows these fields.

1. Copy the longest common prefix, up to 256 bytes. The first record has no prefix.
2. Walk the suffix from left to right. For a run of 3 to 128 equal bytes, write the control byte `257 - count` followed by the repeated value. Split longer runs at 128 and apply the same rule to the remainder.
3. Otherwise collect up to 128 literal bytes, stopping before the next run of at least three. Write `count - 1` followed by the literals. Control bytes 128 and 255 are invalid.
4. Store the original suffix whenever packet encoding would be as long or longer. An exact match between the stored and decoded suffix lengths selects this raw form. The reader rejects alternative encodings of the same frame.

Repeated identities and metadata can compress well. Already compact or high-entropy inputs can grow because of the two extra lengths. Choose the codec before writing the first frame.

`maxArchiveBytes` limits wire bytes. `maxDecodedArchiveBytes` limits the equivalent raw archive, including framing, and defaults to `maxArchiveBytes`. Set both explicitly when the decoded budget is larger. `decodeHistoricalArchive` also applies `maxBatchBytes` to both forms. The reader checks the decoded size against `maxRecordBytes` and requires `decodedLength <= maxExpansionRatio * (storedSuffixLength + 8)` before reading the payload. The ratio is an integer from 1 to 64 and defaults to 64. A tighter limit can reject a valid archive. It never changes the encoded bytes.

### Resume interrupted compression

Use `compressHistoricalArchive` when the source can seek by record index and you have an independently trusted root. The SQLite adapter uses the same durability settings as the verification checkpoint store.

```ts
import {
  compressHistoricalArchive, createSqliteCompressionStore,
  type ArchiveOptions, type CheckpointDatabase, type CompressionSource, type MerkleRoot,
} from "@typehelm/history";

export async function* resumeExport(
  db: CheckpointDatabase,
  readFrom: CompressionSource,
  pinned: MerkleRoot,
  options: ArchiveOptions,
) {
  const store = createSqliteCompressionStore(db);
  const archive = await compressHistoricalArchive(readFrom, pinned, options, store);
  yield* archive.open();
}
```

The store saves one compressed frame and its SHA-256 checksum per transaction. The first missing ordinal is the resume cursor. After a crash or lost acknowledgement, call the same function with the same store, options and pin. Recovery reads the saved prefix locally, checks the frames and rebuilds the Merkle frontier. It calls `readFrom(nextIndex)` for the first unsaved record **inclusive**. This index counts archive records, even when their manifest positions are sparse. A completed nonempty archive needs no source reads.

Recovery time grows with the saved prefix. The package keeps one frame, a 256-byte prefix and the Merkle frontier in memory, plus bounded working buffers. It saves the final frame only after EOF and a matching root. A custom `CompressionStore` must atomically append immutable parts in order, enforce the read cap before loading a blob, and accept an existing ordinal only for an identical retry.

Keep the store open throughout export. Each `archive.open()` starts at the header and checks the saved parts again before emitting the footer. Write to a fresh temporary destination and publish it after the iterator finishes. If an export is interrupted, restart the export from byte zero. Missing or corrupt saved parts stop recovery. Rebuild from a trusted source into a fresh store if the saved prefix cannot be trusted.

## Transfer several archives together

Use the [v1 catalog](schemas/v1/archive-catalog.json) to describe a sequence of existing THAR files. Give every part the same tree ID, scope and manifest. Keep the records in canonical order across file boundaries. Parts can use different codecs.

| File | Contents |
| --- | --- |
| `catalog.json` | The exact compact JSON bytes returned by `createArchiveCatalog` |
| `manifest.json` | An inline manifest |
| `indexes/index.json` | The paged index, when using pages instead of an inline manifest |
| `indexes/<sha256>.json` | Each page and directory object under the digest supplied by `writePagedManifest` |
| `archives/part-000001.thar` | The first archive, followed by `part-000002.thar` and so on |

The producer reads the existing files through `ArchiveBundleSource`. Its `readFile` method must enforce the supplied byte cap before allocating metadata. Its `openPart` method starts numbering parts at zero. The observer's [local adapter](../observer/src/bundle.ts) reads regular files and rejects symlinks and directory junctions.

```ts
import {
  createArchiveCatalog, verifyArchiveBundle, type ArchiveBundleSource, type ReconstructionOptions,
} from "@typehelm/history/reconstruction";

export async function catalogTwoParts(source: ArchiveBundleSource, treeId: string) {
  return createArchiveCatalog(source, { treeId, manifestKind: "inline", partCount: 2 });
}

export async function checkCopy(source: ArchiveBundleSource, pins: ReconstructionOptions) {
  return verifyArchiveBundle(source, pins, {
    maxArchiveBytes: 64n << 20n,
    maxDecodedArchiveBytes: 256n << 20n,
    maxArchiveRecords: 100_000n,
  });
}
```

Write the returned `bytes` to `catalog.json` last. The reader needs an independently trusted catalog SHA-256, normalized manifest digest, global Merkle root and local policy. Never take those pins from the directory being verified. Use `decodeArchiveCatalog` to inspect pinned metadata alone.

The catalog records each part's THMR footer hash as `digest`. The reader checks that hash, the codec, stored and decoded lengths, record count and both sets of boundaries. A part's local leaf ordinal starts at zero. Global ordinals continue across parts. Manifest positions can skip gaps. For example, two archived records at positions 3 and 9 occupy two consecutive ordinals. The reader rebuilds the global root from individual frames and positions. A matching root establishes archive integrity. It cannot establish complete coverage, transaction signatures or execution evidence.

Archive byte and record limits apply to the whole bundle. The reader reserves space for metadata, cached pages and frame buffers before accepting input chunks. For a private import, `reconstructArchiveBundle(source, pins, sink)` stages each record with its global ordinal. It commits once after checking the final root and calls `rollback` on failure. A host that needs crash recovery must keep provisional records private across process restarts.

## Resume an archive import

Use `importHistoricalArchive(source, expectedRoot, options, store, control)` for one THAR file or `importArchiveBundle(source, pins, store, control)` for a catalog. Both functions live in `@typehelm/history/reconstruction`. Keep the trusted root and any bundle pins separate from the source. Give each run its own private `ReconstructionStore`. The [observer adapter](../observer/src/reconstructionState.ts) uses one SQLite database per run.

Set `control.maxBatches` to pause after that many new commits. A `paused` result includes a [checkpoint](schemas/v1/import-checkpoint.json). Call the same function again until it returns `published`, even when the last batch contains the final record. To detect rollback, keep the checkpoint digest separately and pass it as `control.expectedDigest` on the next call. Use `null` to require a fresh store. A checksum stored alongside the data only detects accidental damage.

On restart, the importer checks the saved prefix before reopening a seekable part at its saved offset. Other sources replay from the beginning. Both paths check prior parts and skip duplicate writes. Recovery time grows with the saved prefix. Before publication, the importer reads the staged frames again and compares their Merkle root with the trusted root. A published snapshot still needs separate coverage and transaction checks.

Stream the input in bounded chunks so the reader, decoder and pending batch fit within `maxInFlightBytes`. A custom store must enforce read limits before loading blobs, commit immutable frames and their checkpoint together, and reject a write if the previous digest has changed. Keep staged frames private until the exact saved checkpoint is published atomically.

## Rebuild the global Merkle root

Use `reconstructGlobalMerkle` to replay the original THRC bytes in manifest order. Keep the expected root, policy and manifest digest separate from the frame store. For partition recovery, also keep the digest returned by `commitReconstructionProgress()`. The reader receives a partition ID and an absolute manifest position. It must enforce the byte cap before loading a frame.

```ts
import type { ResolvedCoverage } from "@typehelm/history";
import {
  reconstructGlobalMerkle, createReconstructionProof, type CoordinatorOptions,
  type PartitionFrameReader, type ReconstructionOptions, type SavedGlobalFrontier,
} from "@typehelm/history/reconstruction";

export async function replayWindow(coverage: ResolvedCoverage, partitions: CoordinatorOptions,
  progressDigest: string, readPartitionFrame: PartitionFrameReader,
  pins: ReconstructionOptions, resume?: SavedGlobalFrontier) {
  const source = { coverage, partitions, progressDigest, readPartitionFrame };
  const result = await reconstructGlobalMerkle(source, pins, {
    maxBatches: 10, ...(resume ? { resume } : {}),
  });
  if (result.status === "paused" || result.root.leafCount === 0n) return { result };
  const proof = await createReconstructionProof(source, pins, 0n);
  return { result, proof };
}
```

After a pause, save `result.bytes` atomically and retain `result.checkpoint.digest` separately. Supply both as `{ bytes, digest }` on the next call. For longer runs, `onCheckpoint(checkpoint, bytes)` lets the host persist each batch. Compare the previous digest before replacing an existing checkpoint. A restart rechecks earlier bytes against the saved partition findings and restores the Merkle frontier. The cost of reading the prefix grows with the number of saved records.

For a published import, pass `archive` with the store's `load` and `readFrame` methods in place of `readPartitionFrame`. A catalog pin requires the matching published bundle. You can also pass just `{ archive, coverage }` to check archive integrity. Without partition findings, a restart recomputes the prefix root and the final status can only reach `reconstructed`.

The result is `verified` only when the root matches and every expected position has ready evidence under the pinned policy. A matching sparse archive stays `reconstructed`. An unknown total keeps `expectedRecords` and `remainingRecords` at `null`. For example, records at positions 3 and 9 have global leaf indices 0 and 1. Use the leaf index for `createReconstructionProof`. It makes a fresh pass and returns a standard THMR v1 proof for `verifyMerkleProof`.

## Share a reconstruction receipt

A v1 receipt records what one observer found. Keep the original frames, trusted pins and partition progress available for anyone who needs to reproduce the result. Use a short label for the evidence source. Keep credentials and private paths out of both labels.

```ts
import {
  exportReconstructionReceipt, encodeReconstructionReceipt, verifyReconstructionReceipt,
  type GlobalMerkleSource, type ReconstructionOptions,
} from "@typehelm/history/reconstruction";

export async function shareWindow(source: GlobalMerkleSource, pins: ReconstructionOptions) {
  const receipt = await exportReconstructionReceipt(source, pins, {
    observerRef: "observer:west", evidenceRef: "archive:window-42",
  });
  return encodeReconstructionReceipt(receipt, pins);
}

export async function checkWindow(bytes: Uint8Array, local: GlobalMerkleSource, pins: ReconstructionOptions) {
  const match = await verifyReconstructionReceipt(bytes, pins, local);
  return match.localSummary;
}
```

The verifier supplies its own policy, accepted manifest, root, catalog pin and original frames. For partition evidence, it also supplies its own trusted progress digest. Verification replays the frames from the beginning. It never restores the sender's checkpoint. A `matched` result means the local replay agrees with the claim. Check `localSummary.status` to distinguish `verified`, `reconstructed`, `incomplete` and `disputed`. For example, two observers can agree that one position is disputed.

Use `createReconstructionReceipt` to package a finished result you already have. Use `decodeReconstructionReceipt` to inspect the [v1 format](schemas/v1/reconstruction-receipt.json) and check its encoding and checksums. Preserve the exact compact JSON bytes. The default `maxReceiptBytes` is 256 KiB.

The `commitmentDigest` covers the policy and scope, manifest reference and digest, THMR root, status and counts. The full `digest` also covers the observer and evidence labels, catalog digest and final checkpoint reference. Keep local timings, retries and hardware details in separate logs.

Anyone can create and checksum a receipt. It carries no signature or proof of identity. Neither the receipt nor a match can mark tracker positions ready, establish an entitlement or authorize a payment.

## Compare independent observers

Use `compareReconstructionReceipts` for two receipts or an array of up to 64. It accepts compact bytes and decoded receipts, checks their digests and compares the claims. A `matched` result here means the submissions agree on verified coverage and the historical commitment. Anyone can copy a receipt or change a label. The input count says nothing about how many independent observers took part.

For a closer look, give each side its own trusted pins, evidence and optional receipt. The example reads partition checkpoints first. Set `replay` to check the original frames as well.

```ts
import {
  compareReconstructionReceipts, comparePartitionSummaries, listReconstructionDifferences,
  type ComparisonEvidence, type PartitionSummarySource, type GlobalMerkleSource, type ReceiptInput,
} from "@typehelm/history/reconstruction";

type Observer = ComparisonEvidence<GlobalMerkleSource & PartitionSummarySource>
  & { receipt: ReceiptInput };

export async function compareWindows(left: Observer, right: Observer, replay = false) {
  const claims = await compareReconstructionReceipts(left.receipt, right.receipt);
  const partitions = await comparePartitionSummaries(left, right, { maxDifferences: 20 });
  const frames = replay ? await listReconstructionDifferences(left, right, { maxDifferences: 20 }) : null;
  return { claims, partitions, frames };
}
```

The comparison checks scope, policy and manifest compatibility before aligning positions. It ignores differences in batching, compression, provider labels and restart schedules. Two observers can have the same root and still disagree on execution. A dispute remains visible even if every other submission agrees.

`comparePartitionSummaries` checks each observer's trusted progress digest and rebuilds its pinned root from the saved record digests. `listReconstructionDifferences` checks original frames against the pinned roots. Both align records by absolute manifest position and report each side's local partition and segment when available. For example, two observers missing different records can report the same missing count.

Reports retain the first 64 differing positions by default. Choose `maxDifferences` from 1 to 1,024. The smaller host limit for `maxUnresolvedRanges` also applies. Both readers continue through the final position so a later conflict still affects the result. Check `truncated` and `totalDifferences` before treating the list as exhaustive.

Use `compareReconstructionRoots` for the tree commitments alone. With only roots, receipts or standalone archives without a manifest, the difference report returns `localization: "insufficient-data"` and a null count. An empty list in that case gives no assurance that the positions agree.

## Check input sizes

Choose limits in the host application. Keep them separate from any values supplied by a provider or archive.

```ts
import { assertIdentifierBytes, assertWithinLimit, resolveVerificationLimits } from "@typehelm/history";

const limits = resolveVerificationLimits({ maxBatchRecords: 50 });

export function checkEnvelope(declaredBytes: bigint, identifier: Uint8Array) {
  assertWithinLimit("maxRecordBytes", declaredBytes, limits);
  assertIdentifierBytes(identifier, limits);
}
```

Check declared lengths before allocating. Check decoded bytes again as they arrive. The caller tracks cumulative usage across batches and concurrent reads. These checks alone cannot cap process memory.

| Limit | Default |
| --- | ---: |
| Identifier | 4 KiB |
| Record | 1 MiB |
| Batch | 100 records and 4 MiB |
| In flight | 8 MiB |
| Active partitions | 8 |
| Active segments | 32 |
| Intervals | 65,536 |
| Checkpoint | 1 MiB |
| Concurrent operations | 2 |

Limits must be positive safe integers. An identifier must fit in a record, a record in a batch, and a batch or checkpoint in the in-flight budget. The resolver returns a frozen copy and rejects unknown settings. Counts may be zero. Use `bigint` for counts above the safe integer range.

Catch `HistoryError` and branch on `code`. Invalid settings produce `INVALID_LIMIT`. A malformed count produces `INVALID_RECORD`. An empty identifier or a value other than a byte array produces `INVALID_IDENTITY`. An oversized input produces `LIMIT_EXCEEDED`.

## Interpret the types

`CoverageExpectation` distinguishes an unknown total from a known total of zero. A known total carries a manifest reference. Readers still need to establish whether that manifest is trustworthy. Scope includes the start slot and excludes the end slot.

`VerificationResult` reports a single record. Its `coverage` and `archiveIntegrity` fields stay unknown until separate checks establish those properties. The reader snapshots the execution outcome and returns a fresh copy of the transaction bytes on each access. Keep the provider metadata unchanged for later inspection.

## Run the checks

For a fresh observer, follow the [reconstruction guide](../../docs/historical-reconstruction.md) and [format reference](../../docs/historical-formats.md). Run `pnpm history:examples:p2` for the offline restart and observer comparison examples. Run `pnpm history:integration:p2` to reproduce the [P2 acceptance scenarios](P2-AUDIT.md).

From the repository root, run `pnpm history:lint` and `pnpm history:test`. The test suite builds the package and checks its tarball in an offline consumer with no other packages installed. Run `pnpm history:package` for the isolation checks alone.

Run `pnpm history:integration` to check the six P1 scenarios, including checkpoint recovery with 10,000 scattered gaps. The same tests run in `pnpm history:audit`. See the [P1 audit](./P1-AUDIT.md) for the fixture sizes, test limits and wider regression results.

Run `pnpm history:bench` for a short local benchmark. [Benchmark workloads and results](./BENCHMARKS.md) covers the million-record signature run, the coverage matrix, the 300 million position sweep and SQLite recovery.
