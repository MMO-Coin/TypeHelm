# Vault coverage, signed transfers and the combined dispatcher

The [combined build](combined.csv) runs all 14 operations in 8,320 bytes.
That saves 48 bytes compared with [Phase 35](../tune-v3/combined.csv)
and 72 bytes compared with Rootbit. With raw inputs and compact errors,
TypeHelm averaged fewer compute units (CU) for 13 successful operations
and all 14 rejection paths on both samples. Vault coverage tied at 50 CU.

## Four regressions in Phase 35

The table shows the mean CU for 10,000 successful calls per operation in
the reference sample. The results use the small, vault-first dispatcher
throughout.

| Operation | [Phase 34](../blend-v3/combined.csv) | Phase 35 | Phase 36 | Rootbit |
| --- | ---: | ---: | ---: | ---: |
| Input-fee swap | 192.92 | 193.92 | 192.92 | 200.64 |
| Output-fee swap | 190.82 | 191.82 | 190.82 | 202.38 |
| Add liquidity | 279.31 | 280.31 | 278.31 | 360.15 |
| Purchase | 265.35 | 266.35 | 264.22 | 309.04 |

Every successful call to these four operations saved at least 1 CU
against Phase 35. Across all 560,000 [paired calls](paired.csv), 92,138
used less compute than Phase 35 and 467,862 tied. None used more.

Against Rootbit, TypeHelm used less compute on 476,250 calls, tied on
61,553 and used more on 22,197. The losses include 20,919 successes
and 1,278 rejections. The mean for an operation can hide these differences.

## Vault coverage

The tagged vault-first build now uses 60 CU instead of 61. For a single
tagged state account, the compiler can keep the loader's original base
pointer and adjust the offsets on individual accesses. It still checks
account ownership, writability, size and the discriminator.

The [boundary replay](vault.csv) covers 12,288 arithmetic inputs and 72
invalid requests. A standalone raw vault uses 48 CU and fits in 696 bytes
with compact errors. It takes eight arguments and omits the selector, so
the comparison below uses full dispatchers only. Each mean covers
140,000 reference calls with equal weight per operation.

| Raw inputs and compact errors | ELF bytes | Vault success CU | Mean success CU | Mean rejection CU |
| --- | ---: | ---: | ---: | ---: |
| [Balanced](raw.csv) | 8,432 | 52 | 125.39 | 49.03 |
| [Vault first](hot.csv) | 8,432 | 50 | 125.97 | 49.61 |
| [Small](small.csv) | 8,320 | 52 | 126.53 | 49.32 |
| [Small with vault first](combined.csv) | 8,320 | 50 | 127.32 | 50.10 |
| Rootbit | 8,392 | 50 | 139.96 | 58.25 |

Compact errors are a separate choice. With checked errors and the
balanced raw build, rejected reference calls averaged 152.96 CU.
Choose the error behavior your client expects before comparing costs.

## Signed execution

The [small build](signed-small.csv) checks the first eight bytes of a mint
before calling the helper for the remaining 24. If the first word matches,
the helper still compares the entire suffix. The compiler also reuses
pointers while preparing token transfers.

Each successful small call saved 10 CU compared with
[Phase 35 small](../tune-v3/signed-small.csv). Each small binary grew by
8 bytes. The four transfer programs now total 17,304 bytes, compared with
17,576 for Rootbit. Small still uses more compute than Rootbit on
successful calls. The [fast build](optimized.csv) totals 20,208 bytes,
down from 20,304. It used less compute than Rootbit on all 80,000
successes and 560,000 rejections in the two transfer samples.

| Reference success | Small bytes | Rootbit bytes | Fast CU | Small CU | Rootbit CU |
| --- | ---: | ---: | ---: | ---: | ---: |
| Swap | 4,360 | 4,416 | 3,104.30 | 3,175.30 | 3,118.03 |
| Stake | 4,288 | 4,368 | 3,087.28 | 3,156.28 | 3,101.92 |
| Repay | 4,320 | 4,384 | 3,095.75 | 3,159.75 | 3,105.41 |
| Fill | 4,336 | 4,408 | 3,103.54 | 3,172.54 | 3,119.31 |
| [Liquidate](liquidation.csv), separate sample | 4,384 | 4,464 | 3,114.50 | 3,178.50 | 3,126.24 |

## Options and compatibility

