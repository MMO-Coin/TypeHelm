# Independent reconstruction audit

The [reconstruction guide](../../docs/historical-reconstruction.md) describes the offline and provider-backed workflows. The [format reference](../../docs/historical-formats.md) covers the files, checkpoints and compatibility checks.

## Acceptance scenarios

Run `pnpm history:integration:p2` from the repository root with Node 22.13 or newer. The suite uses signed fixtures and local mock providers. It needs no external RPC credentials.

| Scenario | Observation |
| --- | --- |
| A | Two simulated provider groups verified 10,000 signed records from two archive parts. The global root matched the independently computed pin. |
| B | Ten partitions stored 90,000 findings on disk. Recovery filled exactly 10,000 scattered gaps and replayed all 100,000 positions in order. |
| C | Raw input with a batch limit of 100 and 10 partitions agreed with prefix-RLE input, a limit of 500 and 100 partitions. The second run reversed partition and batch order and reopened the coordinator five times. Both receipts matched. |
| D | The CLI exited during a checkpoint write after 384 durable records. Resume published all 4,097 ordinals once. A second resume preserved the result. |
| E | One conflicting execution kept its position disputed after a clean retry and restart. Local receipt replay confirmed the dispute. |
| F | An altered transaction, an invalid compressed length and a wrong external root each prevented publication despite unchanged footers. |
| G | A verified prefix and verified empty suffix left an unknown middle window unresolved. The matching archive root did not establish a total. |
| H | The manifest represented 300 million positions across 10,000 logical partitions. A one-page cache served eight indexed identities. Seeded reads restored selected dense and sparse partial segments and partition progress. |
| I | Inline identities and page sizes 1, 3 and 5 produced the same positions, normalized digest and root. |
| J | P2 imported both P0 THAR golden encodings. An existing v1 scan stayed byte-identical through a separate v2 reconstruction and resumed successfully. |

The [scale tests](test/p2-scale.test.ts), [integration tests](test/p2-integration.test.ts) and [CLI tests](../observer/test/p2-end-to-end.test.ts) contain the assertions. The existing Node 22 and 24 CI jobs discover them through the package test suites.

## Regression results

Windows x64 with Node 24.14.1 passed the following checks. The focused tests also run inside the full suites.

| Check | Result |
| --- | --- |
| `pnpm history:audit` | 1,640 history tests and 140 observer tests passed, including formatting and type checks for both packages. |
| `pnpm history:integration:p2` | 13 history tests and 7 CLI and example tests passed. |
| `pnpm history:package` | All 7 package, export and isolation tests passed. |
| `pnpm history:examples` and `pnpm history:examples:p2` | The original signed example, offline restart and receipt comparison ran successfully. |
| `pnpm typecheck` | The root build and the test and example projects passed. |
| `pnpm exec vitest run test/client/transaction- test/cli/release-check.test.ts` | 243 tests passed. |
| `pnpm --filter @typehelm/inspect test` | 121 tests passed. |
| `node scripts/release-manifest.ts --check test/golden/binaries.json` | All 22 builds matched the reference bytes. |

The [checkpoint tests](test/checkpoint.test.ts) continue to distinguish plain THCP1 streams from THCP2 streams with a Merkle frontier. The recovery test in scenario B reopens P1 partition files. No archive vectors, reference binaries, runtime dependencies or production APIs changed in this milestone.

### Core suite

On Windows, `pnpm test:core --bail 1` encountered the missing LiteSVM native binding and two CLI assertions involving path separators and quoting. Isolated reruns reproduced all three issues. The same CLI files and the counter example passed on Linux.

An isolated Ubuntu checkout used Node 24.24.0 and the frozen workspace lockfile. The full `pnpm test:core --maxWorkers=4` run reported 3,581 passes, 45 skips and two failures. The first failure exposed relative links from the shipped guides into private workspace packages. After switching those links to repository URLs, all 10 tests in `test/cli/ai.test.ts` passed on rerun. The Linux cross-check also passed the 10 P2 integration tests and the 7 observer and example tests.

One pre-existing check still fails in `test/cli/repository.test.ts`. An isolated rerun and `node scripts/audit-stats.ts --check` confirmed three stale line counts in `docs/audit.md`. The differences of 10, 47 and 10 lines match the existing edits in `src/compiler/emit/calls.ts`, `src/tools/clientgen.ts` and `lib/typesol.d.ts`. The [P1 audit](P1-AUDIT.md#linux-cross-check) records the same issue. Those files and the recorded counts remain unchanged by H2.12.

## Boundaries

The scale cases measure logical coverage and selected workloads. They do not qualify 300 million stored transactions, sustained production throughput or a hardware memory ceiling. [Benchmark results](BENCHMARKS.md) report process RSS separately from configured buffer budgets. The mock readers share synthetic data and cannot establish independence among real providers.

Receipts are unsigned. A consumer still needs independent pins, a trusted policy and local evidence. TypeHelm does not calculate financial entitlements or authorize settlement.
