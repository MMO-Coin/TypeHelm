# SBPF v3 comparison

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

## What we learned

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
Liquidation is excluded because only one implementation provides it. We do not measure network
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

The script prints its private scratch directory. It builds the tools, generates the fixtures,
runs both samples, records per-call CSVs and compares the report against this checkout. A changed
ELF changes the second sample. Keep the reference run intact when evaluating new compilers.
Use the same inputs for both sides of any follow-up comparison. The final three score columns
compare TypeHelm against the compiler in that row on the same case. A tie counts separately.
Group `all` combines rows within one lane. The rejected signed rows group by failure scenario.

Only share reviewed CSVs and the report. The scratch directory also contains generated local
keypairs. The [Rootbit challenge](https://github.com/SrMessiSOL/rootbit/blob/b78b2a954b25d2167f8cccd33ccf21e82f547dc3/CHALLENGE.md)
describes how to review the common dispatcher and contribute an independent replay.
