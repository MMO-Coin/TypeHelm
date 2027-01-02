# MMO execution qualification

P3.12 runs two checks. The public tests exercise the SDK with synthetic inputs. The private runner builds a copy of MMO Liquidity and runs its application assertions in LiteSVM. Neither check connects to a cluster.

## Run the checks

Use Node 24 on Linux or WSL with the workspace dependencies and strict SBF toolchain installed. Run these commands from the TypeHelm checkout. The private check needs a trusted application checkout, a separately built CLI at tag `v0.55.0` and the dependencies for the application's locked, offline Rust build in the local Cargo cache.

```sh
export NO_DNA=1
node node_modules/typescript/bin/tsc -p tsconfig.json
CI_REQUIRE_ALL=twins,programs pnpm test:mmo-workloads
TYPEHELM_MMO_ROOT=/path/to/private-application \
TYPEHELM_MMO_BASELINE=/path/to/built-reference \
pnpm qualify:mmo-workloads
```

The private command requires both inputs. It copies regular TypeScript and JavaScript source modules, the Rust reference sources, Cargo manifest and lockfile into temporary directories. It checks the snapshot twice and fails on an unfamiliar fixture boundary. Keep debug output from `TYPEHELM_MMO_DEBUG=1` in a private terminal.

## What counts as a pass

The [compiler comparison](mmo-execution.md) uses the same program addresses for the reference and candidate. For this replay it also builds the fee simulator. The runner compares linked sources, toolchains, IDLs and binaries, then runs the AMM vectors and nine offline suites under both compilers. Test names and ordered integer and error traces must match. Disposable actor addresses are shared across builds because wallet discovery order and compute charges can depend on them. These keys are reproducible from public test inputs. Never fund or reuse them outside the local bank.

A third copy uses the candidate binaries and the transaction coordinator. It runs the same 22 application scenarios for each version. The runner checks the signed version, payer, signer set, fee and simulated account changes against the bank after execution. The application's own checks cover token amounts, destinations, reserves and outstanding obligations. A missing workload, an extra send, an unexpected approval or a different sequence of outcomes fails the run.

| Workload               | Checks                                                                                              |
| ---------------------- | --------------------------------------------------------------------------------------------------- |
| AMM and LP             | Buy, sell, deposits, withdrawals, claims, redirected recipients and failed transfers                |
| Opening and graduation | Partial allocations, expired refunds, final buyer, invalid vault, rent limit and late claim         |
| Settlement             | Treasury vesting, LP fee protection, sponsor refunds and interrupted rebates                        |
| Match and routing      | Incomplete batch, stale oracle, changed reserve snapshot, missing signature and second-hop rollback |
| Keeper and recovery    | Concurrent polls, missing history, downtime, partial refunds and lost acknowledgements              |

For each successful rebate the verifier first returns an unknown result. A new owner resumes from SQLite and checks the landed transaction. The test requires one approval, one send and one payout. The private application also exercises its own restart logic.

The oracle requires exactly one instruction. Both versions now use the [isolated policy](transaction-instruction-policy.md) for the refresh. The runner checks the simulated and signed packets and requires one coordinator approval and one send. For v0 treasury reads the budget goes first to preserve return data. The disposable funding observer reads v1 instructions through Kit and keeps the original signed bytes for deduplication.

## Local results

For snapshot `ab2fa7a38beb503c013c9cf256497b3f0b794eb440dd74fd7707a11e26a02a60`, both compilers matched on all eight original programs and the additional fee simulator. Both passed 320 offline tests and 1,018 AMM vectors, including 10 expected errors. The runner flags a drop below 320 tests. The layouts for core, launch, vault, match and simdex differ from P2.9. That earlier snapshot remains a separate baseline.

In that historical run, the 22 scenarios produced 152 completed calls and 36 expected simulation rejections on v0. On v1 they produced 153 completions and 35 rejections. The isolated oracle refresh accounts for the difference. Three rebates per version recovered without another send.

The current gate requires a successful coordinator refresh on both versions. For the reviewed P4.6 input, the comparison moves just that v0 action from rejected to completed and checks every other count against the archived report.

## Scope of the evidence

The public capacity check rejects a synthetic oversized batch before v0 signing and checks v1 delivery with a local RPC fixture. The proof tests use the separate LiteSVM verifier for F1, F2, incremental and sponsored claims on both versions. They check the signed history, claim state, fees and restart behavior. A final incremental transaction alone leaves reconstruction unresolved. The session history suite checks full reconstruction with ordered evidence.

The private runner adapts selected application calls. The [oversized D4 route](execution-lookup-tables.md) runs separately through the v0 coordinator and recovers without a second send. Setup, protected bundles and other lookup routes retain their original dispatch. Operation identifiers are local to each worker. Feature responses and fee quotes are local fixtures. These results cover the tested scenarios only. They do not certify a production RPC, a live wallet or a deployed MMO migration. The [older compatibility gate](mmo-compatibility.md) retains its original pins.
