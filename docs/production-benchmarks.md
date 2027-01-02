# Production execution measurements

## Controlled compute comparison

The [earlier measurements](execution-benchmarks.md) flagged four comparisons above 5%. Those runs used different accounts. The controlled run uses the same deployed program, account state, authority, PDA bumps, proof instructions, sponsor and blockhash for each SDK. It compares the prepared and signed bytes before consumption, simulates each packet with signature verification and checks the candidate's landed CU. Only the candidate submits the claim.

Run `pnpm bench:controlled --allow-v0-only` with Agave 3.1.10 first on PATH and `pnpm bench:controlled` with 4.5.2. Each invocation starts three disposable loopback ledgers. Use the locally retained P1.13 and P2.14 archives at `target/p1-13/typehelm-cli-0.60.0.tgz` and `target/p2-14-e63fb1/typehelm-cli-0.60.0.tgz`. The runner verifies both SHA-256 digests before loading their transaction modules.

A paired increase above 5% stops the comparison. The full workload also checks the P1 packet lengths, signer and transaction counts, fees, refunds and competing claims. The comparison isolates transaction preparation and signing with one current binary and a shared instruction plan. It cannot reconstruct lost account inputs from older runs or attribute a compiler change.

Across three completed runs per release, all 27 matched comparisons produced identical signed bytes and CU in the three SDKs. This includes the four routes flagged earlier. For example, the three v0 F1 samples on 3.1.10 used 5,611, 6,269 and 5,934 CU as the accounts changed. Each SDK agreed within each sample. Two additional 4.5.2 attempts expired before a v1 confirmation and were excluded from the completed measurements. Investigate delivery reliability separately from compute cost.

## Local storage and execution

Run `pnpm bench:production` after building. A Windows Node 24 sample observed the following recovery times in milliseconds across 1,080 reads per driver.

| Driver | p50 | p95 | p99 |
| --- | ---: | ---: | ---: |
| Memory | 0.120 | 0.197 | 0.244 |
| SQLite | 0.171 | 0.250 | 0.315 |
| IndexedDB via fake-indexeddb | 0.168 | 0.265 | 0.344 |

Two worker threads contested a SQLite lease 50 times. Each round admitted one owner. The p99 round took 18.96 ms. The runner bounds the whole contest at 30 seconds.

Across 100 local executions per version and driver, median v0 latency was 14.49 ms in memory and 16.40 ms with SQLite. Median v1 latency was 14.61 ms and 16.40 ms respectively. Each operation verified one delivery and one effect check against a simulated RPC. Peak sampled RSS increased by about 120 MiB across 400 executions, below the local 256 MiB growth limit. These are host samples. They exclude real wallet delays and network latency.
