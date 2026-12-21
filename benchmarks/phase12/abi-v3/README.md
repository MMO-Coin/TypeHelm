# SBPF v3 dispatch, compact ELF and raw ABI

A successful calculation averaged 173.30 compute units (CU) with the
existing tags and 166.30 CU with the optional raw layout. The
[previous build](../reduce-v3/README.md) averaged 176.51 CU.
Rootbit averaged 139.96 CU on the same reference inputs.

## Try the tagged build

Save this as `quote.ts` and run `typehelm build quote.ts --sbpf v3`
with the CLI built from this checkout.

```ts
import { type Mut, type u64, mulDivCeil, require } from "typehelm";

const SBPF_V3_DIRECT = true;
const SBPF_V3_FLOW = true;
const SBPF_V3_FINANCE = true;
const SBPF_V3_FUSION = true;
const SBPF_V3_DISPATCH = true;
const SBPF_V3_DECODE = true;
const SBPF_V3_REDUCE = true;
const SBPF_V3_ABI = true;

export interface Quote { fee: u64; }

export function quote(state: Mut<Quote>, amount: u64, rate: u64): void {
  require(rate <= 10000n, "rate exceeds 10000 basis points");
  state.fee = mulDivCeil(amount, rate, 10000n);
}
```

This example stores a quote in a writable scratch account. Any caller can
replace it. Check the manifest for `directV3.status` set to `direct` and
`compactElf.bytesSaved` set to 288. Remove `SBPF_V3_ABI` to reproduce
Phase 23. Both `typesol` and `typehelm` imports work.

## When to use raw input

Keep tags on existing deployments. For a new program with a dedicated
state layout, add `const SBPF_V3_RAW = true;` to the example and rebuild.
The generated client sends two little-endian u64 values (16 bytes) and
decodes one u64 (8 bytes) from the state account. Both discriminator
arrays in the IDL are empty. The manifest records these sizes in `rawAbi`.

Use a separate program ID, state account and generated client for this
layout. A raw account has no type tag to distinguish two equally sized
records owned by the same program. Do not reuse accounts across layouts.
Third-party clients must support empty discriminators. This first raw
layout has no additional signer or token accounts. Use the tagged layout
for signed transfers and CPI.

The [raw decoder](../../../src/compiler/sbpf/accounts.ts) supports one
direct v3 instruction with u64 arguments and exactly one fixed-size
program account. It checks the account count and byte length before
computing the input address. It also checks the instruction length,
owner, initialization and required write access. It rejects extra data
and extra accounts. Unsupported raw builds fail instead of silently
producing a tagged binary. The C file contains an explicit build error
because this layout requires the direct backend.

## What changed

The [dispatcher](../../../src/compiler/sbpf/dispatch.ts) balances bounded
selectors. The [emitter](../../../src/compiler/sbpf/flow.ts) delays
private literal assignments until the selected branch needs them. On
the checked reference sample, the tree saved 0.64 CU per successful
calculation and the assignments saved another 2.57 CU. The previously
favored operation 13 kept its cost. The other 13 improved.

For distinct writable accounts, the decoder reuses the final record
address to mark a successful walk. The general walk still handles
duplicates, extended records and loaders without the instruction pointer.

The [ELF writer](../../../src/compiler/sbpf/backend.ts) removes the section
table and section names after optimization. It preserves both loadable
segments. Tools that require section names may need the Phase 23 build.
Keep source filenames stable for reproducible builds. Checked error
messages include the filename and line number. Compact ELF and
`COMPACT_ERRORS` are independent. Only the latter
suppresses automatic diagnostic logs.

## Local results

Mean CU per call in LiteSVM 0.18.1 on Linux x64. Lower is better.
This table uses tagged TypeHelm builds with checked errors. The
[pinned ports](../README.md) use different diagnostic conventions.
Rootbit uses raw inputs and compact errors for its calculation program.

