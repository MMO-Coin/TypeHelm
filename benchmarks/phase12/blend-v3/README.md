# Vault coverage and signed program size

The [combined dispatcher](combined.csv) uses 8,384 bytes and runs vault
coverage in 50 compute units (CU). Rootbit uses 8,392 bytes and also takes
50 CU. Both figures cover the complete 14-operation program.

For the lowest average cost across all 14 operations, use the balanced
build. For a smaller deployment with frequent vault calls, consider
the combined build. The choice changes how much other operations cost.

## Raw inputs and compact errors

Each reference mean covers 140,000 calls with equal weight per operation.
All TypeHelm rows use the same input and account layouts.

| Build | ELF bytes | Vault success CU | Mean success CU | Mean rejection CU |
| --- | ---: | ---: | ---: | ---: |
| [Phase 33 balanced](../guard-v3/raw.csv) | 8,792 | 53 | 126.98 | 50.23 |
| [Balanced](raw.csv) | 8,504 | 52 | 126.68 | 49.23 |
| [Vault first](hot.csv) | 8,504 | 50 | 127.25 | 49.80 |
| [Small](small.csv) | 8,384 | 52 | 127.97 | 49.55 |
| [Small with vault first](combined.csv) | 8,384 | 50 | 128.54 | 50.12 |
| Rootbit | 8,392 | 50 | 139.96 | 58.25 |

Against Rootbit, the balanced build has a lower mean on 13 successful
operations. Vault coverage is the exception. The combined build has a
lower mean on 10, ties on operations 10 (vault coverage) and 13 (cost and priority), and uses
more compute on wallet allowance and receipt claims. Both builds have lower
means on all 14 rejection paths. The holdout sample gives the same counts.

The [standalone vault](../guard-v3/coverage.ts) took 48 CU on successful
boundary cases and occupied 696 bytes. It takes eight arguments and has no
selector. The dispatcher comparison excludes this separate program.

## Signed transfers

The [fast build](optimized.csv) used less compute than Rootbit on all
80,000 successful signed calls and 560,000 rejections with compact errors.
The reference and holdout samples cover swap, stake, repayment and fill.
A missing signature cost 6 CU against Rootbit's 8. A zero amount averaged
912.22 CU against 915.92 on the reference sample and 919.85 against 923.62
on the holdout. Checked errors keep diagnostic logs and cost more.

| Signed program sizes | Phase 33 fast | Fast | Small | Rootbit |
| --- | ---: | ---: | ---: | ---: |
| Four programs in bytes | 20,656 | 20,304 | 17,400 | 17,576 |
| Liquidation in bytes | 5,256 | 5,168 | 4,408 | 4,464 |

The [small build](signed-small.csv) shares code that prepares account
metadata for token transfers. It refreshes lengths, privileges and record
pointers on each call. This version spends 1,288 more bytes than the
[previous small build](../guard-v3/signed-small.csv) across the four
programs to keep the direct account walk. Each successful call saves
between 100 and 107 CU compared with that build. The cost is still 75 to
82 CU above the fast build.
All five small programs are individually smaller than Rootbit's versions. The previous small profile remains available.

[Liquidation](liquidation.csv) uses its own input set. The fast build
averaged 3,117.50 CU on 10,000 successes and 956.06 CU on 90,000
rejections. Rootbit averaged 3,126.24 and 969.74 respectively.

## Compiler options and compatibility

