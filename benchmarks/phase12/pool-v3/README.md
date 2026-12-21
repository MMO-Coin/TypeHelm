# Pool arithmetic on SBPF v3

On 10,000 successful withdrawals, TypeHelm averaged 188.98 compute units
(CU) with raw input. Rootbit averaged 190.35. The tagged TypeHelm build
averaged 195.98 CU, down from 220.76 in [Phase 25](../fixed-v3/README.md).

The [raw replay](raw.csv) used an 80-byte input and a 48-byte state
account for both programs. TypeHelm used fewer CU on 6,289 withdrawals
and more on 3,711. On the holdout sample it averaged 188.97 CU against
Rootbit's 190.24.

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
const SBPF_V3_POOL = true;

export interface Quote { value: u64; }

export function quote(state: Mut<Quote>, receipts: u64, supply: u64): void {
  require(receipts > 0n, "empty claim");
  require(receipts <= supply, "receipts exceed supply");
  state.value = mulDiv(receipts, state.value, supply);
}
```

Initialize the scratch account's `value` with the pool balance before
each quote. Any caller can overwrite it. The example moves no tokens.
Check that the build manifest reports `directV3.status` as `direct`.
Remove `SBPF_V3_POOL` to keep Phase 25 code generation. Both
`typehelm` and `typesol` imports work.

Keep the existing tags for deployed clients. The separate
[raw layout](../abi-v3/README.md#when-to-use-raw-input) needs its own
state account and client. The new flag leaves the layout unchanged.

## What the compiler changed

The [emitter](../../../src/compiler/sbpf/flow.ts) can prove that the
supply is positive from the two checks in the example. It tracks the
relationship between immutable values in the branch where it holds.
The first multiplication checks whether the product fits in 64 bits.
If it does, one ordinary division gives the result.

For larger products, the [division routine](../../../src/compiler/sbpf/ratio.ts)
works with 32-bit digits. When a trial digit fits in 32 bits but is too
large, the difference between its product and the available remainder
tells the compiler's routine whether to subtract one or two. Larger
estimates still use a carry check. The routine writes both digits
directly into the result registers.

The share and general division paths now use the same code for the last
two digits. The [checked calculation binary](stack.csv) shrank from
17,128 to 16,696 bytes. With raw input and compact errors it shrank
from 10,032 to 9,648 bytes. Rootbit's binary measured 8,392 bytes.

## Where the costs differ

These figures use raw input and compact errors on the reference sample.
Each operation has 10,000 successful calls.

* Receipt claims averaged 168.94 CU against Rootbit's 119.21.
* Adding liquidity averaged 376.30 CU against 360.15.
* Removing liquidity averaged 188.98 CU against 190.35.

The [input breakdown](widths.csv) groups calls by the largest operand
used in the calculation. TypeHelm used fewer CU on all 5,079 withdrawals
where every operand fit in 63 bits. When at least one operand needed
64 bits, Rootbit won 3,711 of 4,921 calls. This breakdown describes the
sample. It does not establish which instructions caused the difference.

## Local results

The table shows mean CU per call in LiteSVM 0.18.1 on Linux x64.
Lower is better. Both TypeHelm columns use the tagged layout and
checked errors. The [pinned Rootbit port](../README.md) uses raw
input and compact errors for calculations.

| Workload | Calls | Phase 25 | Phase 26 | Rootbit | Lean-SVM | rattlec |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Swap, stake, repay and fill | 40,000 | 3,155.19 | 3,155.19 | 3,111.17 | 5,892.83 | 8,180.33 |
| Rejected signed actions | 280,000 | 1,070.99 | 1,070.99 | 970.62 | 2,871.73 | 4,250.16 |
| Liquidation | 10,000 | 3,168.51 | 3,168.51 | 3,126.24 | 5,926.05 | 8,217.05 |
| Rejected liquidations | 90,000 | 1,077.73 | 1,077.73 | 969.74 | 3,056.59 | 4,436.04 |
| Calculations | 140,000 | 167.45 | 162.77 | 139.96 | 424.88 | 706.18 |
| Rejected calculations | 140,000 | 171.77 | 170.27 | 58.25 | 136.06 | 354.75 |

Across both samples and profiles, 320,494 of the 2,400,000
[tagged calls](changes.csv) used fewer CU than Phase 25. The rest tied.
[Liquidation](liquidation.csv) ran separately and its costs stayed the same.

Across all 14 calculations, raw TypeHelm with compact errors averaged
155.69 CU on success and 59.33 on rejection. Rootbit averaged 139.96
and 58.25. These figures measure local execution. Network fees and
latency depend on the transaction and cluster.

## Checks

The [division replay](division.csv) compares both error profiles with
Phase 25 and checks each result against BigInt. It covers quotient
corrections, remainder carries, oversized trial digits and positive
pool shares. All 24,576 pairs matched on results and logs.

All six benchmark programs compiled directly. The [compatibility
corpus](corpus.csv) tests 81 programs in three configurations. Both
optimized configurations used LLVM fallback for all 81 programs.

## Reproduce locally

Follow the [Linux setup](../README.md#reproduce-locally). Set `WORK` to
the scratch directory from `run.sh`. Set `OLD` and `NEW` to the scratch
directories printed by the first and second commands. The raw runner
builds a separate copy of the pinned harness with an additional untagged
port. Set `RAW` to its printed directory. Set `LIQ` to the scratch directory printed by `liquidation.py`.
Keep generated keypairs private.

```sh
python3 -B benchmarks/phase12/optimize.py "$WORK" --fixed-v3
python3 -B benchmarks/phase12/optimize.py "$WORK" --pool-v3
python3 -B benchmarks/phase12/abi-v3/raw.py "$WORK" "$NEW"
python3 -B benchmarks/phase12/liquidation.py "$WORK" --pool-v3
node benchmarks/phase12/corpus.mjs --pool-v3 > "$NEW/corpus.csv" 2> "$NEW/passes.log"
node benchmarks/phase12/pool-v3/division.mjs > "$NEW/division.csv"
python3 -B benchmarks/phase12/pool-v3/widths.py "$WORK" "$RAW" > "$NEW/widths.csv"
python3 -B benchmarks/phase12/fast-v3/inspect_builds.py "$OLD" "$NEW" --pool-v3
for name in corpus stack changes operations allocation optimized division widths; do
  cmp "$NEW/$name.csv" "benchmarks/phase12/pool-v3/$name.csv"
done
for ext in csv json; do
  cmp "$RAW/raw.$ext" "benchmarks/phase12/pool-v3/raw.$ext"
  cmp "$LIQ/liquidation.$ext" "benchmarks/phase12/pool-v3/liquidation.$ext"
done
```
