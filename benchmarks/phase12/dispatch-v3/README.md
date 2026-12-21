# SBPF v3 financial dispatch, division and CPI

The checked calculation program used 193.85 compute units (CU) per successful
call, down from 200.73 in [Phase 20](../fusion-v3/README.md). The fee schedule
saved the most, dropping from 271.74 to 246.93 CU. Rootbit still led all six
workload groups in this comparison.

## Try it

Save this example as `quote.ts` and run `typehelm build quote.ts --sbpf v3`
using the CLI built from this checkout.

```ts
import { type u64, mulDiv, require } from "typehelm";

const SBPF_V3_DIRECT = true;
const SBPF_V3_FLOW = true;
const SBPF_V3_FINANCE = true;
const SBPF_V3_FUSION = true;
const SBPF_V3_DISPATCH = true;

export function quote(amount: u64, factor: u64): u64 {
  require(amount <= 1000000000000000000n && factor <= 1000000000000000000n, "scale");
  return mulDiv(amount, factor, 1000000000000000000n);
}
```

Check `directV3.status` in the build manifest. The example should report
`direct`. Removing `SBPF_V3_DISPATCH` restores Phase 20 behavior. The new
option defaults to off. Both `typehelm` and `typesol` imports work.
Unsupported programs still use LLVM.

## What changed

- The [dispatcher](../../../src/compiler/sbpf/dispatch.ts) groups consecutive
  values of one bounded selector by the first matching branch. It keeps a
  leading equality check first and balances the remaining comparisons.
  It leaves calls, account reads and arithmetic in source order.
- [Division](../../../src/compiler/sbpf/ratio.ts) skips normalization when
  the divisor already has its high bit set. For a bounded decimal product,
  the compiler can prove the result fits and skip the overflow check.
  If the first factor equals the scale, the result is the second factor.
  Unsigned division by a literal power of two can use a right shift.
- [Transfers](../../../src/compiler/sbpf/invoke.ts) can reuse pointers when
  consecutive calls use the same program and account in the same position.
  Each call refreshes the amount and account data lengths. A transfer that
  ends a void instruction returns the CPI status directly.
- The [account reader](../../../src/compiler/sbpf/accounts.ts) uses the
  declared count as proof of the account limit only when the counts match.
  Extra or duplicate accounts still take the general path.

## Local results

Mean CU per call in LiteSVM 0.18.1, using the checked reference sample.
Lower is better. The [benchmark setup](../README.md) explains the different
input layouts and error profiles of the pinned ports.

| Workload | Calls | Phase 20 | Phase 21 | Rootbit | Lean-SVM | rattlec |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Swap, stake, repay and fill | 40,000 | 3,167.44 | 3,164.44 | 3,111.17 | 5,892.83 | 8,180.33 |
| Rejected signed actions | 280,000 | 1,086.60 | 1,085.60 | 970.62 | 2,871.73 | 4,250.16 |
| Liquidation | 10,000 | 3,180.51 | 3,177.51 | 3,126.24 | 5,926.05 | 8,217.05 |
| Rejected liquidations | 90,000 | 1,092.07 | 1,091.07 | 969.74 | 3,056.59 | 4,436.04 |
| Calculations | 140,000 | 200.73 | 193.85 | 139.96 | 424.88 | 706.18 |
| Rejected calculations | 140,000 | 187.71 | 182.28 | 58.25 | 136.06 | 354.75 |

Both profiles used fewer CU on all 2.4 million [paired calls](changes.csv)
across the reference and holdout samples. The [liquidation run](liquidation.csv)
uses a separate sample. For successful calculations, the median fell from
134 to 131 CU and the 95th percentile from 456 to 450 CU.

The [checked calculation binary](stack.csv) shrank from 21,896 to 21,008
bytes. It contains more frame-relative doubleword register stores, up from
57 to 70. These static counts include addressable locals and spills.
The combined size of the four checked signed programs fell by 96 bytes.

Rootbit averaged 53.27 CU less per successful signed action and 53.89 CU
less per successful calculation. The biggest gap was on rejected calculations.
Compact mode suppresses automatic diagnostic logs. It brought those calls
down to 79.24 CU, still above Rootbit's 58.25. The [full comparison](optimized.csv)
and [per-operation changes](operations.csv) cover both profiles. These
measurements do not estimate transaction fees or latency on a live network.

## Reproduce locally

Follow the [Linux setup](../README.md#reproduce-locally). Set `WORK` to the
baseline directory from `run.sh`. Set `OLD` and `NEW` to the scratch directories
printed by the first and second commands. Keep generated keypairs private.

```sh
python3 -B benchmarks/phase12/optimize.py "$WORK" --fusion-v3
python3 -B benchmarks/phase12/optimize.py "$WORK" --dispatch-v3
python3 -B benchmarks/phase12/liquidation.py "$WORK" --dispatch-v3
node benchmarks/phase12/corpus.mjs --dispatch-v3 > "$NEW/corpus.csv" 2> "$NEW/passes.log"
node benchmarks/phase12/dispatch-v3/ratios.mjs > "$NEW/ratios.csv"
python3 -B benchmarks/phase12/fast-v3/inspect_builds.py "$OLD" "$NEW" --dispatch-v3
for name in corpus stack changes operations allocation optimized ratios; do
  cmp "$NEW/$name.csv" "benchmarks/phase12/dispatch-v3/$name.csv"
done
```

The [arithmetic replay](ratios.mjs) compares results and diagnostic logs
with Phase 20 and checks results against BigInt. All [40,960 pairs](ratios.csv)
matched. Of those, 25,104 used fewer CU and 15,856 tied.
The [compatibility corpus](corpus.csv) checks loading and IDLs
for 81 programs in three configurations. The benchmark scripts verify the
[program hashes](optimized.json) and [liquidation hashes](liquidation.json).
