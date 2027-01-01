# Historical verification scale audit

The largest completed signed storage run is 10 million records. The 300 million position tests below measure coverage. Full storage qualification at 300 million remains open.

## What passed

| Area | Evidence |
| --- | --- |
| Resource limits and paged storage | The history suite exercises page limits, generation checks, corrupted pages, missing indexes and duplicate identities. |
| Observer recovery | SQLite v3 tests interrupt publication, reopen the same state and check chunk integrity and duplicate handling. The v1 scan and v2 bundle workflows retain their defaults. |
| Trusted restart | The seekable import tests pause at 10%, 50%, 90% and 99%. With a one-record seal the reader checks the previous ordinal and the remaining suffix. An untrusted replay scans the prefix. |
| Compression | Raw and prefix-RLE archives reconstruct the same canonical tree. The adaptive writer chooses the smaller bounded batch encoding. The experimental Zstd transport has separate size, window and expansion checks. |
| Evidence | Offline reconstruction stays incomplete. Simulated independent providers can agree or disagree. A conflicting report stays blocked through receipt replay. |
| Interoperability | Rust reads the v1 goldens, checks transaction signatures and independently generates signed archives and expected roots. TypeScript checks Rust output against its own canonical bytes. |

## Stored records

The runs used Windows x64, Node 24.14.1 and an AMD Ryzen 9 7900X. Each stage generated signed synthetic transactions, stopped a writer during publication and restarted in reverse part order. Fresh processes verified the retained files with two simulated evidence providers. The Rust generator separately rebuilt the expected roots from the public seed. The sources share fixture data, so these figures say nothing about the independence or latency of real RPC providers.

| Records | Parts | Workers | Stored bytes | Peak RSS of one worker | Elapsed | Records/s |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1,000,000 | 977 | 6 | 303,695,335 | 272,781,312 | 281.94 s | 3,547 |
| 5,000,000 | 4,883 | 8 | 1,518,813,104 | 332,406,784 | 577.22 s | 8,662 |
| 10,000,000 | 9,766 | 8 | 3,039,166,674 | 326,402,048 | 1,030.17 s | 9,707 |

All three archive roots matched the roots generated independently in Rust. The 10M run began before the Rust generator was available, so the worker recorded `externalRootMatched: false` at startup. A separate pass reread every retained file, checked its digest and the descriptor chain, recomputed the aggregate tree and compared it with the Rust pin.

Stored bytes include archive parts and their descriptors. Rounded allocation was 309,916,160, 1,549,939,200 and 3,099,898,368 bytes respectively. These runs use the archive harness. A separate CLI test covers SQLite persistence, so include the observer's database, chunks and finding pages when sizing an actual deployment. The peak column reports the largest worker high-water mark. It cannot establish aggregate RAM use.

The first run replayed 488 already committed parts. The next two runs each replayed 12 parts after an earlier interruption. The worker count also changed. The timings cover generation, storage and cold verification. They exclude the separate Rust pass. A sustained 10,000 transactions per second with live provider evidence remains unproven.

## Coverage and resource measurements

The short matrix covered all four patterns at 25% missing over one million positions, ten partitions and five RAM profiles. The following two larger runs used the 128 MiB profile and a bounded V8 heap.

| Positions | Missing pattern | Partitions | Missing | Segment payload bytes | Peak RSS bytes |
| ---: | --- | ---: | ---: | ---: | ---: |
| 300,000,000 | Fragmented, 25% | 100 | 75,000,000 | 37,504,600 | 60,260,352 |
| 300,000,000 | Continuous, 90% | 1 | 270,000,000 | 66,378 | 83,042,304 |

The first fragmented run exceeded its RSS ceiling. Counting decimal digits directly removed per-run JSON allocations. The rerun also capped V8 old space at 40 MiB and semi-space at 2 MiB. The counts above come from actual position iteration. The harness generates 840 scenarios for each RAM profile. Only a subset has been measured.

A separate 12-part run timed 12,288 signed records with coverage updates and a filesystem checkpoint. Median elapsed time per 1,024-record part was 399.3 ms and p95 was 544.8 ms. The average rate was 2,371 records/s in that single process. Other benchmark workers were active on the same host.

## Observer storage

The reconstruction benchmark imported 2,001 signed records in batches of up to 250, restarted after the first batch and checked the receipt. At the 256 MiB profile, v2 used 1,667,072 bytes of state after a WAL checkpoint. V3 used a 765,952-byte database and 778,569 bytes of frame chunks, a total of 1,544,521 bytes. Peak WAL lengths were 2,294,872 and 1,108,312 bytes respectively. The runs generated separate keys and used the benchmark's signature-only policy. The external archive and manifest pages are additional costs in both layouts.

## Optional dependencies

The isolated lab compared 50 rounds with 14,564 final offsets per segment. Packed storage used 8,192 bytes. Native and WASM Roaring each used 8,208 portable bytes. The native set operations took 0.67 ms in total, compared with 13.71 ms for packed and 8.73 ms for WASM. Native initialization took 66.36 ms. The external memory counter grew by about 20 MiB in the WASM process. This workload favors the existing packed representation for size and startup and native Roaring for repeated set operations.

Zstd reduced a 398,545-byte synthetic raw archive to a 73,515-byte transport envelope. Both codecs remain in the isolated lab. The production package has no new runtime dependency.

## Regression results

The focused regression run passed 1,808 history tests, 148 observer tests, 253 transaction and release checks and 121 inspection tests. All 22 golden binaries matched. Type checking, package isolation, P1 through P3 integrations, examples, Rust tests, Clippy and the eight optional lab tests passed. The integration and package checks overlap the main suites. The full repository suite and live RPC providers were outside this run.

## Remaining qualification

The 50M, 100M and 300M retained stages are manual jobs. The local disk estimate for all three together is about 130 GiB using the 5M allocation rate. Measure free space again before starting. The tests cover forced process exits. Physical power loss and live archival RPC behavior remain untested.

See [scale commands](../../docs/historical-scale.md), [storage and trust assumptions](../../docs/historical-storage.md) and [cross-language checks](../../docs/historical-interoperability.md).
