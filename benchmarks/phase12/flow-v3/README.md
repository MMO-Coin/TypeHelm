# Direct SBPF v3 for accounts, branches and transfers

TypeHelm can now compile the five signed workloads in this benchmark without
Clang. Swap, stake, repay, fill and liquidation all validate a vault PDA,
update program state and make two SPL Token transfers. One transfer uses a
transaction signer. The other uses the vault's signer seeds.

## Try it

Save this as `pay.ts` and run `typehelm build pay.ts --sbpf v3` from this
checkout. The example expects an existing program-owned ledger.

```ts
import { type AccountInfo, type Mut, type Signer, type SystemProgram, type u64 } from "typehelm";

const SBPF_V3_DIRECT = true;
const SBPF_V3_FLOW = true;

export interface Ledger {
  total: u64;
}

export function pay(from: Mut<Signer>, to: Mut<AccountInfo>, book: Mut<Ledger>, sys: SystemProgram, n: u64): void {
  if (n > 0n) {
    book.total += n;
    sys.transfer(from, to, n);
  }
}
```

Check `directV3.status` in the build manifest. A value of `direct` means
TypeHelm emitted the ELF itself. A value of `fallback` means LLVM built the
whole instruction. Both paths use the same front end and IDL generator. Leave
out `SBPF_V3_FLOW` to use the [previous direct mode](../direct-v3/README.md).
Existing programs can keep their `typesol` imports.

## What the backend handles

- A single instruction with u64 arguments and a u64 or void result. The
  [branch emitter](../../../src/compiler/sbpf/flow.ts) handles local variables,
  checked arithmetic, short-circuit conditions, early returns and string
  messages in `require`. It uses range checks on immutable values to avoid
  redundant arithmetic checks.
- [Account access](../../../src/compiler/sbpf/accounts.ts) for fixed layouts
  made of u64 and public keys. Programs can read and write u64 fields, compare
  keys, read lamports and inspect token amounts, mints, owners and frozen state.
  Duplicate entries share the original record. The compiler skips pairwise
  alias checks only when the loader marks every account as distinct.
- [System and classic SPL Token transfers](../../../src/compiler/sbpf/invoke.ts).
  For a PDA signer, use a constant bump from `findProgramAddressBump` with
  `programId()`, string literals and account keys. Pass those same seeds to
  `requirePda` and append the bump when signing. Token-2022 account reads have
  separate length and extension checks. Token-2022 transfers use LLVM.

Other layouts, optional accounts, account constraints, general CPI, helpers,
loops and programs that exceed the register or frame budget use the fallback.
The [LiteSVM tests](../../../test/cli/flow-v3.test.ts) cover the success and
failure paths, including live balances after CPI and rollback on failure.

## Check a program with branches

The [account replay](compare.mjs) runs 2,048 inputs per profile through
both LLVM and direct v3. It varies the two account balances, repeats account
keys and takes different branches through the same program. It checks the
stored value, return value and failure code against a BigInt implementation,
then compares the two programs' logs. On failure it checks that the original
state survived.

The [per-code results](compare.csv) show why it pays to measure your own
program. In checked mode 1,655 calls cost less, 13 tied and 380 cost more
than LLVM. In compact mode 1,992 calls cost less and 56 cost more.

## Results

Mean compute units per call on the checked reference sample in LiteSVM 0.18.1.
Lower is better. Each row compares the same inputs across the local ports.

| Workload | Calls | Phase 17 | Phase 18 | Rootbit | Lean-SVM | rattlec |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Swap, stake, repay and fill | 40,000 | 3,355.36 | 3,219.69 | 3,111.17 | 5,892.83 | 8,180.33 |
| Rejected signed actions | 280,000 | 1,188.51 | 1,107.99 | 970.62 | 2,871.73 | 4,250.16 |
| Liquidation | 10,000 | 3,367.54 | 3,233.51 | 3,126.24 | 5,926.05 | 8,217.05 |
| Rejected liquidations | 90,000 | 1,198.08 | 1,114.51 | 969.74 | 3,056.59 | 4,436.04 |
| Calculations | 140,000 | 237.74 | 237.74 | 139.96 | 424.88 | 706.18 |
| Rejected calculations | 140,000 | 207.68 | 207.68 | 58.25 | 136.06 | 354.75 |

Rootbit led all six groups. TypeHelm closed 135.68 CU of the previous
244.19 CU gap on successful signed actions. The remaining gap was 108.52 CU.
The [calculation program](allocation.csv) still uses LLVM, so both calculation
rows stayed flat. These measurements describe compute use in the pinned ports.
They do not measure transaction fees or wall-clock latency.

Across the reference and holdout samples in each profile, all 640,000 signed
calls used fewer CU than in Phase 17 and the 560,000 calculation calls tied.
[Paired counts](changes.csv) exclude the [separate liquidation run](liquidation.csv).
See [individual operations](operations.csv) and [head-to-head results](optimized.csv).

Two differences matter when comparing costs.

- The [four checked binaries](stack.csv) grew by 80 bytes in total, from
  35,624 to 35,704. Compact binaries grew by 1,280 bytes, from 23,832 to 25,112.
- Compact errors suppress automatic failure logs. With this setting TypeHelm
  rejected a wrong state owner in 77 CU against Rootbit's 119. Missing
  signatures still cost 69 CU against 8. TypeHelm checks the instruction tag
  and account count before returning the signature error.

## Reproduce locally

Follow the [Linux setup](../README.md#reproduce-locally). Set `WORK` to the
baseline directory from `run.sh`. Set `OLD` and `NEW` to the scratch directories
printed by the first and second commands. Keep generated keypairs private.

```sh
python3 -B benchmarks/phase12/optimize.py "$WORK" --direct-v3
python3 -B benchmarks/phase12/optimize.py "$WORK" --flow-v3
python3 -B benchmarks/phase12/liquidation.py "$WORK" --flow-v3
node benchmarks/phase12/corpus.mjs --flow-v3 > "$NEW/corpus.csv" 2> "$NEW/passes.log"
node benchmarks/phase12/flow-v3/compare.mjs > "$NEW/compare.csv"
python3 -B benchmarks/phase12/fast-v3/inspect_builds.py "$OLD" "$NEW" --flow-v3
for name in corpus stack changes operations allocation optimized compare; do
  cmp "$NEW/$name.csv" "benchmarks/phase12/flow-v3/$name.csv"
done
```

Two runs produced identical [benchmark hashes](optimized.json) and
[liquidation hashes](liquidation.json). Each replayed 2.4 million TypeHelm
calls against frozen outputs and ran 600,000 liquidation calls across six
builds. The [81-program compatibility corpus](corpus.csv) exercised the
fallback. All three builds per program loaded in LiteSVM and kept the same
IDL. The checked Docker binaries matched the local ones.
