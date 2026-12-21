# Signed actions, vault coverage and liquidation on SBPF v3

The [reference replay](optimized.csv) gave TypeHelm a lower mean compute
cost than Rootbit on each of the four signed actions. The same held on
the holdout sample. The narrowest lead was on repayment, where TypeHelm
averaged 3,104.75 compute units (CU) against Rootbit's 3,105.41. Rootbit
still won 5,043 of the 10,000 individual reference repayments.

Across all four signed actions, this profile saved 16.25 CU per successful
call over [Phase 30](../settle-v3/README.md). [Liquidation](liquidation.csv)
saved 14 CU. Rejections depend on error reporting. With compact errors,
TypeHelm averaged 960.44 CU on rejected signed actions and 961.73 CU on
rejected liquidations. The checked builds below retain the messages.

## Local replay

Each entry is mean CU per instruction on the pinned Linux LiteSVM ports.
The TypeHelm columns use tagged inputs and checked errors. Rootbit uses
raw inputs and compact errors for calculations. Signed actions include
two token calls. Liquidation has a separate sample. These tests measure
execution and exclude fees and network latency.

| Workload | Calls | Phase 30 | Phase 31 | Rootbit | Lean-SVM | rattlec |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Swap, stake, repay and fill | 40,000 | 3,122.97 | 3,106.72 | 3,111.17 | 5,892.83 | 8,180.33 |
| Rejected signed actions | 280,000 | 1,057.65 | 1,048.73 | 970.62 | 2,871.73 | 4,250.16 |
| Liquidation | 10,000 | 3,137.50 | 3,123.50 | 3,126.24 | 5,926.05 | 8,217.05 |
| Rejected liquidations | 90,000 | 1,062.61 | 1,053.28 | 969.74 | 3,056.59 | 4,436.04 |
| Calculations | 140,000 | 139.04 | 138.97 | 139.96 | 424.88 | 706.18 |
| Rejected calculations | 140,000 | 166.42 | 166.42 | 58.25 | 136.06 | 354.75 |

## Raw inputs and vault coverage

With [raw inputs and compact errors](raw.csv), TypeHelm used fewer CU
on average on 13 of 14 successful calculations in both samples.
The reference means were 127.39 CU for TypeHelm and 139.96 for Rootbit.
On the holdout they were 127.32 and 139.89. For rejected reference calls
they were 51.66 and 58.25.

Receipt claims and compute fees each recovered the 1 CU lost in Phase 30.
Vault coverage still costs 53 CU against Rootbit's 50. For a workload
dominated by vault coverage, adding `const SBPF_V3_HOT = 10n;` to the
benchmark program checks that selector first and costs 51 CU.

The [separate replay](hot.csv) includes every operation. Prioritizing vault
coverage raises the reference mean from 127.39 to 127.96 CU at equal
weights. With the other 13 operations equally frequent, the hint pays
off when vault coverage exceeds 27.78% of successful calls. All headline
results use the same balanced build without a selector hint.

## Program sizes and regressions

The raw compact ELF shrank from 8,960 to 8,864 bytes. Rootbit used
8,392 bytes. The four compact signed programs [together](stack.csv)
shrank from 21,272 to 21,072 bytes, compared with 17,576 for Rootbit.
The compact liquidation ELF fell from 5,392 to 5,360 bytes. Rootbit
used 4,464 bytes. Sharing the fallback validator adds a stack slot and
increases static stack accesses on the signed programs.

The [tagged comparison](changes.csv) and [raw and liquidation comparison](regressions.csv)
cover 3,720,000 paired calls across the two error profiles. Of those,
1,655,112 used fewer CU and 2,064,888 tied with Phase 30. No call in
the balanced replay used more CU. The [operation breakdown](operations.csv)
shows how much each tagged path changed.

## How to enable the pass

Use the CLI built from this checkout. Save this program as `quote.ts`
and run `typehelm build quote.ts --sbpf v3`. The example keeps the
existing tags and rounds each result down independently.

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
const SBPF_V3_SETTLE = true;
const SBPF_V3_PACK = true;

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

Leave out `SBPF_V3_PACK` to keep the Phase 30 profile. Compact errors
and the [raw layout](../abi-v3/README.md) remain separate options.
Raw programs need their own state layout and client.

The optional `SBPF_V3_HOT` hint takes a nonnegative integer up to
2,147,483,647. It applies to an interior selector with its own branch
in a bounded dispatcher that ends in account writes. A range, either
endpoint or a value outside the dispatch table keeps the normal order.
A program with a single calculation, like the example above, has no
dispatch table to reorder.

## Compiler changes

- The raw ABI uses fixed offsets from one input pointer. This frees
  another register for locals across arithmetic calls. The compiler
  postpones saving the pointer until an operation needs it. A failed
  check can now exit before that copy.
- An eligible loader record can prove uniqueness and writability with
  one header read. Other flag combinations, duplicates, extensions and
  loaders without a direct input pointer take the general path.
- Writable token accounts share the fallback checks. The compiler can
  advance an account pointer in place when the original pointer and
  temporary are both dead after the transfer setup.

The [division replay](division.csv) checks 40,960 results against BigInt
and compares three profiles. The [compatibility corpus](corpus.csv)
covers 81 programs that use LLVM fallback.

## Reproduce locally

Follow the [Linux setup](../README.md#reproduce-locally). Set `WORK` to
the scratch directory from `run.sh`. Set `OLD` and `NEW` to the scratch
directories printed by the first and second commands. The raw runner
builds a separate copy of the pinned harness with an additional untagged
port. Set `RAW` to its printed directory. Set `LIQ` to the scratch directory printed by `liquidation.py`.
To check for regressions, also run the raw and liquidation tools on
Phase 30 and set `OLD_RAW` and `OLD_LIQ` to those scratch directories.
Keep generated keypairs private.

```sh
python3 -B benchmarks/phase12/optimize.py "$WORK" --settle-v3
python3 -B benchmarks/phase12/optimize.py "$WORK" --pack-v3
python3 -B benchmarks/phase12/abi-v3/raw.py "$WORK" "$NEW"
python3 -B benchmarks/phase12/pack-v3/hot.py "$WORK" "$RAW"
cmp "$RAW/hot.csv" "benchmarks/phase12/pack-v3/hot.csv"
python3 -B benchmarks/phase12/liquidation.py "$WORK" --pack-v3
node benchmarks/phase12/corpus.mjs --pack-v3 > "$NEW/corpus.csv" 2> "$NEW/passes.log"
node benchmarks/phase12/pack-v3/division.mjs --check > "$NEW/division.csv"
python3 -B benchmarks/phase12/pool-v3/widths.py "$WORK" "$RAW" > "$NEW/widths.csv"
python3 -B benchmarks/phase12/fast-v3/inspect_builds.py "$OLD" "$NEW" --pack-v3
python3 -B benchmarks/phase12/abi-v3/raw.py "$WORK" "$OLD"
python3 -B benchmarks/phase12/liquidation.py "$WORK" --settle-v3
python3 -B benchmarks/phase12/pack-v3/regressions.py "$OLD_RAW" "$RAW" "$OLD_LIQ" "$LIQ" "$NEW" > "$NEW/regressions.csv"
for name in regressions corpus stack changes operations allocation optimized division widths; do
  cmp "$NEW/$name.csv" "benchmarks/phase12/pack-v3/$name.csv"
done
for ext in csv json; do
  cmp "$RAW/raw.$ext" "benchmarks/phase12/pack-v3/raw.$ext"
  cmp "$LIQ/liquidation.$ext" "benchmarks/phase12/pack-v3/liquidation.$ext"
done
```
