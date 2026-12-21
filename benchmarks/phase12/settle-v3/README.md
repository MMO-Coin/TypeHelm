# Settlement costs and dispatcher changes on SBPF v3

Across 40,000 signed swaps, stakes, repayments and fills, TypeHelm
used 32.22 fewer compute units (CU) per call than [Phase 29](../ops-v3/README.md).
Rootbit still led by 11.80 CU. Liquidations saved 31.01 CU on average,
leaving an 11.26 CU gap to Rootbit.

## Calculation tradeoffs

The dispatcher tests the first selector earlier and splits a three-way
choice after the first interval. That moves one comparison from wallet
allowance to receipt claims and another from vault coverage to compute
fees. The [reference and holdout samples](raw.csv) each give every
operation 10,000 inputs. The average across the 14 calculations stayed
the same. A workload with more receipts than allowances may cost more.

With raw inputs and compact errors, wallet allowance averaged 56.14 CU
against Rootbit's 56.43 CU. Vault coverage fell from 54 to 53 CU.
Rootbit used 50 CU. Receipts rose from 116.89 to 117.89 CU and compute
fees from 60.66 to 61.66 CU. Both still cost less than Rootbit on average.

TypeHelm had the lower mean on 13 of the 14 successful calculations in
both samples. It won 115,776 of the 140,000 individual reference calls,
tied 9,283 and lost 14,941. Its overall reference mean was 128.24 CU
against 139.96 CU for Rootbit. The holdout means were 128.16 and 139.89 CU.

## Local results

Each entry is mean CU per instruction on the pinned Linux LiteSVM ports.
The TypeHelm columns use the existing tagged layout and checked errors.
Rootbit uses raw inputs and compact errors for calculations. Signed
actions include two token calls. Liquidation uses a separate sample.
These numbers measure execution. They exclude fees and network latency.

| Workload | Calls | Phase 29 | Phase 30 | Rootbit | Lean-SVM | rattlec |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Swap, stake, repay and fill | 40,000 | 3,155.19 | 3,122.97 | 3,111.17 | 5,892.83 | 8,180.33 |
| Rejected signed actions | 280,000 | 1,070.99 | 1,057.65 | 970.62 | 2,871.73 | 4,250.16 |
| Liquidation | 10,000 | 3,168.51 | 3,137.50 | 3,126.24 | 5,926.05 | 8,217.05 |
| Rejected liquidations | 90,000 | 1,077.73 | 1,062.61 | 969.74 | 3,056.59 | 4,436.04 |
| Calculations | 140,000 | 139.04 | 139.04 | 139.96 | 424.88 | 706.18 |
| Rejected calculations | 140,000 | 166.42 | 166.42 | 58.25 | 136.06 | 354.75 |

The [paired changes](changes.csv) compare each call with the previous
profile. See [individual operations](operations.csv) for success and
failure paths and [liquidation results](liquidation.csv) for the costs
of each rejection reason.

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

Leave out `SBPF_V3_SETTLE` to keep the Phase 29 profile. Compact errors
and the [raw layout](../abi-v3/README.md) remain separate options.
Raw programs need their own state layout and client.

## Compiler changes

- Eligible multi-account programs keep pointers to the account keys.
  The fast walk and the fallback for duplicates use the same offsets.
  Token transfers still refresh data lengths on each call.
- Within a straight sequence of checks, the allocator can reuse loads.
  A store, call or branch target ends the sequence. A program with a
  single PDA search can keep the output address across bump attempts.
- Direct programs without constants can drop the empty read-only
  segment. The raw compact calculation ELF fell from 9,024 to 8,960
  bytes. Rootbit's file was 8,392 bytes. The four checked signed
  programs together shrank by 1,000 bytes and liquidation by 240 bytes.

The [division replay](division.csv) compares three profiles on 40,960
inputs and checks results against BigInt. The [compatibility corpus](corpus.csv)
covers 81 programs that use LLVM fallback.

## Reproduce locally

Follow the [Linux setup](../README.md#reproduce-locally). Set `WORK` to
the scratch directory from `run.sh`. Set `OLD` and `NEW` to the scratch
directories printed by the first and second commands. The raw runner
builds a separate copy of the pinned harness with an additional untagged
port. Set `RAW` to its printed directory. Set `LIQ` to the scratch directory printed by `liquidation.py`.
Keep generated keypairs private.

```sh
python3 -B benchmarks/phase12/optimize.py "$WORK" --ops-v3
python3 -B benchmarks/phase12/optimize.py "$WORK" --settle-v3
python3 -B benchmarks/phase12/abi-v3/raw.py "$WORK" "$NEW"
python3 -B benchmarks/phase12/liquidation.py "$WORK" --settle-v3
node benchmarks/phase12/corpus.mjs --settle-v3 > "$NEW/corpus.csv" 2> "$NEW/passes.log"
node benchmarks/phase12/settle-v3/division.mjs --check > "$NEW/division.csv"
python3 -B benchmarks/phase12/pool-v3/widths.py "$WORK" "$RAW" > "$NEW/widths.csv"
python3 -B benchmarks/phase12/fast-v3/inspect_builds.py "$OLD" "$NEW" --settle-v3
for name in corpus stack changes operations allocation optimized division widths; do
  cmp "$NEW/$name.csv" "benchmarks/phase12/settle-v3/$name.csv"
done
for ext in csv json; do
  cmp "$RAW/raw.$ext" "benchmarks/phase12/settle-v3/raw.$ext"
  cmp "$LIQ/liquidation.$ext" "benchmarks/phase12/settle-v3/liquidation.$ext"
done
```
