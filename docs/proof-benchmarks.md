# Proof benchmarks

The [proof SDK](proof-architecture.md) uses the same payloads and account layouts.
The offline benchmark includes deliberately oversized packets. The local validator
run signs only eligible plans and checks confirmed history through the public SDK.

For the standard 23-sibling claim, try direct execution first. In the eight-account
layout, compact F2 leaves 24 bytes on v0 with fixed settings. A separate sponsor
pushes it 72 bytes over the limit. On v1 both F1 and F2 fit with that sponsor.
Use the [hybrid planner](proof-formats.md#hybrid-execution-planning) to check the
actual instruction batch and signer set before choosing a route.

These are local results for the synthetic TypeHelm verifiers. They measure
historical evidence claims. Ordinary MMO Liquidity fee settlement is outside
this workload.

## Reproduce

Build with the repository's installed dependencies. The offline benchmark uses
the built modules, the frozen vectors and the Kit transaction encoder.

```sh
pnpm build
pnpm bench:proofs
node scripts/bench-proofs.ts --rows > proof-matrix.json
pnpm exec vitest run test/cli/proof-benchmarks.test.ts
```

For execution, install the project's SBF toolchain and put the desired
`solana-test-validator` first on `PATH`. Run one validator at a time. The script
creates a temporary ledger under `target`, uses disposable signers and genesis
accounts, and connects to loopback port 19061. It stops its child process and
removes the ledger on exit. It uses no external RPC or wallet.

```sh
# With v1 active, require both versions
pnpm smoke:proofs
# With the older v0 validator, allow a confirmed inactive v1 feature
pnpm smoke:proofs --allow-v0-only
```

The [Agave 4.5.2 run](proofs-agave-4.5.2.jsonl) and
[Agave 3.1.10 run](proofs-agave-3.1.10.jsonl) retain the JSON
measurements, including each session step. Validator startup text is omitted.
The older validator qualified v0 and reported v1 inactive. The newer one
qualified both versions. Each run uses new keys. PDA derivation can change
compute consumption. Slots, scheduling and CU totals can vary across runs.

## Offline wire matrix

All 6,996 measured packets matched Kit serialization byte for byte. Of these,
3,461 fit the selected limit and 3,535 exceeded it. The public builder rejected
each overflow. The benchmark encodes oversized messages only for comparison.
Rows are test cases, including repeated controls, so the fit count does not
estimate production traffic.

| Sweep | Cases | Scope |
| --- | ---: | --- |
| Direct paths | 6,144 | Depths 1 through 64, 12 metadata sizes, F1 and F2, both versions and both payer arrangements |
| Cached paths | 48 | Depth 23 with nine transmitted siblings, 12 sizes, both versions and both payer arrangements |
| Account roles | 768 | 1 to 16 instruction accounts, 1 to 5 total signers, shared or separate payer where possible |
| Additional instructions | 18 | Setup, settlement or two checks |
| Address tables | 6 | Active and overlapping tables on v0 |
| Limits | 12 | Exactly full and one byte over for all three formats on both versions |

Metadata lengths in bytes were 32, 127, 128, 255, 256, 511, 512, 1,023,
1,024, 2,048, 4,095 and 4,096. The account sweep marks layouts without
enough accounts for the verifier as `shapeOnly`. All offline results describe
packet capacity. Even a fitting layout still needs valid evidence, signatures
and a compatible deployment.

### Standard packet sizes in bytes

The fixed matrix uses 32 metadata bytes, three verifier accounts plus five
remaining accounts, one authority and no lookup tables. Cache reuse adds a
read-only account. v0 has no budget instructions in this comparison. v1 sets
400,000 compute units and an 8,000,000-byte loaded data limit.

| Format | v0 | v0 sponsored | v1 | v1 sponsored |
| --- | ---: | ---: | ---: | ---: |
| F1 | 1,284 | 1,380 | 1,294 | 1,390 |
| F2 | 1,208 | 1,304 | 1,218 | 1,314 |
| Cached | 773 | 869 | 783 | 879 |

A separate payer adds 96 bytes. The 872-byte F1 payload becomes 796 bytes
in F2. At the standard depth, the extra address and account index for a
checkpoint leave a net saving of 435 bytes over F2. With seven eligible
addresses, one active table reduces the v0 F2 packet to 1,025 bytes.
Two overlapping tables produce 1,059 bytes. The benchmark also checks that
deactivated tables and v1 table requests fail before sizing. These rejection
checks are outside the packet count.

## Signed local execution

The CLI built three unprofiled SBF binaries with the same program address
in each run. Both builds produced the same sizes.

| Fixture | Bytes | Increase from previous fixture |
| --- | ---: | ---: |
| `proof-f1.ts` | 8,648 | Baseline |
| `proof-f2.ts` | 18,984 | 10,336 |
| `proof-temporary.ts` | 78,736 | 59,752 |

The last delta combines upload, incremental verification and checkpoint
support. The execution table uses this combined verifier. Peak stack and
heap use are unavailable. The harness has no reliable high-water counters.

The local runs use three verifier accounts, plus the checkpoint when needed,
and simulate before signing. The v0 compute budget adds 40 bytes to a direct
packet compared with the same fixed v0 layout. v1 carries its limits in the
message configuration. Successful rows below use Agave 4.5.2. CU and fees
come from confirmed history. Loaded bytes come from simulating the final signed
packet. Each row uses two writable accounts and one transaction.

| Action | Wire v0 / v1 | Spare v0 / v1 | CU v0 / v1 | Loaded bytes v0 / v1 | Fee in lamports |
| --- | ---: | ---: | ---: | ---: | ---: |
| Direct F1 | 1,159 / 1,129 | 73 / 2,967 | 5,629 / 5,787 | 79,504 / 79,418 | 5,000 |
| Direct F2 | 1,083 / 1,053 | 149 / 3,043 | 6,240 / 6,087 | 79,504 / 79,418 | 5,000 |
| Sponsored F2 | 1,179 / 1,149 | 53 / 2,947 | 6,554 / 5,444 | 79,568 / 79,482 | 10,000 |
| F2, one sibling | 378 / 349 | 854 / 3,747 | 2,079 / 2,575 | 79,504 / 79,418 | 5,000 |
| F2 at packet limit | 1,232 / 4,096 | 0 / 0 | 6,030 / 13,727 | 79,504 / 79,418 | 5,000 |
| Sponsored publication | 974 / 944 | 258 / 3,152 | 8,899 / 7,747 | 79,653 / 79,567 | 10,000 |
| Cached claim A | 648 / 618 | 584 / 3,478 | 6,902 / 5,751 | 79,688 / 79,602 | 5,000 |
| Cached claim B | 648 / 618 | 584 / 3,478 | 5,607 / 5,754 | 79,688 / 79,602 | 5,000 |

The full packets used 181 metadata bytes on v0 and 3,075 on v1. One extra
byte blocked planning before signing. A corrupted F2 sibling failed simulation
after 6,187 CU on v0 and 6,184 CU on v1. The record stayed unclaimed and the
valid proof then succeeded. The rejected simulations incurred no transaction fee.

## What checkpoint reuse saves

The direct rows above use different beneficiaries. For a controlled comparison,
the harness also simulated all three alternatives for each of two beneficiaries
before sending their cached claims. Each row below uses the same signer, record
and path across its three simulations.

| Validator and version | F1 CU, A / B | F2 CU, A / B | Cached CU, A / B | Mean CU saved vs F2 | Claims to recover publication CU |
| --- | ---: | ---: | ---: | ---: | ---: |
| 3.1.10 v0 | 6,269 / 6,272 | 6,246 / 6,249 | 5,280 / 5,283 | 966 | 8 |
| 4.5.2 v0 | 7,549 / 6,254 | 7,526 / 6,231 | 6,902 / 5,607 | 624 | 15 |
| 4.5.2 v1 | 7,079 / 7,082 | 7,056 / 7,059 | 5,751 / 5,754 | 1,305 | 6 |

The last column is a projection from two samples per version. Divide publication
CU by the measured mean saving and round up. The byte threshold is three claims
in all runs. A 120-byte checkpoint locked 1,726,080 lamports. Publication cost
10,000 lamports and every single-signer claim still cost 5,000. At these bids
there was no fee break-even. These projections exclude cleanup and retries.

The theoretical sibling count for N claims falls from 23N to 14 + 9N.
At 1, 2, 10, 100 and 1,000 claims, the saving is 0, 14, 126, 1,386 and
13,986 sibling operations. Account checks, hashing and PDA derivation also
consume compute, so that ratio cannot predict CU savings by itself.

In each run, two different beneficiaries submitted against one read-only
checkpoint with no shared writable accounts. Both confirmed in the same slot.
When two independently simulated transactions competed for the same record,
one confirmed and one failed. These two-request checks establish observed
contention behavior. They do not measure sustained throughput.

## Maximum proof and session costs

A path with 64 siblings and 4,096 metadata bytes occupies 6,248 bytes in F1.
The following Agave 4.5.2 totals include opening, writing, any verification
steps and finishing. Both routes closed their PDA and refunded all rent.
The signer's balance decreased by exactly the confirmed fees. The per-step
peak was three writable accounts.

| Route | Transactions | Total wire bytes | Largest packet | Total CU | Highest step CU | Peak loaded bytes | Fees | Rent refunded |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Temporary v0 | 9 | 8,847 | 1,232 | 34,527 | 23,301 | 85,976 | 45,000 | 45,490,560 |
| Temporary v1 | 4 | 7,419 | 4,096 | 28,619 | 22,816 | 85,890 | 20,000 | 45,490,560 |
| Incremental v0 | 14 | 11,006 | 872 | 192,026 | 29,178 | 83,897 | 70,000 | 31,020,720 |
| Incremental v1 | 14 | 10,587 | 842 | 235,519 | 32,284 | 83,811 | 70,000 | 31,020,720 |

Fees and rent are in lamports. Temporary upload was cheaper in these runs.
Incremental verification limited each advance to 16 siblings and locked less
rent. Its metadata writes still dominated peak compute. Use a sibling limit
when the verifier needs it, and simulate the whole sequence before setting
a budget. Different program addresses or fee bids require fresh measurements.
