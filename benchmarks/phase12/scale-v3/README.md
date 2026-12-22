# Receipt claims, withdrawals and small signed programs

The [balanced raw build](raw.csv) used fewer compute units (CU) than
Rootbit on 20,000 successful receipt claims and 20,000 successful
liquidity withdrawals. That covers every success for these two
operations across the reference and holdout samples. The result depends
on the input layout. With tagged inputs, a claim averaged 121.17 CU on
the reference sample, above Rootbit's 119.21.

## Dispatcher costs

Each row uses compact errors and raw input. The first two CU columns
show means for 10,000 successful calls per operation. The last two
columns average 140,000 calls each across all 14 operations. These are
reference sample results.

| Build | ELF bytes | Claim CU | Withdraw CU | Success CU | Rejection CU |
| --- | ---: | ---: | ---: | ---: | ---: |
| [Phase 37 balanced](../entry-v3/raw.csv) | 8,400 | 114.89 | 171.25 | 124.97 | 48.96 |
| [Balanced](raw.csv) | 8,392 | 111.17 | 164.28 | 124.20 | 48.77 |
| [Small with vault first](combined.csv) | 8,304 | 115.17 | 172.28 | 125.98 | 49.84 |
| Rootbit | 8,392 | 119.21 | 190.35 | 139.96 | 58.25 |

The [small dispatcher](small.csv) fits in 8,280 bytes. Moving vault
coverage to the front adds 24 bytes and reduces vault execution from
52 to 49 CU. Rootbit takes 50 CU. The [vault-first build](hot.csv)
also works without the size option. Detailed errors cost more. The
balanced build with checked errors averaged 152.73 CU on rejection.

The combined build averaged fewer CU than Rootbit for all 14 operations,
on both success and rejection, in both samples. Across the
[560,000 paired calls](paired.csv), TypeHelm used less compute on
524,383, tied on 31,028 and used more on 4,589. Those losses include
209 successful claims. All 20,000 successful withdrawals used less
compute. Compared with Phase 37, 45,366 calls improved and 514,634
tied.

## Tagged calls and checked errors

