# SBPF v3 comparison

The [Phase 38 results](scale-v3/README.md) cover receipt claims, liquidity
withdrawals and small signed programs. With raw input and compact errors,
the [balanced build](scale-v3/raw.csv) used fewer compute units than Rootbit
on all 40,000 successful claims and withdrawals in the two samples.

The [combined build](scale-v3/combined.csv) fits in 8,304 bytes and runs
vault coverage in 49 CU. It averaged fewer CU than Rootbit on all 14
operations for both success and rejection in both samples. The
[paired replay](scale-v3/paired.csv) records 4,589 individual calls
where Rootbit used less compute.

[Phase 37](entry-v3/README.md) provides the previous baseline. Both
profiles require a VM that starts with a zeroed `r0` and are off by
default. Use [Phase 36](fold-v3/README.md) on other runtimes.

## Earlier builds

The [fast v3 build](fast-v3/README.md) changed account decoding, register use and token transfers.
The [v3 arithmetic build](math-v3/README.md) adds range checks at compile time and specializes
fixed-point operations. The [native v3 pass](native-v3/README.md) allocates registers
and folds instructions after linking. The [direct v3 report](direct-v3/README.md)
compares the same inputs and measures direct code generation for a standalone fee program.
The [account and CPI report](flow-v3/README.md) covers five signed programs that
now compile directly to SBPF v3, including transfers signed by a vault PDA.
The [financial arithmetic report](finance-v3/README.md) covers direct code generation
for the calculation program and measures the changes to account checks and transfers.
The [register and instruction fusion report](fusion-v3/README.md) compares stack access,
binary size and compute use with the financial arithmetic build.
The [Phase 21 report](dispatch-v3/README.md) measures bounded dispatch,
fixed-point division and repeated transfers against Phase 20 and the pinned ports.
The [Phase 22 report](decode-v3/README.md) covers direct input decoding,
signature checks and arithmetic costs. It also explains when the loader falls back
to walking account records.
The [Phase 23 report](reduce-v3/README.md) measures how fixed-scale arithmetic,
account validation and shared error handling affect compute use and binary size.
The [Phase 24 report](abi-v3/README.md) compares tagged and raw layouts,
balanced dispatch and smaller direct ELF files. Raw input requires a separate client.
The [Phase 25 report](fixed-v3/README.md) measures receipt claims, fixed-point
powers and shorter instructions against Phase 24 on both layouts.
The [Phase 26 report](pool-v3/README.md) compares receipt claims, liquidity
deposits and withdrawals with Phase 25 and the pinned compiler versions.
The [Phase 27 report](div-v3/README.md) shows how sharing a divisor and
reusing deposit remainders affect compute use on both input layouts.
The [Phase 28 report](claim-v3/README.md) compares wide division across
three compiler profiles and breaks down receipt claims by input width.
The [Phase 29 report](ops-v3/README.md) compares all 14 calculations
with register reuse enabled. It lists costs for both account layouts.
The [Phase 30 report](settle-v3/README.md) covers signed actions,
liquidations, dispatcher costs and executable sizes.
The [Phase 31 report](pack-v3/README.md) compares signed calls and
liquidations after sharing token checks. It also measures the cost of
checking vault coverage first across all 14 calculations.

We ran four implementations in LiteSVM 0.18.1 on Linux x64 under WSL2. Each column below
measures mean compute units per instruction. Lower is better. The signed actions include two SPL
Token calls. The calculations use a separate program with one dispatcher and no token transfers.

| Implementation | Signed actions | Calculations | Signed failures | Rejected calculations |
| --- | ---: | ---: | ---: | ---: |
| Rootbit | 3,111.17 | 139.96 | 970.62 | 58.25 |
| TypeHelm, corrected checkout | 3,809.17 | 430.07 | 1,507.59 | 269.24 |
| Lean-SVM | 5,892.83 | 424.88 | 2,871.73 | 136.06 |
| RattleSolana rattlec | 8,180.33 | 706.18 | 4,250.16 | 354.75 |

