# Execution performance and recovery

P2.13 checks the execution coordinator, journal and authorization fixtures against the [P1 proof workload](proof-benchmarks.md). The six measured validator runs preserved transaction counts, packet sizes, fees and rent refunds. Four direct-path CU medians crossed the 5% review threshold. The comparison below keeps those flags visible.

## Reproduce

Use Node 24 and the repository's locked dependencies. Build first because the scripts exercise the compiled modules. Run the LiteSVM tests on a host with the native dependencies and SBF SDK.

```sh
export NO_DNA=1
node node_modules/typescript/bin/tsc -p tsconfig.json
node scripts/check-execution-baseline.ts
node scripts/bench-execution.ts
node scripts/bench-execution.ts --rows > packets.json
node scripts/bench-recovery.ts
node node_modules/vitest/vitest.mjs run test/cli/execution-benchmarks.test.ts test/integrations/execution-failures.test.ts test/integrations/authorization-approvals.test.ts test/integrations/proof-session-history.test.ts test/integrations/checkpoint-lifecycle.test.ts
```

The validator command runs the existing proof smoke harness three times sequentially. It uses temporary ledgers, disposable signers and loopback RPC on port 19061. Put the matching validator first on PATH. You can also pass at least three independently captured logs from the same release to compare them without starting a validator.

```sh
# Agave 4.5.2, both versions required
node scripts/smoke-execution.ts
# Agave 3.1.10, explicit v0 scope with a verified inactive v1 feature
node scripts/smoke-execution.ts --allow-v0-only
# Compare saved runs
node scripts/smoke-execution.ts run1.log run2.log run3.log
```

## Capacity and authorization

All 6,996 proof packet estimates matched serialization. Of 3,501 v0 packets, 555 fit. Of 3,495 v1 packets, 2,906 fit. The matrix sweeps depths 1 through 64, selected metadata lengths from 32 through 4,096 bytes, 1 through 16 instruction accounts and 1 through 5 signers. It includes oversized packets and account layouts used only to measure size. The sweeps vary these dimensions separately.

Twelve authorization layouts added 92 packet comparisons. Each member has a unique receipt address. The table includes one proposal, the minimum number of independent votes and one execution. It excludes policy creation. A sponsor pays fees and funds receipts without adding a vote.

| Threshold | v0 self-paid | v0 sponsored | v1 self-paid | v1 sponsored |
| --------- | -----------: | -----------: | -----------: | -----------: |
| 2 of 3    |        1,362 |        1,650 |        1,406 |        1,694 |
| 3 of 5    |        1,707 |        2,091 |        1,762 |        2,146 |
| 5 of 9    |        2,397 |        2,973 |        2,474 |        3,050 |

V2 remains in the separate `experimental/tx-v2` worktree. Its 29 offline tests passed. The existing 192-row capacity digest matched, with 15 cases fitting 4,096 bytes and 84 fitting 8,192. The main workspace imports no experimental signer or codec.

## Restart and delivery

The recovery benchmark writes through one journal handle and reads through another after each committed transition. It checks the full entry, the required restart action and the absence of live sending authority. Both versions cover all 16 states. The sample below used 20 rounds and 1,080 reads and 1,080 writes per driver on Windows with Node 24.14.1. Times include journal validation and serialization. Percentiles use nearest rank in milliseconds.

| Driver and operation |   p50 |   p95 |   p99 |
| -------------------- | ----: | ----: | ----: |
| Memory read          | 0.140 | 0.249 | 0.352 |
| Memory write         | 0.149 | 0.292 | 0.418 |
| fake-indexeddb read  | 0.231 | 0.375 | 0.746 |
| fake-indexeddb write | 0.234 | 0.405 | 0.669 |

The IndexedDB adapter ran against an in-process emulator. Browser disk latency, power loss and storage durability remain unmeasured.

LiteSVM checks direct RPC, an isolated protected transport adapter and separate sponsors. The tests compare delivered messages with the approved bytes and signer list. They stop before signing after verified expiry, reject conflicting history, recover accepted operations after interrupted journal writes and verify a single rent refund on finish or cancellation. For the claim race, both transactions share one valid blockhash. The normal test adapter advances it after every send. Signature verification stays enabled.

The local validator confirmed one of two competing claims against the same record and rejected the other. Both independent cache readers succeeded. Their completion order can vary. The comparison only permits those two adjacent records to exchange places. The authorization and history suites also check unauthorized approvals, replay, expiry, closure and reconstruction of completed sessions. No public relay or external wallet participated.

## Validator measurements

Each row compares three fresh Agave 4.5.2 runs with the single [P1 measurement](proofs-agave-4.5.2.jsonl). The maximum workload has depth 64 and 4,096 metadata bytes.

| Route          | Transactions | Total bytes |   P1 CU | Median CU |
| -------------- | -----------: | ----------: | ------: | --------: |
| Temporary v0   |            9 |       8,847 |  34,527 |    33,875 |
| Temporary v1   |            4 |       7,419 |  28,619 |    28,628 |
| Incremental v0 |           14 |      11,006 | 192,026 |   201,436 |
| Incremental v1 |           14 |      10,587 | 235,519 |   194,453 |

Temporary sessions returned 45,490,560 lamports and incremental sessions returned 31,020,720. The F1, evidence and session/cache SBF binaries stayed at 8,648, 18,984 and 78,736 bytes on both validator releases. Peak stack and heap measurements were unavailable.

### Direct CU review

The comparison flags median growth above 5% against the matching P1 release. It fails on a missing version, extra transaction, wire-size change, incorrect refund or inconsistent step totals.

| Release                             | Route           | P1 CU | Median CU |  Change |
| ----------------------------------- | --------------- | ----: | --------: | ------: |
| [3.1.10](proofs-agave-3.1.10.jsonl) | v0 F1           | 5,608 |     6,583 | +17.39% |
| 3.1.10                              | v0 sponsored F2 | 5,914 |     6,554 | +10.82% |
| 4.5.2                               | v0 F1           | 5,629 |     6,263 | +11.26% |
| 4.5.2                               | v1 sponsored F2 | 5,444 |     6,087 | +11.81% |

Each run generates fresh program and authority addresses. In all 18 matched simulations, F1 cost 23 CU more than F2 for the same record and payer, matching P1. Two extra diagnostic runs compared the same proof and authority with and without sponsorship. The three sponsored F2 simulations matched their self-paid controls exactly. On Agave 4.5.2 v0, one record with eight extra PDA derivation attempts used 8,178 CU for F2. Another with zero extra attempts used 5,600 CU.

These observations are consistent with address-dependent costs. The P1 logs lack the original keys and bump counts needed to attribute the full difference. The four flags remain review items. No production limits or fees changed.
