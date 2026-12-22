# Vault coverage and small signed programs

The [combined dispatcher](combined.csv) runs 14 operations in 8,312 bytes,
8 bytes less than [Phase 36](../fold-v3/combined.csv) and 80 less than
Rootbit. Vault coverage took 49 compute units (CU) on each of 20,000
successful calls. Both Phase 36 and Rootbit took 50.

With raw inputs and compact errors, TypeHelm averaged fewer CU than
Rootbit on all 14 operations, for both success and rejection, in both
samples. Individual calls still vary. Across the [560,000 paired calls](paired.csv),
TypeHelm used less compute on 507,255, tied on 30,548 and used more on
22,197. Receipt claims and liquidity withdrawals accounted for 17,817
of those losses. Compared with Phase 36, 90,727 calls improved and
469,273 tied. None cost more.

## Choose a dispatcher

The table uses the reference sample. Each mean covers 140,000 calls,
10,000 per operation. The first four rows use the raw ABI and compact
errors.

| Build | ELF bytes | Vault success CU | Mean success CU | Mean rejection CU |
| --- | ---: | ---: | ---: | ---: |
| [Balanced](raw.csv) | 8,400 | 52 | 124.97 | 48.96 |
| [Vault first](hot.csv) | 8,424 | 49 | 125.39 | 49.53 |
| [Small](small.csv) | 8,288 | 52 | 126.10 | 49.24 |
| [Small with vault first](combined.csv) | 8,312 | 49 | 126.74 | 50.03 |
| Rootbit | 8,392 | 50 | 139.96 | 58.25 |

The balanced build has the lowest mean for this mix. If a client needs
detailed errors, keep checked errors enabled. With those checks the
balanced build averaged 152.92 CU on rejected requests.

A [standalone raw vault](vault.csv) takes 47 CU in 688 bytes with compact
errors. It has no selector, so it belongs outside the dispatcher table.
The vault replay covered 12,288 arithmetic cases and 72 invalid requests.
With the tagged layout and vault first, success still takes 60 CU.

## Signed execution

The small build shares a comparison helper when two token accounts
must have the same authority. It reuses the first word of the authority
key and still compares all 32 bytes of both owners. Each small program
grew by 48 bytes relative to [Phase 36](../fold-v3/signed-small.csv).
The four transfer binaries total 17,496 bytes, compared with 17,576 for
Rootbit and 20,208 for the fast build. Liquidation runs separately.

In the [small signed replay](signed-pairs.csv), 470,000 calls saved 10 CU
each, including all 90,000 successes. The remaining 270,000 tied Phase 36.
The [small binaries](signed-small.csv) are smaller than Rootbit for all
five operations. On [successful calls](signed-rootbit.csv), TypeHelm used less compute
than Rootbit 47 times and more 89,953 times. It beat Rootbit on all
270,000 rejections for missing signatures, wrong owners and wrong PDAs.

For lower CU, the [fast build](optimized.csv) beat Rootbit on every
transfer in the two samples, including 80,000 successes and 560,000
rejections.

| Reference success | Small bytes | Rootbit bytes | Fast CU | Small CU | Rootbit CU |
| --- | ---: | ---: | ---: | ---: | ---: |
| Swap | 4,408 | 4,416 | 3,104.30 | 3,165.30 | 3,118.03 |
| Stake | 4,336 | 4,368 | 3,087.28 | 3,146.28 | 3,101.92 |
| Repay | 4,368 | 4,384 | 3,095.75 | 3,149.75 | 3,105.41 |
| Fill | 4,384 | 4,408 | 3,103.54 | 3,162.54 | 3,119.31 |
| [Liquidate](liquidation.csv) | 4,432 | 4,464 | 3,114.50 | 3,168.50 | 3,126.24 |

## Options and compatibility

