# Track historical coverage

For a mixed backlog, pass `"adaptive"` as the third argument to `CoveragePartitions.update`. `coverageCost` compares interval, sparse and bitmap sizes on each segment. The cache keeps the current representation when switching would save at most one eighth of its size. The persisted choice depends on the missing positions and limits. This changes only the retrieval backlog. See the [coverage measurements](historical-scale.md).

Use `@typehelm/history/coverage` to track one accepted history window in memory. Run `pnpm history:examples` in a source checkout to see the [provider example](https://github.com/MMO-Coin/TypeHelm/blob/main/packages/observer/examples/providers.ts) process three signed transactions. One dissenting reader leaves the second record retrieved, disputed and blocked at the same time.

## Read the three layers

| Layer | Values | Meaning |
| --- | --- | --- |
| Slot availability | `unknown`, `unavailable`, `skipped`, `verified-empty`, `available` | What the accepted manifest established about history at the start of the scan |
| Record verification | `missing`, `retrieved`, `verified`, `disputed` | The strongest finding for one expected position, with disputes taking precedence |
| Processing dependency | `ready`, `blocked` | Whether the selected policy and local holds allow the application to use that record |

`getCoverageStatus(tracker, { slot })` reads the original slot availability. A manifest range marked `missing` reserves known records and maps to `unavailable` for this lookup. Retrieval does not rewrite that snapshot. Slots marked `skipped` or `verified-empty` have no record positions.

`getCoverageStatus(tracker, { manifestRef, position })` reads all three layers for a zero-based bigint position. The separate `retrieved` flag remains true after verification or a dispute. A count-only block reserves positions, but retrieval needs the complete ordered identity index for that block. Positions beyond an unresolved range stay unknown.

## Update a window

1. Call `createCoverage(expected, { providerSet })` with the result of `resolveExpectedCoverage` after authenticating the manifest. The default policy requires signatures, inclusion, successful execution and independent agreement. Supply a host `policy` to choose different requirements. A `trustedReaders` map can replace the provider set. The tracker snapshots the map.
2. Await `markRetrieved(tracker, record)` for a record or canonical THRC frame. It checks the identity against the index and returns a frozen position claim. It retains a SHA-256 digest of the original frame, including optional metadata. Keep the source bytes in your own store.
3. Verify with `tracker.policy` and `tracker.expected`. For a single record pass `position: { coverage: tracker.expected, claim }`. For a stream pass `coverage: tracker.expected` and include the observations on each item. The tracker supplies its pinned readers. See the [single-record example](https://github.com/MMO-Coin/TypeHelm/blob/main/packages/history/README.md#track-coverage-in-memory).
4. Pass the original result to `applyVerificationResult(tracker, claim, result)`. A copied report, a result from another tracker or a mismatched claim cannot advance progress. After a restart, restore an authenticated partition checkpoint or reverify saved bytes. The live association between a report and its original inputs stays in memory.

An exact replay leaves counts unchanged. Insufficient evidence can improve after another read. Conflicting frames at the same position, conflicting execution outcomes and disputed reports keep that record blocked. `markDisputed(tracker, claim)` records an explicit dispute. `markBlocked(tracker, claim)` places a local hold while preserving any successful verification. Both operations require a retrieved record. A later successful replay cannot clear a dispute or a hold. Start a fresh tracker after resolving the reason for the block.

## Find missing intervals

Call `getMissingIntervals(tracker)` to find positions that still need retrieval. The snapshot uses the accepted manifest's limits. It sorts the retrieved positions and records the gaps between them. A window of 300 million records with no retrievals takes one interval. If the manifest leaves the total unknown, the call raises `MISSING_EVIDENCE`. Use `getCoverageSummary` to inspect the known counts in that case.

The snapshot is independent of the tracker. You can change it to plan work without marking anything retrieved or verified. Take a fresh snapshot after a retrieval batch. Once a record arrives, it leaves the retrieval backlog even if the verifier disputes it.

Use `new MissingIntervals()` to start an empty set. Bounds are bigint positions. Each interval includes its start and excludes its end. The final position is `2n ** 64n - 1n`, so the last interval can end at `2n ** 64n`.

| Call | Missing positions | Count |
| --- | --- | ---: |
| `addRange(100n, 200n)` | [100, 200) | 100 |
| `addRange(200n, 300n)` | [100, 300) | 200 |
| `removeRange(150n, 250n)` | [100, 150), [250, 300) | 100 |
| `removeRange(100n, 300n)` | None | 0 |

Adding a range merges overlaps and adjacent intervals. Empty updates and repeated operations leave the result unchanged. Use `contains(position)` for a single lookup, `size` for the number of intervals and `count()` for the number of positions.

`a.intersection(b)` returns positions in both sets. `a.difference(b)` returns positions in `a` that are absent from `b`. Both results inherit the limits of `a` and leave the inputs unchanged. Compare sets only when they share the same manifest and position mapping. See the [archive read example](https://github.com/MMO-Coin/TypeHelm/blob/main/packages/history/README.md#find-records-to-fetch).

`iterate(batchSize)` yields frozen batches of `{ start, endExclusive }` in ascending order. The default and maximum batch size is `maxBatchRecords` (100 by default). This bounds the number of ranges per batch. A single range may still cover millions of positions. Restart the iterator if you change the set between batches. The next read would otherwise raise `CONFLICTING_EVIDENCE`.

`maxIntervals` defaults to 65,536. An update that would exceed this limit raises `LIMIT_EXCEEDED` and leaves the set intact. A split can increase the interval count even when fewer positions remain.

### Save a list of ranges

`JSON.stringify(gaps)` writes decimal string pairs such as `[["100","150"],["250","300"]]`. Restore them with `MissingIntervals.fromJSON(JSON.parse(text), limits)`. Bound the input size before parsing. The importer checks the interval count before reading the pairs and rejects empty ranges, overlaps, adjacency, unsorted pairs and noncanonical numbers. Save the manifest reference separately. The list contains only positions and cannot authorize a verification update.

## Read a packed bitmap

`getMissingBitmap(tracker, segmentIndex)` returns a snapshot for a single segment. A set bit means that position still needs retrieval. A clear bit says nothing about verification. A disputed record may already have arrived. Changing a snapshot leaves the tracker untouched.

The segment index is a zero-based bigint. Each full segment holds 65,536 positions in 8,192 bytes. The final segment ends at the manifest's expected record count. For example, a window of 65,538 records has two segments.

| Manifest position | Segment index | Local offset |
| ---: | ---: | ---: |
| 65,535 | 0n | 65,535 |
| 65,536 | 1n | 0 |
| 65,537 | 1n | 1 |

The second snapshot in this example has `validPositions === 2`. If both records are missing, its only byte is `0x03`. A window with zero records has no segments. Requesting a segment outside the window raises `INVALID_RECORD`. An unknown total raises `MISSING_EVIDENCE`.

### Work with local offsets

Use `new PackedBitmap()` for a full, clear bitmap or pass a valid position count from 0 through 65,536. All offsets are integer numbers local to that bitmap. Split updates that cross a segment boundary. For example, to set positions 65,535 through 65,537, call `first.add(65535)` and `second.addRange(0, 2)`.

- `has(i)`, `add(i)` and `remove(i)` read, set and clear a bit. Repeating an update leaves the count unchanged.
- `addRange(start, endExclusive)` and `removeRange(start, endExclusive)` use half-open bounds. An empty range does nothing. Both methods check the entire range before writing.
- `count()` returns the number of set bits. `iterate()` takes a copy on the first read and yields set offsets in ascending order.
- `union(other)`, `intersection(other)` and `difference(other)` return new bitmaps. Both operands must have the same valid position count. Check that they refer to the same manifest and segment before combining them.

### Save packed bytes

`toBytes()` returns a copy in ascending byte order. Within each byte, offsets run from the least significant bit to the most significant bit. Offset `i` uses byte `Math.floor(i / 8)` and mask `1 << (i % 8)`. For example, offsets 0, 7 and 8 in a nine-position bitmap produce `[0x81, 0x01]`.

Keep the manifest reference, segment index and valid position count alongside the bytes. Restore with `PackedBitmap.fromBytes(bytes, validPositions)`. The importer copies exactly `Math.ceil(validPositions / 8)` bytes and rejects any other length or nonzero unused high bits in the last byte.

## Partition the retrieval backlog

Use `new CoveragePartitions(tracker.expected, count, { store, limits })` from `@typehelm/history/coverage`. The layout requires an accepted manifest with a known total. Choose 1 to 10,000 partitions. The constructor computes boundaries on demand. It allocates no segment payloads.

Positions stay in manifest order. Each partition gets the same number of positions, with one extra in each of the first partitions until the remainder runs out. For 11 positions and four partitions the counts are 3, 3, 3 and 2. If the count exceeds the number of positions, trailing partitions have zero segments.

Call `layout.partition(id)` for the absolute start, record count and segment count. Pass the claim from `markRetrieved` to `layout.locate(claim)` to get a numeric partition ID, a bigint segment index and a numeric offset. All three start at zero. Each partition starts its own sequence of 65,536-position segments. A partial segment ends at the partition boundary. The window-wide index used by `getMissingBitmap` can differ from this local index.

Use `await layout.read(partitionId, segmentIndex)` to retrieve an immutable segment. Its `startPosition + BigInt(offset)` always gives the original manifest position. Metadata includes the manifest reference, partition count and ID, segment index, absolute start, valid position count, representation, missing count (`cardinality`) and generation. Repacking leaves the position mapping and canonical record identities intact.

### Choose how to store missing positions

A new segment starts at generation zero with one interval covering all valid positions. The layout tracks retrievals independently of the verifier. When starting from a tracker that already contains records, replay its retrievals or restore a matching store.

| Representation | Payload | When to use it |
| --- | --- | --- |
| `empty` | `null` | Every record in this segment has arrived |
| `interval` | Ordered pairs of decimal strings | Long runs of missing positions |
| `sparse` | Strictly increasing local offsets in a `Uint16Array` | A few scattered gaps |
| `bitmap` | Packed bytes in a `Uint8Array` | Dense or fragmented gaps |

Use `segment.has(offset)` and `segment.iterate()` to read the missing offsets. Edit a copy from `segment.toBitmap()` and pass it to `layout.update(segment, copy, format)`. The default format is `bitmap`. An empty result always drops the payload. To change only the format, use `layout.repack(segment, format)`. Interval conversions respect `maxIntervals`. If a conversion fails, the previous view stays current.

Both methods return the current view. Keep it for the next edit or commit. A change in positions or representation advances the generation. Replaying an identical update leaves it unchanged. A stale, evicted or busy view raises `STALE_CHECKPOINT`. See the [retrieval example](https://github.com/MMO-Coin/TypeHelm/blob/main/packages/history/README.md#split-the-retrieval-backlog).

### Cache and commit behavior

`layout.stats()` reports active partitions, resident segments and dirty segments. The cache uses the manifest's limits unless you supply a separate limits profile. The defaults are eight active partitions and 32 resident segments across the entire layout. Reads and writes refresh recency. When the cache fills it evicts the least recently used eligible segment or whole partition. Pending reads, pending commits and uncommitted edits stay resident. If no eligible entry exists the request fails with `LIMIT_EXCEEDED`. Commit dirty work or wait for pending operations before retrying. References retained by your application live outside the cache budget.

The optional `SegmentStore` belongs to the host. Without one, edits live in memory and remain pinned. For persistent use, scope storage to the authenticated manifest and partition layout. Keep one writer per segment or enforce a generation comparison across writers.

1. `load(address)` returns a saved snapshot or `null` for a segment that has never been written. Throw on read failures. The cache checks the address, generation, bounds, payload and cardinality before publishing the view.
2. `await layout.commit(segment)` calls `store.commit(snapshot, expectedGeneration)` with a detached copy and the last durable generation. Compare that generation atomically. Return `"conflict"` for a stale writer and `"committed"` only after durable publication. A rejection, conflict or missing acknowledgement leaves edits pinned.
3. `segment.snapshot()` returns a copy suitable for structured cloning. Preserve bigint and typed array values. The host handles persistent encoding, integrity and recovery. A segment commit covers one retrieval backlog. It grants no verification status and does not commit a verification cursor.

## Budget a chunked read

Choose a starting profile from `streamingProfiles` in `@typehelm/history/recovery`. For example, `streamingProfiles[256]` allows 250 records per batch and 16 MiB in flight. The [chunked read example](https://github.com/MMO-Coin/TypeHelm/blob/main/packages/history/README.md#read-records-split-across-chunks) waits for each batch to finish saving before requesting another.

| Host RAM (MiB) | Records per batch | Batch bytes (MiB) | In-flight bytes (MiB) |
| ---: | ---: | ---: | ---: |
| 128 | 100 | 4 | 8 |
| 256 | 250 | 8 | 16 |
| 512 | 500 | 16 | 32 |
| 1024 | 1,000 | 32 | 64 |
| 2048 | 2,000 | 64 | 128 |

`readHistoricalRecords` reserves one chunk and one maximum-sized record. `verifyHistoricalChunks` also reserves space for the verifier's copy and counts the decoded transaction bytes of supplied RPC blocks once per scan. Set `maxInFlightBytes` high enough for all these reservations. The default chunk cap is the smaller of 1 MiB and the space left after the record and evidence reservations. Set `maxChunkBytes` explicitly if the producer uses larger chunks.

The reader checks each field length against the remaining record budget before allocating its payload. The verifier counts the full encoded frame, including execution metadata, against `maxBatchBytes`. It reduces parallel work when another maximum-sized record would exceed the budget. Changing `maxConcurrency` leaves the batch boundaries intact.

These budgets cover payload bytes in one scan. Allow separate space for producer buffers, parsed RPC metadata, JavaScript objects, retained results and other scans. The table gives initial settings. Actual process memory and throughput depend on the workload.

Pass the same resolved limits to `validateManifest`, `CoveragePartitions` and `MissingIntervals` when using them together. Each component enforces its own cache, interval or checkpoint limits. Reading a batch leaves coverage and durable checkpoints unchanged until the host applies the results and commits them.

## Resume verification at the first gap

`createCoverageCursor(tracker, options)` reads one partition of an accepted manifest with a known total. Import it from `@typehelm/history/recovery`. Set `partitionCount` and `partitionId` to match the retrieval layout. Supply a stable `evidenceRef` for the source snapshot and its provenance. Use 1 to 256 printable ASCII characters without spaces or credentials. The optional `batchSize` defaults to the manifest's `maxBatchRecords` and cannot exceed it.

Suppose positions 0, 1, 3 and 4 are ready in a five-record partition. With a batch size of five the cursor reports the following values.

| Field | Value | Meaning |
| --- | --- | --- |
| `highestObservedPosition` | `4n` | Furthest retrieved position, regardless of verification outcome |
| `verifiedPrefix` | `2n` | Number of consecutive ready records from the partition start |
| `nextPosition` | `2n` | First record that still needs attention |
| `batch.pendingPositions` | `[2n]` | Remaining work in this batch |
| `complete` | `false` | The partition still has a gap |

The cursor uses absolute manifest positions, including in partitions that start above zero. Segment indexes start at zero in each partition. Batch indexes start at zero in each segment. Batches have fixed half-open bounds and stop at the segment or partition end. A batch can start before `nextPosition` if some of its records are ready. Use `pendingPositions` to skip those records. Inspect `getCoverageStatus` to distinguish missing bytes from a dispute or local hold.

Before the first retrieval, `highestObservedPosition` is `null`. When the partition completes, `nextPosition` equals `partitionEndExclusive` and both `segmentIndex` and `batch` are `null`. This also applies to an empty partition. Check `isCoverageComplete(tracker)` for the whole window.

### Check a saved cursor

Save a structured copy of the cursor that preserves bigint values. After a restart, recreate the tracker with the same manifest, policy and readers. Restore the corresponding partition checkpoint or replay the records and evidence, including holds and disputes. Call `resumeCoverageCursor(tracker, options, saved)` to compare the saved fields with a fresh snapshot. A cursor alone cannot establish verification. The [example](https://github.com/MMO-Coin/TypeHelm/blob/main/packages/history/README.md#resume-verification-at-the-first-gap) shows both entry points.

Each retrieval and each change to a record's tracked findings advances the partition generation. Exact retries leave it unchanged. Updates in other partitions have no effect. A late dispute can move `nextPosition` back while the generation increases. After applying new results, call `createCoverageCursor` again. A stale snapshot or a change in that partition during hashing raises `STALE_CHECKPOINT`. If a write raced with creation, take a fresh snapshot once the write finishes.

The version 1 operation ID binds the manifest digest, scope, layout, batch, verification policy, reader configuration, evidence reference and ordered record findings. Use it to recognize a repeated verification snapshot. Authenticate the evidence and saved state separately. Optional `extensions` accept `schemaVersion: 1` with `merkleFrontierRef` and/or `archiveFrameRef`. The host resolves those references. They do not supply proof data.

Creating a cursor scans the tracker's retrieved entries, sorts the positions in the selected partition and lists at most one batch of pending work. It never expands an entire missing range. The cursor remains separate from the [stream checkpoint](historical-verification.md), which tracks input order and replay of a committed batch.

## Save and restore partition coverage

`new CoveragePersistence(tracker, options, store)` uses the same options as `createCoverageCursor`. Each publication saves one complete partition snapshot. The cursor and the ordered retrieval findings share the same checksum and publication boundary. The findings retain frame digests, verification and execution state, holds, disputes and block evidence. Keep the original records and evidence separately.

- `load()` validates stored data and returns the latest valid head or `null` for a new partition. It leaves the tracker unchanged.
- `recover(accept)` recomputes the cursor from saved findings using the live manifest, policy and readers. The host must authenticate the head by returning `true` from `accept`. Recovery installs the findings only in an untouched partition. You can restore other partitions into the same tracker.
- `compareGeneration(head)` checks the publication number and digest. Use `null` to require a new partition. `head.generation` counts publications. `head.cursor.generation` tracks changes to verification findings.
- `begin(head)` checks the predecessor and prepares a bounded update. Call `update.commit()` once to publish it or `update.abort()` to discard it. Aborting leaves live tracker edits intact. A concurrent publication or a change in live findings can make an update stale. A replay of identical progress keeps the existing generation.

An accepted checkpoint restores the tracker and its missing range and bitmap views. Independent `CoveragePartitions` cache edits belong to the separate `SegmentStore` contract. A detached bitmap cannot change verification progress. The earlier stream and compression recovery formats remain independent.

### Choose a store

`createMemoryCoverageStore()` from `@typehelm/history/recovery` keeps two copies per written partition in the current process. A new instance starts empty.

`createFilesystemCoverageStore(directory)` from `@typehelm/history/node` uses synchronous file operations. Give one writer exclusive use of a dedicated local directory. Keep that directory separate for each manifest, layout, policy and evidence context. See the [Node example](https://github.com/MMO-Coin/TypeHelm/blob/main/packages/history/README.md#save-and-restore-one-partition).

The writer alternates between two files per partition. It compares both predecessors, stages the entire snapshot in a temporary file, syncs it, checks its length and bytes against the sealed snapshot, then renames it over the older slot. On platforms other than Windows it also syncs the directory. A crash before rename leaves the previous publication visible. A crash after rename can leave the new generation visible even if the caller missed the acknowledgement. Inspect the head before retrying. The reader ignores temporary files. Process termination tests do not establish power-loss guarantees for a particular operating system or filesystem.

For an application database, implement `CoverageStore.load(partitionId, maxBytes)` and `commit(change)`. Read both slots from one consistent view. Missing slots return `null`. Propagate I/O failures. Check each length before allocating. In a transaction, compare both stored byte sequences with `change.expected`, then replace only `change.slot` with `change.bytes`. Return `"committed"` after durable publication, `"duplicate"` for an identical retry with the same predecessor or `"conflict"` for a stale writer.

### Limits and recovery checks

The [v1 schema](https://github.com/MMO-Coin/TypeHelm/blob/main/packages/history/schemas/v1/checkpoint.json) describes the canonical ASCII JSON envelope. Big integers use decimal strings. Length and SHA-256 cover the payload. The default `maxCheckpointBytes` is 1 MiB per slot. Each snapshot holds the full set of retrieved findings for one partition. Choose enough partitions for the expected number of retrieved records. An oversized write fails before publication.

The reader checks generation order, predecessor digest, exact encoding, positions, evidence fields and cursor context. A torn or checksum-damaged slot can fall back to the other valid copy. Unsupported versions, incompatible contexts, broken lineage or two damaged slots stop recovery. Checksums alone cannot establish authenticity or freshness. Retain the digest independently and reject unexpected rollbacks in the host callback. When only an older trusted generation survives, replay any later records from retained evidence.

## Coordinate partition recovery

Use [the recovery session example](https://github.com/MMO-Coin/TypeHelm/blob/main/packages/history/README.md#recover-one-partition) to process one batch at a time. Import both factories from `@typehelm/history/recovery`. Supply the accepted manifest, cursor settings, provider trust configuration, policy and a coverage store. The default policy requires independent evidence.

`createRecoverySession` requires an empty partition in the store. `resumeRecovery` requires a saved checkpoint and a callback that authenticates its digest. Both use the limits pinned during manifest validation. The host keeps the original evidence, chooses the store namespace and manages its lifetime.

### Read and verify

- `session.processBatch(read)` calls the reader for each unresolved position in the first incomplete cursor batch. Return `null` to leave a position open. The reader can see one record beyond the byte boundary. The next attempt requests that record again if it remains unresolved. Make reads repeatable.
- `session.processBatch(items)` accepts a dense array of records, frames or stream entries in any order within the partition. The whole array must fit the cursor batch size and `maxBatchBytes`. A failed read, invalid frame, mismatched position or cancellation discards the batch. A well-formed record with insufficient evidence gets a blocked finding.
- `session.listMissingRanges()` snapshots half-open ranges for all unresolved positions, including retrieved records under dispute. It sorts ready positions without expanding gaps. Use an explicit batch to revisit an earlier finding or continue beyond a persistent gap.
- `session.getRecoverySummary()` reports live partition counts. `missingRecords` counts records awaiting retrieval. `remainingRecords` counts every position that still lacks a ready finding. `checkpoint` identifies the last durable publication and `dirty` indicates unsaved changes.

### Replay and disputes

Each result carries a verification operation ID derived from the manifest digest, partition layout and ID, policy and canonical record identity. This ID stays stable across retries and batch boundaries. The cursor's operation ID describes an entire snapshot and can change as work progresses.

The session rechecks the evidence. An identical frame that adds no new findings has `duplicate: true` and leaves the generation unchanged. Stronger evidence can make a blocked record ready. A different frame for the same indexed identity or contradictory execution evidence marks the position disputed and can move the cursor back. Check `status` for the final decision across the batch. The individual verification result describes only that attempt. Financial operations require separate application controls.

### Save or stop

Call `session.commitProgress()` to publish the current partition through the coverage store. Only one read or commit can run per session. A stale writer must reopen the partition and authenticate the latest checkpoint before replaying unsaved work. If the store loses an acknowledgement, inspect the durable head before retrying.

Pass `{ abortSignal }` to reads and commits. Forward the signal to the transport so it can release pending requests. Cancellation before publication leaves the previous checkpoint intact. Once the store starts publishing, the session waits for its acknowledgement. After the operation settles, call `session.close()` to release session state. Closing discards unsaved progress and leaves the host's store open.

## Decide whether the scan is complete

When several observers process the same window, compare their [reconstruction receipts](historical-reconstruction.md#compare-the-results). A matching archive root can coexist with missing positions or disputed execution evidence. Check the expected total and ready count under the same policy.

`getCoverageSummary(tracker)` returns a frozen snapshot. All counts use bigint. `slots` counts slots by availability. The other counters refer to records.

- `expectedRecords` is null when any range has unresolved cardinality. `knownRecords` includes every explicit count, even beyond such a range.
- `retrievedRecords` includes verified and disputed records. `missingRecords` counts known positions still awaiting retrieval. The manifest's original missing count remains on `tracker.expected`.
- `verifiedRecords` includes records with a local hold. `disputedRecords` never counts toward verification. `blockedRecords` is the known total minus `readyRecords`.

`isCoverageComplete(tracker)` requires a known total with every expected record ready. An accepted window containing only proven skips or verified empty blocks can complete at zero. An unknown window cannot. Completion applies to the chosen scope and policy. It grants no settlement authority.

The tracker uses the manifest's limits and a sparse map of retrieved positions. A large missing count consumes no per-position storage. The validator caps inline identities at `maxIntervals`. The tracker keeps one entry per retrieved identity and uses Web Crypto for frame digests. Bound concurrent retrievals in the host. Stream checkpoint replay checks the last durable batch only. See the [historical verification guide](historical-verification.md) for persistence and trust boundaries.
