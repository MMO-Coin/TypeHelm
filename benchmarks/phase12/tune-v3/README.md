# Wallet allowance, receipt claims and signed transfers

The [combined build](combined.csv) fits all 14 operations in 8,368 bytes.
Rootbit uses 8,392 bytes. On both samples, TypeHelm averaged fewer compute
units (CU) for 13 successful operations and all 14 rejection paths. Vault
coverage tied at 50 CU.

## How much each call costs

The table compares the same compact, vault-first build across phases.
Each row covers 10,000 successful calls from the reference sample.

| Operation | [Phase 34](../blend-v3/combined.csv) | Phase 35 | Rootbit |
| --- | ---: | ---: | ---: |
| Wallet allowance | 57.14 | 56.14 | 56.43 |
| Receipt claim | 123.89 | 118.89 | 119.21 |
| Remove liquidity | 186.25 | 179.25 | 190.35 |
| Vault coverage | 50.00 | 50.00 | 50.00 |
| Cost and priority | 87.00 | 85.00 | 87.00 |

The [paired replay](paired.csv) shows the spread behind those means. Of
10,000 wallet calls, 2,945 cost less than Rootbit and 7,055 tied. Receipt
claims cost less on 4,162 calls, tied on 884 and cost more on 4,954. Larger
savings on some claims brought the mean down. Across both samples, Rootbit
used less compute on 20,919 of 280,000 successes and 1,282 of 280,000 rejections.

Putting the first two selectors closer to the root adds one comparison to
both swaps, deposits and purchases. Each successful call to those four
operations costs 1 CU more than in Phase 34. Some rejected deposits cost
2 CU more. Across both samples, 130,399 combined calls improved, 260,000
tied and 169,601 cost more. The mean cost of a rejected call on the
reference sample rose from 50.12 to 50.15 CU.

## Choosing a build

These measurements use the raw input layout and compact errors. Each mean
weights the 14 operations equally across 140,000 calls per outcome on the
reference sample.

| Build | ELF bytes | Vault success CU | Mean success CU | Mean rejection CU |
| --- | ---: | ---: | ---: | ---: |
| [Balanced](raw.csv) | 8,480 | 52 | 125.83 | 49.08 |
| [Vault first](hot.csv) | 8,480 | 50 | 126.40 | 49.65 |
| [Small](small.csv) | 8,368 | 52 | 126.97 | 49.36 |
| [Small with vault first](combined.csv) | 8,368 | 50 | 127.75 | 50.15 |
| Rootbit | 8,392 | 50 | 139.96 | 58.25 |

Use the balanced build for an even mix of operations. Prioritize vault
coverage if it accounts for most calls. The [standalone vault](vault.csv)
costs 48 CU and uses 696 bytes with raw inputs and compact errors. It has
eight arguments and no selector, so the table excludes it.

## Signed programs

The [small build](signed-small.csv) folds the offset of the token owner
into the shared key comparison. Each program saves 32 bytes and each
successful call saves 4 CU compared with [Phase 34 small](../blend-v3/signed-small.csv).
The four transfer programs total 17,272 bytes, down from 17,400. Rootbit
uses 17,576 bytes.

| Success on reference inputs | Small bytes | Rootbit bytes | Fast CU | Small CU | Rootbit CU |
| --- | ---: | ---: | ---: | ---: | ---: |
| Swap | 4,352 | 4,416 | 3,107.30 | 3,185.30 | 3,118.03 |
| Stake | 4,280 | 4,368 | 3,090.28 | 3,166.28 | 3,101.92 |
| Repay | 4,312 | 4,384 | 3,098.75 | 3,169.75 | 3,105.41 |
| Fill | 4,328 | 4,408 | 3,106.54 | 3,182.54 | 3,119.31 |
| [Liquidate](liquidation.csv), separate sample | 4,376 | 4,464 | 3,117.50 | 3,188.50 | 3,126.24 |

The [fast build](optimized.csv) uses 20,304 bytes for the four transfer
programs. With compact errors, it beat Rootbit on all 80,000 successes
and 560,000 rejections. The small build costs 71 to 78 CU more per
success than the fast build. Choose it when deployment size matters more
than execution cost.

## Options and compatibility

