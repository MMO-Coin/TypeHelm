# Receipt claims and liquidity deposits on SBPF v3

On 10,000 successful deposits, TypeHelm averaged 295.55 compute units
(CU) and Rootbit averaged 360.15. TypeHelm used fewer CU on every
deposit in the reference and holdout samples, including those with
64-bit inputs. Receipt claims still cost 3.61 CU more on average.

Those figures use [raw input and compact errors](raw.csv). Across 14
calculations with 10,000 successful calls each, TypeHelm averaged
139.41 CU and Rootbit averaged 139.96. The holdout means were 139.34
and 139.89. The lead depends on the workload mix. On the reference
sample, TypeHelm won 31,786 calls, tied 4,291 and lost 103,923.
Deposits, withdrawals and purchases accounted for the three lower
operation means.

Without deposits, the other 13 operations averaged 127.40 CU for
TypeHelm and 123.03 for Rootbit. If those operations keep equal weights,
the two estimates meet when deposits make up about 6.34% of successful
calls. The benchmark gives deposits 7.14%.

## Try a deposit quote

Save this as `quote.ts` and run `typehelm build quote.ts --sbpf v3`
with the CLI built from this checkout. The quote calculates the smallest
deposit that buys the same number of whole shares as the proposed amount.
It writes that number to a scratch account anyone can overwrite.
No tokens move.

```ts
import { type Mut, type u64, mulDiv, mulDivCeil, require } from "typehelm";

const SBPF_V3_DIRECT = true;
const SBPF_V3_FLOW = true;
const SBPF_V3_FINANCE = true;
const SBPF_V3_FUSION = true;
const SBPF_V3_DISPATCH = true;
const SBPF_V3_DECODE = true;
const SBPF_V3_REDUCE = true;
const SBPF_V3_ABI = true;
const SBPF_V3_FIXED = true;
const SBPF_V3_POOL = true;
const SBPF_V3_DIV = true;

export interface Quote { value: u64; }

export function quote(state: Mut<Quote>, amount: u64, supply: u64, reserve: u64): void {
  require(reserve > 0n, "empty reserve");
  require(supply > 0n, "empty supply");
  const shares = mulDiv(amount, supply, reserve);
  require(shares > 0n, "deposit too small");
  state.value = mulDivCeil(shares, reserve, supply);
}
```

Check that the build manifest reports `directV3.status` as `direct`.
Remove `SBPF_V3_DIV` to keep [Phase 26](../pool-v3/README.md) code
generation. Both `typehelm` and `typesol` imports work.

