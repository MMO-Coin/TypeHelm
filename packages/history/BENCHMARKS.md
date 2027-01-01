# Historical verification benchmarks

Use the [scale guide](../../docs/historical-scale.md) for the position matrix and the signed storage campaign. The [P3 audit](P3-AUDIT.md) separates measured results from capacity estimates.

Run `pnpm history:bench` from the repository root. It builds the package and runs three short workloads in separate Node processes. Each prints a JSON summary to stdout. Progress and SQLite warnings go to stderr. All inputs are synthetic. The benchmarks need no RPC credentials, network access or external database.

## Repeat the larger runs

The following PowerShell commands use the same 128 MiB RSS threshold as the measurements below. The individual commands use the last build in `dist`.

```powershell
pnpm history:build
$env:HISTORY_RSS_MIB = "128"
pnpm --filter @typehelm/history bench:signed 1000000
pnpm --filter @typehelm/history bench:coverage matrix
pnpm --filter @typehelm/history bench:coverage sweep
pnpm --filter @typehelm/history bench:recovery 65537
```

Append `--details` to the matrix command for one JSON line per case before the summary. Use a fresh process for each measurement. Other jobs on the same machine can affect timings.

## Local measurements

Windows x64, Node 24.14.1, one run per workload. Each command set V8 old space to 64 MiB and semi-space to 4 MiB. V8 reported a 76 MiB heap limit.

| Workload | Elapsed | CPU time | Peak RSS | Highest sampled heap |
| --- | ---: | ---: | ---: | ---: |
| 1,000,000 signed records | 162.913 s | 290.000 s | 84.13 MiB | 17.33 MiB |
| 840 coverage cases | 53.476 s | 57.484 s | 81.66 MiB | 20.82 MiB |
| 300,000,000 position sweep | 1.841 s | 1.953 s | 71.30 MiB | 13.65 MiB |
| 65,537 records through recovery and archive reconstruction | 27.548 s | 30.125 s | 80.09 MiB | 17.38 MiB |

RSS includes native allocations and the JavaScript heap. The runner checks the process high-water mark at sample points and on completion. It fails above `HISTORY_RSS_MIB`, which defaults to 256 and accepts whole numbers from 1 to 2048. This check detects an overrun after allocation. It cannot enforce an OS memory limit. The heap and array buffer samples can miss short-lived allocations. CPU time sums user and system time across threads. It can exceed elapsed time.

### Signed transactions

The generator signs a distinct legacy transaction for each ordinal with a temporary Ed25519 key. Two local RPC clients read the same fixture through separate readers. The default verification policy checks every signature, identity, inclusion, execution and source agreement. The runner checks order, batch bounds and the exact count of ready records. It processed 7,813 batches and 15,626 block requests. The first batch took 39 ms.

Throughput was 6,138 records per second including generation and signing. The raw transactions occupied 174,000,000 bytes. Canonical frames totaled 385,596,160 bytes including identities and framing. The largest batch held 49,408 frame bytes. The runner kept one 128-transaction block at a time. Network latency, real provider independence and sustained live throughput remain unmeasured.

### Coverage

Each matrix case uses 10,000 equal-sized blocks with known cardinality. It validates count-only manifests in windows of up to 500 blocks, resolves each window and checks all interval boundaries and missing counts. It processes partitions sequentially. The matrix covered 8,400,000 block mappings in 1,871,520 manifests.

| Variable | Values |
| --- | --- |
| Positions in millions | 1, 5, 10, 50, 100, 300 |
| Missing percentage | 1, 5, 10, 25, 50, 75, 90 |
| Gap placement | Continuous, seeded shuffle, mixed, evenly fragmented |
| Partitions | 1, 10, 100, 1,000, 10,000 |

Serialized manifest JSON ranged from 1,639,485 to 5,675,747 bytes per case. The largest window used 135,306 bytes. These counts exclude transaction payloads and exact identity lists.