Start with the [Phase 36 flags](../fold-v3/README.md#options-and-compatibility)
and add `const SBPF_V3_ENTRY = true;`. The pass requires `SBPF_V3_FOLD`.
The compiler leaves it off by default.

**Use the entry profile only when the VM initializes r0 to zero at
program entry.** For raw input, the compiler can preserve that zero
until a successful return, saving an instruction. It leaves the explicit
zero in place if a call, a control-flow join or a live register prevents
the change. Keep the Phase 36 profile on other runtimes.

- `SBPF_V3_RAW` selects the raw layout. Keep the tagged layout for
  existing clients that use discriminators.
- `SBPF_V3_HOT = 10n` gives vault coverage priority. Add
  `SBPF_V3_SMALL = true` for the combined build.
- `SBPF_V3_SMALL` alone selects the smaller signed programs.
- Error priority and error detail are independent. Omit
  `SBPF_V3_SIGNER_FIRST` to check the tag first. Omit `COMPACT_ERRORS`
  to keep detailed errors.

## Verification

Across the [tagged](changes.csv), [raw and liquidation](regressions.csv)
replays, 191,992 calls used less compute than Phase 36 and 3,528,008
tied. None cost more. These 3.72 million comparisons use balanced
dispatchers and fast signed programs. The small and vault-first results
above are separate. The [standard](division.csv) and [small](size-division.csv)
division replays compare the same build settings across releases, with
40,960 calls per profile. Each profile saved compute on 8,192 calls and
tied on the remaining 32,768.

The full local suite passed 3,414 tests in 290 files with no skips,
including 29 Docker tests. Another 764 flow tests ran with tag-first
error priority. Separate checks covered 528 token owner comparisons,
264 mint comparisons and 80 program owner checks.

All 103 reference binaries matched. Twelve Phase 36 builds retained
their binaries, IDLs and generated clients. The [compatibility corpus](corpus.csv)
used LLVM fallback for all 81 programs. We also rebuilt 36 variants
after fixing a register rename that could read an uninitialized value
when the first instruction used the incoming r0. The benchmark binaries
and their IDLs stayed identical.

Compute units measure local VM execution. Network fees and latency are
outside this comparison.

## Reproduce locally

Follow the [Linux setup](../README.md#reproduce-locally). Set `WORK` to
the scratch directory from `run.sh`. Set `OLD` and `NEW` to the scratch
directories printed by the first and second commands. The raw runner
builds a separate copy of the pinned harness with an additional untagged
port. Set `RAW` to its printed directory. Set `LIQ` to the scratch directory printed by `liquidation.py`.
To check for regressions, also run the raw and liquidation tools on
Phase 36 and set `OLD_RAW` and `OLD_LIQ` to those scratch directories.
Keep generated keypairs private.

The existing replay tools keep their CSV headers. In this directory,
`trim_cu` in `hot.csv` and `small.csv` means the balanced build. `blend_cu` in `combined.csv` also refers to the balanced build. In
`signed-small.csv`, `guard_cu` and `guard_bytes` refer to the fast build.

```sh
python3 -B benchmarks/phase12/optimize.py "$WORK" --fold-v3
python3 -B benchmarks/phase12/optimize.py "$WORK" --entry-v3
python3 -B benchmarks/phase12/abi-v3/raw.py "$WORK" "$NEW"
python3 -B benchmarks/phase12/trim-v3/profiles.py "$WORK" "$RAW"
python3 -B benchmarks/phase12/trim-v3/profiles.py "$WORK" "$RAW" --combined
cmp "$RAW/combined.csv" "benchmarks/phase12/entry-v3/combined.csv"
cmp "$RAW/hot.csv" "benchmarks/phase12/entry-v3/hot.csv"
cmp "$RAW/small.csv" "benchmarks/phase12/entry-v3/small.csv"
node benchmarks/phase12/blend-v3/owners.mjs "$NEW"
node benchmarks/phase12/entry-v3/mints.mjs "$NEW"
node benchmarks/phase12/entry-v3/authorities.mjs "$NEW"
node benchmarks/phase12/guard-v3/vault.mjs "$NEW" > "$NEW/vault.csv"
python3 -B benchmarks/phase12/liquidation.py "$WORK" --entry-v3
node benchmarks/phase12/corpus.mjs --entry-v3 > "$NEW/corpus.csv" 2> "$NEW/passes.log"
node benchmarks/phase12/entry-v3/division.mjs --check > "$NEW/division.csv"
node benchmarks/phase12/entry-v3/division.mjs --small --check > "$NEW/size-division.csv"
python3 -B benchmarks/phase12/pool-v3/widths.py "$WORK" "$RAW" > "$NEW/widths.csv"
python3 -B benchmarks/phase12/fast-v3/inspect_builds.py "$OLD" "$NEW" --entry-v3
python3 -B benchmarks/phase12/abi-v3/raw.py "$WORK" "$OLD"
python3 -B benchmarks/phase12/liquidation.py "$WORK" --fold-v3
python3 -B benchmarks/phase12/entry-v3/paired.py "$WORK" "$OLD_RAW" "$RAW" > "$NEW/paired.csv"
python3 -B benchmarks/phase12/entry-v3/regressions.py "$OLD_RAW" "$RAW" "$OLD_LIQ" "$LIQ" "$NEW" > "$NEW/regressions.csv"
python3 -B benchmarks/phase12/guard-v3/signed.py "$WORK" "$NEW" "$LIQ" "$NEW/signed-small.csv"
python3 -B benchmarks/phase12/entry-v3/signed_pairs.py "$WORK" "$OLD" "$NEW" "$OLD_LIQ" "$LIQ" "$NEW/signed-pairs.csv" "$NEW/signed-rootbit.csv"
for name in paired signed-pairs signed-rootbit signed-small vault regressions corpus stack changes operations allocation optimized division size-division widths; do
  cmp "$NEW/$name.csv" "benchmarks/phase12/entry-v3/$name.csv"
done
for ext in csv json; do
  cmp "$RAW/raw.$ext" "benchmarks/phase12/entry-v3/raw.$ext"
  cmp "$LIQ/liquidation.$ext" "benchmarks/phase12/entry-v3/liquidation.$ext"
done
```
