# Direct financial arithmetic on SBPF v3

The [Phase 18 backend](../flow-v3/README.md) used LLVM for the benchmark's
14-operation calculation program. With `SBPF_V3_FINANCE` enabled, TypeHelm
emits SBPF directly for that program, including its 50 calls to `mulDiv` and
`mulDivCeil`. All five signed programs also compile directly.

## Try it

Save this example as `quote.ts`. From a build of this checkout, run
`typehelm build quote.ts --sbpf v3`.

```ts
import { type u64, mulDivCeil } from "typehelm";

const SBPF_V3_DIRECT = true;
const SBPF_V3_FLOW = true;
const SBPF_V3_FINANCE = true;

export function quote(amount: u64, rate: u64, scale: u64): u64 {
  return mulDivCeil(amount, rate, scale);
}
```

Check `directV3.status` in the build manifest. A value of `direct` means the
compiler emitted the ELF itself. If the instruction uses an unsupported feature
or exceeds the backend's limits, `fallback` means LLVM built the whole program.
Leave out `SBPF_V3_FINANCE` to keep the previous compilation path. Existing
`typesol` imports still work.

## What changed

- [Multiply and divide](../../../src/compiler/sbpf/ratio.ts) now accepts
  variable rates and divisors. The compiler uses a 128-bit intermediate when
  needed and rounds up for `mulDivCeil`. A zero divisor returns error 5101.
  A quotient above the u64 limit returns 5100. For some fixed decimal scales,
  including 10^18, it can split each factor into smaller parts.
- [Range checks](../../../src/compiler/sbpf/flow.ts) track assignments across
  branches. When the bounds prove a product fits, the compiler can use ordinary
  u64 arithmetic. It can also inline a single level of pure, same-file u64
  helpers with a final return. Loops and recursive calls still require LLVM.
- [Account validation](../../../src/compiler/sbpf/accounts.ts) checks the actual
  data length before advancing by a fixed offset. Duplicate entries, extra
  accounts and unexpected lengths take the general path. Owner, signer and
  discriminator checks still run.
- [Transfers](../../../src/compiler/sbpf/invoke.ts) to the same program in a
  straight sequence can reuse the instruction descriptor and meta flags.
  Each call refreshes the amount and account views. Reuse stops at a branch.

## Results

Mean compute units per call in LiteSVM 0.18.1, checked reference inputs.
Lower is better. The [comparison setup](../README.md) describes the pinned
ports and the differences in their input layouts and error handling.

| Workload | Calls | Phase 18 | Phase 19 | Rootbit | Lean-SVM | rattlec |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Swap, stake, repay and fill | 40,000 | 3,219.69 | 3,186.44 | 3,111.17 | 5,892.83 | 8,180.33 |
| Rejected signed actions | 280,000 | 1,107.99 | 1,097.28 | 970.62 | 2,871.73 | 4,250.16 |
| Liquidation | 10,000 | 3,233.51 | 3,196.51 | 3,126.24 | 5,926.05 | 8,217.05 |
| Rejected liquidations | 90,000 | 1,114.51 | 1,103.18 | 969.74 | 3,056.59 | 4,436.04 |
| Calculations | 140,000 | 237.74 | 213.93 | 139.96 | 424.88 | 706.18 |
| Rejected calculations | 140,000 | 207.68 | 191.24 | 58.25 | 136.06 | 354.75 |

Rootbit led all six groups. TypeHelm used 75.27 CU more per signed action
and 73.97 more per successful calculation. These figures measure compute
in the local ports. They do not predict live fees or latency.

The [paired results](changes.csv) show where the mean hides a tradeoff.
Of 140,000 successful calculations, 95,673 used fewer CU, 2 tied and 44,325
used more. The median rose from 147 to 156 CU while the 95th percentile fell
from 563 to 471. Adding liquidity saved 85.42 CU on average. Operations 11
through 13 cost more on every successful input. The [operation table](operations.csv)
includes both reference and holdout samples.

All 40,000 successful signed calls improved. The four [checked binaries](stack.csv)
shrank from 35,704 to 34,640 bytes combined. The checked calculation binary
grew from 19,808 to 23,336 bytes. Its compact version shrank from 13,064 to
12,872 bytes. Compact errors suppress automatic diagnostics. With that option,
a wrong state owner cost 71 CU against Rootbit's 119, while a missing signature
cost 63 against 8. See the [full results](optimized.csv),
[liquidations](liquidation.csv) and [code generation counts](allocation.csv).

## Reproduce locally

Follow the [Linux setup](../README.md#reproduce-locally). Set `WORK` to the
baseline directory from `run.sh`. Set `OLD` and `NEW` to the scratch directories
printed by the first and second commands. Keep generated keypairs private.

```sh
python3 -B benchmarks/phase12/optimize.py "$WORK" --flow-v3
python3 -B benchmarks/phase12/optimize.py "$WORK" --finance-v3
python3 -B benchmarks/phase12/liquidation.py "$WORK" --finance-v3
node benchmarks/phase12/corpus.mjs --finance-v3 > "$NEW/corpus.csv" 2> "$NEW/passes.log"
node benchmarks/phase12/finance-v3/ratios.mjs > "$NEW/ratios.csv"
python3 -B benchmarks/phase12/fast-v3/inspect_builds.py "$OLD" "$NEW" --finance-v3
for name in corpus stack changes operations allocation optimized ratios; do
  cmp "$NEW/$name.csv" "benchmarks/phase12/finance-v3/$name.csv"
done
```

The [arithmetic replay](ratios.mjs) compares direct SBPF and LLVM on 4,096
inputs for each of three operations and two error profiles. It checks all
24,576 pairs against BigInt and compares error logs. See the
[results by operation and error](ratios.csv) and [compiler tests](../../../test/cli/flow-v3.test.ts).

Two runs produced identical [calculation and signed action hashes](optimized.json)
and [liquidation hashes](liquidation.json). Each replayed 2.4 million TypeHelm
calls against frozen outputs and ran 600,000 liquidation calls across six
builds. All 81 programs in the [compatibility corpus](corpus.csv) took the
LLVM fallback. All three builds per program loaded with matching IDLs.
The checked Docker binaries matched the local ones.
