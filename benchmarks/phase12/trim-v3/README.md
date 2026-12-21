# Shorter rejection paths and smaller SBPF v3 programs

On the [raw replay](raw.csv), TypeHelm used fewer compute units (CU) on
average than Rootbit for all 14 rejected calculations and 13 of the 14
successful ones. Both samples gave the same result. Vault coverage still
costs more on success. It took 53 CU with the balanced dispatcher, 51 CU
with the vault selector first and 50 CU in Rootbit.

The largest gain came from rejected withdrawals. The compiler can check
the first payout before calculating the second when it proves that the
second division cannot fail. That saved work on 3,245 of the 10,000
reference rejections. Their overall mean fell from 103.30 to 83.32 CU.
Rootbit averaged 98.90 CU. On the holdout, the means were 83.27 and
98.67 CU.

## Choosing a build

These measurements use the same 14 calculations with raw inputs and
compact errors. The reference sample weights each operation equally.

- **Balanced** uses 8,792 bytes, down from 8,864 in [Phase 31](../pack-v3/README.md).
  Mean CU was 126.98 on success and 50.23 on rejection. The holdout
  means were 126.90 and 50.21. Rootbit used 8,392 bytes and averaged
  139.96 and 58.25 CU on the reference sample.
- **[Smaller ELF](small.csv)** adds `const SBPF_V3_SMALL = true;`.
  The program takes 8,376 bytes, 16 fewer than Rootbit. It shares final
  account stores and part of the wide division routine. Mean CU rose to
  128.98 on success and 50.55 on rejection. Of 140,000 successful calls,
  105,000 used more CU than the balanced build. Withdrawals cost 13 CU
  more and vault coverage cost 1 CU more.
- **[Vault first](hot.csv)** adds `const SBPF_V3_HOT = 10n;` to the
  balanced build. It saves 2 CU per successful vault call. The overall
  mean rose to 127.55 CU. If the other 13 operations are equally common,
  the hint pays off above a 27.78% share of successful calls.

The [vault test](vault.mjs) checks both groups of three deductions against
BigInt. It starts with nonzero output fields and checks every byte after
each call. Across the three builds, two account layouts and two error
profiles, [9,216 boundary cases](vault.csv) covered 2,760 successes and
6,456 underflows. Another 54 checks covered short inputs, read-only
accounts, owner mismatches, invalid sizes and incorrect account tags.

## Tagged calls and checked errors

The table gives mean CU for the reference sample on the pinned Linux
LiteSVM ports. TypeHelm uses its tagged ABI and retains diagnostic
messages. Rootbit uses raw inputs for calculations and compact errors.
[Signed actions](optimized.csv) include two token calls.
[Liquidation](liquidation.csv) uses a separate sample. The replay
excludes fees and network latency.

| Workload | Calls | Phase 31 | Phase 32 | Rootbit | Lean-SVM | rattlec |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Swap, stake, repay and fill | 40,000 | 3,106.72 | 3,104.72 | 3,111.17 | 5,892.83 | 8,180.33 |
| Rejected signed actions | 280,000 | 1,048.73 | 1,047.30 | 970.62 | 2,871.73 | 4,250.16 |
| Liquidation | 10,000 | 3,123.50 | 3,121.50 | 3,126.24 | 5,926.05 | 8,217.05 |
| Rejected liquidations | 90,000 | 1,053.28 | 1,051.73 | 969.74 | 3,056.59 | 4,436.04 |
| Calculations | 140,000 | 138.97 | 138.91 | 139.96 | 424.88 | 706.18 |
| Rejected calculations | 140,000 | 166.42 | 165.00 | 58.25 | 136.06 | 354.75 |

On successful signed calls, TypeHelm used less compute than Rootbit
34,957 times and tied 5,043 times. With compact errors, rejected
signed calls averaged 959.01 CU and rejected liquidations averaged
960.17 CU. Two signed rejection paths still cost more than Rootbit.
Unsigned calls cost 11 versus 8 CU and zero amounts averaged 920.22
versus 915.92 CU.

