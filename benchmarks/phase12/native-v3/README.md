# Native SBPF v3 pass

With the new pass enabled, every checked call across both samples used less compute
than the [v3 math build](../math-v3/README.md). The average saving was 5.36 compute
units (CU) per accepted calculation and 11.25 CU per signed action on the reference
sample. Rootbit still used fewer CU in all six groups.

| Reference workload | Calls | v3 math | Native v3 | Rootbit |
| --- | ---: | ---: | ---: | ---: |
| Swap, stake, repay and fill | 40,000 | 3,369.61 | 3,358.36 | 3,111.17 |
| Calculations | 140,000 | 257.18 | 251.83 | 139.96 |
| Rejected signed actions | 280,000 | 1,199.58 | 1,190.37 | 970.62 |
| Rejected calculations | 140,000 | 211.94 | 207.68 | 58.25 |
| Liquidation | 10,000 | 3,382.54 | 3,371.54 | 3,126.24 |
| Rejected liquidations | 90,000 | 1,209.86 | 1,200.08 | 969.74 |

Numbers are mean CU per instruction in LiteSVM 0.18.1 on Linux x64. The
[comparison setup](../README.md) explains differences in layouts, checks and
diagnostics. The four main groups reuse recorded competitor results on the same
inputs. Liquidation has a separate sample and runs all six builds. Transaction
fees and elapsed time are outside this comparison.

## Enable it

Add these top-level constants to the entry file and build with `--sbpf v3`.
Only the last line changes the [previous settings](../math-v3/README.md).

```ts
const OPTIMIZE_CU = true;
const SBPF_V3_FAST = true;
const SBPF_V3_MATH = true;
const SBPF_V3_NATIVE = true;
```

You can also enable `SBPF_V3_NATIVE` alone. It defaults to off and has no effect
on v0 through v2. Clang and the linker still produce the initial executable.
The [backend](../../../src/compiler/sbpf/backend.ts) reads its SBPF instructions,
optimizes them and writes the final ELF before the compiler records its hash.

- A backward liveness analysis follows branches and loops. The linear scan
  allocator reuses registers within a basic block, pins inputs and live outputs,
  and keeps the original allocation if a change would require a spill.
- The pass folds address offsets into loads, uses immediate operands where
  possible and forwards known stack values. It drops stack facts at joins,
  calls and writes that might overlap those values.
- The encoder recalculates branch and direct call offsets, accounting for
  wide literals that span two slots. It leaves read-only data in place.

Check `nativeV3.status` in the build manifest. `optimized` means the text
section shrank. `unchanged` means the pass kept the original bytes. For an
unsupported ELF layout, indirect call or unencodable branch, the compiler
retains the original executable and records `fallback` with a reason.

## Results

The [paired counts](changes.csv) cover 1,200,000 calls per profile across the
reference and holdout samples, excluding liquidations. All checked calls improved.
In compact mode 1,002,843 improved and 197,157 tied. No paired call used more CU.
[Operation deltas](operations.csv) include the smallest and largest changes.

Compact mode suppresses automatic error logs. For example, rejecting a wrong
owner took 98 CU in compact mode and 119 CU in Rootbit. The checked build kept
the logs. See the [competitor scores](optimized.csv) and [liquidation scores](liquidation.csv)
before choosing a profile.

The checked calculation ELF shrank from 20,936 to 19,528 bytes. Its [allocation
report](allocation.csv) records 50 coalesced moves and 57 forwarded loads.
The four checked signed programs shrank from 35,496 to 33,832 bytes combined.
[Disassembly counts](stack.csv) include all direct 64-bit frame accesses,
including local variables. These counts describe the binary. Runtime CU depends on the path taken.

Across the [81-program corpus](corpus.csv), all checked programs shrank, saving
202,632 bytes in total. In compact mode 75 shrank and six stayed the same size.
All 243 builds loaded in LiteSVM with matching IDLs. The 81 checked programs
also produced identical ELF bytes in Docker and on the host.

## Reproduce

Use the [Linux setup](../README.md#reproduce-locally). Set `WORK` to the
directory printed by `run.sh`. Set `OLD` and `NEW` to the directories printed
by the first two commands respectively. Keep the scratch directories private
because builds can generate keypairs.

```sh
python3 -B benchmarks/phase12/optimize.py "$WORK" --math-v3
python3 -B benchmarks/phase12/optimize.py "$WORK" --native-v3
python3 -B benchmarks/phase12/liquidation.py "$WORK" --native-v3
node benchmarks/phase12/corpus.mjs --native-v3 > "$NEW/corpus.csv" 2> "$NEW/passes.log"
python3 -B benchmarks/phase12/fast-v3/inspect_builds.py "$OLD" "$NEW" --native-v3
for name in corpus stack changes operations allocation; do
  cmp "$NEW/$name.csv" "benchmarks/phase12/native-v3/$name.csv"
done
python3 -B benchmarks/phase12/test_report.py
python3 -B benchmarks/phase12/fast-v3/test_inspect_builds.py
```

The runner compares TypeHelm outputs and rejection codes against the default
build. Two local runs matched the [main hashes](optimized.json) and
[liquidation hashes](liquidation.json). Each run covers 2.4 million TypeHelm
calls plus 600,000 liquidation calls across six builds.
