# Measure MMO execution and recovery

Use Node 24 with the locked dependencies. Build the checkout first. The short tests exercise each state and review change. Use the full runner to count schedules.

```sh
pnpm build
pnpm test:adoption
pnpm qualify:adoption-recovery
pnpm qualify:browser-restarts
pnpm bench:adoption
```

The recovery command needs the same local programs as [production qualification](production-qualification.md). Install the Playwright browsers before the browser run. The benchmark runs a local application fixture and packs the SDK offline. Each command prints its own JSON report. Compare reports from the same host and filesystem.

## What the counts mean

The original suite checks 16 journal states, three interrupted write patterns, six read faults and six prohibited transitions. Each combination runs on v0 and v1 with memory, SQLite and emulated IndexedDB. That yields 10,368 schedules.

The expanded suite repeats the entire fault sequence with one additional change to the reviewed request. It changes the authority, generation, beneficiary, fee payer or fee ceiling. The journal must reject the changed intent before writing. The original record must remain readable and follow its original restart policy. This adds 51,840 schedules. The runner requires all 30 groups to pass and checks the original suite separately. These are deterministic storage and authorization tests. They do not send 62,208 transactions.

The contention test starts independent Node workers with separate SQLite connections. In each of 20 rounds, exactly one worker may hold the lease until every contender has replied. The harness uses a 250 ms busy timeout with two workers and 5 seconds with 8, 16 or 32. The longer wait is local to the benchmark. Record lock timeouts separately from ownership conflicts.

## Browser recovery

Chromium, Firefox and WebKit each run ten fresh profiles per transaction version and interruption point. The test closes the first browser after signing or acceptance and starts another process on the same profile. Signed requests require another review. Accepted requests use the existing signature. Each run must produce one delivery and one unique packet.

The 120-cycle report separates IndexedDB open time, inspection and resume. Inspection includes opening the store. Resume includes the local wallet or history interaction. Timings exclude browser launch. A missing measurement, skipped case or retry fails qualification.

## Latency and accounting

The application benchmark prepares 100 transactions per version and measures the wallet review, block heights remaining at signing, local submission, confirmation and effect verification. Confirmation starts at the send acknowledgement and ends at the first effect check. Every fifth receipt lacks economic evidence on the first read. The benchmark restores visibility and checks that recovery drains the backlog without a second send.

Each modeled refund pays 4 lamports, locks 80 in rent and charges 5,000 in network fees. The recipient gains 84 and the payer spends 5,084. The verifier must account for every lamport. The protected benchmark runs 25 bundles for each combination of two or five members and v0 or v1. Planning includes reservation, preparation and joint simulation up to the approval callback. The relay must charge one 1,000 lamport tip for the group.

The report uses nearest-rank p50, p95 and p99. With fewer than 100 samples, p99 can be the maximum. SQLite commit time includes journal encoding and the driver write. Sampled RSS growth covers the application worker at group boundaries and must stay below 256 MiB. RPC, wallet and relay responses are local fixtures. Keep RAM-backed SQLite measurements separate from disk results.

## Verify the current MMO application

From a Linux or WSL checkout with the SBF toolchain available, run

```sh
node scripts/bench-adoption.ts --mmo-root /absolute/path/to/trusted/MMO-Liquidity
```

This command copies source files into a temporary directory and executes trusted integration code. It builds nine programs with the current compiler, checks their installation before and after replay and requires at least 320 passing tests and 1,018 AMM comparisons. The vector count includes ten expected rejections. It preserves the current application's version checks. The [older comparison](mmo-workloads.md) uses a separate source snapshot with 0.55.0 guards.

Run the [controlled validator comparisons](production-benchmarks.md) separately. They require the pinned reference archives and fresh loopback ledgers. A wire difference fails the comparison. A compute increase above 5% requires review. The [migration rehearsal](mmo-adoption.md) checks refund parity and rollback on isolated banks.
