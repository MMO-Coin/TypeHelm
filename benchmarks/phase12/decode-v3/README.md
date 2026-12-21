# SBPF v3 input decoding and arithmetic

The checked financial program used 179.30 compute units (CU) per successful
calculation, down from 193.85 in [Phase 21](../dispatch-v3/README.md).
The largest saving on a rejection came from checking the first signer
earlier. An unsigned action took 114 CU, down from 163.

## Try it

Save this as `quote.ts` and run `typehelm build quote.ts --sbpf v3` with
the CLI built from this checkout.

```ts
import { type Signer, type u64, mulDiv } from "typehelm";

const SBPF_V3_DIRECT = true;
const SBPF_V3_FLOW = true;
const SBPF_V3_FINANCE = true;
const SBPF_V3_FUSION = true;
const SBPF_V3_DISPATCH = true;
const SBPF_V3_DECODE = true;

export function quote(authority: Signer, amount: u64, price: u64, scale: u64): u64 {
  return mulDiv(amount, price, scale);
}
```

The build manifest should report `directV3.status` as `direct`.
Remove `SBPF_V3_DECODE` to keep Phase 21 code generation. The option defaults
to off and works with both `typehelm` and `typesol` imports. The on-chain
instruction format and generated clients stay the same.

## How it works

The [account decoder](../../../src/compiler/sbpf/accounts.ts) can read
instruction data directly from the address the loader supplies in register
`r2`. The fast path handles up to 12 declared accounts when the supplied
count matches. It checks the discriminator before checking the first signer.
A missing signature can then stop execution before the decoder walks the
remaining accounts. The decoder still checks owners, permissions, sizes,
token state and writable aliases.

When `r2` is zero, the decoder finds the instruction data by walking the
serialized records. Unexpected counts, duplicate records and unexpected
strides also use the general path. This can cost more than Phase 21.
The [loader tests](../../../test/cli/flow-v3.test.ts) simulate a missing
pointer by clearing `r2` on entry to a test copy of the program.

[Wide division](../../../src/compiler/sbpf/ratio.ts) reuses the remainder
from the first quotient digit. When correcting an estimate causes a carry,
the compiler recomputes the low product before using that remainder.
[Arithmetic lowering](../../../src/compiler/sbpf/flow.ts) folds known local
values and simplifies literal operations while preserving checks on the
left operand. A short sequence of final account writes can run inside each
branch, where the compiler knows more about the values being written.

## Local results

Mean CU per call in LiteSVM 0.18.1 on Linux x64. Lower is better.
The [benchmark setup](../README.md) describes each pinned port. TypeHelm
uses its standard input format and checked diagnostics in this table.
The Rootbit calculation port uses raw input and compact errors.

| Workload | Calls | Phase 21 | Phase 22 | Rootbit | Lean-SVM | rattlec |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Swap, stake, repay and fill | 40,000 | 3,164.44 | 3,159.44 | 3,111.17 | 5,892.83 | 8,180.33 |
| Rejected signed actions | 280,000 | 1,085.60 | 1,074.31 | 970.62 | 2,871.73 | 4,250.16 |
| Liquidation | 10,000 | 3,177.51 | 3,172.51 | 3,126.24 | 5,926.05 | 8,217.05 |
| Rejected liquidations | 90,000 | 1,091.07 | 1,081.18 | 969.74 | 3,056.59 | 4,436.04 |
| Calculations | 140,000 | 193.85 | 179.30 | 139.96 | 424.88 | 706.18 |
| Rejected calculations | 140,000 | 182.28 | 175.47 | 58.25 | 136.06 | 354.75 |

Rootbit led all six groups. The gap was 39.34 CU per successful calculation
and 48.27 CU per successful signed action. In [compact mode](optimized.csv),
TypeHelm rejected a wrong owner for 63 CU against Rootbit's 119 and a
missing signature for 11 CU against 8. Compact mode suppresses automatic
diagnostic logs. Local CU measurements do not predict live fees or latency.

All 2.4 million [paired calls](changes.csv) across the checked and compact
profiles used fewer CU than Phase 21 on the reference and holdout samples.
[Liquidation](liquidation.csv) uses a separate sample. The [operation
breakdown](operations.csv) shows the largest saving on a successful
calculation was 28.98 CU for adding liquidity. The median across successful
calculations fell from 131 to 120 CU and the 95th percentile from 450 to 420.

The [checked calculation binary](stack.csv) grew by 736 bytes to 21,744.
The four signed programs grew by 48 bytes each. The additional code includes
both decoding paths and copies of short output sequences.

## Reproduce locally

Follow the [Linux setup](../README.md#reproduce-locally). Set `WORK` to the
baseline directory from `run.sh`. Set `OLD` and `NEW` to the scratch directories
printed by the first and second commands. Keep generated keypairs private.

```sh
python3 -B benchmarks/phase12/optimize.py "$WORK" --dispatch-v3
python3 -B benchmarks/phase12/optimize.py "$WORK" --decode-v3
python3 -B benchmarks/phase12/liquidation.py "$WORK" --decode-v3
node benchmarks/phase12/corpus.mjs --decode-v3 > "$NEW/corpus.csv" 2> "$NEW/passes.log"
node benchmarks/phase12/decode-v3/ratios.mjs > "$NEW/ratios.csv"
python3 -B benchmarks/phase12/fast-v3/inspect_builds.py "$OLD" "$NEW" --decode-v3
for name in corpus stack changes operations allocation optimized ratios; do
  cmp "$NEW/$name.csv" "benchmarks/phase12/decode-v3/$name.csv"
done
```

The [arithmetic replay](ratios.mjs) compares results and diagnostic logs
with Phase 21 and checks results against BigInt. All [40,960 pairs](ratios.csv)
matched. Every pair used fewer CU with the new option.
The [compatibility corpus](corpus.csv) checks loading and IDLs
for 81 programs in three configurations. The benchmark scripts verify the
[program hashes](optimized.json) and [liquidation hashes](liquidation.json).
