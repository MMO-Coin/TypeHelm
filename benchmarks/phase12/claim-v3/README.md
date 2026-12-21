# Receipt claims and wide division on SBPF v3

TypeHelm averaged 116.89 compute units (CU) across 10,000 successful
receipt claims. [Phase 27](../div-v3/README.md) averaged 122.82 and
Rootbit averaged 119.21. The two compilers used raw input and compact
errors. TypeHelm used less compute than Rootbit on 7,526 claims, tied
on three and used more on 2,471.

On the [holdout sample](raw.csv), the means were 116.90 for TypeHelm
and 119.28 for Rootbit. With the existing tags and checked errors,
TypeHelm used 126.89 CU on the reference sample.

## Try a receipt quote

Save the following as `quote.ts` and run `typehelm build quote.ts --sbpf v3`
using the CLI built from this checkout. The first result gives the
receipts' share of the asset balance. The second gives their share of the
unreserved supply. Both round down. For 10 receipts out of 100, a balance
of 259 and a reserve of 20, the results are 25 and 8.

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
const SBPF_V3_POOL = true;
const SBPF_V3_DIV = true;
const SBPF_V3_CLAIM = true;

export interface Quote { assets: u64; unlocked: u64; }

export function quote(state: Mut<Quote>, receipts: u64, supply: u64, reserved: u64, balance: u64): void {
  require(supply > 0n, "empty supply");
  require(receipts <= supply, "excess receipts");
  require(reserved <= supply, "excess reserve");
  let assets = 0n;
  let unlocked = 0n;
  assets = mulDiv(receipts, balance, supply);
  unlocked = mulDiv(receipts, supply - reserved, supply);
  state.assets = assets;
  state.unlocked = unlocked;
}
```

Use a scratch account. Any caller can replace its contents. The example
moves no tokens. Check that the build manifest reports `directV3.status`
as `direct`.

The new flag is optional. Remove `SBPF_V3_CLAIM` to use Phase 27 with
the other flags above. Both `typehelm` and `typesol` imports work.
Existing clients can keep their tags. The [raw layout](../abi-v3/README.md#when-to-use-raw-input)
requires its own client and state account. Compact errors omit diagnostic
logs and require a separate flag.

## What changed

The [division routine](../../../src/compiler/sbpf/ratio.ts) adds the two
middle products of a 64-bit multiplication in one register. If the sum
wraps, it adds 2^32 to the high word. This keeps the carry exact without
splitting both middle products again.

For paired claims with a supply from 2^32 through 2^42 minus one, the
compiler estimates each quotient using the high part of the receipt
count. It subtracts the partial quotient times the supply from the low
product. The exact residual is less than 2^22 times the supply, so the
low 64 bits contain the full residual. A final division recovers the
remaining units. The compiler still checks the supply and both bounds.

Wide division now checks for an already normalized divisor before
testing for a single-word divisor. When the quotient needs two digits,
the second follows the first without a jump.

## Where the savings show up

The [input widths](widths.csv) use the largest arithmetic operand,
excluding slippage thresholds. For the 3,720 reference claims with a
64-bit input, TypeHelm averaged 159.17 CU and Rootbit averaged 163.24.
TypeHelm won 3,711 of those claims, tied three and lost six.

The [raw compact build](raw.csv) averaged 136.65 CU across the 14
successful calculations, compared with 139.96 for Rootbit. Deposits
averaged 284.41 against 360.15 and withdrawals 173.25 against 190.35.
TypeHelm led on four operation means. Rootbit led on ten and won
92,747 of the 140,000 individual calls. The benchmark gives each
operation equal weight.

The [checked calculation binary](stack.csv) fell from 17,136 to 17,104
bytes. The raw compact build fell from 10,048 to 10,016 bytes. Rootbit's
binary was 8,392 bytes.

## Local results

The table shows mean CU per call in LiteSVM 0.18.1 on Linux x64. Lower
is better. Both TypeHelm columns use tagged input with checked errors.
The [pinned Rootbit port](../README.md) uses raw input and compact
errors for calculations. Network fees and latency are outside this test.

| Workload | Calls | Phase 27 | Phase 28 | Rootbit | Lean-SVM | rattlec |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Swap, stake, repay and fill | 40,000 | 3,155.19 | 3,155.19 | 3,111.17 | 5,892.83 | 8,180.33 |
| Rejected signed actions | 280,000 | 1,070.99 | 1,070.99 | 970.62 | 2,871.73 | 4,250.16 |
| Liquidation | 10,000 | 3,168.51 | 3,168.51 | 3,126.24 | 5,926.05 | 8,217.05 |
| Rejected liquidations | 90,000 | 1,077.73 | 1,077.73 | 969.74 | 3,056.59 | 4,436.04 |
| Calculations | 140,000 | 149.62 | 146.86 | 139.96 | 424.88 | 706.18 |
| Rejected calculations | 140,000 | 168.19 | 167.56 | 58.25 | 136.06 | 354.75 |

Across [both samples and error profiles](changes.csv), 312,526 tagged
calls used less compute than Phase 27 and 2,087,474 tied. None used
more. The signed actions had unchanged costs.

## Regression checks

The [division replay](division.csv) checks each result against BigInt
and compares logs across Phases 26, 27 and 28. Of 40,960 cases, 32,324
used fewer CU than Phase 27 and 8,636 tied. All 16,384 floor and ceiling
cases improved over Phase 27. None exceeded their Phase 26 cost.
The isolated deposit test still has 1,182 cases that cost more than
Phase 26. Of those, 1,024 came from the group around 2^32.

Run the replay with `--check` to flag any case that costs more than
Phase 27. For floor and ceiling corrections the replay also checks
against Phase 26. Omit the flag to record all costs during tuning.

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
python3 -B benchmarks/phase12/optimize.py "$WORK" --div-v3
python3 -B benchmarks/phase12/optimize.py "$WORK" --claim-v3
python3 -B benchmarks/phase12/abi-v3/raw.py "$WORK" "$NEW"
python3 -B benchmarks/phase12/liquidation.py "$WORK" --claim-v3
node benchmarks/phase12/corpus.mjs --claim-v3 > "$NEW/corpus.csv" 2> "$NEW/passes.log"
node benchmarks/phase12/claim-v3/division.mjs --check > "$NEW/division.csv"
python3 -B benchmarks/phase12/pool-v3/widths.py "$WORK" "$RAW" > "$NEW/widths.csv"
python3 -B benchmarks/phase12/fast-v3/inspect_builds.py "$OLD" "$NEW" --claim-v3
for name in corpus stack changes operations allocation optimized division widths; do
  cmp "$NEW/$name.csv" "benchmarks/phase12/claim-v3/$name.csv"
done
for ext in csv json; do
  cmp "$RAW/raw.$ext" "benchmarks/phase12/claim-v3/raw.$ext"
  cmp "$LIQ/liquidation.$ext" "benchmarks/phase12/claim-v3/liquidation.$ext"
done
```