The separate sweep expands one 300 million position case into a reusable 8,192-byte scratch bitmap. It checks each bit against an independent rule that marks every fourth block missing. It checked 4,578 pages including the partial tail and found exactly 75,000,000 missing positions. The bitmap exists only in the benchmark. This run measures position handling and performs no signature checks.

### Restart and archive integrity

The recovery run closed SQLite after 32,896 records and reopened it in the same process. With WAL and FULL synchronization, replay checked 128 records before the next new batch committed. The first commit took 61 ms. Reopening through the first new commit took 43 ms. The largest checkpoint was 1,352 bytes. The database, WAL and shared memory files together peaked at 4,271,728 sampled bytes. SQLite stored a batch summary and the current checkpoint, so this figure excludes full observer findings.

The input uses an unsupported transaction version. Every record must remain blocked. The benchmark rebuilt a compressed archive from the original rows and checked its root against the resumed frontier. The 16,777,472 bytes of deliberately repetitive payload became 26,633,366 canonical frame bytes. The archive used 3,214,841 bytes including 786,444 bytes of per-record headers. This compression ratio depends on the fixture. The runner deletes its temporary directory on exit.

## Reconstruction and recovery

Run `pnpm --filter @typehelm/history bench:reconstruction` from the repository root. It builds history and the observer, then starts a fresh Node process for each P1 streaming profile. Each process signs 2,001 synthetic transactions, writes a compressed archive and a paged manifest, and closes SQLite after the first import batch. It reopens the database, finishes the import, checks signatures in two sequential partitions and verifies the exported receipt against the original root. The run uses local data and skips RPC inclusion and execution checks.

Each JSON line reports the profile's batch and buffer limits alongside observed memory and storage use. RSS covers the whole process, including fixture generation. The in-flight budget applies to SDK buffers. Heap, external memory and array buffers are samples taken during import and verification. Node includes array buffers in external memory. The host keeps the encoded index objects in memory, while the active page count tracks the decoder cache.

`restartMs` measures the time from reopening SQLite through the first new import commit. `replayRecords` counts saved frames read before that commit. The final integrity pass reads the entire archive separately. The runner disables SQLite's automatic WAL checkpoints, samples WAL size after commits and measures the database after flushing the WAL.

One local run on Windows x64 with Node 24.14.1 produced these results. Each process used 64 MiB of V8 old space and 4 MiB of semi-space. Timing varies with machine load.

| Profile (MiB) | In-flight budget (MiB) | Records replayed | Restart (ms) | Peak RSS (MiB) | Sampled heap peak (MiB) |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 128 | 8 | 100 | 172 | 96.73 | 19.39 |
| 256 | 16 | 250 | 267 | 98.03 | 19.43 |
| 512 | 32 | 500 | 413 | 95.53 | 18.82 |
| 1,024 | 64 | 1,000 | 668 | 101.28 | 17.62 |
| 2,048 | 128 | 2,000 | 1,005 | 100.22 | 22.13 |

## Capacity estimates

For a backlog of 300 million records, divide the count by sustained records per second. At 100 records/s the estimate is 34.72 days. At 1,000 it is 3.47 days. At 10,000 it is 8.33 hours. These estimates assume no new arrivals, retries, provider stalls or downtime. The signed benchmark does not establish a production processing rate.

## Regression checks

Run `pnpm history:integration:p2` to check reconstruction across different codecs and partition layouts. The [P2 audit](P2-AUDIT.md) records which cases process signed transactions and which sample logical positions. These tests check recovery and equivalence without imposing a throughput target.

`pnpm history:test` runs seeded corruption and truncation cases for both archive codecs, interrupted checkpoint writes with lost acknowledgements, late duplicates, oversized declarations, position overflow and small-heap child processes. An intentionally low RSS threshold checks that the runner exits with an error. `pnpm observer:test` covers process termination and malformed or oversized minority RPC replies. The tests assert outcomes and limits without a machine-specific speed threshold.