The new flag keeps the existing instruction and account layouts.
Switching to [raw input](../abi-v3/README.md#when-to-use-raw-input)
is a separate decision. It requires a matching client and state layout.
Compact errors also require a separate flag and omit diagnostic logs.

## How the compiler saves work

* **Deposits.** If `q = floor(amount * supply / reserve)`, then
  `ceil(q * reserve / supply)` equals `amount - floor(remainder / supply)`.
  The remainder is smaller than the reserve, so subtracting the two low
  products modulo 2^64 recovers it exactly. The [compiler](../../../src/compiler/sbpf/flow.ts)
  checks that the selected share count matches the saved positive quotient.
  If the other reserve limits the deposit, it can still use ordinary division.
* **Claims.** Two adjacent assignments can share a divisor when their
  inputs are immutable and the guards prove the bounds. The
  [division routine](../../../src/compiler/sbpf/ratio.ts) splits the share
  into 21-bit parts for divisors from 2^32 through 2^42 minus one. Larger
  divisors share one normalization step. For smaller divisors the remainder products fit in 64 bits.
* **Input checks.** The compiler reuses checked arguments and moves
  selector bounds to the two outer leaves of a sorted dispatch tree.
  With one fixed raw account, it can address both state and arguments
  from the loader input when the offsets fit. It still checks the owner,
  write permission and exact lengths.

## Costs by operation

These are successful raw calls with compact errors on the reference sample.

* Claims fell from 168.94 to 122.82 CU. Rootbit averaged 119.21.
* Deposits fell from 376.30 to 295.55 CU. Rootbit averaged 360.15.
* Withdrawals fell from 188.98 to 178.98 CU. Rootbit averaged 190.35.

For the [4,860 deposits with a 64-bit operand](widths.csv), TypeHelm
averaged 299.99 CU and Rootbit averaged 354.86. For the 3,720 claims
in that group the means were 166.04 and 163.24. These groups use the
largest arithmetic input, excluding slippage thresholds.

The [checked calculation binary](stack.csv) grew from 16,696 to 17,136
bytes. With raw input and compact errors it grew from 9,648 to 10,048
bytes. Rootbit's binary measured 8,392 bytes.

## Local results

The table shows mean CU per call in LiteSVM 0.18.1 on Linux x64.
Lower is better. Both TypeHelm columns use the tagged layout with
checked errors. The [pinned Rootbit port](../README.md) uses raw input
and compact errors for calculations. These tests measure local compute
use. They do not measure network fees or latency.

| Workload | Calls | Phase 26 | Phase 27 | Rootbit | Lean-SVM | rattlec |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Swap, stake, repay and fill | 40,000 | 3,155.19 | 3,155.19 | 3,111.17 | 5,892.83 | 8,180.33 |
| Rejected signed actions | 280,000 | 1,070.99 | 1,070.99 | 970.62 | 2,871.73 | 4,250.16 |
| Liquidation | 10,000 | 3,168.51 | 3,168.51 | 3,126.24 | 5,926.05 | 8,217.05 |
| Rejected liquidations | 90,000 | 1,077.73 | 1,077.73 | 969.74 | 3,056.59 | 4,436.04 |
| Calculations | 140,000 | 162.77 | 149.62 | 139.96 | 424.88 | 706.18 |
| Rejected calculations | 140,000 | 170.27 | 168.19 | 58.25 | 136.06 | 354.75 |

Across [both samples and error profiles](changes.csv), 1,097,850 tagged
calls used fewer CU than Phase 26, 1,282,494 tied and 19,656 used more.
Of the slower calls, 19,652 were rejected deposits and four were
output-fee swaps. The signed actions had unchanged costs.

## Checks

The [division replay](division.csv) checks results against BigInt and
compares logs with Phase 26. All 40,960 pairs matched. Of these, 12,254
used fewer CU, 8,192 tied and 20,514 used more. The extra branch before
a wide product costs compute when the divisor already has its top bit
set. All 8,192 paired receipt cases improved.

The six benchmark programs compiled directly. The [compatibility
corpus](corpus.csv) covers 81 programs in three configurations. Both
optimized configurations used LLVM fallback on all 81 programs.

## Reproduce locally

Follow the [Linux setup](../README.md#reproduce-locally). Set `WORK` to
the scratch directory from `run.sh`. Set `OLD` and `NEW` to the scratch
directories printed by the first and second commands. The raw runner
builds a separate copy of the pinned harness with an additional untagged
port. Set `RAW` to its printed directory. Set `LIQ` to the scratch directory printed by `liquidation.py`.
Keep generated keypairs private.

```sh
python3 -B benchmarks/phase12/optimize.py "$WORK" --pool-v3
python3 -B benchmarks/phase12/optimize.py "$WORK" --div-v3
python3 -B benchmarks/phase12/abi-v3/raw.py "$WORK" "$NEW"
python3 -B benchmarks/phase12/liquidation.py "$WORK" --div-v3
node benchmarks/phase12/corpus.mjs --div-v3 > "$NEW/corpus.csv" 2> "$NEW/passes.log"
node benchmarks/phase12/div-v3/division.mjs > "$NEW/division.csv"
python3 -B benchmarks/phase12/pool-v3/widths.py "$WORK" "$RAW" > "$NEW/widths.csv"
python3 -B benchmarks/phase12/fast-v3/inspect_builds.py "$OLD" "$NEW" --div-v3
for name in corpus stack changes operations allocation optimized division widths; do
  cmp "$NEW/$name.csv" "benchmarks/phase12/div-v3/$name.csv"
done
for ext in csv json; do
  cmp "$RAW/raw.$ext" "benchmarks/phase12/div-v3/raw.$ext"
  cmp "$LIQ/liquidation.$ext" "benchmarks/phase12/div-v3/liquidation.$ext"
done
```
