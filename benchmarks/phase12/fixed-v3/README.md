# Receipt claims and fixed-point arithmetic on SBPF v3

A receipt claim averaged 179.80 compute units (CU), down from 206.34 in
[Phase 24](../abi-v3/README.md). The fee schedule dropped from 228.93
to 179.53 CU. Its 95th percentile fell from 648 to 410 CU. Rootbit
averaged 119.21 and 154.23 CU on the same two sets of 10,000 inputs.

## Try a receipt quote

Save this as `quote.ts` and run `typehelm build quote.ts --sbpf v3`
using the CLI built from this checkout.

```ts
import { type Mut, type u64, mulDiv, require } from "typehelm";

const SBPF_V3_DIRECT = true;
const SBPF_V3_FLOW = true;
const SBPF_V3_FINANCE = true;
const SBPF_V3_FUSION = true;
const SBPF_V3_DISPATCH = true;
const SBPF_V3_DECODE = true;
const SBPF_V3_REDUCE = true;
const SBPF_V3_ABI = true;
const SBPF_V3_FIXED = true;

export interface Quote { value: u64; }

export function quote(state: Mut<Quote>, receipts: u64, supply: u64): void {
  require(supply > 0n, "empty supply");
  require(receipts <= supply, "receipts exceed supply");
  state.value = mulDiv(receipts, state.value, supply);
}
```

Initialize the scratch account's `value` with the pool balance before
each quote. Any caller can overwrite it. The example moves no tokens.
Check that the build manifest reports `directV3.status` as `direct`.
Remove `SBPF_V3_FIXED` to keep Phase 24 code generation. Both
`typehelm` and `typesol` imports work.