Start with the [Phase 33 options](../guard-v3/README.md#compatibility).
Add `const SBPF_V3_BLEND = true;` to enable these changes. The pass
requires `SBPF_V3_GUARD`. The benchmark uses the existing signer-first
option. Leave that option off to retain tag-first errors when both the
signature and tag are invalid. Programs without the new flag retain
their previous code generation.

- **Balanced** shares common return paths and keeps straight-line arithmetic
  on a direct return when possible. A nonzero product that fits in a u64
  can use `1 + (product - 1) / divisor` for ceiling division. Zero has its
  own path. Wide products retain checked arithmetic.
- **Vault first** adds `const SBPF_V3_HOT = 10n;` on this dispatcher.
  This changes the order of comparisons without renumbering operations.
- **Small** adds `const SBPF_V3_SMALL = true;` for shared wide arithmetic
  or signed transfer helpers. Use both options for the combined dispatcher.

The compiler compares all four owner words with the executing program ID.
The [System Program](https://solana.com/docs/core/programs/builtin-programs) has the all-zero ID. A match with a deployed SBPF program rules out that ID.
On a mismatch it checks the balance and owner before choosing error 3012
for an empty system record or 3007 for another owner. The [owner test](owners.mjs)
covers 80 cases, including a program ID with 24 leading zero bytes.

## Regression checks

Compared with Phase 33, the fast signed and balanced calculation profiles
used less compute on 2,962,078 calls and tied on 757,922. No call in the
3,720,000 matched pairs used more compute. See the [tagged](changes.csv)
and [raw and liquidation](regressions.csv) reports. The optional size and
selector changes have separate cost comparisons.

The [vault replay](vault.csv) checks 12,288 arithmetic cases and 72 invalid
inputs. The [division replay](division.csv) covers 40,960 cases. The optional
small helper used more CU than the Phase 33 fast profile on 13,892 cases,
the same count seen with Phase 33 small.

The full local suite passed 3,185 tests in 290 files with no skips. A
separate run of 535 focused checks kept tag-first errors. All 103 reference
binaries matched, and 12 Phase 33 builds kept their IDLs and generated
clients. The [compatibility corpus](corpus.csv) used LLVM fallback for all
81 programs. These local measurements exclude network latency and fees.

## Reproduce locally

Follow the [Linux setup](../README.md#reproduce-locally). Set `WORK` to
the scratch directory from `run.sh`. Set `OLD` and `NEW` to the scratch
directories printed by the first and second commands. The raw runner
builds a separate copy of the pinned harness with an additional untagged
port. Set `RAW` to its printed directory. Set `LIQ` to the scratch directory printed by `liquidation.py`.
To check for regressions, also run the raw and liquidation tools on
Phase 33 and set `OLD_RAW` and `OLD_LIQ` to those scratch directories.
Keep generated keypairs private.

The existing replay tools keep their CSV headers. In this directory,
`trim_cu` in `hot.csv` and `small.csv` means the balanced build. In
`signed-small.csv`, `guard_cu` and `guard_bytes` refer to the fast build.

```sh
python3 -B benchmarks/phase12/optimize.py "$WORK" --guard-v3
python3 -B benchmarks/phase12/optimize.py "$WORK" --blend-v3
python3 -B benchmarks/phase12/abi-v3/raw.py "$WORK" "$NEW"
python3 -B benchmarks/phase12/trim-v3/profiles.py "$WORK" "$RAW"
python3 -B benchmarks/phase12/trim-v3/profiles.py "$WORK" "$RAW" --combined
cmp "$RAW/combined.csv" "benchmarks/phase12/blend-v3/combined.csv"
cmp "$RAW/hot.csv" "benchmarks/phase12/blend-v3/hot.csv"
cmp "$RAW/small.csv" "benchmarks/phase12/blend-v3/small.csv"
node benchmarks/phase12/blend-v3/owners.mjs "$NEW"
node benchmarks/phase12/guard-v3/vault.mjs "$NEW" > "$NEW/vault.csv"
python3 -B benchmarks/phase12/liquidation.py "$WORK" --blend-v3
node benchmarks/phase12/corpus.mjs --blend-v3 > "$NEW/corpus.csv" 2> "$NEW/passes.log"
node benchmarks/phase12/blend-v3/division.mjs --check > "$NEW/division.csv"
node benchmarks/phase12/blend-v3/division.mjs --small > "$NEW/small-division.csv"
python3 -B benchmarks/phase12/pool-v3/widths.py "$WORK" "$RAW" > "$NEW/widths.csv"
python3 -B benchmarks/phase12/fast-v3/inspect_builds.py "$OLD" "$NEW" --blend-v3
python3 -B benchmarks/phase12/abi-v3/raw.py "$WORK" "$OLD"
python3 -B benchmarks/phase12/liquidation.py "$WORK" --guard-v3
python3 -B benchmarks/phase12/blend-v3/regressions.py "$OLD_RAW" "$RAW" "$OLD_LIQ" "$LIQ" "$NEW" > "$NEW/regressions.csv"
python3 -B benchmarks/phase12/guard-v3/signed.py "$WORK" "$NEW" "$LIQ" "$NEW/signed-small.csv"
for name in signed-small vault regressions corpus stack changes operations allocation optimized division widths; do
  cmp "$NEW/$name.csv" "benchmarks/phase12/blend-v3/$name.csv"
done
for ext in csv json; do
  cmp "$RAW/raw.$ext" "benchmarks/phase12/blend-v3/raw.$ext"
  cmp "$LIQ/liquidation.$ext" "benchmarks/phase12/blend-v3/liquidation.$ext"
done
```
