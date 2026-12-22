# Signed calls and vault coverage in SBPF v3

With compact errors, TypeHelm rejected an unsigned call in 6 compute units (CU).
[Phase 32](../trim-v3/README.md) took 11 CU and Rootbit took 8. Rejecting a
zero amount saved 7 CU per call. The fast build used less compute than Rootbit
on all 80,000 successful signed calls across the two samples.

## Signed calls

Each row reports mean CU for 40,000 calls across swap, stake, repayment and
fill. The [full comparison](optimized.csv) includes the checked build, Lean
and Rattle. Checked errors retain logs and cost more on rejection.

| Sample | Outcome | Phase 32 | Phase 33 | Rootbit |
| --- | --- | ---: | ---: | ---: |
| Reference | Success | 3,104.72 | 3,101.72 | 3,111.17 |
| Reference | Missing signature | 11 | 6 | 8 |
| Reference | Zero amount | 920.22 | 913.22 | 915.92 |
| Holdout | Success | 3,112.35 | 3,109.35 | 3,118.87 |
| Holdout | Missing signature | 11 | 6 | 8 |
| Holdout | Zero amount | 927.85 | 920.85 | 923.62 |

For zero amounts, TypeHelm used less compute on 39,963 calls and tied on
40,037. On [liquidation](liquidation.csv), a separate sample of 10,000
successes averaged 3,118.50 CU against Rootbit's 3,126.24. The 90,000
rejections averaged 956.84 and 969.74 CU respectively.

## Size versus execution cost

The fast build keeps a direct path for ordinary accounts. The small build
uses the general account walk and shares the code for comparing public keys.
Its four signed programs total 16,112 bytes, 1,464 bytes less than Rootbit.
Each is smaller individually. On a successful call, the small build spends
181 CU more than the fast build. See the [per-operation results](signed-small.csv)
for both samples and the separate liquidation run.

| ELF size in bytes | Phase 32 | Fast | Small | Rootbit |
| --- | ---: | ---: | ---: | ---: |
| Four signed programs | 20,848 | 20,656 | 16,112 | 17,576 |
| Liquidation | 5,304 | 5,256 | 4,120 | 4,464 |

## Vault coverage

The [raw dispatcher](raw.csv) still has a higher mean than Rootbit on one
successful calculation. Vault coverage takes 53 CU with the balanced build,
51 with [selector 10 first](hot.csv) and 50 in Rootbit. Putting the vault
first also changes costs for other selectors. On both samples, the balanced
compact build has the lower mean on the other 13 successful calculations and
on all 14 rejected calculations.

The [standalone vault](coverage.ts) accepts eight amounts and writes the
same six output words. It omits the operation selector and the unused last
argument. Its compact raw build took 49 CU on successful boundary cases
and occupied 688 bytes. It needs a separate client and cannot replace the
14-operation dispatcher. The head-to-head numbers above exclude it.

The [vault replay](vault.csv) checks both subtraction chains at zero, around
2^63 and near the u64 limit. It covers 12,288 arithmetic cases and 72 malformed
or unauthorized calls across four builds, two layouts and two error modes.
Every failure must preserve the original account bytes.

## Compatibility

Start with the [Phase 32 flags](../trim-v3/README.md#how-to-enable-the-pass)
through `SBPF_V3_TRIM`. Add the following constants to reproduce the
benchmark profile on the source compiler.

```ts
const SBPF_V3_GUARD = true;
const SBPF_V3_SIGNER_FIRST = true;
```

- `SBPF_V3_GUARD` batches consecutive writable token checks. It can also
  move a check on an instruction argument ahead of plain integer reads from
  validated accounts. It leaves checked arithmetic, writes and CPIs in order.
- `SBPF_V3_SIGNER_FIRST` requires the guard option. When the account count
  matches and the first account must sign, the compiler checks that signature
  before the instruction tag. If both are invalid, the caller now sees error
  3010 first. Omit this flag to keep the old error order.
- Add `const SBPF_V3_SMALL = true;` for the smaller signed programs.
  Compact errors and the [raw layout](../abi-v3/README.md) are separate
  choices. The signed benchmarks use tagged accounts.

The [tagged](changes.csv) and [raw and liquidation](regressions.csv) replays
compare the fast build with Phase 32. Of 3,720,000 paired calls, 1,300,000
used less compute and 2,420,000 tied. The optional small and vault-first
builds have separate cost reports. The [compatibility corpus](corpus.csv)
used LLVM fallback for all 81 programs. These local measurements cover
execution and ELF size. They do not predict fees or network latency.

Both local runs produced identical benchmark summaries. The full suite
passed 3,116 tests across 290 files with no skips, including 29 Docker
tests. The compiler reproduced all 103 reference binaries. The 12
Phase 32 build variants retained their IDLs and generated clients.

## Reproduce locally

Follow the [Linux setup](../README.md#reproduce-locally). Set `WORK` to
the scratch directory from `run.sh`. Set `OLD` and `NEW` to the scratch
directories printed by the first and second commands. The raw runner
builds a separate copy of the pinned harness with an additional untagged
port. Set `RAW` to its printed directory. Set `LIQ` to the scratch directory printed by `liquidation.py`.
To check for regressions, also run the raw and liquidation tools on
Phase 32 and set `OLD_RAW` and `OLD_LIQ` to those scratch directories.
Keep generated keypairs private.

```sh
python3 -B benchmarks/phase12/optimize.py "$WORK" --trim-v3
python3 -B benchmarks/phase12/optimize.py "$WORK" --guard-v3
python3 -B benchmarks/phase12/abi-v3/raw.py "$WORK" "$NEW"
python3 -B benchmarks/phase12/trim-v3/profiles.py "$WORK" "$RAW"
cmp "$RAW/hot.csv" "benchmarks/phase12/guard-v3/hot.csv"
cmp "$RAW/small.csv" "benchmarks/phase12/guard-v3/small.csv"
node benchmarks/phase12/guard-v3/vault.mjs "$NEW" > "$NEW/vault.csv"
python3 -B benchmarks/phase12/liquidation.py "$WORK" --guard-v3
node benchmarks/phase12/corpus.mjs --guard-v3 > "$NEW/corpus.csv" 2> "$NEW/passes.log"
node benchmarks/phase12/guard-v3/division.mjs --check > "$NEW/division.csv"
python3 -B benchmarks/phase12/pool-v3/widths.py "$WORK" "$RAW" > "$NEW/widths.csv"
python3 -B benchmarks/phase12/fast-v3/inspect_builds.py "$OLD" "$NEW" --guard-v3
python3 -B benchmarks/phase12/abi-v3/raw.py "$WORK" "$OLD"
python3 -B benchmarks/phase12/liquidation.py "$WORK" --trim-v3
python3 -B benchmarks/phase12/guard-v3/regressions.py "$OLD_RAW" "$RAW" "$OLD_LIQ" "$LIQ" "$NEW" > "$NEW/regressions.csv"
python3 -B benchmarks/phase12/guard-v3/signed.py "$WORK" "$NEW" "$LIQ" "$NEW/signed-small.csv"
for name in signed-small vault regressions corpus stack changes operations allocation optimized division widths; do
  cmp "$NEW/$name.csv" "benchmarks/phase12/guard-v3/$name.csv"
done
for ext in csv json; do
  cmp "$RAW/raw.$ext" "benchmarks/phase12/guard-v3/raw.$ext"
  cmp "$LIQ/liquidation.$ext" "benchmarks/phase12/guard-v3/liquidation.$ext"
done
```
