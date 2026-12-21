# Fast SBPF v3 builds

The checked build saved 76.5 compute units (CU) per signed action and 26.09 per
calculation on average. Rootbit used less compute in all six groups below.
These numbers measure local LiteSVM execution. They do not predict transaction
fees, network latency or deployment costs.

| Reference workload | Cases | Previous checked CU | Fast checked CU | Rootbit CU | Fast checked p95 |
| --- | ---: | ---: | ---: | ---: | ---: |
| Swap, stake, repay and fill | 40,000 | 3,448.86 | 3,372.36 | 3,111.17 | 4,357 |
| Calculations | 140,000 | 308.45 | 282.36 | 139.96 | 567 |
| Rejected signed actions | 280,000 | 1,249.04 | 1,200.37 | 970.62 | 3,378 |
| Rejected calculations | 140,000 | 223.40 | 214.07 | 58.25 | 410 |
| Liquidation | 10,000 | 3,457.54 | 3,382.54 | 3,126.24 | 4,362 |
| Rejected liquidations | 90,000 | 1,258.31 | 1,209.86 | 969.74 | 3,383 |

The CU columns show means unless marked p95. The [original comparison](../README.md)
covers the pinned ports, input formats and diagnostic differences. TypeHelm checks
an instruction tag and an account discriminator on the calculation workload.
Rootbit uses a raw layout and compact errors there. Both signed ports make two SPL
Token calls on success. Liquidation has its own sample and no holdout.

## Try the checked build

Set these constants at the top level of the entry file and build with `--sbpf v3`.

```ts
const OPTIMIZE_CU = true;
const SBPF_V3_FAST = true;
```

The new flag tunes LLVM register allocation and returns a checked 64-bit ratio and
its status in registers. For eligible single-instruction programs, the compiler checks
the account count and layout before using fixed offsets. Duplicate accounts and
unexpected lengths go through the standard decoder. SPL transfers inline the
account list and write each pair of metadata flags together. The compiler still
checks account permissions, owners and signatures. Targets v0 through v2 ignore
the new backend setting.

## Tradeoffs

Across the two [paired samples](changes.csv), 1,199,969 of 1,200,000 checked
calls used fewer CU than the previous checked build. Four tied. The [27 slower
calls](checked-finance-regressions.csv) all came from calculation 8, which uses
repeated fixed-point multiplication and division. They cost 1 to 19 extra CU each.
The runner checks the recorded outputs and TypeHelm error codes for each pair.

The checked calculation ELF shrank from 23,912 to 21,056 bytes. The four signed
ELFs grew from 34,216 to 35,800 bytes combined. Across the [81 programs](corpus.csv),
22 checked builds shrank, 44 grew and 15 stayed the same size compared with the
[previous checked builds](../corpus.csv). All three profiles loaded in LiteSVM with
matching IDLs. Loading alone does not exercise program behavior.

The [disassembly counts](stack.csv) cover 64-bit loads and stores relative to
`r10`. The checked calculation program went from 270 to 224 such load instructions.
These static counts include local variables as well as register spills.

Adding `const COMPACT_ERRORS = true;` suppresses automatic failure logs. In both
samples this build rejected a wrong owner in 98 CU versus Rootbit's 119 CU on
each of 40,000 signed calls per sample. The checked build used 200 CU. Compact
mode also regressed on 54,059 accepted and 86,546 rejected calculations in the
reference sample compared with the previous compact build. Measure the specific
program before choosing a profile.

## Replay

Follow the [setup instructions](../README.md#reproduce-locally) and set `WORK`
to the directory printed by `run.sh`. Run these commands from the repository root.
Use the scratch directories printed by the first and second commands for `OLD`
and `FAST` respectively.

```sh
python3 -B benchmarks/phase12/optimize.py "$WORK"
python3 -B benchmarks/phase12/optimize.py "$WORK" --fast-v3
python3 -B benchmarks/phase12/liquidation.py "$WORK" --fast-v3
node benchmarks/phase12/corpus.mjs --fast-v3 > "$FAST/corpus.csv"
python3 -B benchmarks/phase12/fast-v3/inspect_builds.py "$OLD" "$FAST"
for name in corpus stack changes checked-finance-regressions; do
  cmp "$FAST/$name.csv" "benchmarks/phase12/fast-v3/$name.csv"
done
python3 -B benchmarks/phase12/test_report.py
python3 -B benchmarks/phase12/fast-v3/test_inspect_builds.py
```

Each fast replay runs 2.4 million TypeHelm calls against the frozen sample data
and 600,000 liquidation calls across six builds. Two local replays matched the
[main measurements](optimized.json) and [liquidation hashes](liquidation.json).
See [all operations](optimized.csv) and [liquidation outcomes](liquidation.csv)
for comparisons with Lean-SVM, rattlec and the default build. Keep the scratch
directories private because the build tools can generate local keypairs.
