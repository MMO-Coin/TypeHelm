# Register reuse across SBPF v3 branches

On 140,000 successful calculations, TypeHelm averaged 128.24 compute
units (CU) with raw inputs and compact errors. [Phase 28](../claim-v3/README.md)
averaged 136.65 CU on the same inputs. Rootbit averaged 139.96 CU.
The [holdout sample](raw.csv) gave similar results at 128.16 CU for
TypeHelm and 139.89 CU for Rootbit.

Each of the 14 operations gets 10,000 inputs. TypeHelm had the lower
mean on 12 operations, up from four. Both swaps, fee schedules, vesting,
rent transitions, compute fees, priority and block capacity moved ahead
on both samples. Rootbit still spent less on wallet
allowance (56.43 vs 57.14 CU) and vault coverage (50 vs 54 CU).
Across individual successful calls TypeHelm won 112,942, tied 5,065
and lost 21,993. The raw compact ELF shrank from 10,016 to 9,024 bytes.
Rootbit's file was 8,392 bytes.

## Using the existing client

The tagged build with checked errors averaged 139.04 CU on successful
calculations. It beat Rootbit on 29,833 individual calls. Large savings
on liquidity operations offset small losses on many other calls. For
rejected calculations this build averaged 166.42 CU. The raw compact
build used 52.00 CU and Rootbit used 58.25 CU.

Save this example as `quote.ts` and run `typehelm build quote.ts --sbpf v3`
with the CLI built from this checkout. It keeps the existing account
and instruction tags. The two results round down independently.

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
const SBPF_V3_OPS = true;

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

`SBPF_V3_OPS` opts into the new pass on top of the claim profile. Leave
it out to reproduce the earlier profile. `COMPACT_ERRORS` suppresses
automatic failure logs. The [raw layout](../abi-v3/README.md) needs
a separate client and state account. Switching to raw changes the
wire format even if the TypeScript fields stay the same.

## What the compiler does

- The allocator tracks values across forward branches. It reuses a
  calculation only when every incoming path supplies the same value.
  A write separates aliases that still need the original bits. If the
  values cannot fit, the compiler keeps the original instruction sequence.
- The pass can reuse immutable argument loads. It leaves account loads
  uncached. Raw paths that call a helper save the input pointer. Leaf
  paths can use the entry register directly.
- The compiler recognizes explicit wrapping and saturating sums. Ordinary
  addition keeps its overflow checks. It also reuses a quotient assigned
  immediately after a comparison and skips the first multiplication by
  the fixed-point identity.

## Local results

These are mean CU per instruction on the pinned Linux LiteSVM ports.
The two TypeHelm columns use tags and checked errors. Rootbit uses raw
inputs and compact errors for calculations. Signed actions include
two token calls. Liquidation has its own sample. The numbers measure
execution, excluding network fees and latency.

| Workload | Calls | Phase 28 | Phase 29 | Rootbit | Lean-SVM | rattlec |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Swap, stake, repay and fill | 40,000 | 3,155.19 | 3,155.19 | 3,111.17 | 5,892.83 | 8,180.33 |
| Rejected signed actions | 280,000 | 1,070.99 | 1,070.99 | 970.62 | 2,871.73 | 4,250.16 |
| Liquidation | 10,000 | 3,168.51 | 3,168.51 | 3,126.24 | 5,926.05 | 8,217.05 |
| Rejected liquidations | 90,000 | 1,077.73 | 1,077.73 | 969.74 | 3,056.59 | 4,436.04 |
| Calculations | 140,000 | 146.86 | 139.04 | 139.96 | 424.88 | 706.18 |
| Rejected calculations | 140,000 | 167.56 | 166.42 | 58.25 | 136.06 | 354.75 |

The [paired changes](changes.csv) cover 2.4 million calls across two
profiles and two samples. Compared with Phase 28, 664,354 used fewer CU
and 1,735,646 tied. No call used more. Signed actions and the separate liquidation sample saw no savings.
The [operation breakdown](operations.csv) and [raw comparisons](raw.csv)
show how much the result depends on the workload and layout.

## Regression checks

The [division replay](division.csv) covers 40,960 cases across floor,
ceiling, shares, receipt pairs and deposits. It compares values against
BigInt, checks error logs and records the cost for three profiles.
The [compatibility corpus](corpus.csv) uses LLVM fallback. Its 81
programs do not count as direct backend coverage.

## Reproduce locally

Follow the [Linux setup](../README.md#reproduce-locally). Set `WORK` to
the scratch directory from `run.sh`. Set `OLD` and `NEW` to the scratch
directories printed by the first and second commands. The raw runner
builds a separate copy of the pinned harness with an additional untagged
port. Set `RAW` to its printed directory. Set `LIQ` to the scratch directory printed by `liquidation.py`.
Keep generated keypairs private.

```sh
python3 -B benchmarks/phase12/optimize.py "$WORK" --claim-v3
python3 -B benchmarks/phase12/optimize.py "$WORK" --ops-v3
python3 -B benchmarks/phase12/abi-v3/raw.py "$WORK" "$NEW"
python3 -B benchmarks/phase12/liquidation.py "$WORK" --ops-v3
node benchmarks/phase12/corpus.mjs --ops-v3 > "$NEW/corpus.csv" 2> "$NEW/passes.log"
node benchmarks/phase12/ops-v3/division.mjs --check > "$NEW/division.csv"
python3 -B benchmarks/phase12/pool-v3/widths.py "$WORK" "$RAW" > "$NEW/widths.csv"
python3 -B benchmarks/phase12/fast-v3/inspect_builds.py "$OLD" "$NEW" --ops-v3
for name in corpus stack changes operations allocation optimized division widths; do
  cmp "$NEW/$name.csv" "benchmarks/phase12/ops-v3/$name.csv"
done
for ext in csv json; do
  cmp "$RAW/raw.$ext" "benchmarks/phase12/ops-v3/raw.$ext"
  cmp "$LIQ/liquidation.$ext" "benchmarks/phase12/ops-v3/liquidation.$ext"
done
```