Start with the [Phase 35 flags](../tune-v3/README.md#options-and-compatibility)
and add `const SBPF_V3_FOLD = true;`. This pass requires `SBPF_V3_TUNE`.
Without the new flag, the compiler retains the earlier code paths. The
pass removes dead register copies and unsigned subtraction checks that
an earlier comparison or a positive constant divisor already proves safe.

- `SBPF_V3_SMALL = true` selects the smaller builds.
- `SBPF_V3_HOT = 10n` gives vault coverage priority. The combined build
  enables both options.
- Omit `SBPF_V3_SIGNER_FIRST` to keep tag-first error priority. Omit
  `COMPACT_ERRORS` if your client needs detailed error codes.

## Verification

Across the [tagged](changes.csv), [raw and liquidation](regressions.csv)
replays, 1,664,276 calls used less compute than Phase 35 and 2,055,724
tied. None used more. These measurements use the balanced dispatcher
and fast signed builds. The small and vault-first comparisons are
separate. The [division replay](division.csv) matched Phase 35 on all
40,960 fast calls.

The local suite passed 3,339 tests in 290 files with no skips, including
29 Docker tests. A separate run passed all 689 flow tests with tag-first
error priority. The mint comparison check covered 264 calls with equal
mints and single-byte changes on either account. All 103 reference
binaries matched. Twelve Phase 35 builds retained their IDLs and generated
clients. The [compatibility corpus](corpus.csv) used LLVM fallback for
all 81 programs.

The measurements cover local execution and binary size. They do not
measure network fees or latency.

## Reproduce locally

Follow the [Linux setup](../README.md#reproduce-locally). Set `WORK` to
the scratch directory from `run.sh`. Set `OLD` and `NEW` to the scratch
directories printed by the first and second commands. The raw runner
builds a separate copy of the pinned harness with an additional untagged
port. Set `RAW` to its printed directory. Set `LIQ` to the scratch directory printed by `liquidation.py`.
To check for regressions, also run the raw and liquidation tools on
Phase 35 and set `OLD_RAW` and `OLD_LIQ` to those scratch directories.
Keep generated keypairs private.

The existing replay tools keep their CSV headers. In this directory,
`trim_cu` in `hot.csv` and `small.csv` means the balanced build. `blend_cu` in `combined.csv` also refers to the balanced build. In
`signed-small.csv`, `guard_cu` and `guard_bytes` refer to the fast build.

```sh
python3 -B benchmarks/phase12/optimize.py "$WORK" --tune-v3
python3 -B benchmarks/phase12/optimize.py "$WORK" --fold-v3
python3 -B benchmarks/phase12/abi-v3/raw.py "$WORK" "$NEW"
python3 -B benchmarks/phase12/trim-v3/profiles.py "$WORK" "$RAW"
python3 -B benchmarks/phase12/trim-v3/profiles.py "$WORK" "$RAW" --combined
cmp "$RAW/combined.csv" "benchmarks/phase12/fold-v3/combined.csv"
cmp "$RAW/hot.csv" "benchmarks/phase12/fold-v3/hot.csv"
cmp "$RAW/small.csv" "benchmarks/phase12/fold-v3/small.csv"
node benchmarks/phase12/blend-v3/owners.mjs "$NEW"
node benchmarks/phase12/fold-v3/mints.mjs "$NEW"
node benchmarks/phase12/guard-v3/vault.mjs "$NEW" > "$NEW/vault.csv"
python3 -B benchmarks/phase12/liquidation.py "$WORK" --fold-v3
node benchmarks/phase12/corpus.mjs --fold-v3 > "$NEW/corpus.csv" 2> "$NEW/passes.log"
node benchmarks/phase12/fold-v3/division.mjs --check > "$NEW/division.csv"
node benchmarks/phase12/fold-v3/division.mjs --small > "$NEW/small-division.csv"
python3 -B benchmarks/phase12/pool-v3/widths.py "$WORK" "$RAW" > "$NEW/widths.csv"
python3 -B benchmarks/phase12/fast-v3/inspect_builds.py "$OLD" "$NEW" --fold-v3
python3 -B benchmarks/phase12/abi-v3/raw.py "$WORK" "$OLD"
python3 -B benchmarks/phase12/liquidation.py "$WORK" --tune-v3
python3 -B benchmarks/phase12/fold-v3/paired.py "$WORK" "$OLD_RAW" "$RAW" > "$NEW/paired.csv"
python3 -B benchmarks/phase12/fold-v3/regressions.py "$OLD_RAW" "$RAW" "$OLD_LIQ" "$LIQ" "$NEW" > "$NEW/regressions.csv"
python3 -B benchmarks/phase12/guard-v3/signed.py "$WORK" "$NEW" "$LIQ" "$NEW/signed-small.csv"
for name in paired signed-small vault regressions corpus stack changes operations allocation optimized division widths; do
  cmp "$NEW/$name.csv" "benchmarks/phase12/fold-v3/$name.csv"
done
for ext in csv json; do
  cmp "$RAW/raw.$ext" "benchmarks/phase12/fold-v3/raw.$ext"
  cmp "$LIQ/liquidation.$ext" "benchmarks/phase12/fold-v3/liquidation.$ext"
done
```
