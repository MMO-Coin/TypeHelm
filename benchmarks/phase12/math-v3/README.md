# SBPF v3 arithmetic

The checked build used 8.92% fewer compute units (CU) on accepted calculations
than the [previous fast v3 build](../fast-v3/README.md). It saved 2.75 CU per
signed action on average. Liquidations cost the same. Rootbit still used fewer
CU in every group below.

| Reference workload | Calls | Fast v3 | With v3 math | Rootbit |
| --- | ---: | ---: | ---: | ---: |
| Swap, stake, repay and fill | 40,000 | 3,372.36 | 3,369.61 | 3,111.17 |
| Calculations | 140,000 | 282.36 | 257.18 | 139.96 |
| Rejected signed actions | 280,000 | 1,200.37 | 1,199.58 | 970.62 |
| Rejected calculations | 140,000 | 214.07 | 211.94 | 58.25 |
| Liquidation | 10,000 | 3,382.54 | 3,382.54 | 3,126.24 |
| Rejected liquidations | 90,000 | 1,209.86 | 1,209.86 | 969.74 |

Each value is the mean CU per instruction in LiteSVM. The [original comparison](../README.md)
describes the ports and the differences in validation, input layouts and diagnostics.
CU measures execution work. Fees and latency need separate measurements.

## Enable it

Add the constants below to the entry file and build with `--sbpf v3`. The
two measured builds differ only in the last constant. The compiler ignores
`SBPF_V3_MATH` on v0 through v2. The default build keeps the previous behavior.

```ts
const OPTIMIZE_CU = true;
const SBPF_V3_FAST = true;
const SBPF_V3_MATH = true;
```

The new setting enables the v3 register policy and account decoder even if
`SBPF_V3_FAST` is absent. Keep `OPTIMIZE_CU` to reproduce the other optimizations
used here. The checked profile keeps the automatic error logs. The compact
profile adds `const COMPACT_ERRORS = true;` and suppresses those logs.

## What the compiler can prove

For example, a fee calculation can use the full 64-bit amount.

```ts
import { type u64, require, mulDivCeil } from "typehelm";

export function fee(amount: u64, rate: u64): u64 {
  require(rate <= 10000n, "rate exceeds 100%");
  return mulDivCeil(amount, rate, 10000n);
}
```

The compiler keeps the rate check. After it passes, the compiler can split
the amount into a quotient and remainder before multiplying. The result
cannot exceed the amount. For a positive scale up to 2^32, the remainder
times the rate plus the rounding bias fits in one word.

The [range analysis](../../../src/compiler/emit/math.ts) tracks immutable
u64 bindings and simple comparisons with integer literals. A branch cannot
lend its bounds to a sibling. A mutable value keeps its checks. When a product
can overflow, the [runtime](../../../runtime/typesol_rt.h) can select a v3
`div64` instruction to check it. The compiler also shares specialized
floor-division helpers for up to four distinct large constant scales per
program. Other wide ratios keep the general checked implementation.

## Where the change helped

Calculation 8 uses repeated fixed-point powers. Its mean fell from 598.62
to 493.41 CU. Every one of its 20,000 accepted calls across both samples
improved. Calculations 3 and 4 saved 90.14 and 92.95 CU on average on the
reference sample. Each accepted call to calculations 7 and 13 cost one
extra CU. The largest increase on a rejected calculation was three CU.

Across both samples, 307,147 checked calls improved, 836,313 tied and
56,540 cost more. No signed call cost more. These totals exclude the
separate liquidation sample. See the [paired counts](changes.csv),
[per-operation changes](operations.csv), [competitor scores](optimized.csv)
and [liquidation results](liquidation.csv). Negative deltas mean less compute.

The four checked signed programs shrank from 35,800 to 35,496 bytes combined.
The checked calculation program shrank from 21,056 to 20,936 bytes. Its compact
build grew by 64 bytes. The [disassembly counts](stack.csv) measure static
64-bit accesses relative to the frame pointer, including local variables.

Across the [81-program corpus](corpus.csv), six checked builds shrank, 24
stayed the same size and 51 grew relative to [fast v3](../fast-v3/corpus.csv).
The net increase was 1,000 bytes. All 243 builds loaded in LiteSVM with
matching IDLs. Check the size and cost of your own program before opting in.

## Reproduce

Start with the [Linux setup and baseline](../README.md#reproduce-locally).
Set `WORK` to the scratch directory printed by `run.sh`. Set `OLD` and
`NEW` to the directories printed by the first two commands respectively.

```sh
python3 -B benchmarks/phase12/optimize.py "$WORK" --fast-v3
python3 -B benchmarks/phase12/optimize.py "$WORK" --math-v3
python3 -B benchmarks/phase12/liquidation.py "$WORK" --math-v3
node benchmarks/phase12/corpus.mjs --math-v3 > "$NEW/corpus.csv"
python3 -B benchmarks/phase12/fast-v3/inspect_builds.py "$OLD" "$NEW" --math-v3
for name in corpus stack changes operations; do
  cmp "$NEW/$name.csv" "benchmarks/phase12/math-v3/$name.csv"
done
python3 -B benchmarks/phase12/test_report.py
python3 -B benchmarks/phase12/fast-v3/test_inspect_builds.py
```

Each replay runs 2.4 million TypeHelm calls against frozen results and
600,000 liquidation calls across six builds. Two local runs reproduced the
[main hashes](optimized.json) and [liquidation hashes](liquidation.json).
The runner checks recorded TypeHelm outputs and error codes on matching
inputs. Keep scratch directories private because they may contain generated
keypairs.