Start with the [Phase 34 options](../blend-v3/README.md#compiler-options-and-compatibility)
and add `const SBPF_V3_TUNE = true;`. It requires `SBPF_V3_BLEND`.
Omitting the new flag keeps the previous compiler paths. Keep
`SBPF_V3_SIGNER_FIRST` off for tag-first error priority.

- `SBPF_V3_SMALL = true` shares a high product between checked division
  and normalized floors. A floor with a proven numerator bound skips the
  redundant overflow and rounding checks. The last quotient digit can
  reuse the low divisor register after the final oversized trial.
- `SBPF_V3_HOT = 10n` gives the vault selector priority. The combined
  build enables both options. Both selector bounds still apply.
- The raw code generator can add values already in registers before
  multiplying them by weights. It keeps the original loads if a call,
  store, branch or register write could invalidate the result.

## Verification

The [tagged](changes.csv) and [raw and liquidation](regressions.csv) comparisons
cover 3,720,000 paired calls against Phase 34 with the balanced dispatcher
and fast signed programs. Compute fell on 609,276 calls and stayed the
same on 3,110,724. The optional small and vault-first profiles have
separate results above. In [40,960 division cases](division.csv), the fast
profile improved on 30,276 calls and tied on 10,684. Against the same
Phase 34 fast baseline, the small helper tied on 27,068 and cost more
on 13,892. Run the division script with `--small` to check that tradeoff.

The local suite passed 3,260 tests across 290 files with no skips. An
expanded set of 614 tests then passed with each error priority. It checks
single-byte changes in both token accounts' owner and mint fields.
All 103 reference binaries matched. Twelve Phase 34 programs kept their
IDLs and generated clients. The [compatibility corpus](corpus.csv) used
LLVM fallback for all 81 programs. These are local execution costs.
Network fees and latency are outside this comparison.

## Reproduce locally

Follow the [Linux setup](../README.md#reproduce-locally). Set `WORK` to
the scratch directory from `run.sh`. Set `OLD` and `NEW` to the scratch
directories printed by the first and second commands. The raw runner
builds a separate copy of the pinned harness with an additional untagged
port. Set `RAW` to its printed directory. Set `LIQ` to the scratch directory printed by `liquidation.py`.
To check for regressions, also run the raw and liquidation tools on
Phase 34 and set `OLD_RAW` and `OLD_LIQ` to those scratch directories.
Keep generated keypairs private.

The existing replay tools keep their CSV headers. In this directory,
`trim_cu` in `hot.csv` and `small.csv` means the balanced build. `blend_cu` in `combined.csv` also refers to the balanced build. In
`signed-small.csv`, `guard_cu` and `guard_bytes` refer to the fast build.

```sh
python3 -B benchmarks/phase12/optimize.py "$WORK" --blend-v3
python3 -B benchmarks/phase12/optimize.py "$WORK" --tune-v3
python3 -B benchmarks/phase12/abi-v3/raw.py "$WORK" "$NEW"
python3 -B benchmarks/phase12/trim-v3/profiles.py "$WORK" "$RAW"
python3 -B benchmarks/phase12/trim-v3/profiles.py "$WORK" "$RAW" --combined
cmp "$RAW/combined.csv" "benchmarks/phase12/tune-v3/combined.csv"
cmp "$RAW/hot.csv" "benchmarks/phase12/tune-v3/hot.csv"
cmp "$RAW/small.csv" "benchmarks/phase12/tune-v3/small.csv"
node benchmarks/phase12/blend-v3/owners.mjs "$NEW"
node benchmarks/phase12/guard-v3/vault.mjs "$NEW" > "$NEW/vault.csv"
python3 -B benchmarks/phase12/liquidation.py "$WORK" --tune-v3
node benchmarks/phase12/corpus.mjs --tune-v3 > "$NEW/corpus.csv" 2> "$NEW/passes.log"
node benchmarks/phase12/tune-v3/division.mjs --check > "$NEW/division.csv"
node benchmarks/phase12/tune-v3/division.mjs --small > "$NEW/small-division.csv"
python3 -B benchmarks/phase12/pool-v3/widths.py "$WORK" "$RAW" > "$NEW/widths.csv"
python3 -B benchmarks/phase12/fast-v3/inspect_builds.py "$OLD" "$NEW" --tune-v3
python3 -B benchmarks/phase12/abi-v3/raw.py "$WORK" "$OLD"
python3 -B benchmarks/phase12/liquidation.py "$WORK" --blend-v3
python3 -B benchmarks/phase12/tune-v3/paired.py "$WORK" "$OLD_RAW" "$RAW" > "$NEW/paired.csv"
python3 -B benchmarks/phase12/tune-v3/regressions.py "$OLD_RAW" "$RAW" "$OLD_LIQ" "$LIQ" "$NEW" > "$NEW/regressions.csv"
python3 -B benchmarks/phase12/guard-v3/signed.py "$WORK" "$NEW" "$LIQ" "$NEW/signed-small.csv"
for name in paired signed-small vault regressions corpus stack changes operations allocation optimized division widths; do
  cmp "$NEW/$name.csv" "benchmarks/phase12/tune-v3/$name.csv"
done
for ext in csv json; do
  cmp "$RAW/raw.$ext" "benchmarks/phase12/tune-v3/raw.$ext"
  cmp "$LIQ/liquidation.$ext" "benchmarks/phase12/tune-v3/liquidation.$ext"
done
```