The [website comparison](https://typehelm.com/#benchmarks) uses the reference sample.
For the interactive chart, TypeHelm keeps instruction tags. Rootbit uses raw inputs
for calculations. The chart reports mean compute units per call. Its error switch
changes only TypeHelm's diagnostics. The [tagged results](optimized.csv) cover
140,000 successes and 140,000 rejections for calculations, plus 40,000 successes
and 280,000 rejections for signed transfers. [Liquidation](liquidation.csv)
has a separate set of 10,000 successes and 90,000 rejections.

| Reference sample | TypeHelm checked | TypeHelm compact | Rootbit |
| --- | ---: | ---: | ---: |
| Calculation success | 134.90 | 134.83 | 139.96 |
| Calculation rejection | 162.59 | 58.63 | 58.25 |
| Signed transfer success | 3,097.72 | 3,097.72 | 3,111.17 |
| Signed transfer rejection | 1,042.73 | 954.44 | 970.62 |

For an application that needs diagnostic messages, compare the checked column.
For an existing tagged client, keep the tags when estimating costs.

## Small signed programs

The compiler reuses the state pointer and authority words while checking
both token owners. It still compares all 32 bytes of each owner. The
transfer helper also returns the account pointer and count needed for
the call. Each [small program](signed-small.csv) shrank by 16 bytes.
The four transfers total 17,432 bytes, compared with 17,576 for Rootbit
and 20,208 for the fast build. Liquidation runs separately.

| Success | Small bytes | Rootbit bytes | Fast CU | Small CU | Rootbit CU |
| --- | ---: | ---: | ---: | ---: | ---: |
| Swap | 4,392 | 4,416 | 3,104.30 | 3,158.30 | 3,118.03 |
| Stake | 4,320 | 4,368 | 3,087.28 | 3,139.28 | 3,101.92 |
| Repay | 4,352 | 4,384 | 3,095.75 | 3,142.75 | 3,105.41 |
| Fill | 4,368 | 4,408 | 3,103.54 | 3,155.54 | 3,119.31 |
| [Liquidate](liquidation.csv) | 4,416 | 4,464 | 3,114.50 | 3,161.50 | 3,126.24 |

These means use 10,000 successes per row from the reference sample
or the separate liquidation replay. For lower compute, the
[fast build](optimized.csv) with compact errors beat Rootbit on all
80,000 successful transfers and 560,000 rejections across both samples.

On the [small build](signed-pairs.csv), all 90,000 successful calls
saved 7 CU each compared with Phase 37. Across 740,000 calls, 470,000
improved and 270,000 tied. [Against Rootbit](signed-rootbit.csv), the
small build won 100 successes, tied 23 and lost 89,877. It used fewer
CU on all 270,000 rejections for missing signatures, wrong owners and
wrong PDAs.

## Options and compatibility

Start with the [Phase 37 flags](../entry-v3/README.md#options-and-compatibility)
and add `const SBPF_V3_SCALE = true;`. This option requires
`SBPF_V3_ENTRY` and a VM that initializes `r0` to zero on program entry.
It is off by default. Use the [Phase 36 profile](../fold-v3/README.md)
when the runtime cannot guarantee that initial value.

- Keep the tagged layout for existing clients that use discriminators.
  Enable `SBPF_V3_RAW` only for clients that use the raw layout.
- Omit `COMPACT_ERRORS` to retain detailed errors. Leave
  `SBPF_V3_SIGNER_FIRST` off to check the tag first.
- Set `SBPF_V3_SMALL = true` to reduce size. For the combined
  dispatcher, also set `SBPF_V3_HOT = 10n` to prioritize vault coverage.

The arithmetic pass skips a redundant quotient on full redemption.
It checks for overflow before taking a narrow product and skips
normalization when the divisor already has its top bit set. It can
inline a paired calculation when the caller has three free scratch
registers. The allocator preserves the live product argument in `r0`.

## Verification

In 3,720,000 [tagged](changes.csv), [raw and liquidation](regressions.csv)
comparisons with Phase 37, 181,464 calls used less compute and 3,538,536
tied. No call used more. The combined and small signed comparisons above
are separate. Each [standard](division.csv) and [small](size-division.csv)
division replay improved 11,408 cases and tied 29,552.
The [fallback corpus](corpus.csv) matched all 81 previous results.

The local suite passed 3,483 tests in 290 files, including 29 Docker
tests, with no skips. Additional checks covered 36 previous builds,
528 owner comparisons and 264 mint comparisons. These measurements
cover local LiteSVM execution and ELF sizes. They do not establish
network fees or latency.

## Reproduce locally

Follow the [Linux setup](../README.md#reproduce-locally). Set `WORK` to
the scratch directory from `run.sh`. Set `OLD` and `NEW` to the scratch
directories printed by the first and second commands. The raw runner
builds a separate copy of the pinned harness with an additional untagged
port. Set `RAW` to its printed directory. Set `LIQ` to the scratch directory printed by `liquidation.py`.
To check for regressions, also run the raw and liquidation tools on
Phase 37 and set `OLD_RAW` and `OLD_LIQ` to those scratch directories.
Keep generated keypairs private.

The existing replay tools keep their CSV headers. In this directory,
`trim_cu` in `hot.csv` and `small.csv` means the balanced build. `blend_cu` in `combined.csv` also refers to the balanced build. In
`signed-small.csv`, `guard_cu` and `guard_bytes` refer to the fast build.

```sh
python3 -B benchmarks/phase12/optimize.py "$WORK" --entry-v3
python3 -B benchmarks/phase12/optimize.py "$WORK" --scale-v3
python3 -B benchmarks/phase12/abi-v3/raw.py "$WORK" "$NEW"
python3 -B benchmarks/phase12/trim-v3/profiles.py "$WORK" "$RAW"
python3 -B benchmarks/phase12/trim-v3/profiles.py "$WORK" "$RAW" --combined
cmp "$RAW/combined.csv" "benchmarks/phase12/scale-v3/combined.csv"
cmp "$RAW/hot.csv" "benchmarks/phase12/scale-v3/hot.csv"
cmp "$RAW/small.csv" "benchmarks/phase12/scale-v3/small.csv"
node benchmarks/phase12/blend-v3/owners.mjs "$NEW"
node benchmarks/phase12/entry-v3/mints.mjs "$NEW"
node benchmarks/phase12/entry-v3/authorities.mjs "$NEW"
node benchmarks/phase12/guard-v3/vault.mjs "$NEW" > "$NEW/vault.csv"
python3 -B benchmarks/phase12/liquidation.py "$WORK" --scale-v3
node benchmarks/phase12/corpus.mjs --scale-v3 > "$NEW/corpus.csv" 2> "$NEW/passes.log"
node benchmarks/phase12/scale-v3/division.mjs --check > "$NEW/division.csv"
node benchmarks/phase12/scale-v3/division.mjs --small --check > "$NEW/size-division.csv"
python3 -B benchmarks/phase12/pool-v3/widths.py "$WORK" "$RAW" > "$NEW/widths.csv"
python3 -B benchmarks/phase12/fast-v3/inspect_builds.py "$OLD" "$NEW" --scale-v3
python3 -B benchmarks/phase12/abi-v3/raw.py "$WORK" "$OLD"
python3 -B benchmarks/phase12/liquidation.py "$WORK" --entry-v3
python3 -B benchmarks/phase12/scale-v3/paired.py "$WORK" "$OLD_RAW" "$RAW" > "$NEW/paired.csv"
python3 -B benchmarks/phase12/scale-v3/regressions.py "$OLD_RAW" "$RAW" "$OLD_LIQ" "$LIQ" "$NEW" > "$NEW/regressions.csv"
python3 -B benchmarks/phase12/guard-v3/signed.py "$WORK" "$NEW" "$LIQ" "$NEW/signed-small.csv"
python3 -B benchmarks/phase12/scale-v3/signed_pairs.py "$WORK" "$OLD" "$NEW" "$OLD_LIQ" "$LIQ" "$NEW/signed-pairs.csv" "$NEW/signed-rootbit.csv"
for name in paired signed-pairs signed-rootbit signed-small vault regressions corpus stack changes operations allocation optimized division size-division widths; do
  cmp "$NEW/$name.csv" "benchmarks/phase12/scale-v3/$name.csv"
done
for ext in csv json; do
  cmp "$RAW/raw.$ext" "benchmarks/phase12/scale-v3/raw.$ext"
  cmp "$LIQ/liquidation.$ext" "benchmarks/phase12/scale-v3/liquidation.$ext"
done
```
