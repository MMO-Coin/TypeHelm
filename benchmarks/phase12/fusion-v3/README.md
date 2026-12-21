# SBPF v3 register promotion and instruction fusion

The checked financial program used 200.73 compute units (CU) per successful
call, down from 213.93 in [Phase 19](../finance-v3/README.md). The compiler
kept more temporary values in registers and emitted fewer instructions for
fixed-point math. The checked program also shrank by 1,440 bytes.

## Try it

Save this as `quote.ts` and run `typehelm build quote.ts --sbpf v3` with the
CLI built from this checkout.

```ts
import { type u64, mulDiv, mulDivCeil } from "typehelm";

const SBPF_V3_DIRECT = true;
const SBPF_V3_FLOW = true;
const SBPF_V3_FINANCE = true;
const SBPF_V3_FUSION = true;

export function quote(amount: u64, price: u64, scale: u64): u64 {
  const fee = mulDivCeil(amount, 35n, 10000n);
  return mulDiv(amount - fee, price, scale);
}
```

Look for `directV3.status` in the build manifest. A value of `direct` means
TypeHelm emitted the program itself. Unsupported instructions still use the
LLVM fallback. Remove `SBPF_V3_FUSION` to keep the Phase 19 path. The new
option defaults to off and works with both `typehelm` and `typesol` imports.

## What the compiler does

[Register promotion](../../../src/compiler/sbpf/promote.ts) follows both sides
of a branch and accounts for registers that calls can overwrite. It moves a
private stack word into a register only when the register is available along
every path that needs that value. CPI buffers and return data stay in memory.

[Arithmetic lowering](../../../src/compiler/sbpf/flow.ts) uses a bit test for
parity and combines constant fee calculations when the operands fit.
[Wide division](../../../src/compiler/sbpf/ratio.ts) tests whether the product
fits in 64 bits before computing its high word. It uses the remainder to round
a narrow quotient up. Squaring at a fixed decimal scale lets the compiler
compute one cross product and double it.

[Account validation](../../../src/compiler/sbpf/accounts.ts) reuses length
checks from the walk over distinct, fixed-size records. Duplicate keys, extra
accounts and token extensions still take the general path. The
[LiteSVM tests](../../../test/cli/flow-v3.test.ts) exercise short records,
Token-2022 extensions, signer checks, PDA transfers and rollback.

## Results

Mean CU per call for the checked reference sample in LiteSVM 0.18.1.
Lower is better. The [benchmark setup](../README.md) explains the different
input layouts and error profiles of the pinned ports.

| Workload | Calls | Phase 19 | Phase 20 | Rootbit | Lean-SVM | rattlec |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Swap, stake, repay and fill | 40,000 | 3,186.44 | 3,167.44 | 3,111.17 | 5,892.83 | 8,180.33 |
| Rejected signed actions | 280,000 | 1,097.28 | 1,086.60 | 970.62 | 2,871.73 | 4,250.16 |
| Liquidation | 10,000 | 3,196.51 | 3,180.51 | 3,126.24 | 5,926.05 | 8,217.05 |
| Rejected liquidations | 90,000 | 1,103.18 | 1,092.07 | 969.74 | 3,056.59 | 4,436.04 |
| Calculations | 140,000 | 213.93 | 200.73 | 139.96 | 424.88 | 706.18 |
| Rejected calculations | 140,000 | 191.24 | 187.71 | 58.25 | 136.06 | 354.75 |

Rootbit led all six groups. TypeHelm used 56.27 CU more per successful
signed action and 60.76 CU more per successful calculation. The widest gaps
among successful calculations were the fee schedule (117.52 CU) and receipt
claim (113.64 CU). These local measurements do not predict live fees or latency.

Across both profiles and both samples, all 2.4 million [paired calls](changes.csv)
used fewer CU than in Phase 19. This count excludes the [liquidation run](liquidation.csv).
The [operation breakdown](operations.csv) shows the largest savings. On the
checked reference sample the median successful calculation fell from 156 to
134 CU and the 95th percentile from 471 to 456 CU.

Compact mode suppresses automatic error logs. In that mode a wrong owner
cost 69 CU against Rootbit's 119. A missing signature cost 61 CU against 8.
The [individual results](optimized.csv) include wins, ties and losses.

The [disassembly counts](stack.csv) for the checked calculation program fell
from 188 to 46 doubleword loads and from 161 to 57 register stores through the
frame pointer. These static counts include addressable data as well as spills.
The four checked signed binaries shrank from 34,640 to 34,352 bytes combined.
[Native pass counters](allocation.csv) start after direct code generation.

## Reproduce locally

Follow the [Linux setup](../README.md#reproduce-locally). Set `WORK` to the
baseline directory from `run.sh` and `OLD` and `NEW` to the scratch directories
printed by the first and second commands. Keep generated keypairs private.

```sh
python3 -B benchmarks/phase12/optimize.py "$WORK" --finance-v3
python3 -B benchmarks/phase12/optimize.py "$WORK" --fusion-v3
python3 -B benchmarks/phase12/liquidation.py "$WORK" --fusion-v3
node benchmarks/phase12/corpus.mjs --fusion-v3 > "$NEW/corpus.csv" 2> "$NEW/passes.log"
node benchmarks/phase12/fusion-v3/ratios.mjs > "$NEW/ratios.csv"
python3 -B benchmarks/phase12/fast-v3/inspect_builds.py "$OLD" "$NEW" --fusion-v3
for name in corpus stack changes operations allocation optimized ratios; do
  cmp "$NEW/$name.csv" "benchmarks/phase12/fusion-v3/$name.csv"
done
```

The [arithmetic replay](ratios.mjs) checks floor, ceiling and fixed-scale
division against BigInt and compares the two direct builds' outputs and logs.
All [24,576 pairs](ratios.csv) used fewer CU with fusion.

Each run checks the [benchmark hashes](optimized.json) and
[liquidation hashes](liquidation.json). The [compatibility corpus](corpus.csv)
tracks default, checked and compact binary sizes for 81 programs. It tests
loading and IDL compatibility separately from execution costs.
