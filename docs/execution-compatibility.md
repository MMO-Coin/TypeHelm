# Execution compatibility baseline

The execution SDK preserves the P1.13 working tree of `@typehelm/cli` 0.60.0, qualified with Kit 8.5.0. The repository revision alone cannot identify local additions. The source checkout records the protected bytes and API inventory in [baseline.json](https://github.com/MMO-Coin/TypeHelm/blob/main/test/fixtures/execution/baseline.json). The [execution contract](execution-architecture.md) describes the caller's obligations.

## Frozen bytes

The checker reads each file as bytes, including whitespace and line endings. The manifest pins SHA-256 for five files under `test/fixtures/transactions/` and two generated clients under `test/golden/`. Keep the repository's LF checkout policy.

| File | What it protects |
| --- | --- |
| `v0.json` | Owner-paid, sponsored and batch packets of 221, 317 and 436 bytes |
| `v1.json` | Owner-paid, explicit zero bid, sponsored, batch, F1, five-signer F1 and full packet of 232, 240, 328, 420, 1,294, 1,814 and 4,096 bytes |
| `proof-f1.json` | Complete proof fields, path ordering, digests and reference bytes |
| `proof-f2.json` | Compact selectors, matching paths, digests and reference bytes |
| `proof-metadata.json` | Binary metadata, metadata hashes, leaves, roots and legacy leaf |
| `counter.client.ts`, `ledgerbook.client.ts` | Generated client source, including the existing call shapes and helpers |

The transaction vectors reserve zeroed signature slots. They check serialization and account order without claiming that a wallet signed them. The generated-client tests independently compare fresh output against the snapshots.

## Wire and proof rules

| Contract | v0 | v1 |
| --- | --- | --- |
| Version choice | Default for existing callers | Explicit choice or eligible automatic proof selection |
| Inclusive signed packet ceiling | 1,232 bytes | 4,096 bytes |
| First rejected size | 1,233 bytes | 4,097 bytes |
| Addresses | Static or active lookup tables | Static only |
| Resource configuration | Compute Budget instructions | Message fields |
| Priority bid | Micro-lamports per compute unit | Total priority fee in lamports |

These are SDK ceilings. A stricter endpoint, wallet or caller policy can reduce them. The estimator reports a negative remainder for an oversized packet. The builder rejects it before signing. The reader also supports legacy transactions. Version 2 stays outside the production builder and proof planner.

The reference path has 23 siblings and 32 bytes of metadata. F1 carries 872 bytes, F2 carries 796 and the cached claim carries 328. Each length excludes the eight-byte discriminator. A cache hit needs a separate read-only account, nine lower siblings and a previously authenticated upper path of fourteen siblings. Compare complete packets using the [measured layouts](proof-benchmarks.md).

A proof format never implies a transaction version. Keep signer privileges, the fee payer, account order, instruction order, leaf profile and replay semantics intact. The planner may choose among eligible candidates only within explicit pins. Missing evidence, an unavailable signer or an unsupported version cannot authorize a different claim.

## P2.14 execution contract

P3.1 adds a [second baseline](production-execution.md) for all 14 package routes, the execution SDK, production dependencies and schema 1 journals. It keeps the original manifest and byte checks intact. The [restart table](execution-invariants.md#restart-actions-for-schema-1) lists the action for each persisted status. The checks use synthetic local records and do not contact a wallet or RPC endpoint.

## Run the checks

Use the source checkout with its development dependencies installed. Build first so the package subpaths and declaration files reflect the current source.

```sh
pnpm build
pnpm check:production-baseline
pnpm test:execution
pnpm exec tsc -p tsconfig.test.json
pnpm exec vitest run test/client/execution-contract.test.ts test/client/proof-sdk.test.ts
pnpm exec vitest run test/client/transaction- test/client/proof- test/cli/proof-benchmarks.test.ts
```

The original checker requires all 13 original package routes and their targets. It resolves 16 transaction and 40 proof runtime exports plus 42 transaction and 43 proof type-only declarations. The fourteenth route, `@typehelm/cli/execution`, has separate package, declaration, restart and LiteSVM checks. The [authorization](authorization-approvals.md) and [migration](ownership-migration.md) reference programs remain internal. The isolated v2 experiment has no production export. TypeScript checks the public unions and examples, and the tests exercise the public SDK against the frozen inputs.

For release qualification, run the [proof integration tests](proof-architecture.md#qualification) and the [installed package and validator checks](transaction-architecture.md#running-the-checks). A passing offline test cannot establish RPC, wallet or cluster support.

## If a check fails

1. Check the failing path, checkout line endings, dependency versions and build freshness. Compare the candidate against the original bytes before changing an expectation.
2. For a packet mismatch, compare signer slots, account order, resource fields and instruction data. For a proof mismatch, check profile, framing, selectors and the authenticated root.
3. Restore compatibility or introduce a separately reviewed version with its own vectors. Preserve the previous readers, frozen files and tests. The checker has no update mode.