These are the reference means. The second sample kept the same order. TypeHelm used 3,816.87 CU
on signed actions and 429.74 CU on calculations. Across both samples that is 4.8 million VM executions
for the four implementations, including the rejection cases. [Scores by operation](scores.csv) include the second sample,
median, nearest-rank p95, maximum, ELF size and paired comparisons. [Reproduction data](results.json)
includes seeds, hashes and rejection categories. These are local measurements of these ports.
No external team has reproduced this TypeHelm run yet.

## Opt-in compiler results

We reran the same TypeScript programs with two compiler settings. The only source changes
were the constants below. The runner checks the original input and result hashes before
replaying either sample. Both runs reproduced the same scores and binary hashes.

| TypeHelm build | Signed CU | Calculation CU | Signed failure CU | Rejected calculation CU | Four signed ELFs | Calculation ELF |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Corrected default | 3,809.17 | 430.07 | 1,507.59 | 269.24 | 35,992 B | 26,400 B |
| Checked | 3,448.86 | 308.45 | 1,249.04 | 223.40 | 34,216 B | 23,912 B |
| Compact | 3,468.14 | 324.31 | 1,169.71 | 128.49 | 22,640 B | 15,984 B |

For the checked build, put `const OPTIMIZE_CU = true;` at the top level of the program.
It uses a shorter checked division path for `u64` ratios and checks fixed-width integer
and public key arguments together. When an instruction immediately checks a canonical
bump against the same seeds and program, the compiler reuses the derived address.
It still compares all 32 bytes of the account key.

The checked build kept automatic error logs. It saved 9.46% on signed calls and 28.28%
on calculations in the reference sample. It beat the default on all 40,000 signed calls.
Of the 140,000 calculations, 397 cost more, mostly on rent transitions. Rootbit still
used fewer CU on every reference call. The checked build beat Lean-SVM on average on
accepted calculations and both signed workloads. Lean-SVM used fewer CU on rejected
calculations. The checked build beat rattlec on all four averages.

For the compact build, also set `const COMPACT_ERRORS = true;`. This drops automatic
failure messages from the runtime's error handler. It keeps the error codes and explicit
program logs. The compact build reduced the size of these five ELFs and cost more than
the checked build on successful calls. Both settings default to off. Test the instructions
your users send before enabling either one. A lower CU count alone does not measure
what a user paid for a transaction.

Across [81 existing programs](corpus.csv), the checked setting produced 61 smaller
ELFs, nine unchanged sizes and 11 larger ELFs. The largest percentage increase was
11.08% on `processing-instructions.ts` (344 bytes). The largest increase in bytes
was 14,136 on `marginfi.ts`. Compact reduced every size in this set.
All 243 SBPF v3 builds loaded in LiteSVM with the same IDLs as their defaults.
This corpus check measures build size and loading. Only the transaction runs above
measure execution cost.

[Per-operation results](optimized.csv) include both samples. Wins, ties and losses
compare the selected build to the competitor on each individual input. The competitor
called `default` is the corrected TypeHelm build. [Hashes and flags](optimized.json)
cover the new builds and raw measurements. The published 0.53.0 CLI predates these options.

## Fifth signed action

The pinned Rootbit suite has a separate liquidation example. We ported the same
calculation to TypeHelm, Lean-SVM and rattlec. The programs reject a healthy
position or a repayment above half the debt before calling the token program.
For a successful call, they reduce debt by the repayment and pay out
`floor(repayment * 105 / 100)` in the other token. These are synthetic test accounts.

