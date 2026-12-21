# Direct SBPF v3 and fee arithmetic

The new compiler path emits SBPF instructions and a complete ELF directly for
small scalar programs. In a 35 basis point fee example it saved 7 compute units
(CU) without a signer and 5 CU with a signer. The larger financial programs
still use LLVM. They benefit from separate changes to fixed-point math and
account validation.

## Try the direct path

Build this file with `typehelm build fee.ts --sbpf v3` from this checkout.

```ts
import { type Signer, type u64, mulDivCeil } from "typehelm";

const SBPF_V3_DIRECT = true;

export function fee(owner: Signer, amount: u64): u64 {
  return mulDivCeil(amount, 35n, 10000n);
}
```

The compiler still checks the program and generates the C listing and IDL.
Look for `directV3.status` in the build manifest. A value of `direct` means
TypeHelm [lowered the program](../../../src/compiler/sbpf/direct.ts) to a
sequence of typed values, assigned registers and [wrote the ELF](../../../src/compiler/sbpf/executable.ts)
without invoking Clang or the linker. A value of `fallback` means TypeHelm used
the regular toolchain. The flag defaults to off. Earlier SBPF targets ignore it.

Direct lowering accepts one instruction returning a `u64`, with `u64`
arguments and either no accounts or one plain `Signer`. It handles immutable
locals, checked addition, subtraction, multiplication, division and remainder.
For `mulDiv` and `mulDivCeil`, the rate and scale must be nonnegative bigint
literals with `rate <= scale` and `1 <= scale <= 2147483647`. The compiler
splits the amount into a quotient and remainder before multiplying. This
preserves rounding even when the original product exceeds 64 bits.

Branches, calls to user helpers, writable accounts, CPIs, profiling and
expressions that need more registers use the fallback. The [native pass](../native-v3/README.md)
can still run after either path.

## Standalone fee test

[The runner](fees.mjs) checks 1,024 amounts per row, including zero, the
rounding boundary and the largest `u64`. It compares IDLs and checks each
return value against JavaScript BigInt arithmetic. Both builds use the
previous native settings. The second also enables direct lowering.

| Signers | Rounding | Native CU | Direct CU | Native bytes | Direct bytes |
| ---: | --- | ---: | ---: | ---: | ---: |
| 0 | Floor | 134 | 127 | 1,240 | 1,072 |
| 0 | Ceiling | 135 | 128 | 1,248 | 1,080 |
| 1 | Floor | 146 | 141 | 1,624 | 1,248 |
| 1 | Ceiling | 147 | 142 | 1,632 | 1,256 |

Every [paired fee call](fees.csv) used less compute on the direct path. These
four rows compare two TypeHelm builds. They have no Rootbit counterpart.

## Financial programs and signed actions

The [allocation reports](allocation.csv) show that these programs use the
fallback. The table gives mean CU per instruction in LiteSVM 0.18.1 on Linux
x64. See the [original comparison](../README.md) for the pinned competitors,
input layouts and validation differences. CU measures execution work. Actual
fees and latency depend on other factors.

| Checked reference workload | Calls | Previous native | With direct flag | Rootbit |
| --- | ---: | ---: | ---: | ---: |
| Swap, stake, repay and fill | 40,000 | 3,358.36 | 3,355.36 | 3,111.17 |
| Calculations | 140,000 | 251.83 | 237.74 | 139.96 |
| Rejected signed actions | 280,000 | 1,190.37 | 1,188.51 | 970.62 |
| Rejected calculations | 140,000 | 207.68 | 207.68 | 58.25 |
| Liquidation | 10,000 | 3,371.54 | 3,367.54 | 3,126.24 |
| Rejected liquidations | 90,000 | 1,200.08 | 1,198.08 | 969.74 |

Rootbit led all six groups. The biggest saving came from the fee schedule.
Its checked mean fell from 487.86 to 290.61 CU, a 40.43% reduction. Rootbit
used 154.23 CU. With v3 math enabled, TypeHelm splits bounded decimal products
at the square root of the scale and carries the low product before rounding.
For larger fee denominators it checks whether the remainder, rate and rounding
bias fit in one word. Other inputs retain the wide arithmetic path.

For a single instruction with a required first signer, the checked build tests
the account count and signature after matching the instruction tag and before
entering the handler. Missing signatures cost 183 CU, down from 186. Rootbit
used 8 CU. Compact mode keeps the checks inside the handler because moving them
increased the cost of accepted signed actions.

## Tradeoffs

Across both samples, excluding the [separate liquidation sample](liquidation.csv),
500,000 checked calls improved, 540,000 tied and 160,000 cost more. A wrong PDA
cost 1 CU more and a wrong owner cost 2 CU more. In compact mode 275,662 calls
improved, 921,153 tied and 3,185 rejected vault coverage calculations cost 1 CU
more. See the [paired counts](changes.csv), [operation deltas](operations.csv)
and [competitor scores](optimized.csv).

The [checked calculation ELF](stack.csv) grew from 19,528 to 19,808 bytes.
The four checked signed programs grew from 33,832 to 35,624 bytes combined.
Across the [81-program corpus](corpus.csv), six checked binaries shrank, five
grew and 70 stayed the same size. The combined saving was 376 bytes. All 81
compact binaries kept their previous size. The corpus programs used the fallback.
All 243 builds loaded in LiteSVM and preserved the default IDLs.

## Reproduce

Use the [Linux setup](../README.md#reproduce-locally). Set `WORK` to the
directory from `run.sh`. Set `OLD` and `NEW` to the paths printed by the
first and second commands. Keep the scratch directories private because they
can contain generated keypairs.

```sh
python3 -B benchmarks/phase12/optimize.py "$WORK" --native-v3
python3 -B benchmarks/phase12/optimize.py "$WORK" --direct-v3
python3 -B benchmarks/phase12/liquidation.py "$WORK" --direct-v3
node benchmarks/phase12/direct-v3/fees.mjs > "$NEW/fees.csv"
node benchmarks/phase12/corpus.mjs --direct-v3 > "$NEW/corpus.csv" 2> "$NEW/passes.log"
python3 -B benchmarks/phase12/fast-v3/inspect_builds.py "$OLD" "$NEW" --direct-v3
for name in fees corpus stack changes operations allocation; do
  cmp "$NEW/$name.csv" "benchmarks/phase12/direct-v3/$name.csv"
done
python3 -B benchmarks/phase12/test_report.py
python3 -B benchmarks/phase12/fast-v3/test_inspect_builds.py
```

Two local runs matched the [financial and signed hashes](optimized.json) and
[liquidation hashes](liquidation.json). Each run replayed 2.4 million TypeHelm
calls against frozen results and executed 600,000 liquidation calls across six
builds. The runner compares outputs and TypeHelm rejection codes on matching inputs.