| Workload | Calls | Phase 23 | Phase 24 | Rootbit | Lean-SVM | rattlec |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Swap, stake, repay and fill | 40,000 | 3,156.44 | 3,155.44 | 3,111.17 | 5,892.83 | 8,180.33 |
| Rejected signed actions | 280,000 | 1,071.88 | 1,071.03 | 970.62 | 2,871.73 | 4,250.16 |
| Liquidation | 10,000 | 3,169.51 | 3,168.51 | 3,126.24 | 5,926.05 | 8,217.05 |
| Rejected liquidations | 90,000 | 1,078.62 | 1,077.73 | 969.74 | 3,056.59 | 4,436.04 |
| Calculations | 140,000 | 176.51 | 173.30 | 139.96 | 424.88 | 706.18 |
| Rejected calculations | 140,000 | 174.29 | 171.93 | 58.25 | 136.06 | 354.75 |

Across both samples and profiles, 2,160,000 of the 2,400,000 [tagged
calls](changes.csv) used fewer CU than Phase 23. The rest tied.
[Liquidation](liquidation.csv) uses a separate 100,000 inputs per
profile. Each profile improved on 90,000 and tied on 10,000.

## Raw comparison

The [raw replay](raw.csv) uses the same 80-byte input and 48-byte state
as Rootbit. Across both samples and profiles, each of the 1,120,000 raw
calls saved 7 CU against its tagged Phase 24 counterpart. The harness
checked the complete output state on success and the exact TypeHelm
error code on rejection.

With compact errors, TypeHelm averaged 166.23 CU on successful reference
calculations and 60.97 on rejections. Rootbit averaged 139.96 and 58.25.
TypeHelm rejected 78,423 inputs for fewer CU than Rootbit, tied on 11,142
and used more on 50,435. Rootbit still led on average. The largest
remaining gap on successful calculations was receipt claims (80.13 CU).
These local measurements do not estimate live network fees or latency.

The [tagged financial binary](stack.csv) fell from 19,128 to 18,768 bytes.
Raw input reduced it to 18,248 bytes. With compact errors, the raw binary
was 11,208 bytes against [Rootbit's 8,392](../scores.csv).

## Reproduce locally

Follow the [Linux setup](../README.md#reproduce-locally). Set `WORK` to
the scratch directory from `run.sh`. Set `OLD` and `NEW` to the scratch
directories printed by the first and second commands. The raw runner
builds a separate copy of the pinned harness with an additional untagged
port. Set `RAW` to its printed directory. Keep generated keypairs private.

```sh
python3 -B benchmarks/phase12/optimize.py "$WORK" --reduce-v3
python3 -B benchmarks/phase12/optimize.py "$WORK" --abi-v3
python3 -B benchmarks/phase12/abi-v3/raw.py "$WORK" "$NEW"
python3 -B benchmarks/phase12/liquidation.py "$WORK" --abi-v3
node benchmarks/phase12/corpus.mjs --abi-v3 > "$NEW/corpus.csv" 2> "$NEW/passes.log"
node benchmarks/phase12/abi-v3/ratios.mjs > "$NEW/ratios.csv"
python3 -B benchmarks/phase12/fast-v3/inspect_builds.py "$OLD" "$NEW" --abi-v3
for name in corpus stack changes operations allocation optimized ratios; do
  cmp "$NEW/$name.csv" "benchmarks/phase12/abi-v3/$name.csv"
done
for ext in csv json; do
  cmp "$RAW/raw.$ext" "benchmarks/phase12/abi-v3/raw.$ext"
done
```

All [40,960 isolated arithmetic pairs](ratios.csv) matched Phase 23 in
results, logs and CU. The [compatibility corpus](corpus.csv) checks
81 programs in three configurations. The two optimized configurations
used LLVM fallback for all 81. All six benchmark programs compiled
directly with both diagnostic settings. The [raw hashes](raw.json)
cover the two raw binaries and their replay files.
