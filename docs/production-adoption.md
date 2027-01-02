# Production integration contract

P4.1 records what an application can rely on when it adopts the P3.16 SDK. The reference is the local `@typehelm/cli` 0.60.0 archive. No application traffic changes hands in this phase. The [integration rules](adoption-invariants.md) describe who can approve a send, how to recover an interrupted attempt and what evidence counts as settlement.

## Verify a checkout

Use the locked development dependencies on Linux or WSL with the LiteSVM native binding available. From the repository root, build the SDK and run the compatibility check.

```sh
pnpm build
pnpm check:adoption-baseline
pnpm exec vitest run test/client/adoption-contract.test.ts
```

The check imports the built package through its export map and runs the [previous compatibility checks](production-execution.md). It creates disposable SQLite databases and a fresh IndexedDB factory. It needs no application checkout, funded account, private key or RPC endpoint.

If you have the original P3.16 tarball, run `pnpm check:adoption-baseline --archive /path/to/typehelm-cli-0.60.0.tgz`. This also checks its SHA-256 and SHA-512 integrity before testing the checkout. CI uses the committed snapshots. A new pack of the working tree will include different files and cannot stand in for that archive.

## What the snapshots cover

All six files live in `test/fixtures/adoption/`. The checker pins the inventory itself and verifies the referenced bytes before using any saved SQL or journal data.

| File | Evidence and pass condition |
| --- | --- |
| `baseline.json` | Archive identity, package fields, policy profiles, retention, lease defaults and file hashes. The earlier production fixtures must still match. |
| `sdk-api.json` | All 16 package routes resolve to their original targets. The root still rejects runtime use of the program DSL. Package metadata and all 225 named runtime values retain their expected shapes. |
| `operation-v1.json` | Nine synthetic inputs reproduce their original operation IDs, including zero, a value above the safe JavaScript integer range and the maximum u64. |
| `execution-journals.json` | The archived SDK produced 16 states per transaction version. Each binding must reopen with the original execution ID, status, revision and restart action. |
| `storage-schemas.json` | Existing SQLite and IndexedDB layouts accept the saved records. The queued keeper task survives opening and the database versions stay fixed. |
| `mmo-workloads.json` | The P3.16 private run supplies the input and trace digests, compiler comparison and per-action outcomes. Public checks pin that report without reading private sources. |

The SDK comparison hashes 744 named declarations by entry point. It follows export aliases and prints the declarations with the locked TypeScript version, LF line endings and comments removed. Extra names on existing routes are allowed. A route change, a missing name or a changed declaration fails the check. A declaration hash cannot establish the behavior of a function or cover every type reachable through a referenced name. Keep the runtime and application tests alongside it.

The journal examples pair v0 with an unpinned operation envelope and v1 with an envelope bound to a synthetic transaction context. Envelope format and transaction version are independent. The fixtures contain no reusable signed packets. The replay checks the saved signature and holds the test clock fixed while opening the SQLite copies. Separate lease tests cover expiry and clock rollback.

## MMO Liquidity reference

The recorded comparison used the 0.55.0 compiler and the 0.60.0 candidate on the same input. It covered nine programs, 320 tests, 1,018 AMM vectors and ten expected errors. Preserve the layout differences recorded for core, launch, vault, match and simdex when comparing snapshots. A changed application input needs its own review.

| Version | Scenarios | Completed calls | Expected rejections | Recovered rebates |
| --- | ---: | ---: | ---: | ---: |
| v0 | 22 | 152 | 36 | 3 |
| v1 | 22 | 153 | 35 | 3 |

The oracle accepts one instruction. In this reference run the v0 coordinator added a compute limit, so the refresh failed before approval and the harness completed it separately. The v1 coordinator completed it directly. The [current workload gate](mmo-workloads.md) requires both versions to complete the refresh through the coordinator. Each recovered rebate must still have only one approval, send and payout.

The [workload runner](mmo-workloads.md) uses local fee and feature responses and worker-local identifiers. Setup, protected bundles and lookup-table routes retain the application's dispatch. The snapshot cannot establish cross-worker deduplication or live network support. P4.1 leaves the application and its dispatch paths untouched.

## Reviewing a difference

Stop on the first mismatch. Keep the old archive, inputs and report. Compare the package route, declaration, persisted row or individual action that changed. Never regenerate the reference as part of a test. An intentional format change needs a separately reviewed reference and evidence that the old reader and recovery path still work.
