# MMO execution shadows

P3.11 checks whether a compiler change or a change in delivery affects one escrow settlement. The runner starts three local LiteSVM banks with the same disposable program IDs, signers, mint and token accounts. It leaves the application checkout and production traffic alone.

| Bank | Compiler | Execution                           |
| ---- | -------- | ----------------------------------- |
| A    | 0.55.0   | Existing application                |
| B    | 0.60.0   | Existing application                |
| C    | 0.60.0   | TypeHelm adapter using B's binaries |

A/B checks the compiler. B/C checks the adapter. The runner compares linked inputs, toolchain versions, IDL bytes and binary digests for eight programs before running the fixture. A mismatch stops the comparison. Changes from the older [P2.9 layouts](mmo-compatibility.md) appear separately in `layoutChanges`. The earlier gate and its pins stay intact.

## What the check covers

The application creates a native order, a token order and a sponsor deposit. Each bank simulates an early rebate and must return the expected program error without changing state. After expiry, the runner checks the native refund, token refund and return of unused sponsorship. It compares the instruction data and account order, signer and writable roles, beneficiary, payer, fees, exact integer amounts and outstanding obligations. It also compares account owners, balances and data before and after each step. An unexpected send, duplicate operation or balance difference fails the check.

Signatures and recent blockhashes may differ. C adds a measured compute limit to v0 messages. The runner validates and counts that instruction separately. It rejects extra transfers, duplicate limits and priority bids. The report contains counts and digests. Fresh identities change digests between runs, so compare them within one run.

Bank C routes the native refund through the transaction coordinator. A bounded keeper poll handles the token refund. A local protected relay consumes a single-use external authorization for the rebate. SQLite holds the journal and ownership leases. The adapter tests also check scoped oracle reservations and the historical evidence reader. A production relay, custody service and independent history providers need separate qualification.

## Local results

For input `2cecb039a056d780870e3c280a13e7b6f2538e6e84009d6490044cb014f0f3c2`, both compilers produced identical artifacts for all eight programs. Each bank completed three operations and rejected the early rebate. Both comparisons returned the same digest. The current layouts for core, launch, vault, match and simdex differ from the P2.9 snapshot. Review those application changes before any migration.

This is one v0 comparison. The adapter tests exercise both transaction versions with local fixtures. The broader [compatibility checks](execution-compatibility.md) cover the frozen v0, v1, F1 and F2 bytes.

See [MMO execution workloads](mmo-workloads.md) for the v0 and v1 application checks, including the single-instruction oracle constraint.

## Run it

Run `pnpm test:mmo-execution` from the TypeHelm source checkout for the public synthetic fixtures. To include the private replay, use trusted Linux or WSL checkouts, Node 24, installed dependencies, the strict SBF toolchain and a built reference CLI from tag `v0.55.0`.

```sh
export NO_DNA=1
export TYPEHELM_MMO_ROOT=/path/to/private-application
export TYPEHELM_MMO_BASELINE=/path/to/built-reference
node node_modules/typescript/bin/tsc -p tsconfig.json
node scripts/qualify-mmo-execution.ts
```

With both variables set, `pnpm test:mmo-execution` also runs the private check. Supplying only one variable fails. The runner copies only regular source modules into disposable directories, checks their snapshot and loads the fixture constructor from the copied application tests. Keep optional debug output private. The adapter, private inputs and test fixtures stay outside the published package.