| Build | Accepted CU | Rejected CU | ELF bytes |
| --- | ---: | ---: | ---: |
| Rootbit | 3,126.24 | 969.74 | 4,464 |
| TypeHelm checked | 3,457.54 | 1,258.31 | 8,704 |
| TypeHelm compact | 3,477.53 | 1,177.63 | 5,688 |
| TypeHelm default | 3,820.52 | 1,540.63 | 9,224 |
| Lean-SVM | 5,926.05 | 3,056.59 | 5,352 |
| rattlec | 8,217.05 | 4,436.04 | 16,464 |

Each build ran 10,000 accepted transactions and 90,000 rejections using the fifth
action from Rootbit's stress generator with seed 260005. The program address stayed
the same across builds. The runner checks both token calls, the resulting account
bytes and rollback on all nine failure paths. It also checks that the two position
guards reject before the first token call. [Scores](liquidation.csv) and
[replay hashes](liquidation.json) stay separate from the original four actions.

## What we learned from the default builds

- Rootbit used the fewest CU in both successful workloads. On the signed transactions TypeHelm
  used about 698 CU more per call. That difference includes the whole instruction. The measurements
  cannot tell us how much came from the dispatcher, account checks or token calls.
- Lean-SVM used about 5.20 fewer CU per calculation on average than TypeHelm. The order depends on
  the operation. For example, TypeHelm used less compute on both fee swap formulas and more on
  adding liquidity. The fee schedule and adding liquidity are useful places to start profiling.
- The TypeHelm calculation ELF was 26,400 bytes. Rootbit used 8,392, Lean-SVM 20,904 and rattlec
  32,600. Size is separate from execution cost. The signed workload has four ELFs, so its
  aggregate size is the sum of those four files.