Keep the existing tags for deployed clients. The separate
[raw layout](../abi-v3/README.md#when-to-use-raw-input) needs its own
state account and client. The new flag leaves the layout unchanged.

## What the compiler can prove

The [direct emitter](../../../src/compiler/sbpf/flow.ts) tracks comparisons
between immutable values inside the branch where they hold. For a positive
supply, a claim at or below the supply cannot pay more than the pool.
The [division helper](../../../src/compiler/sbpf/ratio.ts) uses that bound
to scale the numerator and denominator together. For a supply that fits
in 32 bits, it splits the pool into a quotient and a remainder. For a
remaining balance written as a subtraction, it first checks whether
the product fits in 64 bits.

The [power matcher](../../../src/compiler/sbpf/power.ts) recognizes 3 to 64
unrolled rounds of exponentiation by squaring. The base must stay at or
below a scale of 10², 10⁴, …, 10¹⁸. The loop consumes exactly the low
bits covered by the source and rounds down after each product. Changing
a rounding mode or an operand prevents the match.

The [assembler](../../../src/compiler/sbpf/assembler.ts) uses one instruction
when a 32-bit immediate can reproduce a 64-bit constant by zero or sign
extension. On the checked calculation program, shorter constants saved
40 bytes. The power loop saved 1,704 bytes. The other changes added 104
bytes, bringing the [ELF](stack.csv) from 18,768 to 17,128 bytes.

## Local results

Mean CU per call in LiteSVM 0.18.1 on Linux x64. Lower is better.
The table uses tagged TypeHelm builds with checked errors and the
[pinned ports](../README.md). Rootbit uses raw input and compact errors
for calculations. It leads all six averages.

| Workload | Calls | Phase 24 | Phase 25 | Rootbit | Lean-SVM | rattlec |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Swap, stake, repay and fill | 40,000 | 3,155.44 | 3,155.19 | 3,111.17 | 5,892.83 | 8,180.33 |
| Rejected signed actions | 280,000 | 1,071.03 | 1,070.99 | 970.62 | 2,871.73 | 4,250.16 |
| Liquidation | 10,000 | 3,168.51 | 3,168.51 | 3,126.24 | 5,926.05 | 8,217.05 |
| Rejected liquidations | 90,000 | 1,077.73 | 1,077.73 | 969.74 | 3,056.59 | 4,436.04 |
| Calculations | 140,000 | 173.30 | 167.45 | 139.96 | 424.88 | 706.18 |
| Rejected calculations | 140,000 | 171.93 | 171.77 | 58.25 | 136.06 | 354.75 |

Across both samples and profiles, 316,488 of the 2,400,000
[tagged calls](changes.csv) used fewer CU and the rest tied. All
[receipt claims](operations.csv) saved 7 to 43 CU. The separate
[liquidation replay](liquidation.csv) showed no change.

The [raw replay](raw.csv) used an 80-byte input and 48-byte state.
All 1,120,000 calls saved 7 CU against tagged Phase 25. With compact
errors, TypeHelm averaged 160.37 CU on accepted reference calculations
and 60.83 on rejections. Rootbit averaged 139.96 and 58.25. The raw
compact binary was 10,032 bytes against Rootbit's 8,392 bytes.
These measurements describe local execution. They do not predict
live network fees or latency.

### Where Rootbit still leads

With the raw layout and compact errors, a successful receipt claim
cost 53.59 CU more than Rootbit on average. Adding liquidity cost
35.59 CU more and removing it cost 23.41 CU more. Together those
three operations account for 39.4% of the compute gap across the
140,000 successful reference calculations.

For rejected receipt claims, TypeHelm averaged 39.60 CU and Rootbit
averaged 41.20. TypeHelm used fewer CU on 6,835 of those inputs and
tied on 3,165. The largest gap on rejections was removing liquidity,
where TypeHelm averaged 125.75 CU against Rootbit's 98.90.

## Arithmetic checks and trade-offs

The [isolated arithmetic replay](ratios.csv) matched Phase 24 on results,
error codes and program logs. Of 40,960 pairs, 15,708 used fewer CU,
24,576 tied and 676 used more. The bounded product and square now skip
a branch that previously returned early when the first factor equaled
the scale. Inputs at that exact boundary cost more.

The [additional BigInt checks](extended.csv) cover 16,384 receipt ratios
and 8,192 fixed-point powers across both error profiles. All six benchmark
programs compiled directly. The [compatibility corpus](corpus.csv) covers
81 programs in three configurations. Both optimized configurations used
the LLVM fallback for all 81.

## Reproduce locally

Follow the [Linux setup](../README.md#reproduce-locally). Set `WORK` to
the scratch directory from `run.sh`. Set `OLD` and `NEW` to the scratch
directories printed by the first and second commands. The raw runner
builds a separate copy of the pinned harness with an additional untagged
port. Set `RAW` to its printed directory. Set `LIQ` to the scratch directory printed by `liquidation.py`.
Keep generated keypairs private.

```sh
python3 -B benchmarks/phase12/optimize.py "$WORK" --abi-v3
python3 -B benchmarks/phase12/optimize.py "$WORK" --fixed-v3
python3 -B benchmarks/phase12/abi-v3/raw.py "$WORK" "$NEW"
python3 -B benchmarks/phase12/liquidation.py "$WORK" --fixed-v3
node benchmarks/phase12/corpus.mjs --fixed-v3 > "$NEW/corpus.csv" 2> "$NEW/passes.log"
node benchmarks/phase12/fixed-v3/ratios.mjs > "$NEW/ratios.csv"
node benchmarks/phase12/fixed-v3/ratios.mjs --extended > "$NEW/extended.csv"
python3 -B benchmarks/phase12/fast-v3/inspect_builds.py "$OLD" "$NEW" --fixed-v3
for name in corpus stack changes operations allocation optimized ratios extended; do
  cmp "$NEW/$name.csv" "benchmarks/phase12/fixed-v3/$name.csv"
done
for ext in csv json; do
  cmp "$RAW/raw.$ext" "benchmarks/phase12/fixed-v3/raw.$ext"
  cmp "$LIQ/liquidation.$ext" "benchmarks/phase12/fixed-v3/liquidation.$ext"
done
```
