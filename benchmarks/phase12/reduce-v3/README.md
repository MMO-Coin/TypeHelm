# SBPF v3 arithmetic, account checks and binary size

The checked financial program shrank from 21,744 to 19,128 bytes (12.0%).
A successful calculation used 176.51 compute units (CU) on average, down
from 179.30 in [Phase 22](../decode-v3/README.md).

## Try it

Save this as `quote.ts` and run `typehelm build quote.ts --sbpf v3` with
the CLI built from this checkout.

```ts
import { type Signer, type u64, mulDivCeil, require } from "typehelm";

const SBPF_V3_DIRECT = true;
const SBPF_V3_FLOW = true;
const SBPF_V3_FINANCE = true;
const SBPF_V3_FUSION = true;
const SBPF_V3_DISPATCH = true;
const SBPF_V3_DECODE = true;
const SBPF_V3_REDUCE = true;

export function quote(authority: Signer, amount: u64, rate: u64): u64 {
  require(rate <= 10000n, "rate exceeds 10000 basis points");
  return mulDivCeil(amount, rate, 10000n);
}
```

Check the build manifest for `directV3.status` set to `direct`. The new
flag defaults to off. Remove `SBPF_V3_REDUCE` from the example to build
with Phase 22 settings. Both `typehelm` and `typesol` imports work.
The instruction format and generated clients stay the same.

## How it works

- [Financial arithmetic](../../../src/compiler/sbpf/flow.ts) uses an
  immediate divisor when a positive literal fits in 31 bits and the
  compiler can bound the intermediate values. The example splits the
  amount into whole units and a remainder before multiplying. Only the
  remainder needs rounding. The [wide helper](../../../src/compiler/sbpf/ratio.ts)
  reuses the low product and skips rounding code in floor-only programs.
- [Account validation](../../../src/compiler/sbpf/accounts.ts) checks all
  four owner words. A nonzero first word rules out the system owner. The
  compiler reuses that word when comparing the owner with the program ID.
  It also keeps up to five writable account addresses in registers for
  alias checks. Older loaders, extra accounts and duplicate records can
  still use the general account walk.
- The [assembler](../../../src/compiler/sbpf/assembler.ts) drops unreachable
  instructions and shares logging code for errors with the same status and
  message byte length. Each branch still supplies its own message. The
  extra jump on some errors added 0.96 CU on average to checked calculation
  rejections compared with the same build before code sharing. Those calls
  still cost 1.18 CU less on average than in Phase 22.

## Local results

Mean CU per call in LiteSVM 0.18.1 on Linux x64. Lower is better.
The [benchmark setup](../README.md) describes the pinned ports.
TypeHelm uses its standard input format with checked errors. Rootbit's
calculation port uses raw input and compact errors.

| Workload | Calls | Phase 22 | Phase 23 | Rootbit | Lean-SVM | rattlec |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Swap, stake, repay and fill | 40,000 | 3,159.44 | 3,156.44 | 3,111.17 | 5,892.83 | 8,180.33 |
| Rejected signed actions | 280,000 | 1,074.31 | 1,071.88 | 970.62 | 2,871.73 | 4,250.16 |
| Liquidation | 10,000 | 3,172.51 | 3,169.51 | 3,126.24 | 5,926.05 | 8,217.05 |
| Rejected liquidations | 90,000 | 1,081.18 | 1,078.62 | 969.74 | 3,056.59 | 4,436.04 |
| Calculations | 140,000 | 179.30 | 176.51 | 139.96 | 424.88 | 706.18 |
| Rejected calculations | 140,000 | 175.47 | 174.29 | 58.25 | 136.06 | 354.75 |

Rootbit led all six groups. Across the [individual operations](optimized.csv),
TypeHelm rejected a wrong owner for 61 CU with compact errors and 164 CU
with checked errors. Rootbit used 119 CU. Compact mode suppresses automatic
diagnostic logs. The measurements cover local execution. Network fees and
latency depend on other factors.

Across both profiles and both samples, 2,240,000 of the 2,400,000
[paired calls](changes.csv) used fewer CU than Phase 22. The 160,000
missing-signature checks tied. [Both swap calculations](operations.csv)
saved 7 CU per successful call. [Liquidation](liquidation.csv) uses
a separate set of 100,000 inputs per profile. In each profile,
90,000 used fewer CU and 10,000 tied.

The general account walk now jumps back to the validation code. In a
separate transfer test, 256 of 4,096 calls cost 1 or 2 CU more than in
Phase 22. With the instruction data address in `r2` cleared in both
builds, 672 of 4,096 calls cost more. These increases affected writable-account
errors, aliases and owner mismatches. All transaction outcomes matched.
Successful calls in this transfer test saved 1 or 2 CU.

All [five main binaries](stack.csv) shrank in both profiles. The compact
calculation program went from 12,024 to 11,888 bytes. The
[Rootbit calculation program](../scores.csv) was 8,392 bytes.
The four checked signed programs together went from 34,448 to 32,768
bytes. The checked liquidation program fell from 8,784 to 8,360 bytes.

## Reproduce locally

Follow the [Linux setup](../README.md#reproduce-locally). Set `WORK` to the
baseline directory from `run.sh`. Set `OLD` and `NEW` to the scratch directories
printed by the first and second commands. Keep generated keypairs private.

```sh
python3 -B benchmarks/phase12/optimize.py "$WORK" --decode-v3
python3 -B benchmarks/phase12/optimize.py "$WORK" --reduce-v3
python3 -B benchmarks/phase12/liquidation.py "$WORK" --reduce-v3
node benchmarks/phase12/corpus.mjs --reduce-v3 > "$NEW/corpus.csv" 2> "$NEW/passes.log"
node benchmarks/phase12/reduce-v3/ratios.mjs > "$NEW/ratios.csv"
python3 -B benchmarks/phase12/fast-v3/inspect_builds.py "$OLD" "$NEW" --reduce-v3
for name in corpus stack changes operations allocation optimized ratios; do
  cmp "$NEW/$name.csv" "benchmarks/phase12/reduce-v3/$name.csv"
done
```

The [arithmetic replay](ratios.mjs) compares results and diagnostic logs
with Phase 22 and checks results against BigInt. All [40,960 pairs](ratios.csv)
matched. Each pair saved 1 CU with the new option.
The [compatibility corpus](corpus.csv) checks loading and IDLs
for 81 programs in three configurations. Both optimized configurations
used the LLVM fallback for all 81 programs. All six financial and transfer
benchmarks compiled directly in both profiles. The benchmark scripts verify the
[program hashes](optimized.json) and [liquidation hashes](liquidation.json).