- **The published TypeHelm 0.53.0 package failed the first valid calculation.** Its v3 multiply
  helper expected a result pointer where the compiler passed an operand. We excluded that build
  from the calculation results. The [fix](https://github.com/MMO-Coin/TypeHelm/commit/a5146efa26af159709454eae7e3e54189805e81d)
  selects the C helpers for v3. The four signed ELFs were identical between npm 0.53.0 and this
  checkout. All five corrected native builds matched Docker byte for byte.

## Workloads and controls

For each compiler and each sample we ran the following cases.

| CSV lane | Count | What the harness checks |
| --- | ---: | --- |
| signed | 40,000 | Swap, stake, repay and fill. Check the signed transaction, two CPIs, updated ledger and four token accounts against expected bytes and balances. |
| failure | 280,000 | Repeat each signed case with slippage, a failing second CPI, wrong PDA, wrong mint, wrong program owner, missing user signature and zero amount. Check rollback of all five accounts. |
| good | 140,000 | Run 10,000 accepted inputs for each calculation. Check all six output words against the Lean Client study's Python oracle. |
| bad | 140,000 | Mutate boundaries until the oracle rejects each input. Require an instruction error and record its category. |

The finance harness uses simulation with signature verification disabled. Signed settlement uses
real local signatures on deterministic test accounts and preinitialized classic SPL Token state.
We use the same addresses, account values, VM version and input order across implementations.
The four-action aggregate excludes the separate liquidation port. We do not measure network
latency, transaction fees, real funds or end-to-end application performance.

The first sample uses Rootbit's [finance](https://github.com/SrMessiSOL/rootbit/blob/b78b2a954b25d2167f8cccd33ccf21e82f547dc3/compare/RANGE35.md)
and [signed](https://github.com/SrMessiSOL/rootbit/blob/b78b2a954b25d2167f8cccd33ccf21e82f547dc3/compare/signed34.json)
inputs. Before reporting a score, we check all three input hashes, the five Rootbit and five
Lean ELF hashes, both raw finance success CSV hashes and both signed means against the upstream
records. A second set of seeds comes from the frozen binary hashes. The same machine ran both sets.

The 14 calculations, in CSV order, are wallet allowance, receipt claim, input-fee swap,
output-fee swap, add liquidity, remove liquidity, purchase, fee schedule, vesting, vault coverage,
rent transition, compute budget and fee, cost and priority, and block capacity. They each contribute
the same number of inputs. For example, operation 5 on the reference sample used 942.77 CU
in TypeHelm and 360.15 in Rootbit.

The original TypeScript port uses the legacy `typesol` import. We compile those exact sources
with TypeHelm and its pinned v1.56 LLVM. TypeHelm's calculation program checks a one-byte
instruction tag and an eight-byte account discriminator. The other calculation programs use
a raw 80-byte input and 48-byte account. All signed programs use the same account layout.
Rootbit's finance entry uses `--range-opt --compact-errors`. Its signed entry uses default flags.
The failure paths differ in diagnostics and logging. We check rejection and the expected state
effects, without claiming identical error codes. The Rattle port uses checked arithmetic and
can abort with an arithmetic diagnostic. Unexpected VM faults stop the run.

The Lean entry is the Lean 4 port from Rootbit's harness compiled by
[Lean-SVM](https://github.com/aeyakovenko/lean-svm/tree/5b2e20c21a541cbc9bd908e2ec41543d656b4dc7).
[Lean Client](https://github.com/Lean-Client/lean-rattle/tree/d9db05979dbe443e50ad96aaa45c0f5a1b36365a)
provides the workload definitions and oracle. Its validator is outside this study. For Rattle we
wrote a port for [RattleSolana's direct compiler](https://github.com/RattleSolana/rattlec/tree/eee9c6df9c64ac21383cff5d95dbcc9b195991e5).
The Rattle entry in Rootbit's own table uses a different MIR compiler. Our port uses the rattlec
CPI library and shared formulas. Its maintainers have not reviewed or optimized this port.

## Reproduce locally

Use a disposable Linux x64 checkout with the [TypeHelm development tools](../../CONTRIBUTING.md),
[LLVM v1.56](../../docs/cli.md#with-a-local-sdk), Docker, Git, Python 3.12, Rust 1.100.1 via rustup
and Lean 4.36.0 with Lake on PATH. Set `TYPEHELM_V3_LLVM` to the LLVM directory. Allow network
access for the pinned source revisions, npm install, locked Rust dependencies and Docker builds.
The VM runs need no RPC, wallet or signing credentials.

```sh
pnpm install --frozen-lockfile
bash benchmarks/phase12/run.sh
```

To reproduce the two additional builds, pass the scratch directory printed by the first run.
Keep the same `CARGO_TARGET_DIR` if you set it. Use the same checkout for the corpus check.

```sh
python3 -B benchmarks/phase12/optimize.py /path/to/typehelm-compare.XXXXXXXX
python3 -B benchmarks/phase12/liquidation.py /path/to/typehelm-compare.XXXXXXXX
node benchmarks/phase12/corpus.mjs > /tmp/typehelm-corpus.csv
cmp /tmp/typehelm-corpus.csv benchmarks/phase12/corpus.csv
```

The replay builds all five programs with each setting, compares native and Docker
bytes, then runs another 2.4 million VM calls across the two samples. It checks every
TypeHelm result and rejection category against the default before it reports any scores.
The original scratch directory stays unchanged.

`run.sh` prints its private scratch directory. It builds the tools, generates the fixtures,
runs both samples, records per-call CSVs and compares the report against this checkout. A changed
ELF changes the second sample. Keep the reference run intact when evaluating new compilers.
Use the same inputs for both sides of any follow-up comparison. The final three score columns
compare TypeHelm against the compiler in that row on the same case. A tie counts separately.
Group `all` combines rows within one lane. The rejected signed rows group by failure scenario.

Only share reviewed CSVs and the report. The scratch directory also contains generated local
keypairs. The [Rootbit challenge](https://github.com/SrMessiSOL/rootbit/blob/b78b2a954b25d2167f8cccd33ccf21e82f547dc3/CHALLENGE.md)
describes how to review the common dispatcher and contribute an independent replay.
