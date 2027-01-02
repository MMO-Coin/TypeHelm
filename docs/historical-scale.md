# Measure historical verification

Run the examples from the repository root. Start with `pnpm observer:build`. All benchmarks here use local synthetic inputs. No service credentials, chain writes or paid infrastructure are required.

## Check capacity

```sh
node packages/observer/dist/bin.js preflight --records 10000000 --directory packages/history --profile 256 --bytes-per-record 540
```

The default estimate allows 540 bytes per generated record and a 1 GiB disk reserve. Measure your own records, indexes, temporary files and WAL before choosing a value. The estimate covers one new stage. Previous stage directories stay on disk. A RAM profile chooses verification limits. The coverage benchmark checks peak process RSS as well.

| Profile in MiB | Records per batch | In-flight MiB |
| ---: | ---: | ---: |
| 128 | 100 | 8 |
| 256 | 250 | 16 |
| 512 | 500 | 32 |
| 1024 | 1000 | 64 |
| 2048 | 2000 | 128 |

## Measure coverage and throughput

```sh
pnpm history:bench:scale reports smoke all
pnpm history:bench:scale runs 780 128
pnpm history:bench:throughput 12
```

Use a fresh output prefix for each scale run. The first command writes `reports.json` and `reports.csv` for four missing patterns under five RAM profiles. The second measures 300 million positions with 25% fragmented gaps over 100 partitions. It generates positions in order and holds one segment at a time. A coverage run never counts as signed history verification.

For the full list, run `node packages/history/bench/scale.mjs unused list`. The zero-based index selects one of 840 configurations. Use `all` in place of the index for the complete matrix. Each combination runs in a separate process and reports the seed, cold wall time, CPU time, peak RSS, payload bytes and actual gap count. The 128 MiB profile also limits the V8 heap. The payload count includes one representation tag per segment and excludes shared address fields.

The throughput command times 1,024-record parts. It reports per-part averages, p50 and p95. The isolated signature measurement repeats that work outside the replay timing. The replay timing includes a filesystem coverage checkpoint. It excludes data generation and network latency.

To measure observer state and WAL growth, run `node packages/history/bench/reconstruction.mjs 256 v2` and repeat with `v3`. Compare `stateBytes` after checkpointing and `peakWalBytes` during the run. The archive remains a separate input.

## Run the signed storage campaign

```sh
pnpm history:qualify packages/history/.qualification 10000000 8
pnpm history:bench:storage packages/history/.qualification/1000000 packages/history/.qualification/5000000 packages/history/.qualification/10000000
```

The first command builds the Rust reference and generates expected roots from a public fixture seed. It runs stages in order up to the requested count. For an existing completed stage it checks the retained file digests, metadata chain, counters, resource report and independent root. To repeat cold verification from scratch, use a new parent directory. An incomplete directory without a final report stops the campaign. Preserve it for diagnosis.

Each new stage interrupts a writer, fills skipped parts in reverse order and records duplicate attempts. The writers keep raw and prefix-RLE parts. Fresh reader processes decode every part, check expected positions, verify signatures and compare two simulated provider groups. The report includes the verified count, aggregate root, elapsed time and each worker's peak RSS. A worker peak is only one process. Filesystem allocation uses reported blocks or sizes rounded to the filesystem block size. The storage command emits CSV for completed stages.

The manual stages retain 50M, 100M and 300M records. Run the following only during a suitable local compute window. On the measured fixture, those three directories together could take about 130 GiB. The campaign checks free space again before each stage.

```sh
pnpm history:qualify packages/history/.qualification 300000000 8
```

Only the full retained run qualifies the 300M storage target. See the [audit](https://github.com/MMO-Coin/TypeHelm/blob/main/packages/history/P3-AUDIT.md) for measured results and the [storage guide](historical-storage.md) for observer operations.