The [four compact signed programs](stack.csv) shrank from 21,072 to
20,848 bytes combined. Rootbit used 17,576. The compact liquidation
program shrank from 5,360 to 5,304 bytes against Rootbit's 4,464.
Reusing the token owner constants adds a stack save and restore on
the alternate token path.

## Compatibility and regressions

The balanced build used less compute on 1,289,616 of 3,720,000 calls
and tied on 2,430,384 against Phase 31. No paired call used more.
See the [tagged results](changes.csv), [per-operation deltas](operations.csv)
and [raw and liquidation results](regressions.csv). The two optional builds
have separate comparisons above.

The direct loader can check for a complete payload while checking the
instruction tag. A short payload still takes the general path so that
signer, account and alias errors keep their original precedence.
The [division test](division.csv) compares 40,960 cases with BigInt and
checks error logs. The [compatibility corpus](corpus.csv) covers 81
programs compiled through LLVM.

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
const SBPF_V3_TRIM = true;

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

Leave out `SBPF_V3_TRIM` to reproduce the Phase 31 profile.
The smaller ELF option requires trimming. Neither option changes the
account layout. [Raw inputs](../abi-v3/README.md) need a matching client
and account layout. Compact errors remain a separate option.

## Reproduce locally

Follow the [Linux setup](../README.md#reproduce-locally). Set `WORK` to
the scratch directory from `run.sh`. Set `OLD` and `NEW` to the scratch
directories printed by the first and second commands. The raw runner
builds a separate copy of the pinned harness with an additional untagged
port. Set `RAW` to its printed directory. Set `LIQ` to the scratch directory printed by `liquidation.py`.
To check for regressions, also run the raw and liquidation tools on
Phase 31 and set `OLD_RAW` and `OLD_LIQ` to those scratch directories.
Keep generated keypairs private.

```sh
python3 -B benchmarks/phase12/optimize.py "$WORK" --pack-v3
python3 -B benchmarks/phase12/optimize.py "$WORK" --trim-v3
python3 -B benchmarks/phase12/abi-v3/raw.py "$WORK" "$NEW"
python3 -B benchmarks/phase12/trim-v3/profiles.py "$WORK" "$RAW"
cmp "$RAW/hot.csv" "benchmarks/phase12/trim-v3/hot.csv"
cmp "$RAW/small.csv" "benchmarks/phase12/trim-v3/small.csv"
node benchmarks/phase12/trim-v3/vault.mjs "$NEW" > "$NEW/vault.csv"
python3 -B benchmarks/phase12/liquidation.py "$WORK" --trim-v3
node benchmarks/phase12/corpus.mjs --trim-v3 > "$NEW/corpus.csv" 2> "$NEW/passes.log"
node benchmarks/phase12/trim-v3/division.mjs --check > "$NEW/division.csv"
python3 -B benchmarks/phase12/pool-v3/widths.py "$WORK" "$RAW" > "$NEW/widths.csv"
python3 -B benchmarks/phase12/fast-v3/inspect_builds.py "$OLD" "$NEW" --trim-v3
python3 -B benchmarks/phase12/abi-v3/raw.py "$WORK" "$OLD"
python3 -B benchmarks/phase12/liquidation.py "$WORK" --pack-v3
python3 -B benchmarks/phase12/trim-v3/regressions.py "$OLD_RAW" "$RAW" "$OLD_LIQ" "$LIQ" "$NEW" > "$NEW/regressions.csv"
for name in vault regressions corpus stack changes operations allocation optimized division widths; do
  cmp "$NEW/$name.csv" "benchmarks/phase12/trim-v3/$name.csv"
done
for ext in csv json; do
  cmp "$RAW/raw.$ext" "benchmarks/phase12/trim-v3/raw.$ext"
  cmp "$LIQ/liquidation.$ext" "benchmarks/phase12/trim-v3/liquidation.$ext"
done
```
